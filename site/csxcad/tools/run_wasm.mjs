#!/usr/bin/env node
// Headless simulation of one resolved case config with the openEMS wasm build.
// No viewer, no browser, no Docker: the same model builder (js/sim/model.js) and
// post-processing (js/sim/run.js) as the editor's Browser runner, driven from node.
//
//   node site/csxcad/tools/run_wasm.mjs <case_config.json> <outdir> [--threads N] [--engine basic|sse|cpu]
//
// Writes the folder layout antennas/simulate_v2.py writes, so scripts/validate_results.py
// (and every other consumer of results/<case>/) reads both engines the same way:
//   result.json, pattern_<f>Hz.json, geometry.xml, runner.log
// Exit status: 0 = the run finished and wrote result.json, 1 = it did not (the reason
// is on stderr and in runner.log). Whether the result is *valid* is validate_results.py's job.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.resolve(here, "../..");

// js/sim/run.js imports the solver post-processing from vendor/openems (assembled by
// prepare.py for the editor; gitignored). Put the one file it needs there if missing.
const vendor = path.join(site, "csxcad/vendor/openems");
mkdirSync(vendor, { recursive: true });
for (const name of ["openems-post.js"]) {
  const from = path.join(site, "openems", name), to = path.join(vendor, name);
  if (!existsSync(to) || readFileSync(to, "utf8") !== readFileSync(from, "utf8")) copyFileSync(from, to);
}
const load = rel => import(pathToFileURL(path.join(site, rel)).href);
const { default: factory } = await load("openems/openems.mjs");
const { OpenEMSCore, ProgressParser, endCriteriaFromXml } = await load("openems/openems-core.js");
const { readNf2ff } = await load("openems/openems-post.js");
const { buildModel } = await load("csxcad/js/sim/model.js");
const { runSimulation } = await load("csxcad/js/sim/run.js");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const [value] = args.splice(i, 2).slice(1);
  return value;
};
const threads = Number(option("--threads", Math.max(1, os.availableParallelism?.() ?? os.cpus().length)));
const engine = option("--engine", "basic");
const [configPath, outDir] = args;
if (!configPath || !outDir || !Number.isInteger(threads) || threads < 1) {
  console.error("usage: run_wasm.mjs <case_config.json> <outdir> [--threads N] [--engine basic|sse|cpu]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const logPath = path.join(outDir, "runner.log");
writeFileSync(logPath, "");
const log = line => { console.log(line); appendFileSync(logPath, line + "\n"); };

let exitCode = 0;
try {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const model = buildModel(config);
  log(`${config.name}: ${model.cells} cells, ${model.freq.length} S11 points, ${model.patterns.length} far-field frequencies; engine=${engine} threads=${threads}`);
  const parser = new ProgressParser();
  parser.endCriteria = endCriteriaFromXml(model.xml);
  let lastProgress = 0, currentLog = () => {};
  const core = await OpenEMSCore.create(factory, {
    pthreadPoolSize: threads + 2,
    print: line => {
      const p = parser.line(line);
      // openEMS prints a progress line every few timesteps; keep a log line every 10 s
      if (p && Date.now() - lastProgress < 10000) { currentLog(line, "stdout"); return; }
      if (p) lastProgress = Date.now();
      log(line);
      currentLog(line, "stdout");
    },
    printErr: line => { log(line); currentLog(line, "stderr"); },
  });
  // the async API of openems.js, over the synchronous core
  const ems = {
    writeFile: async (p, d) => core.writeFile(p, d),
    readFile: async (p, e) => core.readFile(p, e),
    list: async () => core.list(),
    run: async (p, { args: extra = [], engine: kind = engine, onLog }) => {
      currentLog = onLog ?? (() => {});
      const t = Date.now();
      try { return { exitCode: core.run(p, [`--engine=${kind}`, ...extra]), seconds: (Date.now() - t) / 1000 }; }
      finally { currentLog = () => {}; }
    },
    nf2ff: async (p, { onLog } = {}) => {
      currentLog = onLog ?? (() => {});
      try { return { exitCode: core.nf2ff(p) }; } finally { currentLog = () => {}; }
    },
    readNf2ff: async p => readNf2ff(core, p),
  };
  const result = await runSimulation(ems, model, { config, engine, threads, onLog: () => {} });
  result.generator = "run_wasm.mjs (openEMS wasm)";

  // simulate_v2 keeps the far-field grid in pattern_<f>Hz.json next to result.json
  for (const pattern of result.patterns) {
    const { record, ...entry } = pattern;
    if (!entry.file) entry.file = `pattern_${Math.trunc(entry.frequency_hz)}Hz.json`;
    writeFileSync(path.join(outDir, entry.file), JSON.stringify(record));
    Object.assign(pattern, entry);
    delete pattern.record;
  }
  writeFileSync(path.join(outDir, "geometry.xml"), model.xml);
  writeFileSync(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
  log(`Simulation result: ${path.join(outDir, "result.json")} (${result.seconds.toFixed(1)} s, FDTD ${(result.fdtd_seconds ?? 0).toFixed(1)} s)`);
} catch (error) {
  log(`ERROR: ${error?.stack ?? error}`);
  exitCode = 1;
}
process.exit(exitCode);
