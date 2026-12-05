// Web Worker hosting one openEMS wasm instance (module worker, see openems.js).
// Messages in:  {id, op, args}; out: {id, ok, result | error} plus streamed
// {type: 'log', stream, line} and {type: 'progress', progress} during runs.
import createOpenEMSModule from './openems.mjs';
import { OpenEMSCore, ProgressParser, endCriteriaFromXml } from './openems-core.js';
import { readNf2ff } from './openems-post.js';

let core = null;
let parser = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

function onLine(stream) {
  return (line) => {
    post({ type: 'log', stream, line });
    if (stream === 'stdout' && parser) {
      const p = parser.line(line);
      if (p) post({ type: 'progress', progress: p });
    }
  };
}

const ops = {
  async init({ pthreadPoolSize } = {}) {
    if (core) return core.abortHandle();
    const options = { print: onLine('stdout'), printErr: onLine('stderr') };
    if (pthreadPoolSize) options.pthreadPoolSize = pthreadPoolSize;
    // Start nested module workers from the already accessible same-origin script.
    // Chromium can reject a nested HTTPS worker after a LAN certificate exception.
    const response = await fetch(new URL('./openems.mjs', import.meta.url));
    if (!response.ok) throw new Error(`Cannot load openEMS pthread script (HTTP ${response.status})`);
    const scriptUrl = URL.createObjectURL(await response.blob());
    try {
      core = await OpenEMSCore.create(createOpenEMSModule, { ...options, mainScriptUrlOrBlob: scriptUrl });
    } catch (error) {
      URL.revokeObjectURL(scriptUrl);
      throw error;
    }
    // The pool can grow during a run. Worker termination releases its blob URL.
    return core.abortHandle();
  },
  writeFile({ path, data }) { core.writeFile(path, data); },
  readFile({ path, encoding }) { return core.readFile(path, encoding); },
  exists({ path }) { return core.exists(path); },
  remove({ path }) { core.remove(path); },
  list({ path }) { return core.list(path); },
  async run({ xmlPath, args, webgpu }) {
    parser = new ProgressParser();
    try { parser.endCriteria = endCriteriaFromXml(core.readFile(xmlPath, 'utf8')); } catch (e) { /* no estimate */ }
    const t0 = performance.now();
    let gpu, port, failure, steps = 0;
    try {
      if (webgpu) {
        if (!self.navigator.gpu) throw Error("WebGPU is unavailable in this browser. Select CPU to run this model.");
        gpu = new Worker(new URL('./webgpu-worker.js', import.meta.url), {type:'module', name:'openEMS WebGPU'});
        const reply = new SharedArrayBuffer(1024);
        const channel = new MessageChannel();
        port = channel.port1;
        await new Promise((resolve,reject)=>{
          port.onmessage = resolve;
          gpu.onerror = e => reject(Error(e.message || "Cannot start the WebGPU worker"));
          gpu.postMessage({port:channel.port2, memory:core.module.wasmMemory, reply},[channel.port2]);
        });
        const flag = new Int32Array(reply,0,1);
        globalThis.openEMSGrid = {pml:[], source:[]};
        globalThis.openEMSFieldStep = args => {
          if (!steps) onLine("stdout")(args.grid ? "WebGPU resident FDTD, UPML and excitation." : "WebGPU FDTD with WASM extension hooks.");
          Atomics.store(flag,0,0);
          port.postMessage(args);
          // Long intervals can contain many batches. The GPU worker sends a
          // heartbeat per completed batch, and a final status after readback.
          let state;
          while ((state=Atomics.load(flag,0)) <= 0 && state !== -1) {
            if (Atomics.wait(flag,0,state,60000) === 'timed-out') {
              failure = 'WebGPU worker stopped responding';
              return 0;
            }
          }
          if (Atomics.load(flag,0) !== 1) {
            const message = new Uint8Array(reply,4);
            failure = new TextDecoder().decode(message.slice(0,message.indexOf(0)));
            return 0;
          }
          steps++;
          return 1;
        };
      }
      const exitCode = core.run(xmlPath, args || []);
      if (failure) throw Error(failure);
      if (webgpu && !steps && exitCode === 0) throw Error("The loaded openEMS build did not execute WebGPU field updates");
      return { exitCode, seconds: (performance.now() - t0) / 1000 };
    } finally {
      port?.close();
      gpu?.terminate();
      delete globalThis.openEMSFieldStep;
      delete globalThis.openEMSGrid;
      parser = null;
    }
  },
  nf2ff({ xmlPath }) {
    const t0 = performance.now();
    const exitCode = core.nf2ff(xmlPath);
    return { exitCode, seconds: (performance.now() - t0) / 1000 };
  },
  h5List({ path }) { return core.h5List(path); },
  h5Read({ path, dataset }) { return core.h5Read(path, dataset); },
  h5Attr({ path, object, name }) { return core.h5Attr(path, object, name); },
  readNf2ff({ path }) { return readNf2ff(core, path); },
};

// typed arrays in a result are transferred, not copied
function transferables(value, out = []) {
  if (ArrayBuffer.isView(value)) out.push(value.buffer);
  else if (Array.isArray(value)) value.forEach((v) => transferables(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => transferables(v, out));
  return [...new Set(out)].filter((b) => !(typeof SharedArrayBuffer !== 'undefined' && b instanceof SharedArrayBuffer));
}

// One request at a time: a run blocks this worker anyway.
let queue = Promise.resolve();
self.onmessage = (e) => {
  const { id, op, args } = e.data;
  queue = queue.then(async () => {
    try {
      if (!ops[op]) throw new Error(`unknown op ${op}`);
      if (op !== 'init' && !core) throw new Error('openEMS worker not initialised');
      const result = await ops[op](args || {});
      post({ id, ok: true, result }, op === 'init' ? [] : transferables(result));
    } catch (err) {
      post({ id, ok: false, error: String(err && err.stack || err) });
    }
  });
};
