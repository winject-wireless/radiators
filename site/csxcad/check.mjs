#!/usr/bin/env node
// Node checks for the CSXCAD editor (no browser needed):
//  1. expression grammar parity with scripts/sweep.py (_expression)
//  2. sweep expansion + template resolution parity with sweep.expand_cases
//     for every schema v2 config in antennas/ and examples/
//  3. every resolved component tessellates, and the repo's simulated
//     antennas pass the pre-flight checks (no false positives)
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { decodeVTKArray, unpackPEC, buildPECVolume } from "./js/sim/pec-view.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sweepWarnings, evaluate, parameterSets, resolveCase, fieldToValue, valueToField, renameParameter, sweepValues, parseUnitField, formatUnitField, normalizeWorkspaceUnits, resolveTemplate, parseEndCriteria, sameResolvedInput } from "./js/params.js";
import { tessellate, solverBounds, displayBounds, helixPoints, transformer, CAP_RINGS, WIRE_SIDES, materialOpacity, concentricWireInterior, intersectionMesh, modelIntersections } from "./js/geometry.js";
import { checkCase, wireTransverseResolution } from "./js/checks.js";
import { STARTER, SHAPES } from "./js/schema.js";
import { expandScripts, scriptBody, SCRIPT_TEMPLATE, normalizeSpec } from "./js/scriptcore.js";
import { buildModel } from "./js/sim/model.js";
import { sampleDirection, angularValue, defaultProbe, planeSegments, quadGridCoordinates } from "./js/sim/radiation.js";

// Camera clipping must enclose the visible mesh and preserve target scale.
{
  const {cameraDepthRange,cameraClipPlan}=await import("./js/camera-clip.js");
  const min=[-250,-250,-200],max=[250,250,386];
  const forward=[0,1,0],position=[0,-40,0];
  const input={position,forward,min,max,distance:40,zoom:1,orthographic:false};
  const p=cameraClipPlan(input);
  assert.ok(p.shift>0&&p.near>0&&p.far>p.near);
  assert.ok(Math.abs((40+p.shift)/p.zoom-40)<1e-10);
  const moved=position.map((x,i)=>x-forward[i]*p.shift);
  const [lo,hi]=cameraDepthRange(moved,forward,min,max);
  assert.ok(p.near<lo&&p.far>hi);
  const stable=cameraClipPlan({...input,position:moved,distance:40+p.shift,zoom:p.zoom});
  assert.ok(Math.abs(stable.shift)<1e-9);
  const ortho=cameraClipPlan({...input,zoom:0.02,orthographic:true});
  assert.equal(ortho.zoom,0.02);
  assert.ok(ortho.shift>0);
  const normal=cameraClipPlan({...input,position:[0,-1000,0],distance:1000});
  assert.equal(normal.shift,0);assert.equal(normal.zoom,1);
  const diagonal=[1/Math.sqrt(3),1/Math.sqrt(3),1/Math.sqrt(3)];
  const d=cameraClipPlan({...input,position:[0,0,0],forward:diagonal,distance:10});
  const range=cameraDepthRange(diagonal.map(x=>-x*d.shift),diagonal,min,max);
  assert.ok(d.near<range[0]&&d.far>range[1]);
  console.log("Camera depth and target-scale regression: PASS");
}

// Flat-ended cylinders and coaxial shell interfaces must not introduce
// fictitious axial planes. Compare grading against the native helper.
{
  const {installGeometry}=await import("./js/sim/model.js");
  const {gradeMeshLines,setupMesh}=await import("./js/sim/mesh.js");
  const shell={shape:"cylindrical_shell",start:[50,0,0],stop:[50,0,180],radius:4.19125,thickness:1.1425};
  const g=installGeometry(shell);
  assert.deepEqual(solverBounds(shell),[g.lo,g.hi]);
  for(const [actual,expected] of [[g.lo,[45.2375,-4.7625,0]],[g.hi,[54.7625,4.7625,180]]])
    actual.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<1e-10));
  const cfg={geometry:[shell],mesh:{max_cell_mm:20,max_cells:5000000},domain:{boundary:Array(6).fill("PEC")}};
  const {grid}=setupMesh(cfg,[[g.lo,g.hi]],[],[g.preview],[],[0,-50,-50],[100,50,230]);
  for(const v of [45.2375,46.38,53.62,54.7625])assert.ok(grid.lines[0].some(x=>Math.abs(x-v)<1e-9));
  const old=[0,1,21,41,42],graded=gradeMeshLines(old,1.4);
  const widths=graded.slice(1).map((v,i)=>v-graded[i]);
  assert.ok(old.every(v=>graded.includes(v)));
  assert.ok(Math.min(...widths)>=1-1e-9);
  assert.ok(Math.max(...widths.slice(1).map((v,i)=>Math.max(v/widths[i],widths[i]/v)))<=Math.SQRT2+1e-8);
  assert.equal(gradeMeshLines(old,1.4,4).length,old.length);
  console.log("Cylinder bounds, shell interfaces and bounded mesh grading: PASS");
}

// Coax bounds and mesh features match the native helper for every propagation axis.
{
  const {coaxPortSpec,coaxCharacteristicOhm,portBounds}=await import("./js/geometry.js");
  const {setupMesh}=await import("./js/sim/mesh.js");
  const p={type:"coaxial",start:[3,4,-10],stop:[3,4,0],propagation_direction:"z",inner_radius:.5,outer_inner_radius:1.67,outer_radius:2,feed_shift_mm:1,measurement_shift_mm:6,excite:true};
  assert.deepEqual(portBounds(p),[[1,2,-10],[5,6,0]]);
  assert.ok(Math.abs(coaxCharacteristicOhm(p,2.1)-50)<.2);
  assert.equal(coaxPortSpec(p).measurementPosition,-4);
  assert.equal(coaxPortSpec({...p,start:p.stop,stop:p.start}).measurementPosition,-6);
  assert.throws(()=>coaxPortSpec({...p,stop:[4,4,0]}),/propagation axis/);
  assert.throws(()=>coaxPortSpec({...p,measurement_shift_mm:1}),/follow/);
  const ds=[-20,-20,-20],de=[20,20,20];
  const cfg={geometry:[],mesh:{max_cell_mm:4,growth_ratio:1.4,max_cells:20000000},domain:{boundary:Array(6).fill("PEC")}};
  const {grid}=setupMesh(cfg,[],[portBounds(p)],[],[p],ds,de);
  for(const value of [3-.5,3+.5,3-1.67,3+1.67,1,5])assert.ok(grid.lines[0].some(v=>Math.abs(v-value)<1e-9),"coax radial mesh interface");
  for(const value of [-10,-9,-4,0])assert.ok(grid.lines[2].some(v=>Math.abs(v-value)<1e-9),"coax axial plane");
}

// Native VTP uses separately base64-encoded header and compressed data.
// Test multiple blocks, unit conversion, Int64 connectivity and malformed edges.
{
  const input=Buffer.alloc(40000,71);
  const blocks=[deflateSync(input.subarray(0,32768)),deflateSync(input.subarray(32768))];
  const header=Buffer.alloc(20);
  [2,32768,7232,...blocks.map(b=>b.length)].forEach((x,i)=>header.writeUInt32LE(x,i*4));
  const encoded=header.toString("base64")+Buffer.concat(blocks).toString("base64");
  assert.deepEqual(Buffer.from(await decodeVTKArray(encoded)),input);
  const pts=Buffer.alloc(24);pts.writeFloatLE(0.002,12);
  const conn=Buffer.alloc(16);conn.writeBigInt64LE(1n,8);
  const offs=Buffer.alloc(8);offs.writeBigInt64LE(2n);
  const pec=unpackPEC(pts,conn,offs,2,1);
  assert.deepEqual([...pec.indices],[0,1]);
  assert.ok(Math.abs(pec.positions[3]-2)<1e-5);
  conn.writeBigInt64LE(2n,8);
  assert.throws(()=>unpackPEC(pts,conn,offs,2,1),/invalid edge index/);
}

// Nonuniform neighboring cells, an open cell, sheet and isolated wire.
{
  const positions=[],indices=[];
  const id=(x,y,z)=>x+3*y+6*z;
  for(let z=0;z<2;z++)for(let y=0;y<2;y++)for(let x=0;x<3;x++)
    positions.push([0,1,3][x],2*y,4*z);
  for(let z=0;z<2;z++)for(let y=0;y<2;y++)for(let x=0;x<3;x++){
    const a=id(x,y,z);
    if(x<2)indices.push(a,id(x+1,y,z));
    if(y<1)indices.push(a,id(x,y+1,z));
    if(z<1)indices.push(a,id(x,y,z+1));
  }
  const mesh=edges=>buildPECVolume({positions:Float32Array.from(positions),indices:Uint32Array.from(edges),pointCount:12});
  const full=mesh(indices);
  assert.equal(full.cellCount,2);assert.equal(full.faceCount,10);assert.equal(full.sheetCount,0);
  assert.equal(full.triangles.length,60);
  assert.equal(mesh(indices.slice(2)).cellCount,1);
  const sheet=mesh([0,1,1,4,4,3,3,0]);
  assert.equal(sheet.cellCount,0);assert.equal(sheet.sheetCount,1);assert.equal(sheet.triangles.length,6);
  const wire=mesh([0,1]);assert.equal(wire.cellCount,0);assert.equal(wire.faceCount,0);assert.equal(wire.wireCount,1);
}

// The editor's runner (same as js/script-worker.js, minus the worker).
const editorRun = (source, argsJSON) => new Function("__args", scriptBody(source))(argsJSON);

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const py = (code, input) => JSON.parse(execFileSync("python3", ["-c", code], {
  cwd: repo, input: JSON.stringify(input), maxBuffer: 1 << 28, encoding: "utf8" }));

// Ports/refinements preserve local source data and match Python world transforms.
{
  const {worldPort,worldRefinement}=await import("./js/geometry.js");
  const p={type:"lumped",start:[0,0,0],stop:[1,2,5],direction:"z",transform:{rotate_deg:[0,90,0],translate:[10,20,30]}};
  const c={type:"coaxial",start:[0,0,-10],stop:[0,0,0],propagation_direction:"z",inner_radius:.5,outer_inner_radius:1.67,outer_radius:2,transform:{rotate_deg:[0,-90,0],translate:[10,20,30]}};
  const r={start:[0,0,0],stop:[1,2,5],resolution_mm:.5,transform:{rotate_deg:[0,-90,0],translate:[10,20,30]}};
  const expected=[worldPort(p),worldPort(c),worldRefinement(r)];
  assert.deepEqual(expected[0].start,[10,20,30]);
  assert.deepEqual(expected[0].stop,[15,22,29]);
  assert.equal(expected[0].direction,"x");
  assert.equal(expected[1].propagation_direction,"x");
  assert.deepEqual(expected[2].start,[5,20,30]);
  assert.deepEqual(expected[2].stop,[10,22,31]);
  assert.ok(p.transform);
  assert.deepEqual(worldPort(expected[0]),expected[0]);
  assert.throws(()=>worldPort({...p,transform:{rotate_deg:[0,45,0]}}),/90/);
  assert.throws(()=>worldRefinement({...r,transform:{rotate_deg:[0,0,15]}}),/90/);
  const actual=py(`
import json,sys
sys.path.insert(0,"antennas")
from v2_geometry import world_port,world_refinement
p,c,r=json.load(sys.stdin)
print(json.dumps([world_port(p),world_port(c),world_refinement(r)]))
`,[p,c,r]);
  assert.deepEqual(actual,expected);
}

// 1. expressions --------------------------------------------------------
const params = { a: 3, b: 0.5, n: 4, s: "pec", t: true };
const exprs = ["1+2*3", "-2**2", "2**-1", "(1+2)*3", "a*b", "7 % 3", "-7 % 3", "7 % -3", "7.5 % 2",
  "max(a, b, 1)", "min(a,b)", "abs(-a)", "sqrt(16)", "floor(2.7)", "ceil(-2.2)", "sin(pi/2)", "cos(0)+tan(0)",
  "e", "2**12", "2**13", "1e3/4", ".5+5.", "1/0", "a % 0", "sqrt(-1)", "unknown+1", "s+1", "t+1",
  "max(1)", "min()", "abs(1,2)", "a.b", "__import__('os')", "a if b else n", "1e400", "10**12*10**4",
  "+a--b", "n*(n+1)/2", "2**0.5", "(-8)**(1/3)", "a b", "", "1,2", "pow(2,3)", "1e16*1e16"];
const pyResults = py(`
import json, sys
sys.path.insert(0, "scripts")
from sweep import _expression
items, params = json.load(sys.stdin)
out = []
for e in items:
    try: out.append({"ok": float(_expression(e, params))})
    except Exception as x: out.append({"err": str(x)})
print(json.dumps(out))`, [exprs, params]);
exprs.forEach((e, i) => {
  let js;
  try { js = { ok: evaluate(e, params) }; } catch (x) { js = { err: x.message }; }
  const p = pyResults[i];
  assert.equal("ok" in js, "ok" in p, `expression ${JSON.stringify(e)}: JS ${JSON.stringify(js)} vs Python ${JSON.stringify(p)}`);
  if ("ok" in p) assert.ok(Math.abs(js.ok - p.ok) <= 1e-12 * Math.max(1, Math.abs(p.ok)), `expression ${e}: ${js.ok} != ${p.ok}`);
});

// Field text round trip
assert.deepEqual(fieldToValue("12.5"), 12.5);
assert.deepEqual(fieldToValue("gap"), { $param: "gap" });
assert.deepEqual(fieldToValue("gap * 2"), { $expr: "gap * 2" });
assert.deepEqual(fieldToValue("pi"), { $expr: "pi" });
assert.throws(() => fieldToValue("2 +"));
assert.equal(valueToField({ $expr: "a*2" }), "a*2");
// Units compile to ordinary schema numbers / expressions, not new syntax.
for(const v of ["1 GHz","1000 MHz","1e9 Hz","1","1GHz"])assert.equal(parseUnitField(v,"Hz","GHz"),1e9,v);
assert.equal(parseUnitField("1 in","mm","mm"),25.4);
assert.equal(parseUnitField("35 µm","m","mm"),35e-6);
assert.equal(parseUnitField("2 kΩ","Ω","Ω"),2000);
assert.ok(Math.abs(parseUnitField("pi rad","°","°").$expr?resolveTemplate(parseUnitField("pi rad","°","°"),{})-180:1)<1e-10);
const unitExpr=parseUnitField("{f_ghz * 1000} MHz","Hz","GHz");
assert.equal(resolveTemplate(unitExpr,{f_ghz:2.45}),2.45e9);
assert.equal(formatUnitField(unitExpr,"Hz","GHz"),"{f_ghz * 1000} MHz");
assert.deepEqual(parseUnitField(formatUnitField({$expr:"f_ghz * 1e9"},"Hz","GHz"),"Hz","GHz"),{$expr:"f_ghz * 1e9"});
assert.equal(formatUnitField(2.45e9,"Hz","MHz"),"2450");
assert.equal(normalizeWorkspaceUnits({frequency:"invalid"}).frequency,"GHz");
assert.throws(()=>parseUnitField("1 mm","Hz","GHz"));
assert.throws(()=>parseUnitField("1 bananas","Hz","GHz"));
for(const s of ["0.0001","1e-4","-40 dB","-40dB","−40 DB"])assert.equal(parseEndCriteria(s),1e-4,s);
assert.equal(parseEndCriteria("-60 dB"),1e-6);
assert.equal(parseEndCriteria("0 dB"),1);
assert.equal(parseEndCriteria(""),undefined);
assert.deepEqual(parseEndCriteria("threshold"),{$param:"threshold"});
assert.deepEqual(parseEndCriteria("threshold/10"),{$expr:"threshold/10"});
for(const s of ["-40","0","2","5 dB","-40 dBm","1 mW","1e400","-4000 dB"])assert.throws(()=>parseEndCriteria(s),s);
assert.deepEqual(resolveCase({workspace_units:{frequency:"MHz"},frequency:1e9},{}),{frequency:1e9});
{
  const physical={geometry:[{shape:"cylinder",radius:2},{script:"helix",args:{}}]};
  const colored=structuredClone(physical);
  colored.geometry[0].editor_color="#ff0088";
  colored.geometry[1].editor_color="#12ab34";
  assert.deepEqual(resolveCase(colored,{}),resolveCase(physical,{}));
  assert.equal(colored.geometry[0].editor_color,"#ff0088");
}
const renamed = renameParameter({ parameters: { gap: 1 }, geometry: [{ r: { $expr: "gap*2 + gapx + 1e3" }, s: { $param: "gap" } }], sweep: { parameters: { gap: { values: [1] } } } }, "gap", "g");
assert.deepEqual(renamed, { parameters: { g: 1 }, geometry: [{ r: { $expr: "g*2 + gapx + 1e3" }, s: { $param: "g" } }], sweep: { parameters: { g: { values: [1] } } } });

// Range parity incl. awkward decimals
const ranges = [{ start: 0.1, stop: 0.7, step: 0.2 }, { start: 3, stop: 5, step: 1 }, { start: 1, stop: 2, step: 0.3 },
  { start: 5, stop: 1, step: -1.5 }, { start: 1e-3, stop: 4e-3, step: 1e-3 }, { start: 0, stop: 1, step: 0 }];
const pyRanges = py(`
import json, sys
sys.path.insert(0, "scripts")
from sweep import _values
out = []
for r in json.load(sys.stdin):
    try: out.append({"ok": _values({"range": r}, "x")})
    except Exception as x: out.append({"err": str(x)})
print(json.dumps(out))`, ranges);
ranges.forEach((r, i) => {
  let js;
  try { js = { ok: sweepValues({ range: r }, "x") }; } catch (x) { js = { err: x.message }; }
  assert.deepEqual("ok" in js ? js : "err", "ok" in pyRanges[i] ? pyRanges[i] : "err", `range ${JSON.stringify(r)}`);
});

// Paired sweeps may repeat an axis value but not an entire row.
{
  const cfg = {sweep: {mode: "zip", parameters: {
    H: {values: [44, 44, 46]}, W: {values: [34, 36, 36]}
  }}};
  assert.deepEqual(parameterSets(cfg).map(c => [c.id, c.parameters]), [
    ["case-0001", {H:44, W:34}], ["case-0002", {H:44, W:36}], ["case-0003", {H:46, W:36}]
  ]);
  cfg.sweep.mode = "product";
  assert.throws(() => parameterSets(cfg), /duplicate value/);
  cfg.sweep.mode = "zip";
  cfg.sweep.parameters.W.values = [34, 34, 36];
  assert.throws(() => parameterSets(cfg), /duplicate parameter combination at rows 1 and 2/);
  cfg.sweep.parameters.W.values = [34, 36];
  assert.throws(() => parameterSets(cfg), /equal-length/);
}

// 2 + 3. configs ----------------------------------------------------------
const close = (a, b, where) => {
  if (typeof a === "number" && typeof b === "number") {
    assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)), `${where}: ${a} != ${b}`);
  } else if (Array.isArray(a)) {
    assert.ok(Array.isArray(b) && a.length === b.length, `${where}: array mismatch`);
    a.forEach((v, i) => close(v, b[i], `${where}[${i}]`));
  } else if (a && typeof a === "object") {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `${where}: keys`);
    for (const k of Object.keys(a)) close(a[k], b[k], `${where}.${k}`);
  } else assert.equal(a, b, where);
};
const files = ["antennas", "examples", "tests/fixtures"].flatMap(dir => fs.readdirSync(path.join(repo, dir))
  .filter(f => f.endsWith(".json")).map(f => path.join(dir, f)));
let compared = 0, parts = 0;
for (const rel of files) {
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, rel), "utf8"));
  if (cfg.schema_version !== 2) continue;
  const pyCases = py(`
import json, sys
sys.path.insert(0, "scripts")
from sweep import expand_cases
cfg, src = json.load(sys.stdin)
cases = expand_cases(cfg, src)
for c in cases: c["config"].pop("simulation", None)
print(json.dumps([{"id": c["case_id"], "name": c["case_name"], "parameters": c["parameters"], "config": c["config"]} for c in cases]))`, [cfg, rel]);
  const jsCases = parameterSets(cfg);
  assert.deepEqual(jsCases.map(c => c.id), pyCases.map(c => c.id), `${rel}: case ids`);
  jsCases.forEach((c, i) => {
    assert.equal(c.name, pyCases[i].name, `${rel} ${c.id}: case name`);
    close(c.parameters, pyCases[i].parameters, `${rel} ${c.id} parameters`);
    if (cfg.generator) return; // Python generators run only in the simulator
    let resolved = resolveCase(cfg, c.parameters);
    if (cfg.scripts || resolved.geometry?.some(g => g.script)) resolved = expandScripts(resolved, editorRun);
    close(resolved, pyCases[i].config, `${rel} ${c.id}`);
    for (const g of resolved.geometry) {
      const t = tessellate(g);
      assert.ok(t.indices.length > 0 && t.positions.every(Number.isFinite), `${rel}: ${g.name} tessellation`);
      solverBounds(g);
      parts++;
    }
    if (rel.startsWith("antennas/")) {
      const errors = checkCase(resolved).filter(x => x.level === "error");
      assert.deepEqual(errors, [], `${rel} ${c.id}: simulated antenna must pass pre-flight checks`);
    }
    compared++;
  });
}

// Script template is valid and expands
const tplSpec = normalizeSpec(JSON.parse(editorRun(SCRIPT_TEMPLATE, null)).args);
assert.deepEqual(Object.keys(tplSpec), ["start", "height", "radius", "count", "spacing", "material"]);
const tpl = expandScripts({ materials: [{ name: "m", type: "pec" }], scripts: { t: { source: SCRIPT_TEMPLATE } },
  geometry: [{ name: "arr", script: "t", args: { count: 3 } }] }, editorRun);
assert.deepEqual(tpl.geometry.map(g => g.name), ["arr/rod1", "arr/rod2", "arr/rod3"]);
for (const g of tpl.geometry) assert.ok(tessellate(g).indices.length > 0);
assert.throws(() => expandScripts({ materials: [], scripts: { t: { source: SCRIPT_TEMPLATE } },
  geometry: [{ name: "arr", script: "t", args: { count: 0 } }] }, editorRun), /count must be ≥ 1/);

// Script placement composes parent and emitted primitive transforms, including
// gimbal lock. Both browser and native expansion use normalizeObjects.
{
  const source = 'const args = {}; function generate() { return [{shape:"cylinder",material:"m",start:[1,2,3],stop:[1,2,5],radius:1,transform:{rotate_deg:[12,15,60],translate:[1,2,3]}}]; }';
  const instance = {name:"group",script:"test",transform:{rotate_deg:[17,35,-22],translate:[2,4,6]}};
  const config = {materials:[{name:"m",type:"pec"}],scripts:{test:{source}},geometry:[instance]};
  const expanded = expandScripts(config,editorRun).geometry[0];
  const local = {transform:{rotate_deg:[12,15,60],translate:[1,2,3]}};
  for (const p of [[1,2,3],[0,0,0],[-4,7,8]]) {
    const expected = transformer(instance)(transformer(local)(p));
    const actual = transformer(expanded)(p);
    actual.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<1e-9));
  }
  const plain = expandScripts({...config,geometry:[{...instance,transform:undefined}]},editorRun).geometry[0];
  assert.deepEqual(plain.transform,local.transform);
}

// Presentation keys are validated and kept
{
  const spec = normalizeSpec({ n: { type: "int", default: 2, step: 1, more: true, hint: "how many" } });
  assert.deepEqual([spec.n.step, spec.n.more, spec.n.hint], [1, true, "how many"]);
  assert.throws(() => normalizeSpec({ n: { type: "length", default: 1, step: 0 } }), /step must be a positive number/);
  assert.throws(() => normalizeSpec({ m: { type: "material", step: 1 } }), /step must be a positive number/);
  assert.throws(() => normalizeSpec({ n: { type: "int", default: 1, more: "yes" } }), /more must be true or false/);
}


// Fractional turn and phase input: canonical turns and canonical degrees.
assert.equal(parseUnitField("90 deg","T","T"),0.25);
assert.equal(parseUnitField("0.25T","°","°"),90);
assert.ok(Math.abs(parseUnitField("1 deg","T","T")-1/360)<1e-14);
assert.equal(parseUnitField("90","T","°"),0.25);
assert.equal(parseUnitField("-0.125 T","°","°"),-45);
assert.equal(formatUnitField(0.25,"T","°"),"90");
assert.equal(formatUnitField(90,"°","T"),"0.25");
assert.ok(Math.abs(resolveTemplate(parseUnitField("{a} deg","T","T"),{a:90})-.25)<1e-12);
{
  const x=expandScripts({materials:[{name:"m",type:"pec"}],geometry:[{name:"match",script:"helix",args:{origin:[0,0,0],diameter:40,height:2,turns:0.25,phase:90,wire_diameter:2,material:"m"}}]},editorRun);
  const pts=x.geometry[0].points;
  assert.equal(pts.length,7);
  assert.ok(Math.abs(pts[0][0])<1e-9&&Math.abs(pts[0][1]-20)<1e-9);
  assert.ok(Math.abs(pts.at(-1)[0]+20)<1e-9&&Math.abs(pts.at(-1)[1])<1e-9&&Math.abs(pts.at(-1)[2]-2)<1e-9);
}

// Built-in helix script == the legacy helix shape's wire points
{
  const hg = { origin: [1, 2, 3], axis: [0.3, -0.2, 1], diameter: 18, height: 30, turns: 5.25, wire_diameter: 1, phase_deg: 45, segments_per_turn: 20 };
  const x = expandScripts({ materials: [{ name: "m", type: "pec" }], geometry: [{ name: "h", script: "helix",
    args: (({ phase_deg, ...rest }) => ({ ...rest, phase: phase_deg }))(hg) }] }, editorRun);
  const want = helixPoints({ shape: "helix", ...hg });
  assert.equal(x.geometry[0].shape, "wire");
  assert.equal(x.geometry[0].points.length, want.length);
  x.geometry[0].points.forEach((p, i) => p.forEach((v, k) => assert.ok(Math.abs(v - want[i][k]) < 1e-9, "helix point")));
}

// Built-in hemisphere == the legacy hemisphere mesh, as a polyhedron
{
  const { hemisphereMesh } = await import("./js/geometry.js");
  for (const w of [0, 2]) {
    const x = expandScripts({ materials: [{ name: "m", type: "pec" }], geometry: [{ name: "d", script: "hemisphere",
      args: { center: [0, 0, 5], radius: 12, thickness: w } }] }, editorRun).geometry[0];
    const ref = hemisphereMesh(12, w || null);
    assert.equal(x.shape, "polyhedron");
    assert.deepEqual(x.faces, ref.faces);
    const edges=new Map();
    let volume=0;
    for(const [a,b,c] of x.faces){
      const [u,v,t]=[a,b,c].map(i=>x.vertices[i]);
      volume+=(u[0]*(v[1]*t[2]-v[2]*t[1])+u[1]*(v[2]*t[0]-v[0]*t[2])+u[2]*(v[0]*t[1]-v[1]*t[0]))/6;
      for(const [i,j] of [[a,b],[b,c],[c,a]]){
        const k=Math.min(i,j)+","+Math.max(i,j),e=edges.get(k)||[0,0];
        e[0]++;e[1]+=i<j?1:-1;edges.set(k,e);
      }
    }
    assert.ok([...edges.values()].every(([count,orientation])=>count===2&&orientation===0),"Hemisphere mesh winding/closure");
    const expected=2*Math.PI/3*(12**3-(w?(12-w)**3:0));
    assert.ok(volume>0&&Math.abs(volume-expected)/expected<.03,"Hemisphere mesh volume");
    x.vertices.forEach((p, i) => p.forEach((v, k) => assert.ok(Math.abs(v - (ref.verts[i][k] + [0, 0, 5][k])) < 1e-9)));
    assert.ok(tessellate(x).indices.length / 3 === ref.faces.length);
  }
}

// Display primitive winding: closed surfaces must have opposite directed
// edges across each shared boundary and positive signed volume. Test tilted,
// reversed and transformed cylinders, annular walls/caps, and wire tubes.
{
  const sub=(a,b)=>a.map((v,i)=>v-b[i]);
  const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  function closedOutward(g,expectedVolume) {
    const {positions,indices}=tessellate(g);
    const v=i=>Array.from(positions.slice(3*i,3*i+3));
    const edges=new Map();
    let volume=0;
    for(let i=0;i<indices.length;i+=3){
      const ids=Array.from(indices.slice(i,i+3)),[a,b,c]=ids.map(v);
      assert.ok(Math.hypot(...cross(sub(b,a),sub(c,a)))>1e-8,g.shape+" degenerate triangle");
      volume+=dot(a,cross(b,c))/6;
      for(let j=0;j<3;j++){
        const a=ids[j],b=ids[(j+1)%3],key=[Math.min(a,b),Math.max(a,b)].join(",");
        const e=edges.get(key)||[0,0];e[0]++;e[1]+=a<b?1:-1;edges.set(key,e);
      }
    }
    assert.ok([...edges.values()].every(([count,orientation])=>count===2&&orientation===0),g.shape+" inconsistent winding");
    assert.ok(volume>0,g.shape+" inward winding");
    assert.ok(Math.abs(volume-expectedVolume)/expectedVolume<1e-5,g.shape+" wrong signed volume "+volume);
  }
  // Exact volume of one tessellated hemispherical cap: `rings` polygonal
  // frustums (planar lateral faces, so the frustum formula is exact) plus the
  // cone to the pole.
  const domeVolume=(r,sides,rings)=>{
    const A1=sides/2*Math.sin(2*Math.PI/sides);
    const a=k=>r*Math.cos(Math.PI/2*k/rings), s=k=>r*Math.sin(Math.PI/2*k/rings);
    let V=0;
    for(let k=0;k<rings-1;k++) V+=(s(k+1)-s(k))*(a(k)**2+a(k+1)**2+a(k)*a(k+1));
    return A1/3*(V+(r-s(rings-1))*a(rings-1)**2);
  };
  const n=32,area=r=>n/2*r*r*Math.sin(2*Math.PI/n);
  for(const [start,stop] of [[[0,0,0],[0,0,30]],[[0,0,30],[0,0,0]],[[1,2,3],[9,-5,20]]]){
    const length=Math.hypot(...sub(stop,start));
    const transform={rotate_deg:[17,35,-22],translate:[10,-3,7]};
    closedOutward({shape:"cylinder",start,stop,radius:4,transform},area(4)*length);
    closedOutward({shape:"cylindrical_shell",start,stop,radius:4,thickness:2,transform},(area(5)-area(3))*length);
    const wireArea=WIRE_SIDES/2*Math.sin(2*Math.PI/WIRE_SIDES);
    // A wire is a CAPSULE, not a flat-ended tube: CSPrimWire fills every point
    // within the radius of the centreline, so the display mesh carries a
    // hemispherical cap at each end. The cap is tessellated as `rings`
    // polygonal frustums plus a cone, so its volume is exact, not spherical.
    closedOutward({shape:"wire",points:[start,stop],wire_diameter:2,transform},
                  wireArea*length+2*domeVolume(1,WIRE_SIDES,CAP_RINGS));
  }
}

// Render-only hard rims: each vertex belongs either to a flat cap or to
// the curved wall, never both. Coordinates and triangles must be identical
// to the welded mesh, including tilted and reversed cylindrical shells.
{
  const sub=(a,b)=>a.map((v,i)=>v-b[i]);
  const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  for(const shape of ["cylinder","cylindrical_shell"]){
    for(const [start,stop] of [[[0,0,0],[0,0,30]],[[0,0,30],[0,0,0]],[[1,2,3],[9,-5,20]]]){
      const g={shape,start,stop,radius:4,thickness:2,transform:{rotate_deg:[17,35,-22],translate:[10,-3,7]}};
      const original=tessellate(g), split=tessellate(g,{hardCaps:true});
      assert.equal(split.indices.length,original.indices.length);
      assert.ok(split.positions.length>original.positions.length);
      const vertex=(m,i)=>Array.from(m.positions.slice(3*i,3*i+3));
      const T=transformer(g), delta=sub(T(stop),T(start)), axis=delta.map(x=>x/Math.hypot(...delta));
      const roles=new Map();
      for(let i=0;i<split.indices.length;i+=3){
        const ids=Array.from(split.indices.slice(i,i+3));
        const [a,b,c]=ids.map(id=>vertex(split,id));
        for(let j=0;j<3;j++)assert.deepEqual(vertex(split,ids[j]),vertex(original,original.indices[i+j]));
        const n=cross(sub(b,a),sub(c,a)), axial=Math.abs(dot(n,axis))/Math.hypot(...n);
        assert.ok(axial<1e-5||axial>1-1e-5,"unexpected face normal");
        const role=axial>.5?"cap":"wall";
        for(const id of ids){
          if(roles.has(id))assert.equal(roles.get(id),role,"cap and wall must not share a render vertex");
          roles.set(id,role);
        }
      }
    }
  }
}

// Intersecting CAD objects must show both true circular rod/boom seams,
// with no outlines between disjoint or entirely contained objects.
{
  const mesh=g=>intersectionMesh(tessellate(g));
  const boom={index:0,mesh:mesh({shape:"box",start:[-10,-8,-8],stop:[410,8,8]})};
  const rods=Array.from({length:16},(_,i)=>({index:i+1,mesh:mesh({shape:"cylinder",start:[24*i,0,-25.8],stop:[24*i,0,25.8],radius:4})}));
  const seams=modelIntersections([boom,...rods]);
  assert.equal(seams.length,16);
  for(const seam of seams){
    const center=24*(Math.max(seam.a,seam.b)-1);
    assert.equal(Math.min(seam.a,seam.b),0);
    let length=0;
    for(let i=0;i<seam.positions.length;i+=6){
      const [x,y,z,X,Y,Z]=seam.positions.slice(i,i+6);
      assert.ok(Math.abs(Math.abs(z)-8)<1e-5&&Math.abs(z-Z)<1e-5);
      assert.ok([Math.hypot(x-center,y),Math.hypot(X-center,Y)].every(r=>r>=4*Math.cos(Math.PI/32)-1e-5&&r<=4+1e-5));
      length+=Math.hypot(x-X,y-Y,z-Z);
    }
    assert.ok(Math.abs(length-2*32*8*Math.sin(Math.PI/32))<1e-4,"two complete 32-sided circular seams");
  }
  const inside={index:17,mesh:mesh({shape:"box",start:[-5,-2,-2],stop:[-3,2,2]})};
  const outside={index:18,mesh:mesh({shape:"box",start:[-20,-2,-2],stop:[-15,2,2]})};
  assert.equal(modelIntersections([boom,inside,outside]).length,0);
  const T={rotate_deg:[17,35,-22],translate:[10,-3,7]};
  const tilted=modelIntersections([
    {index:0,mesh:mesh({shape:"box",start:[-10,-8,-8],stop:[10,8,8],transform:T})},
    {index:1,mesh:mesh({shape:"cylinder",start:[0,0,-25.8],stop:[0,0,25.8],radius:4,transform:T})}
  ]);
  assert.equal(tilted.length,1);
  const points=tilted[0].positions;
  let length=0;
  for(let i=0;i<points.length;i+=6)length+=Math.hypot(points[i]-points[i+3],points[i+1]-points[i+4],points[i+2]-points[i+5]);
  assert.ok(Math.abs(length-2*32*8*Math.sin(Math.PI/32))<1e-3,"transformed seam circumference");
}

// A wire's drawn metal must reach one radius past its end centreline points,
// the way the solver models it. Drawing a flat cap there understates the
// conductor by a radius at each end, which is how a lumped port comes to be
// drawn across metal the picture showed as air (docs/feed-modelling-and-convergence.md).
{
  const r=2, pts=[[12,0,4],[12,0,20]];
  const [lo,hi]=displayBounds({shape:"wire",points:pts,wire_diameter:2*r});
  assert.ok(Math.abs(lo[2]-(4-r))<1e-9,`wire must start a radius below its first point, got ${lo[2]}`);
  assert.ok(Math.abs(hi[2]-(20+r))<1e-9,`wire must end a radius past its last point, got ${hi[2]}`);
  assert.ok(Math.abs(lo[0]-(12-r))<1e-9&&Math.abs(hi[0]-(12+r))<1e-9,"wire transverse extent");
  // Two wires facing each other across a gap: the air the renderer shows must
  // be the air the solver sees, so a port drawn to fill it is correct.
  const gapOf=(z,radius)=>{
    const up=displayBounds({shape:"wire",points:[[0,0,z],[0,0,z+16]],wire_diameter:2*radius});
    const dn=displayBounds({shape:"wire",points:[[0,0,-z],[0,0,-z-16]],wire_diameter:2*radius});
    return up[0][2]-dn[1][2];
  };
  // The racetrack loop: centrelines 8 mm apart, 2 mm radius -> a 4 mm air gap.
  assert.ok(Math.abs(gapOf(4,2)-4)<1e-9,`loop feed gap must be 4 mm, got ${gapOf(4,2)}`);
  assert.ok(Math.abs(gapOf(4,0.5)-7)<1e-9,`thin-wire gap must be 7 mm, got ${gapOf(4,0.5)}`);
}

// Built-in tapered cylinder: closed, outward-oriented mesh with the right volume
{
  const vol = o => o.faces.reduce((V, [i, j, k]) => { const [A, B, C] = [o.vertices[i], o.vertices[j], o.vertices[k]];
    return V + (A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6; }, 0);
  const closed = o => { const m = new Map(); for (const f of o.faces) for (let k = 0; k < 3; k++) m.set(f[k] + "," + f[(k + 1) % 3], (m.get(f[k] + "," + f[(k + 1) % 3]) || 0) + 1);
    return [...m].every(([e, n]) => { const [x, y] = e.split(","); return n === 1 && m.get(y + "," + x) === 1; }); };
  for (const [r1, r2, t] of [[10, 5, 0], [10, 0, 0], [0, 6, 0], [10, 5, 2]]) {
    const o = expandScripts({ materials: [{ name: "m", type: "pec" }], geometry: [{ name: "tc", script: "tapered_cylinder",
      args: { start: [0, 0, 0], stop: [3, 4, 12], radius_start: r1, radius_stop: r2, thickness: t, segments: 128 } }] }, editorRun).geometry[0];
    const cone = (a, b) => Math.PI * 13 / 3 * (a * a + a * b + b * b);
    const exact = t ? cone(r1, r2) - cone(r1 - t, r2 - t) : cone(r1, r2);
    assert.equal(o.shape, "polyhedron");
    assert.ok(closed(o), `tapered ${r1}/${r2}/${t}: mesh must be closed and consistently oriented`);
    assert.ok(Math.abs(vol(o) - exact) / exact < 1e-3, `tapered ${r1}/${r2}/${t}: volume ${vol(o)} vs ${exact}`);
  }
  assert.throws(() => expandScripts({ materials: [{ name: "m", type: "pec" }], geometry: [{ name: "x", script: "tapered_cylinder",
    args: { radius_start: 5, radius_stop: 0, thickness: 1 } }] }, editorRun), /thickness must be below both radii/);
}

// The historical native dipole XML fixture predates priority refinement.
// Verify the unchanged transverse mesh and port definitions, and check the
// regenerated refined axis against its physical constraints and emitted XML.
{
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, "wasm/openems/test/dipole_v2.json"), "utf8"));
  const gold = fs.readFileSync(path.join(repo, "site/openems/examples/dipole.xml"), "utf8");
  const m = buildModel(cfg);
  const lines = xml => ["X", "Y", "Z"].map(a => new RegExp(`<${a}Lines Qty="\\d+">([^<]+)<`).exec(xml)[1].split(",").map(Number));
  const [gl, ml] = [lines(gold), lines(m.xml)];
  // Grading can add planes; the physical transverse interfaces remain.
  for(let i=0;i<2;i++)for(const v of [-90,-1,0,1,90])
    assert.ok(ml[i].some(x=>Math.abs(x-v)<1e-9));
  for(let i=0;i<3;i++){
    assert.equal(ml[i].length,m.meshLines[i].length);
    ml[i].forEach((v,k)=>assert.ok(Math.abs(v-m.meshLines[i][k])<1e-9));
    assert.ok(m.meshStatistics[i].min_mm>=0.99);
    assert.ok(m.meshStatistics[i].max_mm<=cfg.mesh.max_cell_mm+1e-9);
  }
  // The local auto-refinement covers both arms and feed: 1 mm maximum.
  const z=ml[2];
  assert.ok(z.slice(1).every((v,i)=>!(z[i]>=-28&&v<=28)||v-z[i]<=1+1e-9));
  for (const tag of ['Name="port_resist_1" Direction="2"', 'Name="port_excite_1"', 'Name="port_ut_1"', 'Name="port_it_1"', 'Name="nf2ff_E"', 'Name="nf2ff_H"']) {
    assert.ok(m.xml.includes(tag), `dipole model has ${tag}`);
  }
  const box = /Name="nf2ff_E"[\s\S]*?<P1 X="([^"]+)" Y="([^"]+)" Z="([^"]+)"/.exec(gold).slice(1).map(Number);
  for(let i=0;i<2;i++)assert.ok(m.nf2ff.start[i]<-1&&m.nf2ff.stop[i]>1);
  assert.ok(m.nf2ff.start[2]<-28&&m.nf2ff.stop[2]>28);
  assert.equal(m.cells, ml.reduce((n,l)=>n*(l.length-1),1));
  assert.throws(() => buildModel({ ...cfg, ports: [{ ...cfg.ports[0], type: "msl" }] }), /not supported in the browser/);
}

const MONOPOLE_FIXTURE = {
  schema_version: 2,
  name: "Parametric monopole",
  description: "Quarter-wave monopole over a disk. Parametric starter; review feed, domain and mesh before simulation.",
  units: "mm",
  parameters: { f_ghz: 2.45, ground_r: 35, wire_r: 1, gap: 3 },
  domain: { start: [-120, -120, -100], stop: [120, 120, 120], boundary: Array(6).fill("PML_8") },
  mesh: { max_cell_mm: 3, growth_ratio: 1.4, max_cells: 5000000 },
  solver: { max_timesteps: 20000, end_criteria: 0.0001, resources: { cpus: 2, memory_gib: 5 } },
  excitation: { center_hz: 2450000000, bandwidth_hz: 350000000 },
  materials: [{ name: "pec-metal", type: "pec" }],
  geometry: [
    { name: "ground-disk", material: "pec-metal", shape: "cylinder",
      start: [0, 0, -0.5], stop: [0, 0, 0], radius: { $param: "ground_r" } },
    { name: "radiator", material: "pec-metal", shape: "cylinder",
      start: [0, 0, { $param: "gap" }],
      stop: [0, 0, { $expr: "gap + 0.95 * 299.792458 / f_ghz / 4" }],
      radius: { $param: "wire_r" } },
  ],
  ports: [{ id: 1, name: "feed", type: "lumped", start: [0, 0, 0], stop: [0, 0, { $param: "gap" }],
    direction: "z", impedance_ohm: 50, excite: true }],
  outputs: {
    s11: [{ start: 2300000000, step: 10000000, end: 2600000000 }],
    radiation_frequencies_hz: [2450000000],
    radiation_grid: { theta_step_deg: 5, phi_step_deg: 5 },
    include_realized_gain: true,
  },
};

// Compact two-arm model: the coarse X mesh used to place the PML_8 dump
// faces past each other. All six faces must enclose the translated strips.
{
  const cfg = {
    ...MONOPOLE_FIXTURE,
    domain: { ...MONOPOLE_FIXTURE.domain, start: [-43, -39, -72], stop: [43, 39, 72] },
    mesh: { max_cell_mm: 6, growth_ratio: 1.4 },
    geometry: [1, -1].map(sign => ({
      shape: "box", material: "pec-metal",
      start: [-5, -0.25, Math.min(0, sign * 31)], stop: [5, 0.25, Math.max(0, sign * 31)],
      transform: { translate: [0, 0, sign * 2.5] },
    })),
    ports: [{ ...MONOPOLE_FIXTURE.ports[0], start: [0, 0, -2.6], stop: [0, 0, 2.6] }],
  };
  const model = buildModel(cfg);
  [5, 0.25, 33.5].forEach((extent, i) => {
    assert.ok(model.nf2ff.start[i] < -extent && model.nf2ff.stop[i] > extent);
  });
  const reducedBudget=model.cells-1;
  try{
    assert.ok(buildModel({...cfg,mesh:{...cfg.mesh,max_cells:reducedBudget}}).cells<=reducedBudget);
  }catch(e){assert.match(String(e),/cell budget/);}
  assert.throws(()=>buildModel({...cfg,mesh:{...cfg.mesh,max_cells:1}}),/cell budget/);
  const diagnostic=buildModel({...cfg,mesh:{...cfg.mesh,max_cells:1}},{meshOnly:true});
  assert.ok(diagnostic.cells>1&&/cell budget/.test(diagnostic.solverLimit));
  assert.equal(diagnostic.cells,diagnostic.counts.reduce((a,b)=>a*b,1));
  assert.deepEqual(buildModel(cfg,{meshOnly:true}).counts,model.counts);
  assert.throws(() => buildModel({ ...cfg, mesh: { ...cfg.mesh, grid_mode: "uniform" } }), /NF2FF.*on x/);
}

// Far-field sampling and exact sections: dB interpolation in linear power,
// periodic phi, missing data, origin, and shared-edge deduplication.
{
  const record = { radiation_valid: true, theta_deg: [0,90,180], phi_deg: [0,90,180,270],
    directivity_dbi: [[0,0,0,0],[0,10,0,10],[0,0,0,0]], max_directivity_dbi: 10,
    radiation_efficiency: 0.5, mismatch_efficiency: 0.8, radiated_power_w: 1 };
  const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-9, a + " vs " + b);
  near(angularValue(record, record.directivity_dbi, 90, 45), 10*Math.log10(5.5));
  near(angularValue(record, record.directivity_dbi, 90, 315), 10*Math.log10(5.5));
  const s = sampleDirection(record,[0,20,0]);
  near(s.theta,90); near(s.phi,90); near(s.directivity,10);
  near(s.gain,10+10*Math.log10(.5)); near(s.realizedGain,10+10*Math.log10(.4)); near(s.relativeField,1);
  assert.equal(sampleDirection(record,[0,0,0]).gain,null);
  near(sampleDirection(record,defaultProbe(record,100)).directivity,10);
  assert.equal(angularValue(record,[[null,null,null,null],[null,10,0,10],[0,0,0,0]],90,0),null);
  near(angularValue(record,[[null,null,null,null],[null,10,0,10],[0,0,0,0]],90,90),10);
  // Angular coordinates interpolate within each cell, including the seam.
  assert.deepEqual(quadGridCoordinates([0,1,4,1,5,4],[0,90,180,270]),
    [0,0,0,1,1,0,0,1,1,1,1,0]);
  assert.deepEqual(quadGridCoordinates([3,0,7,0,4,7],[0,90,180,270]),
    [0,3,0,4,1,3,0,4,1,4,1,3]);
  assert.deepEqual(quadGridCoordinates([2,0,5],[0,180,360]), [0,2,0,2,1,2]);
  assert.deepEqual(quadGridCoordinates([],[]), []);
  const positions = [-1,-1,0, 1,-1,0, 1,1,0, -1,1,0];
  const triangles = [0,1,2,0,2,3];
  const cut = planeSegments(positions,triangles,0,0.25);
  assert.equal(cut.length,12);
  for (let i=0;i<cut.length;i+=3) near(cut[i],.25);
  assert.deepEqual(planeSegments(positions,triangles,0,2),[]);
  const shared = planeSegments([0,0,0,0,1,0,1,0,0,-1,0,0],[0,1,2,1,0,3],0);
  assert.equal(shared.length,6);
}

// Mesh checks: dielectric wavelength, slab cells, thin wires, uniform snapping
// (issues #43 and #44). Warnings only; none of these may become errors.
{
  const cfg = resolveCase(STARTER, parameterSets(STARTER)[0].parameters);
  const msgs = c => checkCase(c).filter(x => x.level === "warn").map(x => x.msg);
  const errs = c => checkCase(c).filter(x => x.level === "error").map(x => x.msg);
  // 6 mm cells are inside free-space λ/10 (≈11 mm at 2.45 GHz + bw) but far
  // outside λ/10 in FR4, and 1.6 mm of substrate is under one cell thick.
  const fr4 = { ...cfg,
    mesh: { max_cell_mm: 6, growth_ratio: 1.4 },
    materials: [...cfg.materials, { name: "fr4", type: "dielectric", epsilon: 4.3 }],
    geometry: [...cfg.geometry, { name: "substrate", shape: "box", material: "fr4", start: [-20, -20, 0], stop: [20, 20, 1.6] }] };
  assert.ok(msgs(fr4).some(m => /substrate.*exceed.*λ\/10.*εr 4.3/.test(m)), "dielectric λ/10 limit uses √εr");
  assert.ok(msgs(fr4).some(m => /substrate.*cells through the slab/.test(m)), "thin slab cell count");
  assert.deepEqual(errs(fr4), []);
  const fine = { ...fr4, mesh: { max_cell_mm: 6, growth_ratio: 1.4,
    refinements: [{ start: [-21, -21, -1], stop: [21, 21, 2], resolution_mm: 0.5 }] } };
  assert.ok(!msgs(fine).some(m => /substrate/.test(m)), "a refinement covering the slab clears both warnings");
  // A wire thinner than its cell: the mesh, not the geometry, sets the radius.
  const metal = cfg.materials.find(m => m.type === "pec")?.name ?? cfg.materials[0].name;
  const wire = { ...cfg, mesh: { max_cell_mm: 4, growth_ratio: 1.4, grid_mode: "uniform", uniform_step_mm: 4, max_cells: 10000000 },
    // The starter has cylinder-radius mesh seeds, which are invalid in uniform mode.
    geometry: [...cfg.geometry.map(({mesh, ...g}) => g), { name: "thin", shape: "wire", material: metal, wire_diameter: 0.4, points: [[-10, 0, 10], [10, 0, 10]] }] };
  assert.ok(!errs(wire).some(m => /Per-object mesh requires Feature grid mode/.test(m)), "uniform fixture must not inherit feature mesh seeds");
  assert.ok(msgs(wire).some(m => /thin: wire Ø 0.4 mm is thinner than the local cell/.test(m)), "thin wire vs cell size");
  // Script-generated helix wire with independent per-object XYZ targets.
  // Coarse global resolution must not produce a false wire warning.
  const coil={name:"helix/coil",shape:"wire",material:metal,wire_diameter:2,
    points:Array.from({length:49},(_,i)=>[10+8*Math.cos(i*Math.PI/12),8*Math.sin(i*Math.PI/12),10+i/2])};
  const coilConfig={...cfg,mesh:{max_cell_mm:6,growth_ratio:1.4,max_cells:10000000},
    geometry:[...cfg.geometry,coil]};
  const wireWarnings=c=>msgs(c).filter(m=>m.includes("helix/coil: wire Ø"));
  assert.ok(wireWarnings(coilConfig).length,"coarse helix must still warn");
  const coilMesh=xyz=>({...coilConfig,geometry:[...cfg.geometry,{...coil,mesh:{resolution_xyz_mm:xyz}}]});
  assert.deepEqual(wireWarnings(coilMesh([.5,.5,.5])),[],"XYZ refinement clears stale global wire warning");
  assert.ok(wireWarnings(coilMesh([.5,.5,null])).some(m=>m.includes("on Z")),"unrefined Z still warns");
  const disabledCoil={...coilConfig,geometry:[...cfg.geometry,{...coil,mesh:{enabled:false,resolution_xyz_mm:[.5,.5,.5]}}]};
  assert.ok(wireWarnings(disabledCoil).length,"disabled XYZ refinement must not clear warning");
  const manualCoil={...coilConfig,mesh:{...coilConfig.mesh,refinements:[{start:[0,-10,8],stop:[20,10,36],resolution_mm:.5}]}};
  assert.deepEqual(wireWarnings(manualCoil),[],"manual refinements still clear wire warnings");
  // Uniform mode: geometry off the grid, and a feed shorter than one cell.
  // Place the rod half a cell off the grid relative to the domain start, so the
  // test does not depend on the starter's domain.
  const step = 2, halfOff = n => cfg.domain.start[2] + step * (n + 0.5);
  const uni = { ...cfg, mesh: { max_cell_mm: step, growth_ratio: 1.4, grid_mode: "uniform", uniform_step_mm: step },
    geometry: [{ name: "rod", shape: "box", material: metal,
      start: [-2, -2, halfOff(10)], stop: [2, 2, halfOff(20)] }] };
  assert.ok(msgs(uni).some(m => /1 part\(s\) are off the uniform grid \(rod\).*1 mm off the 2 mm Z grid/.test(m)),
    "off-grid parts in uniform mode, with the snapping distance");
  const aligned = { ...uni, geometry: [{ ...uni.geometry[0], start: [-2, -2, halfOff(10) + step / 2], stop: [2, 2, halfOff(20) + step / 2] }] };
  assert.ok(!msgs(aligned).some(m => /off the uniform grid/.test(m)), "a grid-aligned part is not flagged");
  assert.deepEqual(errs(aligned).filter(m => /uniform/.test(m)), []);
  const short = { ...uni, ports: [{ ...cfg.ports[0], start: [0, 0, 0], stop: [0, 0, 0.5] }] };
  assert.ok(errs(short).some(m => /shorter than the uniform cell/.test(m)), "feed shorter than one uniform cell");
  console.log("Mesh checks: dielectric λ, slab cells, thin wire, uniform grid snapping: PASS");
}

// Realized gain is withheld when the radiation efficiency is non-physical (#42).
{
  const base = { radiation_valid: true, theta_deg: [0, 90, 180], phi_deg: [0, 90, 180, 270],
    directivity_dbi: [[0,0,0,0],[0,10,0,10],[0,0,0,0]], max_directivity_dbi: 10,
    radiation_efficiency: 1.4, mismatch_efficiency: 0.8, radiated_power_w: 1, efficiency_valid: false };
  const bad = sampleDirection(base, [0, 20, 0]);
  assert.equal(bad.gain, null);
  assert.equal(bad.realizedGain, null);
  assert.equal(bad.radiationEfficiency, 1.4); // still reported, so the user can see why
  const ok = sampleDirection({ ...base, radiation_efficiency: 0.9, efficiency_valid: true }, [0, 20, 0]);
  assert.ok(Math.abs(ok.realizedGain - (10 + 10 * Math.log10(0.9 * 0.8))) < 1e-9);
  console.log("Efficiency above 100% withholds gain and realized gain: PASS");
}

// Starter and templates
const starterCases = parameterSets(STARTER);
assert.equal(starterCases.length, 1);
const starter = resolveCase(STARTER, starterCases[0].parameters);
assert.deepEqual(checkCase(starter).filter(x => x.level === "error"), []);
const yagiExample = JSON.parse(fs.readFileSync(path.join(repo, "examples/parametric_yagi.json"), "utf8"));
const resolvedYagi = resolveCase(yagiExample, parameterSets(yagiExample)[0].parameters);
// The bundled result must use precisely the resolved input used by the editor cache.
const bundledYagi = JSON.parse(fs.readFileSync(path.join(repo, "examples/results/parametric_yagi.result.json"), "utf8"));
assert.equal(JSON.stringify(resolvedYagi), JSON.stringify(bundledYagi.editor_resolved_config ?? bundledYagi.input_config), "Bundled Yagi cache key mismatch");
assert.ok(bundledYagi.s11.frequency_hz.length > 0 && bundledYagi.patterns.length > 0);
assert.equal(bundledYagi.aborted, false);
assert.equal(bundledYagi.postprocessing_incomplete,false);
assert.equal(bundledYagi.diagnostics.solver.termination,"converged");
assert.deepEqual(resolvedYagi.mesh.refinements,[]);
assert.equal(resolvedYagi.geometry.length,4);
for(const g of resolvedYagi.geometry) assert.deepEqual(g.mesh.resolution_xyz_mm,[0.25,0.25,0.25]);
assert.deepEqual(resolvedYagi.ports[0].start,[0,0,-1]);
assert.deepEqual(resolvedYagi.ports[0].stop,[0,0,1]);
assert.equal(bundledYagi.s11.frequency_hz.length,101);
assert.equal(bundledYagi.diagnostic_probes.length,3);
assert.equal(bundledYagi.mesh_total_cells,2870000);
const nativeYagi=structuredClone(bundledYagi.input_config);
nativeYagi.solver.resources.cpus=resolvedYagi.solver.resources.cpus;
assert.ok(sameResolvedInput(resolvedYagi,nativeYagi),"Bundled Yagi native input mismatch");
const changedYagiMesh=structuredClone(resolvedYagi);
changedYagiMesh.geometry[0].mesh.resolution_xyz_mm[0]*=2;
assert.equal(sameResolvedInput(changedYagiMesh,bundledYagi.editor_resolved_config),false);
const changedYagiFeed=structuredClone(resolvedYagi);
changedYagiFeed.ports[0].start[2]-=0.1;
assert.equal(sameResolvedInput(changedYagiFeed,bundledYagi.editor_resolved_config),false);
const helixExample=JSON.parse(fs.readFileSync(path.join(repo,"examples/2_45ghz_helical.json"),"utf8"));
const bundledHelix=JSON.parse(fs.readFileSync(path.join(repo,"examples/results/2_45ghz_helical.result.json"),"utf8"));
const helixResolved=expandScripts(resolveCase(helixExample,parameterSets(helixExample)[0].parameters),editorRun);
assert.ok(sameResolvedInput(helixResolved,bundledHelix.editor_resolved_config),"Bundled helix resolved input mismatch");
const changedHelix=structuredClone(helixResolved);
assert.deepEqual(helixResolved.geometry.find(g=>g.name==="helix/coil").mesh.resolution_xyz_mm,[0.5,0.5,0.5]);
assert.deepEqual(helixResolved.geometry.find(g=>g.name==="matching_post").mesh.resolution_xyz_mm,[0.5,0.5,0.5]);
assert.deepEqual(helixResolved.ports[0].start,[19.5,0,0]);
assert.deepEqual(helixResolved.ports[0].stop,[19.5,0,5.5]);
changedHelix.geometry.find(g=>g.name==="helix/coil").mesh.resolution_xyz_mm[0]*=2;
assert.equal(sameResolvedInput(changedHelix,bundledHelix.editor_resolved_config),false,"Changed mesh must not match bundled result");
assert.ok(sameResolvedInput({p:[19.5,-3.58e-15]},{p:[19.499999999999996,0]}));
assert.equal(sameResolvedInput({p:[19.5,0]},{p:[19.50001,0]}),false);
assert.equal(bundledHelix.aborted,false);
assert.ok(bundledHelix.s11.frequency_hz.length>0 && bundledHelix.patterns.length>0);
assert.deepEqual(STARTER.parameters, {L:58,r:1,gap:2});
assert.equal(starter.excitation.center_hz,2450000000);
assert.deepEqual(starter.geometry.map(g=>[g.start,g.stop,g.radius]), [[[0,0,-29],[0,0,-1],1],[[0,0,1],[0,0,29],1]]);
assert.deepEqual(starter.ports[0].start,[0,0,-1]);
assert.deepEqual(starter.ports[0].stop,[0,0,1]);
assert.equal(starter.ports[0].direction,"z");
assert.equal(starter.ports[0].impedance_ohm,50);
assert.equal(checkCase(starter).filter(x=>x.where==="port feed").length,0);
assert.deepEqual(checkCase(starter).filter(x=>x.level==="warn"&&/cells per radius/.test(x.msg)), [], "Starter arm mesh must meet eight cells per radius");
assert.deepEqual(starter.geometry.map(g=>g.mesh?.cells_across_radius), [8,8]);
const changedDipole=resolveCase(STARTER,{L:60,r:2,gap:4});
assert.deepEqual(changedDipole.geometry.map(g=>[g.start,g.stop,g.radius]), [[[0,0,-30],[0,0,-2],2],[[0,0,2],[0,0,30],2]]);
assert.deepEqual(changedDipole.ports[0].start,[0,0,-2]);
assert.deepEqual(changedDipole.ports[0].stop,[0,0,2]);
assert.deepEqual(checkCase(changedDipole).filter(x=>x.level==="warn"&&/cells per radius/.test(x.msg)), [], "Starter rod resolution must follow the radius parameter");
assert.equal(starter.solver.end_criteria, 1e-4);
assert.equal(starter.solver.max_timesteps, 50000);
assert.equal(starter.geometry.length, 2);
assert.ok(buildModel(starter).patterns.includes(2450000000));
{
  const before=JSON.stringify(starter),full=buildModel(starter);
  const masked=buildModel(starter,{previewHidden:[0]});
  const grid=xml=>xml.match(/<RectilinearGrid[^>]*>[\s\S]*?<\/RectilinearGrid>/)?.[0];
  assert.ok(grid(full.xml));
  assert.equal(grid(masked.xml),grid(full.xml),"visibility must keep the full mesh");
  assert.equal(masked.cells,full.cells);
  assert.notEqual(masked.xml,full.xml);
  const metal=xml=>xml.match(/<Metal\b[^>]*>[\s\S]*?<\/Metal>/)?.[0]??"";
  assert.ok(metal(full.xml));
  assert.notEqual(metal(masked.xml),metal(full.xml));
  assert.equal(metal(buildModel(starter,{previewHidden:[0,1]}).xml),"");
  assert.equal(JSON.stringify(starter),before,"visibility must not mutate simulation input");
  assert.equal(buildModel(starter).xml,full.xml);
}

{
  const material = {name:"tuning",type:"lumped_rlc",direction:"z",topology:"series",inductance_h:10e-9,capacitance_f:1e-12,caps:false};
  const element = {name:"tuning",shape:"box",material:"tuning",start:[9,-1,8],stop:[11,1,10]};
  const cfg = {...starter,materials:[...starter.materials,material],geometry:[...starter.geometry,element]};
  const model = buildModel(cfg);
  assert.match(model.xml, /<LumpedElement[^>]*Name="tuning" Direction="2" Caps="0" LEtype="1" L="1e-8" C="1e-12"/);
  assert.equal(model.lossless,true);
  assert.equal(buildModel({...cfg,materials:[...starter.materials,{...material,resistance_ohm:2,topology:"parallel"}]}).lossless,false);
  assert.ok(checkCase({...cfg,materials:[...starter.materials,{...material,inductance_h:-1}]}).some(x=>x.level==="error"));
  assert.throws(()=>buildModel({...cfg,geometry:[...starter.geometry,{...element,stop:[11,1,8]}]}),/span its selected direction/);
  assert.throws(()=>buildModel({...cfg,geometry:[...starter.geometry,{...element,transform:{rotate_deg:[0,90,0]}}]}),/cannot be rotated/);
  assert.equal(parseUnitField("10 nH","H","nH"),10e-9);
  assert.equal(parseUnitField("1 pF","F","pF"),1e-12);
}
for (const [shape, def] of Object.entries(SHAPES)) assert.ok(tessellate({ shape, ...def.template }).indices.length > 0, shape);

// Feed connectivity checks: actual conductor, not just an enclosing AABB.
{
  const good=resolveCase(MONOPOLE_FIXTURE,parameterSets(MONOPOLE_FIXTURE)[0].parameters);
  const feedWarnings=c=>checkCase(c).filter(x=>x.where.startsWith("port ")).map(x=>x.msg);
  assert.equal(feedWarnings(good).length,0,"Flush planar monopole feed must pass");
  const gap=structuredClone(good);
  gap.geometry[0].start[2]=-1;gap.geometry[0].stop[2]=-.5;
  assert.ok(feedWarnings(gap).some(x=>x.includes("start terminal")&&x.includes("0.5 mm")));
  const shell=structuredClone(good);
  shell.geometry[1]={shape:"cylindrical_shell",name:"tube",material:"pec-metal",start:[0,0,3],stop:[0,0,35],radius:1.75,thickness:.5};
  assert.ok(feedWarnings(shell).some(x=>x.includes("stop terminal")&&x.includes("1.5 mm")));
  // A tangential apex is a point contact in CAD. Whether it survives
  // discretization depends on how far metal continues beyond the terminal
  // relative to the cell the mesh puts there. A SOLID cap continues for a
  // whole radius, so it is sound at any cell size -- and that is exactly how
  // a wire fed inside its air gap ends, on the apex of its capsule.
  const solid=structuredClone(gap);
  solid.geometry[1]={shape:"sphere",name:"tip",material:"pec-metal",center:[0,0,4],radius:2};
  solid.ports[0].stop=[0,0,2];
  assert.ok(!feedWarnings(solid).some(x=>x.includes("point/tip")),
    "a solid cap apex continues for a radius and is sound on any grid");
  // A THIN SHELL continues only for its wall thickness, so it stays flagged
  // until the mesh resolves that wall. This is the geometry the warning exists
  // for, and the message now quantifies both numbers.
  const test=structuredClone(solid);
  test.geometry[1]={shape:"spherical_shell",name:"tip",material:"pec-metal",center:[0,0,4.25],radius:2,thickness:.5};
  assert.ok(feedWarnings(test).some(x=>x.includes("point/tip")&&x.includes("metal continues just")),
    "an unresolved shell wall must warn, quantifying the metal depth");
  assert.ok(feedWarnings(test).some(x=>x.includes("Feed-tip mesh")));
  const resolved=structuredClone(test);
  resolved.mesh.refinements=[{start:[-3,-3,-2],stop:[3,3,5],resolution_mm:.5}];
  assert.ok(!feedWarnings(resolved).some(x=>x.includes("point/tip")),
    "resolving the shell wall restores a sound contact");
  // The threshold is half a cell: the 0.5 mm wall survives 0.8 mm cells (more
  // than half a cell of metal, less than a whole one) but not 1.2 mm cells.
  const cells=mm=>{const c=structuredClone(test);c.mesh.refinements=[{start:[-3,-3,-2],stop:[3,3,5],resolution_mm:mm}];return feedWarnings(c).some(x=>x.includes("point/tip"));};
  assert.equal(cells(.8),false,"metal past half a cell keeps the contact");
  assert.equal(cells(1.2),true,"metal short of half a cell may lose it");
  // Exact user's hemispherical shell with a missing lower terminal.
  const dome=expandScripts({materials:[{name:"pec-metal",type:"pec"}],geometry:[{name:"d_cap",script:"hemisphere",args:{center:[0,0,4],axis:[0,0,-1],radius:2,thickness:.5,rings:10,segments:32,material:"pec-metal"}}]},editorRun).geometry[0];
  test.geometry[1]=dome;
  const w=checkCase(test);
  assert.ok(!w.some(x=>x.msg.includes("inconsistent face winding")));
  assert.ok(w.some(x=>x.msg.includes("start terminal")&&x.msg.includes("0.5 mm")));
  assert.ok(w.some(x=>x.msg.includes("point/tip")));
  // Both facing shells from the revised user configuration. Both port ends
  // penetrate 0.1 mm into the metal rather than remaining in the hollow core.
  const two=structuredClone(good);
  two.geometry=expandScripts({materials:two.materials,geometry:[
    {name:"d",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,4],stop:[0,0,34],radius:1.75,thickness:.5},
    {name:"g",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,-2],stop:[0,0,-32],radius:1.75,thickness:.5},
    {name:"d_cap",script:"hemisphere",args:{center:[0,0,4],axis:[0,0,-1],radius:2,thickness:.5,rings:10,segments:32,material:"pec-metal"}},
    {name:"g_cap",script:"hemisphere",args:{center:[0,0,-2],axis:[0,0,1],radius:2,thickness:.5,rings:10,segments:32,material:"pec-metal"}}
  ]},editorRun).geometry;
  two.ports[0].start=[0,0,-.1];two.ports[0].stop=[0,0,2.1];
  two.mesh.max_cell_mm=6;two.mesh.refinements=[];
  // Actual display geometry must retain the translated +Z and -Z arms,
  // with each hemisphere's rim aligned to its corresponding tube.
  for(const [i,z] of [[0,[4,34]],[1,[-32,-2]],[2,[2,4]],[3,[-2,0]]]){
    const [lo,hi]=displayBounds(two.geometry[i]);
    assert.ok(Math.abs(lo[2]-z[0])<1e-6&&Math.abs(hi[2]-z[1])<1e-6,two.geometry[i].name+" wrong world Z");
  }
  const translated={...two.geometry[0],start:[0,0,0],stop:[0,0,30],transform:{translate:[0,0,4]}};
  assert.deepEqual(displayBounds(translated),displayBounds(two.geometry[0]));
  const corrected=checkCase(two);
  assert.ok(!corrected.some(x=>x.msg.includes("inconsistent face winding")||x.msg.includes("not a closed two-manifold")),JSON.stringify(corrected));
  assert.ok(!feedWarnings(two).some(x=>x.includes("no conductor contact detected")),"Penetrating endpoints must be recognized inside both shells");
  // Feature grading now resolves the narrow contact in this fixture.
  // Retain the negative control on an explicitly coarse uniform grid.
  assert.ok(!feedWarnings(two).some(x=>x.includes("transverse half-cell")),"Graded feature grid resolves the contact");
  const coarseUniform=c=>({...c,mesh:{...c.mesh,grid_mode:"uniform",uniform_step_mm:6.1}});
  assert.ok(feedWarnings(coarseUniform(two)).some(x=>x.includes("transverse half-cell")),"Unresolved uniform grid must warn despite geometric contact");
  // Current user case: 8 mm outer diameter, 19 mm arms, 5 mm gap.
  const wide=structuredClone(two);
  wide.domain.start=[-79,-79,-102];wide.domain.stop=[79,79,107];
  wide.geometry=expandScripts({materials:wide.materials,geometry:[
    {name:"d",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,9],stop:[0,0,28],radius:3.75,thickness:.5},
    {name:"g",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,-4],stop:[0,0,-23],radius:3.75,thickness:.5},
    ...[[9,-1],[-4,1]].map(([z,axis],i)=>({name:i?"g_cap":"d_cap",script:"hemisphere",args:{center:[0,0,z],axis:[0,0,axis],radius:4,thickness:.5,rings:10,segments:32,material:"pec-metal"}}))
  ]},editorRun).geometry;
  wide.ports[0].stop=[0,0,5.1];
  assert.ok(!feedWarnings(wide).some(x=>x.includes("transverse half-cell")),"Grading resolves the wider cap contact");
  const coarse=feedWarnings(coarseUniform(wide));
  assert.equal(coarse.filter(x=>x.includes("transverse half-cell")).length,2,JSON.stringify(coarse));
  assert.ok(coarse.every(x=>!x.includes("no conductor contact detected")));
  wide.mesh.refinements=[{start:[-5,-5,-5],stop:[5,5,10],resolution_mm:.25}];
  assert.ok(!feedWarnings(wide).some(x=>x.includes("transverse half-cell")),"Refined contact should pass the transverse sampling heuristic");
  // Still detect genuine gaps, hollow interior and damaged meshes.
  const outside=structuredClone(two);outside.ports[0].start[2]=.1;
  assert.ok(feedWarnings(outside).some(x=>x.includes("start terminal")));
  const hollow=structuredClone(two);hollow.ports[0].start[2]=-.8;
  assert.ok(feedWarnings(hollow).some(x=>x.includes("start terminal")));
  const damaged=structuredClone(two);
  const cap=damaged.geometry.find(g=>g.name.startsWith("d_cap"));
  cap.faces[0].reverse();
  assert.ok(checkCase(damaged).some(x=>x.msg.includes("inconsistent face winding")));
  const rotated=structuredClone(good);
  rotated.geometry[1].transform={rotate_deg:[0,0,90],translate:[4,0,0]};
  assert.ok(feedWarnings(rotated).some(x=>x.includes("stop terminal")));
}

// Checks catch the classic mistakes
const broken = structuredClone(starter);
broken.ports.push({ ...broken.ports[0], excite: true });
broken.geometry[0].material = "undefined-metal";
broken.domain.stop[2] = 10;
const msgs = checkCase(broken).map(x => x.msg).join("\n");
assert.match(msgs, /Exactly one port must be excited/);
assert.match(msgs, /Port IDs must be unique/);
assert.match(msgs, /Undefined material/);
assert.match(msgs, /must fit inside domain/);

console.log(`CSXCAD editor: ${exprs.length} expressions + ${ranges.length} ranges match sweep.py; ` +
  `${compared} case(s) from ${files.length} configs resolve identically; ${parts} parts tessellated: OK`);

// Disabled objects never reach scripts, validation, material primitives or mesh.
{
  const cfg=resolveCase(STARTER,parameterSets(STARTER)[0].parameters);
  const disabled={name:"disabled-test",shape:"box",material:"missing",enabled:false,start:[0,0,0],stop:[1000,1000,1000]};
  const withDisabled={...cfg,geometry:[...cfg.geometry,disabled]};
  assert.equal(buildModel(withDisabled).xml,buildModel(cfg).xml);
  assert.deepEqual(checkCase(withDisabled),checkCase(cfg));
  const raw={...STARTER,geometry:[...STARTER.geometry,{...disabled,stop:[0,0,{$expr:"missing_parameter"}]},{name:"bad-script",script:"missing",enabled:false}]};
  assert.deepEqual(resolveCase(raw,parameterSets(STARTER)[0].parameters),cfg);
  assert.equal(raw.geometry.at(-1).enabled,false);
  assert.throws(()=>buildModel({...cfg,geometry:[disabled]}),/enabled geometry/);
}

await import("./tools/check_probe_playback.mjs");

await import("./tools/check_wasm_diagnostics.mjs");

await import("./tools/check_current_plane.mjs");

await import("./tools/check_mesh_view.mjs");


// Sweep axis warnings: undefined defaults are legal but advisory; references
// in active expressions and script arguments count, disabled objects do not.
{
  const cfg={
    parameters:{used:1,expr:2,unused:3,disabled:4,argument:5,metadata:6,scriptOnly:7},
    sweep:{parameters:Object.fromEntries(["used","expr","unused","disabled","argument","metadata","scriptOnly","missing","introduced"].map(k=>[k,{values:[1,2]}]))},
    geometry:[
      {radius:{$param:"used"},stop:[0,0,{$expr:"2*expr + introduced"}]},
      {enabled:false,radius:{$param:"disabled"}},
      {script:"custom",args:{width:{$param:"argument"}}}
    ],
    description:{$param:"metadata"},
    scripts:{custom:{$param:"scriptOnly"}}
  };
  const codes=c=>sweepWarnings(c).map(w=>w.axis+":"+w.code);
  assert.deepEqual(codes(cfg),["unused:unused","disabled:unused","metadata:unused","scriptOnly:unused","missing:undefined","missing:unused","introduced:undefined"]);
  assert.deepEqual(codes({...cfg,generator:{language:"python",path:"generator.py"}}),["missing:undefined","introduced:undefined"]);
  assert.deepEqual(codes({...cfg,sweep:undefined}),[]);
  assert.equal(sweepWarnings(cfg).every(w=>w.level==="warn"),true);
  assert.equal(sweepWarnings({...cfg,probes:[{start:[0,0,{$param:"unused"}]}]}).some(w=>w.axis==="unused"),false);
  assert.equal(sweepWarnings({...cfg,probes:[{enabled:false,start:[0,0,{$param:"unused"}]}]}).some(w=>w.axis==="unused"),true);
}


// A rotated helix endpoint nearly coincides with a matching-post edge.
{
  const {optionalWirePlanes,setupMesh}=await import("./js/sim/mesh.js");
  const cases=[
    [[-30,14,19.5,20.488121126872368,30],[19.488121126872368],[[8,21,.5]],6],
    [[-30,-.5,.5,30],[-.680540185698769],[[ -5,5,.5]],6],
    [[0,5,5.01,10],[5.005,6],[[0,10,.5]],6],
    [[0,5,10],[4.9,6],[[4,7,.05]],6]
  ];
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from mesh_refinement import optional_wire_planes
print(json.dumps([optional_wire_planes(*args) for args in json.load(sys.stdin)]))
`,cases);
  const actual=cases.map(args=>optionalWirePlanes(...args));
  assert.deepEqual(actual,native);
  assert.deepEqual(actual[0],cases[0][0]);
  assert.deepEqual(actual[1],cases[1][0]);
  assert.deepEqual(actual[2],[0,5,5.01,6,10]); // hard narrow gaps stay exact
  assert.deepEqual(actual[3],[0,4.9,5,6,10]); // finer local target retains hint
  const cfg={geometry:[{shape:"wire",mesh:{resolution_xyz_mm:[.5,.5,.5]}},{shape:"cylinder"}],
    mesh:{max_cell_mm:6,growth_ratio:1.4,max_cells:20000000},domain:{boundary:Array(6).fill("PEC")}};
  const points=[[19.488121126872368,-.680540185698769,6.5],[19.488121126872368,-.680540185698769,16.5]];
  const bounds=[[[18.488121126872368,-1.680540185698769,5.5],[20.488121126872368,.319459814301231,17.5]],[[8.5,-5.5,0],[19.5,5.5,7.5]]];
  const previews=[{points,radius:1},{start:[14,0,5.5],stop:[14,0,7.5],radius:5.5}];
  const port={type:"lumped",start:[13.5,-.5,0],stop:[14.5,.5,5.5],direction:"z"};
  const {grid}=setupMesh(cfg,bounds,[[port.start,port.stop]],previews,[port],[-30,-30,-30],[30,30,30]);
  assert.ok(grid.lines[0].includes(19.5)&&!grid.lines[0].includes(points[0][0]));
  assert.ok(grid.lines[0].includes(13.5)&&grid.lines[0].includes(14.5));
  assert.ok(grid.lines[1].includes(-.5)&&!grid.lines[1].includes(points[0][1]));
  console.log("Optional wire endpoint mesh planes: PASS");
}

// Priority refinement uses the same region partition in Python and JS.
{
  const {refinementSeeds,refineAxis}=await import("./js/sim/mesh.js");
  const lines=Array.from({length:21},(_,i)=>5*i),hard=[0,25,75,100];
  const coarse=[32.1,66.9,2],fine=[48.4,58.4,1];
  const cases=[
    [lines,hard,[[32.1,66.9,5]],5],
    [lines,hard,[[32.1,66.9,8]],5],
    [lines,hard,[coarse,fine],5],
    [lines,hard,[fine,coarse],5],
    [lines,hard,[coarse,fine,[49.1,57.1,3]],5],
    [lines,[...hard,50],[coarse,fine],5],
    [[0,5,5.001,10,15,20],[0,5,5.001,20],[[4.5,13,1]],5],
    [lines,hard,[[101,110,0.5]],5],
    [lines,hard,[[40,40,0.5]],5],
    [lines,hard,[[25,75,0.5,0],[25,75,2,1]],5],
    [lines,hard,[[25,75,2,1],[25,75,0.5,0]],5],
    [lines,hard,[[25,75,0.5,1],[25,75,2,1]],5],
    [lines,hard,[[25,75,0.5,0],[25,75,8,2]],5]
  ];
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from mesh_refinement import refinement_seeds
print(json.dumps([refinement_seeds(*args) for args in json.load(sys.stdin)]))
`,cases);
  cases.forEach((args,i)=>{
    const js=refinementSeeds(...args),p=native[i];
    if(js===null)assert.equal(p,null);
    else {
      assert.equal(js.length,p.length);
      js.forEach((v,j)=>assert.ok(Math.abs(v-p[j])<1e-10));
    }
  });
  assert.deepEqual(refineAxis(lines,hard,[coarse,fine],5,1.4),refineAxis(lines,hard,[fine,coarse],5,1.4));
  assert.deepEqual(refinementSeeds(lines,hard,[coarse,fine],5),refinementSeeds(lines,hard,[coarse,fine,[49.1,57.1,3]],5));
  assert.deepEqual(refineAxis(lines,hard,[[32.1,66.9,5]],5,1.4),lines);
  const refined=refineAxis(lines,hard,[coarse,fine],5,1.4);
  assert.ok(hard.every(v=>refined.includes(v)));
  assert.ok(refined.slice(1).every((v,i)=>v-refined[i]>=0.5&&v-refined[i]<=5+1e-9));
  assert.ok(refined.slice(1).every((v,i)=>!(refined[i]>=45&&v<=60)||v-refined[i]<=1+1e-9));
  assert.ok(refined.slice(1).some((v,i)=>v-refined[i]>4));
  assert.throws(()=>refinementSeeds(lines,hard,[[0,100,0.00001]],5),/cell budget/);
  const coarsePriority=[25,75,2,1],finePriority=[25,75,.5,0];
  assert.deepEqual(refinementSeeds(lines,hard,[finePriority,coarsePriority],5),
    refinementSeeds(lines,hard,[coarsePriority],5));
  assert.deepEqual(refinementSeeds(lines,hard,[coarsePriority,finePriority],5),
    refinementSeeds(lines,hard,[coarsePriority],5));
  assert.deepEqual(refinementSeeds(lines,hard,[coarsePriority,[25,75,.5,1]],5),
    refinementSeeds(lines,hard,[[25,75,.5,1]],5));
  assert.equal(refinementSeeds(lines,hard,[finePriority,[25,75,8,2]],5),null);
  const {setupMesh,meshPriority,gradingPartition,optionalWirePlanes}=await import("./js/sim/mesh.js");
  for(const bad of [-1,1.5,true,"2"])assert.throws(()=>meshPriority(bad),/priority/);
  assert.deepEqual(gradingPartition(lines,hard,[finePriority,coarsePriority],5),
    gradingPartition(lines,hard,[coarsePriority],5));
  assert.deepEqual(optionalWirePlanes([0,5,10],[4.8],[[0,10,.1],[0,10,2,1]],5),[0,5,10]);
  const obj={shape:"box",mesh:{resolution_xyz_mm:[.1,null,null]}};
  const box={start:[-10,-10,-10],stop:[10,10,10],resolution_mm:2,priority:1};
  const cfg={geometry:[obj],mesh:{max_cell_mm:5,refinements:[box]},domain:{boundary:Array(6).fill("PEC")}};
  const args=[[[box.start,box.stop]],[],[{}],[],[-30,-30,-30],[30,30,30]];
  const withFine=setupMesh(cfg,...args).grid.lines;
  const withoutFine=setupMesh({...cfg,geometry:[{shape:"box"}]},...args).grid.lines;
  assert.deepEqual(withFine,withoutFine);
  console.log("Priority refinement JS/Python partition parity: PASS");
}

// The global cell budget belongs to all three axes. A severe Z transition
// must receive the first available plane even if X can also be refined.
{
  const {gradeMeshAxes}=await import("./js/sim/mesh.js");
  const axes=[[0,1,5,9],[0,1,9,17],[0,1,21,41]];
  const cases=[27,36,48,64,120,300,1000,100000].map(budget=>[axes,1.4,budget]);
  cases.push([axes,1.8,120],[axes,1.4,1000,4]);
  const native=py(`
import sys,json
sys.path.insert(0,"antennas")
from mesh_refinement import grade_mesh_axes
print(json.dumps([grade_mesh_axes(*args) for args in json.load(sys.stdin)]))
`,cases);
  cases.forEach((args,k)=>{
    const graded=gradeMeshAxes(...args);
    const cells=graded.reduce((n,a)=>n*(a.length-1),1);
    assert.ok(cells<=args[2]);
    graded.forEach((a,i)=>{
      assert.equal(a.length,native[k][i].length);
      a.forEach((v,j)=>assert.ok(Math.abs(v-native[k][i][j])<1e-10));
      assert.ok(axes[i].every(v=>a.includes(v)));
      assert.ok(a.slice(1).every((v,j)=>v-a[j]>=1-1e-9));
    });
  });
  assert.deepEqual(gradeMeshAxes(axes,1.4,36).map(a=>a.length-1),[3,3,4]);
  assert.deepEqual(gradeMeshAxes([axes[2],axes[0],axes[1]],1.4,36).map(a=>a.length-1),[4,3,3]);
  console.log("Global mesh grading budget and native/browser parity: PASS");
}

// Redistribute generated cells while retaining hard material planes.
// Test true 1.4 grading and fallback under a tight global cell budget.
{
  const {rebuildGradedAxis,improveGradedAxes,gradeMeshAxes,maxAdjacentGrowth}=await import("./js/sim/mesh.js");
  const hard=[0,1,21,41,42],original=[0,1,11,21,31,41,42],regions=[];
  const rebuilt=rebuildGradedAxis(hard,regions,20,1.4,original);
  assert.ok(rebuilt&&hard.every(v=>rebuilt.includes(v)));
  assert.ok(maxAdjacentGrowth([rebuilt])<=1.4+1e-8);
  assert.ok(rebuilt.slice(1).every((v,i)=>v-rebuilt[i]>=1-1e-8));
  const axes=[original,original,original],partitions=axes.map(()=>({hard,regions}));
  const cases=[216,1000,4000,20000].map(budget=>[axes,partitions,20,1.4,budget]);
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from mesh_refinement import improve_graded_axes
print(json.dumps([improve_graded_axes(*args) for args in json.load(sys.stdin)]))
`,cases);
  cases.forEach((args,i)=>{
    const out=improveGradedAxes(...args);
    assert.ok(out.reduce((p,a)=>p*(a.length-1),1)<=args[4]);
    assert.ok(maxAdjacentGrowth(out)<=maxAdjacentGrowth(gradeMeshAxes(axes,1.4,args[4]))+1e-8);
    out.forEach((a,j)=>{
      assert.equal(a.length,native[i][j].length);
      a.forEach((v,k)=>assert.ok(Math.abs(v-native[i][j][k])<1e-8));
      assert.ok(hard.every(v=>a.includes(v)));
    });
  });
  console.log("Fixed-plane interval grading, budget fallback and native/browser parity: PASS");
}

// 10. feed audit and power balance: JS/Python parity -------------------
{
  const {portDiscretization,conductorAt,powerBalance,losslessMaterials}=await import("./js/sim/port-audit.js");
  const lines=[Array.from({length:41},(_,i)=>-10+0.5*i),
               Array.from({length:41},(_,i)=>-10+0.5*i),
               Array.from({length:41},(_,i)=>-10+0.5*i)];
  const coarse=[[0,4,8,12],[0,4,8,12],[0,4,8,12]];
  const port=extra=>({id:1,type:"lumped",direction:"z",start:[0,0,-4],stop:[0,0,4],...extra});
  const cases=[
    [lines,port()],                                             // long, zero width
    [lines,port({start:[0,0,-2],stop:[0,0,2]})],                // air-gap length
    [lines,port({start:[-2,-2,-1],stop:[2,2,1]})],              // short and wide
    [coarse,port({start:[0,0,1],stop:[0,0,2]})],                // snaps to zero length
    [lines,port({type:"coaxial"})],                             // not a lumped feed
    [lines,port({direction:"x",start:[-4,0,0],stop:[4,0,0]})],  // along x
    [[[358.4,360,361.6],[12.8,14.4,16],[-4,-2.4,-0.8,.8,2.4,4]],
     port({start:[360,14.7,-2],stop:[360,14.7,2]})],            // off-grid flat face
    [[[358.4,360,361.6],[12.8,14.4,16],[-4,-2.4,-0.8,.8,2.4,4]],
     port({start:[360,14.4,-.8],stop:[360,14.4,.8]})],          // the same port, on grid
    [[[358.4,360,361.6],[12.8,14.4,16],[-4,-2.4,-0.8,.8,2.4,4]],
     port({start:[360,200,-.8],stop:[360,200,.8]})],            // flat face off the grid entirely
  ];
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from v2_validation import port_discretization
out=[]
for mesh,port in json.load(sys.stdin):
    record,messages=port_discretization(mesh,port,2.45e9)
    out.append({"record":record,"messages":[{"level":l,"message":m} for l,m in messages]})
print(json.dumps(out))
`,cases);
  cases.forEach(([mesh,p],i)=>{
    const js=portDiscretization(mesh,p,2.45e9,null);
    const ref=native[i];
    for(const key of ["port_id","type","direction","cells","cells_along_excitation","cells_transverse",
                      "snapped_start_mm","snapped_stop_mm","off_grid_mm"])
      assert.deepEqual(js.record[key],ref.record[key],`${key} differs for case ${i}`);
    assert.ok(Math.abs(js.record.length_mm-ref.record.length_mm)<1e-9);
    assert.ok(Math.abs(js.record.length_wavelengths-ref.record.length_wavelengths)<1e-9);
    assert.deepEqual(js.messages,ref.messages,`messages differ for case ${i}`);
  });
  // a direction the solver cannot use is an error in both languages, not a throw
  const badDirections=py(`
import json,sys
sys.path.insert(0,"antennas")
from v2_validation import port_discretization
out=[]
for mesh,port in json.load(sys.stdin):
    record,messages=port_discretization(mesh,port,2.45e9)
    out.append({"record":record,"messages":[{"level":l,"message":m} for l,m in messages]})
print(json.dumps(out))
`,["Z","r",""].map(direction=>[lines,port({direction})]));
  ["Z","r",""].forEach((direction,i)=>{
    const js=portDiscretization(lines,port({direction}),2.45e9,null);
    assert.deepEqual(js.messages,badDirections[i].messages,`direction '${direction}' differs`);
    assert.deepEqual(js.record,badDirections[i].record,`direction '${direction}' record differs`);
    assert.equal(js.messages[0].level,"error");
  });

  // conductorAt against the shapes it claims to cover, and what it declines to check
  const previews=[
    {shape:"wire",name:"loop",points:[[12,0,4],[12,0,10]],radius:2},
    {shape:"cylinder",name:"rod",start:[0,0,-20],stop:[0,0,20],radius:4},
    {shape:"sphere",name:"ball",center:[40,0,0],radius:3},
    {shape:"box",name:"boom",vertices:[[-32,-8,-8],[8,-8,-8],[8,8,-8],[-32,8,-8],
                                       [-32,-8,8],[8,-8,8],[8,8,8],[-32,8,8]]},
    {shape:"hemisphere",name:"cap",vertices:[[0,0,0]],faces:[[0,0,0]]},
  ];
  assert.equal(conductorAt(previews,[12,0,5]),"loop");          // inside the wire
  assert.equal(conductorAt(previews,[12,0,5.9]),"loop");        // capsule end around the vertex
  assert.equal(conductorAt(previews,[12,0,1.5]),null);          // in the air gap below it
  assert.equal(conductorAt(previews,[12,0,2.1]),"loop");        // rounded end reaches here
  assert.equal(conductorAt(previews,[2,2,0]),"rod");
  assert.equal(conductorAt(previews,[0,0,21]),null);            // past a flat cylinder cap
  assert.equal(conductorAt(previews,[41,0,0]),"ball");
  assert.equal(conductorAt(previews,[-10,0,0]),"boom");
  const unchecked=new Set();
  conductorAt(previews,[500,500,500],{unchecked});
  assert.deepEqual([...unchecked],["hemisphere"]);
  // a feed through the conductor is reported with its cell count
  const overlap=portDiscretization(lines,{id:1,type:"lumped",direction:"z",
    start:[0,0,-4],stop:[0,0,4]},2.45e9,[{shape:"wire",name:"loop",
    points:[[0,0,4],[0,0,9]],radius:2},{shape:"wire",name:"loop",
    points:[[0,0,-4],[0,0,-9]],radius:2}]);
  assert.equal(overlap.record.overlapping_conductor_cells,8);
  assert.deepEqual(overlap.record.overlapping_conductors,["loop"]);
  assert.ok(overlap.messages.some(m=>m.level==="warning"&&/overlaps 8 of 16/.test(m.message)));
  // power balance, both directions
  assert.equal(powerBalance(1,0.998,true,1.02).record.valid,true);
  assert.equal(powerBalance(1,0.771,true,1.02).record.valid,false);
  assert.match(powerBalance(1,0.771,true,1.02).warning,/not conserved/);
  assert.equal(powerBalance(1,0.4,false,1.02).record.valid,true);
  assert.equal(powerBalance(1,1.1,true,1.02).warning,null);
  assert.equal(powerBalance(0,0,true,1.02).record.ratio,null);
  assert.equal(losslessMaterials({materials:[{name:"a",type:"pec"}]}),true);
  assert.equal(losslessMaterials({materials:[{name:"a",type:"conductive",conductivity_s_per_m:5.8e7}]}),false);
  const nativeBalance=py(`
import json,sys
sys.path.insert(0,"antennas")
from v2_validation import power_balance
print(json.dumps([power_balance(*a)[0] for a in json.load(sys.stdin)]))
`,[[1,0.998,true],[1,0.771,true],[1,0.4,false],[1,1.1,true]]);
  [[1,0.998,true],[1,0.771,true],[1,0.4,false],[1,1.1,true]].forEach((a,i)=>{
    const js=powerBalance(a[0],a[1],a[2],1.02).record;
    assert.equal(js.valid,nativeBalance[i].valid);
    assert.equal(js.lower_limit,nativeBalance[i].lower_limit);
  });
  console.log("Feed audit and power balance JS/Python parity: PASS");
}


// Fixed per-object rod mesh: native/browser seed parity and global independence.
{
  const {objectMeshSeeds,setupMesh}=await import("./js/sim/mesh.js");
  const rods=[{shape:"cylinder",mesh:{cells_across_radius:8}},{shape:"cylinder",mesh:{resolution_mm:.5,cells_across_radius:4}}];
  const previews=[{start:[0,-20,0],stop:[0,20,0],radius:4},{start:[24,-20,0],stop:[24,20,0],radius:4}];
  const fixed=objectMeshSeeds(rods,previews);
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from mesh_refinement import object_mesh_seeds
print(json.dumps(object_mesh_seeds(*json.load(sys.stdin))))
`,[rods,previews]);
  assert.deepEqual(fixed,native);
  assert.equal(fixed[0].length,34);
  assert.equal(fixed[1].length,0);
  assert.equal(fixed[2].length,17);
  const bounds=previews.map(p=>[p.start.map(v=>v-4),p.stop.map(v=>v+4)]);
  const cuts=[];
  for(const global of [2.5,3,3.5]){
    const c={geometry:rods,mesh:{max_cell_mm:global},domain:{boundary:Array(6).fill("PEC")}};
    const {grid}=setupMesh(c,bounds,[],previews,[],[-60,-60,-60],[60,60,60]);
    cuts.push(grid.lines[0].filter(v=>v>=-4&&v<=4));
    assert.ok(fixed[2].every(v=>grid.lines[2].some(x=>Math.abs(x-v)<1e-10)));
  }
  assert.deepEqual(cuts[0],cuts[1]);
  assert.deepEqual(cuts[1],cuts[2]);
  assert.equal(cuts[0].length,17);
  assert.throws(()=>objectMeshSeeds(rods,previews,2500,true),/Feature grid/);
  assert.throws(()=>objectMeshSeeds([{shape:"cylinder",mesh:{cells_across_radius:5000}}],previews),/budget/);
  assert.deepEqual(objectMeshSeeds([{shape:"cylinder",mesh:{enabled:false,cells_across_radius:8}}],previews),[[],[],[]]);
  console.log("Per-object rod mesh JS/Python seed parity: PASS");
}


// Script-generated child names and independent saved mesh overrides.
{
  const source='const args={}; function generate(){return [{shape:"cylinder",material:"m",start:[0,0,0],stop:[0,0,10],radius:4},{shape:"cylinder",name:"cylinder-custom",material:"m",start:[20,0,0],stop:[20,0,10],radius:4,mesh:{resolution_mm:1}},{shape:"cylinder",material:"m",start:[40,0,0],stop:[40,0,10],radius:4},{shape:"box",name:"boom",material:"m",start:[0,0,0],stop:[1,1,1]}]}';
  const instance={name:"directors",script:"arr",mesh:{cells_across_radius:8},mesh_overrides:{"cylinder-custom":{resolution_mm:.25},"cylinder-3":{enabled:false},"absent-in-this-case":{cells_across_radius:6}}};
  const config={materials:[{name:"m",type:"pec"}],scripts:{arr:{source}},geometry:[instance]};
  const expanded=expandScripts(config,editorRun).geometry;
  assert.deepEqual(expanded.map(g=>g.name),["directors/cylinder-1","directors/cylinder-custom","directors/cylinder-3","directors/boom"]);
  assert.deepEqual(expanded.map(g=>g.mesh),[{cells_across_radius:8},{resolution_mm:.25},{enabled:false},undefined]);
  assert.equal(config.geometry.length,1);
  assert.equal(config.geometry[0].mesh_overrides["absent-in-this-case"].cells_across_radius,6);
  const renamed=expandScripts({...config,geometry:[{...instance,name:"other"}]},editorRun).geometry;
  assert.equal(renamed[1].name,"other/cylinder-custom");
  assert.deepEqual(renamed[1].mesh,{resolution_mm:.25});
  const inherited=expandScripts({...config,geometry:[{...instance,mesh_overrides:{}}]},editorRun).geometry;
  assert.deepEqual(inherited[1].mesh,{resolution_mm:1});
  assert.throws(()=>expandScripts({...config,geometry:[{...instance,mesh_overrides:{"cylinder-1":false}}]},editorRun),/mesh override must be an object/);
  const duplicate={...config,scripts:{arr:{source:source.replace('name:"cylinder-custom"','name:"cylinder-1"')}}};
  assert.throws(()=>expandScripts(duplicate,editorRun),/duplicate name/);
  console.log("Script-generated primitive names and independent mesh overrides: PASS");
}


// XYZ object mesh uses transformed bounds for any primitive, including helices.
{
  const {objectMeshRegions,objectMeshSeeds,setupMesh}=await import("./js/sim/mesh.js");
  const {installGeometry}=await import("./js/sim/model.js");
  const helix={name:"helix",shape:"wire",material:"m",wire_diameter:2,
    points:Array.from({length:73},(_,i)=>[10*Math.cos(i*Math.PI/12),10*Math.sin(i*Math.PI/12),i/2]),
    transform:{rotate_deg:[0,0,90],translate:[7,3,10]},mesh:{resolution_xyz_mm:[1,2,.5]}};
  const sheet={name:"sheet",shape:"box",material:"m",start:[-4,-2,-10],stop:[4,2,-10],mesh:{resolution_xyz_mm:[null,null,1]}};
  const objects=[helix,sheet],installed=objects.map(installGeometry),bounds=installed.map(p=>[p.lo,p.hi]),previews=installed.map(p=>p.preview);
  const regions=objectMeshRegions(objects,bounds);
  const native=py(`
import json,sys
sys.path.insert(0,"antennas")
from mesh_refinement import object_mesh_regions
print(json.dumps(object_mesh_regions(*json.load(sys.stdin))))
`,[objects,bounds]);
  assert.deepEqual(regions,native);
  assert.deepEqual(regions[2][1],[-10.5,-9.5,1]);
  assert.equal(regions[0].length,1);
  assert.deepEqual(objectMeshSeeds(objects,previews),[[],[],[]]);
  const cfg={geometry:objects,mesh:{max_cell_mm:5,max_cells:10000000},domain:{boundary:Array(6).fill("PEC")}};
  const {grid}=setupMesh(cfg,bounds,[],previews,[],[-50,-50,-50],[70,70,70]);
  for(let i=0;i<3;i++){
    const [lo,hi,step]=regions[i][0],lines=grid.lines[i];
    const widths=lines.slice(1).map((v,j)=>v-lines[j]).filter((_,j)=>lines[j]<hi-1e-9&&lines[j+1]>lo+1e-9);
    assert.ok(widths.length&&Math.max(...widths)<=step*(1+1e-9),"XYZ spacing limit "+i);
  }
  assert.throws(()=>objectMeshRegions(objects,bounds,true),/Feature grid/);
  assert.throws(()=>objectMeshRegions([{...helix,mesh:{resolution_xyz_mm:[1,2,0]}}],bounds),/positive or null/);
  assert.throws(()=>objectMeshRegions([{...helix,mesh:{resolution_xyz_mm:[1,2]}}],bounds),/three X\/Y\/Z/);
  assert.deepEqual(objectMeshRegions([{...helix,mesh:{resolution_xyz_mm:[null,null,null]}}],bounds),[[],[],[]]);
  const source='const args={}; function generate(){return [{shape:"wire",name:"coil",material:"m",wire_diameter:2,points:[[0,0,0],[1,2,3]]},{shape:"box",name:"base",material:"m",start:[0,0,-1],stop:[1,1,0]}]}';
  const group={name:"helix",script:"coil",mesh:{resolution_xyz_mm:[1,1,.5]},mesh_overrides:{base:{resolution_xyz_mm:[null,null,.25]}}};
  const expanded=expandScripts({materials:[{name:"m",type:"pec"}],scripts:{coil:{source}},geometry:[group]},editorRun).geometry;
  assert.deepEqual(expanded.map(g=>g.mesh.resolution_xyz_mm),[[1,1,.5],[null,null,.25]]);
  console.log("XYZ object bounding-box mesh and native/browser region parity: PASS");
}

// Runner registry, per-case assignment and the multi-runner scheduler.
{
  const { RunnerRegistry, DEFAULT_REMOTES, dispatch, unschedulable, runnerSlots, validateHealth, remoteJobsAvailable, isGpuRunner, AUTO, BROWSER_ID } = await import("./js/sim/runners.js");
  const mem = (init = {}) => { const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
    return { get: k => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => { m.set(k, JSON.stringify(v)); return true; }, remove: k => m.delete(k) }; };
  const memSession = (init = {}) => { const m = new Map(Object.entries(init));
    return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
  // Fresh profile: just the browser runner.
  let reg = new RunnerRegistry({ local: mem(), session: memSession(), hw: 8 });
  assert.deepEqual(reg.list.map(r => [r.id, r.kind, r.pool, r.perJob]), [[BROWSER_ID, "browser", 8, 2]]);
  assert.equal(runnerSlots(reg.browser()), 4);
  // A fresh profile that is given the defaults gets them after the browser runner; a profile that
  // already has a runner list, or a legacy remote, keeps its own.
  reg = new RunnerRegistry({ local: mem(), session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  assert.deepEqual(reg.list.map(r => [r.id, r.kind, r.url ?? null]), [[BROWSER_ID, "browser", null],
    ["openems-1", "remote", "https://therooftoppri.nz/openems-1"], ["openems-2", "remote", "https://therooftoppri.nz/openems-2"], ["openems-3", "remote", "https://therooftoppri.nz/openems-3"]]);
  assert.deepEqual(DEFAULT_REMOTES.map(r => r.url), [1, 2, 3].map(n => "https://therooftoppri.nz/openems-" + n));
  const seededLocal = mem();
  new RunnerRegistry({ local: seededLocal, session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  reg = new RunnerRegistry({ local: seededLocal, session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  reg.remove("openems-2");
  reg = new RunnerRegistry({ local: seededLocal, session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  assert.deepEqual(reg.list.map(r => r.id), [BROWSER_ID, "openems-1", "openems-3"], "a removed default does not come back");
  reg = new RunnerRegistry({ local: mem({ "radiators.runner.url": "http://10.0.0.5:8765" }), session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  assert.equal(reg.list.length, 2, "a legacy profile keeps its own runner and gets no defaults");
  for (const legacy of [{ "radiators.runner": "browser" }, { "radiators.cpu.browser": { pool: 6 } }]) {
    reg = new RunnerRegistry({ local: mem(legacy), session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
    assert.deepEqual(reg.list.map(r => r.id), [BROWSER_ID], "a browser-only legacy profile stays local");
  }
  reg = new RunnerRegistry({ local: mem({ "radiators.runners": "damaged" }), session: memSession(), hw: 8, seed: DEFAULT_REMOTES });
  assert.deepEqual(reg.list.map(r => r.id), [BROWSER_ID], "a damaged stored list is not replaced by the defaults");
  // Migration of the single-runner settings, including the tab token.
  reg = new RunnerRegistry({
    local: mem({ "radiators.runner": "remote", "radiators.runner.url": "http://10.0.0.5:8765/", "radiators.cpu.remote": { perJob: 4 }, "radiators.cpu.browser": { pool: 6, perJob: 3 } }),
    session: memSession({ "radiators.runner.session-token": JSON.stringify({ url: "http://10.0.0.5:8765", token: "tok" }) }), hw: 8 });
  const remote = reg.list.find(r => r.kind === "remote");
  assert.equal(reg.browser().pool, 6); assert.equal(reg.browser().perJob, 3);
  assert.equal(remote.perJob, 4); assert.equal(reg.token(remote.id), "tok");
  assert.deepEqual(reg.list.map(r => r.kind), ["remote", "browser"], "the runner that was selected before keeps priority");
  reg = new RunnerRegistry({ local: mem({ "radiators.runner.url": "http://10.0.0.5:8765" }), session: memSession(), hw: 8 });
  assert.deepEqual(reg.list.map(r => r.kind), ["browser", "remote"], "a browser user is not moved to a stale remote URL");
  assert.equal(runnerSlots(remote, null), 0, "an unreachable remote has no slots");
  assert.equal(runnerSlots(remote, { ncpu: 16 }), 4);
  // A GPU runner schedules on GPU slots only: no ncpu, no free_cpu, ncpu_per_job does not apply.
  const gpuHealth = { api_version: 1, detached_jobs: true, batch_submission: true, engine_type: "gpu", slots: 3, free_slots: 1,
    devices: [{ kind: "gpu", index: 0, slots: 2, free_slots: 1 }, { kind: "gpu", index: 1, slots: 1, free_slots: 0 }] };
  assert.equal(validateHealth(gpuHealth), gpuHealth);
  assert.ok(isGpuRunner(gpuHealth));
  for (const perJob of [1, 8, 64]) {
    assert.equal(runnerSlots({ kind: "remote", perJob }, gpuHealth), 3, "ncpu_per_job does not change GPU slots");
    assert.equal(remoteJobsAvailable(gpuHealth, perJob), 1);
  }
  assert.throws(() => validateHealth({ ...gpuHealth, devices: [{ kind: "gpu", index: 0, slots: 1, free_slots: 2 }] }), /GPU capacity/);
  assert.throws(() => validateHealth({ api_version: 1, detached_jobs: true, batch_submission: true, devices: [] }), /CPU capacity/, "a CPU runner still needs ncpu / free_cpu");
  assert.equal(remoteJobsAvailable({ ncpu: 16, free_cpu: 6, devices: [] }, 2), 3);
  // Persistence: the list survives a reload, tokens stay in the tab session only.
  const local = mem(), session = memSession();
  reg = new RunnerRegistry({ local, session, hw: 4 });
  const a = reg.add("remote"), b = reg.add("remote");
  assert.notEqual(a.id, b.id);
  assert.equal(reg.add("browser"), reg.browser(), "only one browser runner");
  reg.update(a.id, { url: "https://a.example.com", name: "Lab A" });
  reg.setToken(a.id, " secret ");
  assert.ok(!JSON.stringify(local.get("radiators.runners")).includes("secret"), "tokens never reach localStorage");
  const again = new RunnerRegistry({ local, session, hw: 4 });
  assert.deepEqual(again.list.map(r => r.name), ["Browser", "Lab A", "Remote 2"]);
  assert.equal(again.token(a.id), "secret");
  again.update(a.id, { url: "https://other.example.com" });
  assert.equal(again.token(a.id), "", "a token only applies to the URL it was entered for");
  const c = again.add("remote");
  again.setToken(c.id, "early"); again.update(c.id, { url: "https://c.example.com" });
  assert.equal(again.token(c.id), "early", "a token typed before the URL is kept");
  again.update(c.id, { url: "https://c.example.com/" });
  assert.equal(again.token(c.id), "early", "reformatting the URL keeps the token");
  again.remove(c.id);
  // Assignment follows the runner and falls back to Auto when it is removed.
  reg.assign("proj", "case-1", a.id); reg.assign("proj", "case-2", BROWSER_ID);
  assert.equal(reg.assignedRunner("proj", "case-1"), a.id);
  assert.equal(reg.assignedRunner("proj", "case-3"), AUTO);
  assert.equal(reg.assignedRunner("other", "case-1"), AUTO);
  reg.remove(a.id);
  assert.equal(reg.assignedRunner("proj", "case-1"), AUTO);
  reg.remove(BROWSER_ID); reg.add("browser");
  assert.equal(reg.assignedRunner("proj", "case-2"), AUTO, "removing a runner forgets its pinned cases");
  reg.assign("proj", "case-2", AUTO);
  assert.equal(reg.assignedRunner("proj", "case-2"), AUTO);
  // The list is kept in priority order (stable for equal priorities).
  reg = new RunnerRegistry({ local: mem(), session: memSession(), hw: 4 });
  const r1 = reg.add("remote"), r2 = reg.add("remote");
  assert.deepEqual(reg.list.map(r => r.id), [BROWSER_ID, r1.id, r2.id]);
  reg.update(r2.id, { priority: 5 }); reg.update(r1.id, { priority: "-1" });
  assert.deepEqual(reg.list.map(r => r.id), [r2.id, BROWSER_ID, r1.id]);
  reg.update(r1.id, { priority: 500 });
  assert.equal(reg.get(r1.id).priority, 99);
  // Garbage in storage cannot break the list.
  reg = new RunnerRegistry({ local: mem({ "radiators.runners": [null, { id: "x", kind: "nope" }, { id: "ok", kind: "browser", pool: -3, perJob: 99, engine: "bad" }] }), session: memSession(), hw: 4 });
  assert.deepEqual(reg.list.map(r => [r.id, r.pool, r.perJob, r.engine]), [["ok", 4, 4, "cpu"]]);

  // Scheduler: pinned cases keep to their runner, auto cases spread by free capacity.
  const q = n => Array.from({ length: n }, (_, i) => ({ id: "c" + i, runnerId: AUTO }));
  let queue = q(6);
  let out = dispatch(queue, [{ id: "a", ready: true, free: 2 }, { id: "b", ready: true, free: 4 }]);
  const count = id => out.find(g => g.runnerId === id)?.items.length ?? 0;
  assert.equal(count("a"), 2); assert.equal(count("b"), 4); assert.equal(queue.length, 0);
  queue = q(4); out = dispatch(queue, [{ id: "a", ready: true, free: 4 }, { id: "b", ready: true, free: 4 }]);
  assert.equal(count("a"), 2); assert.equal(count("b"), 2, "equal runners share the queue equally");
  queue = [...q(3), { id: "p1", runnerId: "a" }, { id: "p2", runnerId: "a" }];
  out = dispatch(queue, [{ id: "a", ready: true, free: 2 }, { id: "b", ready: true, free: 2 }]);
  assert.deepEqual(out.find(g => g.runnerId === "a").items.map(i => i.id).sort(), ["p1", "p2"], "pinned cases take their runner first");
  assert.equal(count("b"), 2); assert.deepEqual(queue.map(i => i.id), ["c2"], "the rest waits for a free slot");
  queue = q(5); out = dispatch(queue, [{ id: "a", ready: true, free: 2, priority: 0 }, { id: "b", ready: true, free: 3, priority: 1 }]);
  assert.equal(count("b"), 3, "the higher priority runner fills first"); assert.equal(count("a"), 2, "and the rest spills over");
  queue = q(2); out = dispatch(queue, [{ id: "a", ready: true, free: 8, priority: 0 }, { id: "b", ready: true, free: 1, priority: 1 }]);
  assert.equal(count("b"), 1); assert.equal(count("a"), 1);
  queue = q(2); out = dispatch(queue, [{ id: "a", ready: false, free: 3 }, { id: "b", ready: true, free: 1 }]);
  assert.equal(count("a"), 0, "an unavailable runner gets nothing"); assert.equal(queue.length, 1);
  queue = [{ id: "p", runnerId: "a" }, ...q(1)];
  assert.deepEqual(unschedulable(queue, [{ id: "a", ready: false, slots: 0 }, { id: "b", ready: true, slots: 2 }]).map(i => i.id), ["p"]);
  assert.deepEqual(unschedulable(queue, [{ id: "a", ready: false, slots: 0 }, { id: "b", ready: false, slots: 0 }]).map(i => i.id), ["p", "c0"]);
  console.log("Runner registry, assignment and scheduler: PASS");
}

// Rounded outer corner stays on the radius sphere; inside miter is bounded.
{
  const g={shape:"wire",points:[[0,0,-100],[0,0,0],[1,0,0]],wire_diameter:.5};
  const {positions,indices}=tessellate(g);
  assert.ok(positions.every(Number.isFinite));
  assert.ok(indices.every(i=>i<positions.length/3));
  const offset=(WIRE_SIDES*CAP_RINGS+1)*3;
  for(let j=0;j<WIRE_SIDES;j++){
    const k=offset+j*3;
    assert.ok(Math.hypot(...positions.slice(k,k+3))<=.25*Math.SQRT2+1e-6);
  }
  const inner={...g,wire_diameter:.25,priority:20};
  assert.equal(concentricWireInterior(g,[inner]),inner);
  assert.equal(concentricWireInterior(inner,[g]),null);
  assert.equal(materialOpacity({type:"dielectric"}),.45);
  assert.equal(materialOpacity({type:"pec",editor_opacity:0}),0);
  assert.equal(materialOpacity({type:"pec",editor_opacity:.7}),.7);
}

// Diagnostic-only uniform grid can count beyond the production axis cap.
{
  const {setupMesh}=await import("./js/sim/mesh.js");
  const cfg={mesh:{grid_mode:"uniform",uniform_step_mm:1,max_cells:1000},domain:{}};
  const args=[cfg,[],[],[],[],[0,0,0],[2600,2,2]];
  assert.throws(()=>setupMesh(...args),/too many intervals/);
  const m=setupMesh(...args,{diagnostic:true});
  assert.deepEqual(m.counts,[2600,2,2]);assert.equal(m.cells,10400);
  assert.match(m.solverLimit,/too many intervals/);
}

// Wire radius checks are transverse to the individual world-space segments.
{
  const fine=Array.from({length:161},(_,i)=>-20+i*.25),coarse=[-20,-10,0,10,20];
  const axes=[fine,fine,coarse];
  const vertical=wireTransverseResolution([[0,0,-15],[0,0,15]],.9,axes);
  assert.ok(vertical.projected<=.25+1e-9,"axial Z spacing must not trigger a radius warning");
  const bent=wireTransverseResolution([[0,0,-15],[0,0,0],[10,0,0]],.9,axes);
  assert.equal(bent.axis,2);assert.equal(bent.segment,1);assert.equal(bent.projected,10);
  const tilted=wireTransverseResolution([[0,0,0],[.1,0,10]],.9,axes);
  assert.ok(tilted.projected<.9,"almost axial cells contribute only their transverse projection");
}

 // Coaxial port PEC export includes the actual native-style material shells
 // and radial excitation, but does not enable unsupported browser S-parameters.
 {
   const cfg=resolveCase(MONOPOLE_FIXTURE,MONOPOLE_FIXTURE.parameters);
   cfg.materials.push({name:"pe",type:"dielectric",epsilon:2.3});
   cfg.ports=[{id:1,type:"coaxial",start:[0,0,-20],stop:[0,0,-5],propagation_direction:"z",metal_material:"pec-metal",dielectric_material:"pe",inner_radius:.5,outer_inner_radius:1.5,outer_radius:2,radial_mesh_mm:.25,feed_shift_mm:2,measurement_shift_mm:8,excite:true}];
   assert.throws(()=>buildModel(cfg),/coaxial ports are not supported/);
   const preview=buildModel(cfg,{validationOnly:true});
   assert.match(preview.xml,/<Cylinder Priority="5" Radius="0.5">/);
   assert.match(preview.xml,/<CylindricalShell Priority="5" Radius="1.75" ShellWidth="0.5">/);
   assert.match(preview.xml,/<CylindricalShell Priority="4" Radius="1" ShellWidth="1">/);
   assert.match(preview.xml,/Excite="1,1,0"/);
   assert.ok(preview.xml.includes("&lt;1.5"));
   assert.ok(!preview.xml.includes("port_resist_1"));
   assert.deepEqual(preview.counts,buildModel(cfg,{meshOnly:true}).counts);
   assert.deepEqual(preview.portAudit,[]);
 }

// PEC ownership is a display-only interpretation of the native edge graph.
// Nested dielectric must never cause a lower-priority PEC edge to be assigned.
{
  const {attributePEC}=await import("./js/sim/pec-owners.js");
  const data={positions:Float32Array.from([0,0,0,0,0,1,1,0,0,1,0,1,1.6,0,0,1.6,0,1]),indices:Uint32Array.from([0,1,2,3,4,5]),pointCount:6};
  const geometry=[{shape:"wire",material:"metal",points:[[0,0,0],[0,0,2]],wire_diameter:3.5,priority:20},{shape:"wire",material:"pe",points:[[0,0,0],[0,0,2]],wire_diameter:2.95,priority:30},{shape:"wire",material:"metal",points:[[0,0,0],[0,0,2]],wire_diameter:.9,priority:40}];
  const {groups}=attributePEC(data,{geometry,materials:[{name:"metal",type:"pec"},{name:"pe",type:"dielectric"}]});
  assert.deepEqual([...groups.find(g=>g.owner===2).edges],[0,1]);
  assert.deepEqual([...groups.find(g=>g.owner===0).edges],[4,5]);
  assert.deepEqual([...groups.find(g=>g.owner===-1).edges],[2,3]);
  assert.deepEqual([...data.indices],[0,1,2,3,4,5]);
}
