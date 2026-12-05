// Compare the shipped dipole's raw port samples and complex S11 at identical
// timesteps. SwiftShader exercises the WebGPU API on CI machines without GPUs.
import assert from 'node:assert/strict';
import { parseProbe, lumpedPort } from '../../../site/openems/openems-post.js';

export async function verifyWebGPU(page, url, xml) {
  await page.goto(new URL('BUILD-INFO.txt', url).href);
  const results = {};
  for (const engine of ['cpu', 'webgpu']) {
    results[engine] = await page.evaluate(
      async ({ engine, xml }) => {
        const { OpenEMS } = await import('./openems.js');
        const ems = await OpenEMS.create({ threads: 6 });
        try {
          await ems.writeFile('model.xml', xml);
          const lines = [];
          const run = await ems.run('model.xml', {
            engine,
            args: ['--exact-endcriteria', '--numThreads=2'],
            onLog: (l) => lines.push(l),
          });
          if (run.exitCode) throw Error(lines.slice(-12).join('\n'));
          return {
            seconds: run.seconds,
            resident: lines.some((l) => l.includes('WebGPU resident FDTD')),
            voltage: await ems.readFile('port_ut_1', 'utf8'),
            current: await ems.readFile('port_it_1', 'utf8'),
          };
        } finally {
          ems.terminate();
        }
      },
      { engine, xml },
    );
  }
  const { cpu, webgpu } = results;
  assert.ok(webgpu.resident, 'GPU-resident dipole timestepping must execute');
  for (const name of ['voltage', 'current']) {
    const ref = parseProbe(cpu[name]),
      actual = parseProbe(webgpu[name]);
    assert.deepEqual(actual.t, ref.t, name + ' times');
    const peak = Math.max(...ref.v.map(Math.abs));
    const error = Math.max(...actual.v.map((v, i) => Math.abs(v - ref.v[i]))) / peak;
    assert.ok(peak > 0 && error < 1e-4, name + ' relative peak error ' + error);
  }
  const frequencies = Array.from({ length: 45 }, (_, i) => 1.9e9 + i * 25e6);
  const port = (r) => lumpedPort(r.voltage, r.current, frequencies, 73);
  const a = port(cpu),
    b = port(webgpu);
  const error = Math.max(
    ...frequencies.map((_, i) => Math.hypot(a.s11.re[i] - b.s11.re[i], a.s11.im[i] - b.s11.im[i])),
  );
  assert.ok(error < 1e-4, 'complex S11 absolute error ' + error);
  console.log('Dipole WebGPU parity PASS', {
    maxComplexS11Error: error,
    cpuSeconds: cpu.seconds,
    webgpuSeconds: webgpu.seconds,
  });
}
