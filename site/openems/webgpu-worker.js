// openEMS edge voltages and currents use NIJK layout, three scalar planes.
// The resident path fuses UPML and source terms. The mixed path exchanges
// fields with openEMS for extensions that need to execute on the host.
function kernel(nx, ny, nz, currents, resident) {
  const count = nx * ny * nz;
  return `
@group(0) @binding(0) var<storage, read_write> field: array<f32>;
@group(0) @binding(1) var<storage, read> other: array<f32>;
@group(0) @binding(2) var<storage, read> decay: array<f32>;
@group(0) @binding(3) var<storage, read> scale: array<f32>;
${
  resident
    ? `
@group(0) @binding(4) var<storage, read> pml: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> flux: array<f32>;
@group(0) @binding(6) var<storage, read> amplitude: array<f32>;
@group(0) @binding(7) var<uniform> excitation: f32;`
    : ''
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x + id.y * 64u * ${Math.min(65535, Math.ceil(count / 64))}u;
  if (i >= ${count}u) { return; }
  let pos = vec3u(i / ${ny * nz}u, i / ${nz}u % ${ny}u, i % ${nz}u);
  let strides = vec3u(${ny * nz}u, ${nz}u, 1u);
  ${
    currents
      ? `let activeCell = all(pos < vec3u(${nx - 1}u, ${ny - 1}u, ${nz - 1}u));
  let neighbor = select(vec3u(i), vec3u(i) + strides, activeCell);`
      : `let activeCell = true;
  let neighbor = vec3u(i) - select(vec3u(0u), strides, pos > vec3u(0u));`
  }
  for (var d=0u; d<3u; d++) {
    let a=(d+1u)%3u;
    let b=(d+2u)%3u;
    let curl=other[b*${count}u+i] - other[b*${count}u+neighbor[a]]
           - other[a*${count}u+i] + other[a*${count}u+neighbor[b]];
    let edge=d*${count}u+i;
    ${
      resident
        ? `
    let co=pml[edge];
    let old=field[edge];
    var next=old;
    if (co.w != 0.0) {
      let f0=flux[edge];
      let f1=select(f0,decay[edge]*f0+scale[edge]*curl,activeCell);
      flux[edge]=f1;
      next=co.x*old-co.y*f0+co.z*f1;
    } else if (activeCell) {
      next=decay[edge]*old+scale[edge]*curl;
    }
    field[edge]=next+amplitude[edge]*excitation;`
        : `if (activeCell) {field[edge]=decay[edge]*field[edge]+scale[edge]*curl;}`
    }
  }
}`;
}

let failure;
let device, readback, fields, pipelines, groups, bytes;
const coeffs = [];
const signals = [];
const BATCH = 64; // upper bound; the uniform buffer holds this many steps
// GPU watchdogs (Android, Windows TDR) reset the device when one submission
// runs for seconds. Aim for short submissions, adapting to the device speed.
const TARGET_SUBMIT_MS = 150;
let uniforms, stride;
function residentData(grid, memory, half, nx, ny, nz) {
  const n = nx * ny * nz;
  const pml = new Float32Array(n * 12);
  for (const { origin, dims, coeff } of grid.pml) {
    const [sx, sy, sz] = dims;
    const size = sx * sy * sz;
    const arrays = coeff[half].map((ptr) => new Float32Array(memory, ptr >>> 0, 3 * size));
    for (let d = 0; d < 3; d++)
      for (let x = 0; x < sx; x++)
        for (let y = 0; y < sy; y++) {
          let local = ((d * sx + x) * sy + y) * sz;
          let edge = ((d * nx + x + origin[0]) * ny + y + origin[1]) * nz + origin[2];
          for (let z = 0; z < sz; z++, local++, edge++) {
            for (let k = 0; k < 3; k++) pml[4 * edge + k] = arrays[k][local];
            pml[4 * edge + 3] = 1;
          }
        }
  }
  const amp = new Float32Array(n * 3);
  const src = grid.source[half];
  if (src?.count) {
    const [xs, ys, zs] = [src.x, src.y, src.z].map((ptr) => new Uint32Array(memory, ptr >>> 0, src.count));
    const dirs = new Uint16Array(memory, src.dir >>> 0, src.count);
    const amps = new Float32Array(memory, src.amp >>> 0, src.count);
    for (let j = 0; j < src.count; j++) amp[((dirs[j] * nx + xs[j]) * ny + ys[j]) * nz + zs[j]] += amps[j];
    signals[half] = new Float32Array(memory, src.signal >>> 0, src.length).slice();
  }
  return { pml, amp };
}
async function init({ nx, ny, nz, grid }, memory) {
  const count = nx * ny * nz;
  bytes = count * 12;
  const adapter = await self.navigator.gpu?.requestAdapter();
  if (!adapter) throw Error('No WebGPU adapter available. Select CPU to run this model.');
  const limit = Math.min(adapter.limits.maxStorageBufferBindingSize, adapter.limits.maxBufferSize);
  const largest = grid ? 4 * bytes : bytes;
  if (largest > limit)
    throw Error(
      `WebGPU needs a ${largest}-byte buffer. This device supports ${limit}. Select CPU or reduce the mesh.`,
    );
  device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: largest,
      maxBufferSize: Math.max(largest, 65536),
    },
  });
  // Keep the first failure: the generic errors that follow a lost device
  // ("[Device] is lost") hide why it was lost.
  device.lost.then((info) => {
    failure ||= `WebGPU device lost (${info.reason || 'unknown'}): ${info.message || 'no details from the browser'}. ` +
      'This usually means the GPU ran out of memory, a submission ran too long, or the browser suspended the page. ' +
      'Keep the screen on, reduce the mesh or select CPU.';
  });
  device.onuncapturederror = (e) => {
    failure ||= e.error.message;
  };
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const buffer = (usage, size = bytes) => device.createBuffer({ size, usage });
  fields = [buffer(storage | GPUBufferUsage.COPY_SRC), buffer(storage | GPUBufferUsage.COPY_SRC)];
  readback = Array.from({ length: grid ? 2 : 1 }, () =>
    buffer(GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ),
  );
  stride = device.limits.minUniformBufferOffsetAlignment;
  if (grid) uniforms = buffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 2 * BATCH * stride);
  pipelines = [];
  groups = [];
  for (let half = 0; half < 2; half++) {
    const module = device.createShaderModule({ code: kernel(nx, ny, nz, half, !!grid) });
    const entries = ['storage', 'read-only-storage', 'read-only-storage', 'read-only-storage'];
    if (grid) entries.push('read-only-storage', 'storage', 'read-only-storage', 'uniform');
    const layout = device.createBindGroupLayout({
      entries: entries.map((type, binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type, hasDynamicOffset: type === 'uniform' },
      })),
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: 'main' },
    });
    const pair = [buffer(storage), buffer(storage)];
    coeffs.push(pair);
    pipelines.push(pipeline);
    const buffers = [fields[half], fields[1 - half], ...pair];
    if (grid) {
      const { pml, amp } = residentData(grid, memory, half, nx, ny, nz);
      const pmlBuffer = buffer(storage, pml.byteLength),
        ampBuffer = buffer(storage);
      device.queue.writeBuffer(pmlBuffer, 0, pml);
      device.queue.writeBuffer(ampBuffer, 0, amp);
      buffers.push(pmlBuffer, buffer(storage), ampBuffer, uniforms);
    }
    groups.push(
      device.createBindGroup({
        layout,
        entries: buffers.map((buf, binding) => ({
          binding,
          resource: buf === uniforms ? { buffer: buf, size: 4 } : { buffer: buf },
        })),
      }),
    );
  }
  for (let i = 0; i < 2; i++) {
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
  }
}

const uploaded = [false, false];
let batchSize = 4; // grows toward BATCH while submissions stay short
async function step(args, memory, flag) {
  const { currents: half, volt, curr, selfCoeff, curlCoeff, nx, ny, nz } = args;
  if (!device) await init(args, memory);
  if (failure) throw Error(failure);
  const write = (buffer, ptr) =>
    device.queue.writeBuffer(buffer, 0, new Uint8Array(memory, ptr >>> 0, bytes));
  if (args.grid) {
    if (!uploaded[0]) {
      [args.vv, args.vi, args.ii, args.iv].forEach((ptr, i) => write(coeffs[i >> 1][i % 2], ptr));
      uploaded[0] = true;
    }
    const workgroups = Math.ceil((nx * ny * nz) / 64);
    let start = 0;
    while (start < args.steps) {
      const size = Math.min(batchSize, args.steps - start);
      const samples = new Float32Array((2 * size * stride) / 4);
      for (let j = 0; j < size; j++)
        for (let h = 0; h < 2; h++) {
          const signal = signals[h];
          samples[((2 * j + h) * stride) / 4] = signal?.[args.ts + start + j] ?? signal?.[0] ?? 0;
        }
      device.queue.writeBuffer(uniforms, 0, samples);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      for (let j = 0; j < size; j++)
        for (let h = 0; h < 2; h++) {
          pass.setPipeline(pipelines[h]);
          pass.setBindGroup(0, groups[h], [(2 * j + h) * stride]);
          pass.dispatchWorkgroups(Math.min(65535, workgroups), Math.ceil(workgroups / 65535));
        }
      pass.end();
      const began = performance.now();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      if (failure) throw Error(failure);
      const elapsed = Math.max(1, performance.now() - began);
      batchSize = Math.max(1, Math.min(BATCH, Math.round((size * TARGET_SUBMIT_MS) / elapsed)));
      start += size;
      Atomics.sub(flag, 0, 2);
      Atomics.notify(flag, 0);
    }
    const encoder = device.createCommandEncoder();
    for (let h = 0; h < 2; h++) encoder.copyBufferToBuffer(fields[h], 0, readback[h], 0, bytes);
    device.queue.submit([encoder.finish()]);
    await Promise.all(
      readback.map(async (buf, h) => {
        await buf.mapAsync(GPUMapMode.READ).catch((error) => {
          throw Error(failure || error.message);
        });
        new Uint8Array(memory, (h ? curr : volt) >>> 0, bytes).set(new Uint8Array(buf.getMappedRange()));
        buf.unmap();
      }),
    );
    if (failure) throw Error(failure);
    return;
  }
  if (!uploaded[half]) {
    write(coeffs[half][0], selfCoeff);
    write(coeffs[half][1], curlCoeff);
    uploaded[half] = true;
  }
  write(fields[0], volt);
  write(fields[1], curr);
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipelines[half]);
  pass.setBindGroup(0, groups[half]);
  const workgroups = Math.ceil((nx * ny * nz) / 64);
  pass.dispatchWorkgroups(Math.min(65535, workgroups), Math.ceil(workgroups / 65535));
  pass.end();
  encoder.copyBufferToBuffer(fields[half], 0, readback[0], 0, bytes);
  device.queue.submit([encoder.finish()]);
  await readback[0].mapAsync(GPUMapMode.READ).catch((error) => {
    throw Error(failure || error.message);
  });
  new Uint8Array(memory, (half ? curr : volt) >>> 0, bytes).set(new Uint8Array(readback[0].getMappedRange()));
  readback[0].unmap();
  if (failure) throw Error(failure);
}

// The wasm worker blocks inside openEMS. Return status through shared memory
// so the next extension sees the completed field before it executes.
async function execute(args, memory, reply) {
  const flag = new Int32Array(reply, 0, 1);
  let status = 1;
  try {
    await step(args, memory, flag);
  } catch (error) {
    const message = new Uint8Array(reply, 4);
    message.set(new TextEncoder().encode(String(failure || error.message || error)).subarray(0, message.length - 1));
    status = -1;
  } finally {
    Atomics.store(flag, 0, status);
    Atomics.notify(flag, 0);
  }
}

self.onmessage = ({ data: { port, memory, reply } }) => {
  port.onmessage = (e) => execute(e.data, memory.buffer, reply);
  port.postMessage({ ready: true });
};
