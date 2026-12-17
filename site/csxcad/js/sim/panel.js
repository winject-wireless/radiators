// Simulation panel: runs the cases of the current document on the configured runners
// (runners.js; the browser openEMS wasm build or remote runners), shows progress and results.
import { OpenEMS } from "../../vendor/openems/openems.js";
import { buildModel } from "./model.js";
import { decodePEC, buildPECVolume } from "./pec-view.js";
import { attributePEC } from "./pec-owners.js";
import { runSimulation, summarize, hasValidS11 } from "./run.js";
import { lineChart, polarChart, smithChart } from "./plot.js";
import { makeZip, openZip } from "./zip.js";
import { resolveCase, sameResolvedInput } from "../params.js";
import { diagnosticFrame } from "./probe-playback.js";
import { updateSolverDiagnostics } from "./diagnostics.js";
import { registerServiceWorker, isolationUnavailableReason, storage } from "../platform.js";
import { RemoteRunner, remoteEndpoint } from "./remote.js";
import { RunnerRegistry, DEFAULT_REMOTES, AUTO, runnerSlots, isGpuRunner, remoteJobsAvailable, validateHealth, dispatch, unschedulable } from "./runners.js";
import { renderRunnersPanel } from "./runners-panel.js";
import { ProgressParser } from "../../vendor/openems/openems-core.js";

const noSession={getItem:()=>null,setItem(){},removeItem(){}};
// Automated browsers (the smoke tests) start from the browser runner only, so they never poll the default remotes.
export const registry=new RunnerRegistry({seed:navigator.webdriver?[]:DEFAULT_REMOTES,local:storage,session:(()=>{try{return globalThis.sessionStorage??noSession;}catch{return noSession;}})(),hw:navigator.hardwareConcurrency||4});
const sim = {
  active:new Map(), running: false, stage: "", progress: null, log: [], error: null,
  ems: null, model: null, startedAt: 0, aborting: false, stopTimer: null,
};
let ui = null; // live DOM refs of the rendered panel
let resultLogUI=null;
const logExpanded=new Map();
const validationLogs=new Map();
let pecTask=null;

const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
};
const appendChildren = (parent, ...children) => parent.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
const ghz = f => `${+(f / 1e9).toFixed(4)} GHz`;
const fmt = (v, d = 2) => v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d);

// The solver blocks its host worker, so every concurrent pthread must already be
// loaded. Field dumps keep a second team (one thread per 1024 face nodes), plus
// a writer. The CPU engine also starts temporary gather/energy threads while
// the engine and dump teams are still alive.
// A suspended page loses its GPU device (Android Chrome does this when the
// screen turns off), so keep the screen on while a browser simulation runs.
// The browser releases the lock when the page is hidden; take it again when the
// page returns, and give it up when the run ends.
function keepAwake() {
  let lock = null, done = false;
  const take = async () => {
    if (done || document.visibilityState !== "visible" || !navigator.wakeLock) return;
    try {
      const next = await navigator.wakeLock.request("screen");
      // The run may have ended while the request was pending.
      if (done) await next.release(); else lock = next;
    } catch { /* denied or unsupported */ }
  };
  document.addEventListener("visibilitychange", take);
  take();
  return () => { done = true; document.removeEventListener("visibilitychange", take); lock?.release().catch(() => {}); };
}

function workerPoolSize(model, engine, requested) {
  const threads = Math.min(requested, navigator.hardwareConcurrency || requested);
  const [a, b] = model.counts.map(n => n + 1).sort((x, y) => y - x);
  const diagnosticNodes=Math.max(0,...(model.diagnosticObjects??[]).filter(p=>p.type==="field_dump").map(p=>model.counts.reduce((n,c,k)=>n*(p.stop[k]===p.start[k]?1:Math.ceil((c+1)/p.sub[k])),1)));
  const dumpHelpers = Math.max(0, Math.min(threads, Math.floor(Math.max(a*b,diagnosticNodes) / 1024)) - 1);
  const runtime = threads + dumpHelpers + 2; // writer and abort watcher
  if (engine !== "cpu") return runtime;
  // CPU operator setup also builds six components concurrently on small teams.
  return Math.max(6, runtime + threads - 1);
}

// Persistent results are keyed by the complete resolved simulation input, not
// the sweep index or filename. Increment the store version when solver/model
// output compatibility changes. IndexedDB stores large patterns without the
// small synchronous localStorage quota.
let runs = new Map(), caseStates = new Map(), cacheAttempts = new Map();
// Bundled examples are displayable even when IndexedDB or the solver build tag is unavailable.
const bundledResults = new Map();
const CACHE_DB = "radiators-csxcad-results", CACHE_STORE = "resolved-v1", PROJECT_STORE = "projects-v1";
const INDEX_STORE = "cache-index-v1", DB_VERSION = 3;
// Every stored result is keyed by this model version, so any change to the
// mesher, the model builder or the wasm solver invalidates results by itself,
// without hand-written per-change key prefixes. Bump it when browser results
// are no longer comparable with the previous build's.
const MODEL_VERSION = "m3";
// Keep the store bounded: patterns are megabytes each and the origin's quota
// is shared with drafts and projects. Least-recently-used entries go first.
const CACHE_MAX_ENTRIES = 120, CACHE_MAX_BYTES = 192 << 20;
let dbPromise;
function resultDB() {
  if (!dbPromise) dbPromise = new Promise((resolve,reject)=>{
    if (!globalThis.indexedDB) { reject(Error("IndexedDB unavailable")); return; }
    const req=indexedDB.open(CACHE_DB,DB_VERSION);
    req.onupgradeneeded=e=>{
      const db=req.result;
      if(!db.objectStoreNames.contains(CACHE_STORE))db.createObjectStore(CACHE_STORE);
      if(!db.objectStoreNames.contains(PROJECT_STORE))db.createObjectStore(PROJECT_STORE);
      if(!db.objectStoreNames.contains(INDEX_STORE))db.createObjectStore(INDEX_STORE);
      // Results written before version 3 use the old unversioned keys and can
      // never be read again; drop them instead of leaving them in the quota.
      if(e.oldVersion<3)req.transaction.objectStore(CACHE_STORE).clear();
    };
    req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>{db.close();dbPromise=null;};resolve(db);};
    req.onerror=()=>reject(req.error);
    req.onblocked=()=>reject(Error("Result cache blocked by another tab"));
  }).catch(e=>{dbPromise=null;throw e;});
  return dbPromise;
}
// The openEMS wasm build identifies itself in BUILD-INFO.txt; a rebuilt solver
// must not return results recorded by the previous one.
let solverTagPromise;
function solverTag() {
  // Never memoize a failure: a single offline moment would otherwise key every
  // result of the session as "solver-unknown" and strand them. BUILD-INFO.txt
  // is in the service worker's precached shell, so this works offline too.
  if(!solverTagPromise)solverTagPromise=(async()=>{
    const r=await fetch(new URL("../../vendor/openems/BUILD-INFO.txt",import.meta.url),{cache:"no-cache"});
    if(!r.ok)throw Error("BUILD-INFO.txt HTTP "+r.status);
    const commits=(await r.text()).split("\n").map(l=>l.trim().split(/\s+/).pop()).filter(v=>/^[0-9a-f]{40}$/.test(v));
    if(!commits.length)throw Error("BUILD-INFO.txt has no build commits");
    return commits.join("").slice(0,16);
  })().catch(e=>{solverTagPromise=null;throw e;});
  return solverTagPromise;
}
async function digest(text) {
  const bytes=new TextEncoder().encode(text);
  if(globalThis.crypto?.subtle?.digest){
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    return [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,"0")).join("");
  }
  // Insecure contexts have no WebCrypto: a non-cryptographic 64-bit digest
  // with the length still separates distinct configs within one browser.
  let a=0x811c9dc5,b=0x01000193;
  for(const byte of bytes){a=(a^byte)*16777619>>>0;b=(b+byte+(b<<3))>>>0;}
  return a.toString(16).padStart(8,"0")+b.toString(16).padStart(8,"0")+"-"+bytes.length;
}
// A short, bounded key: the full resolved config lives in the value, so a
// polyhedron-heavy model no longer becomes a multi-megabyte primary key.
async function cacheStorageKey(key) {
  return MODEL_VERSION+":"+await solverTag()+":"+await digest(key);
}
async function touchIndex(db,id,patch) {
  await new Promise(resolve=>{
    const tx=db.transaction(INDEX_STORE,"readwrite"),store=tx.objectStore(INDEX_STORE);
    const req=store.get(id);
    // Always record the entry: one whose index write was lost would otherwise
    // be invisible to eviction and to the reported cache size forever.
    req.onsuccess=()=>store.put({bytes:0,...req.result,...patch,id},id);
    tx.oncomplete=tx.onerror=tx.onabort=()=>resolve();
  });
}
function indexEntries(db) {
  return new Promise((resolve,reject)=>{
    const req=db.transaction(INDEX_STORE,"readonly").objectStore(INDEX_STORE).getAll();
    req.onsuccess=()=>resolve(req.result||[]);
    req.onerror=()=>reject(req.error);
  });
}
async function evictOldest(db) {
  const entries=(await indexEntries(db)).sort((a,b)=>(b.usedAt||0)-(a.usedAt||0));
  let bytes=0,drop=[];
  for(const [i,entry] of entries.entries()){
    bytes+=entry.bytes||0;
    if(i>=CACHE_MAX_ENTRIES||(i>0&&bytes>CACHE_MAX_BYTES))drop.push(entry.id);
  }
  if(!drop.length)return 0;
  await new Promise(resolve=>{
    const tx=db.transaction([CACHE_STORE,INDEX_STORE],"readwrite");
    for(const id of drop){tx.objectStore(CACHE_STORE).delete(id);tx.objectStore(INDEX_STORE).delete(id);}
    tx.oncomplete=tx.onerror=tx.onabort=()=>resolve();
  });
  return drop.length;
}
// Cached results and their index, for the "Clear cached results" action.
export async function resultCacheUsage() {
  const entries=await indexEntries(await resultDB());
  return {count:entries.length,bytes:entries.reduce((n,e)=>n+(e.bytes||0),0)};
}
export async function clearResultCache() {
  // start() holds a reference to `runs`; replacing it mid-sweep cancels the
  // run and orphans results that were already computed.
  if(sim.running)throw Error("A simulation is running. Stop it before clearing cached results.");
  const db=await resultDB();
  const {count,bytes}=await resultCacheUsage();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction([CACHE_STORE,INDEX_STORE],"readwrite");
    tx.objectStore(CACHE_STORE).clear();tx.objectStore(INDEX_STORE).clear();
    tx.oncomplete=()=>resolve();
    tx.onerror=tx.onabort=()=>reject(tx.error||Error("Clearing the result cache was aborted"));
  });
  runs=new Map();cacheAttempts=new Map();
  return {count,bytes};
}
async function cacheGet(key) {
  const db=await resultDB(),id=await cacheStorageKey(key);
  const entry=await new Promise((resolve,reject)=>{
    const req=db.transaction(CACHE_STORE,"readonly").objectStore(CACHE_STORE).get(id);
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  if(entry)await touchIndex(db,id,{usedAt:Date.now()}); // least-recently-used order
  return entry;
}
async function cachePut(key, run, { overwrite=true }={}) {
  const db=await resultDB(),id=await cacheStorageKey(key);
  const value={result:run.result,frequency:run.frequency,log:run.log,remoteJobId:run.remoteJobId,runnerId:run.runnerId,runnerUrl:run.runnerUrl,runnerName:run.runnerName,config:JSON.parse(key),savedAt:Date.now()};
  const bytes=JSON.stringify(value).length;
  const written=await new Promise((resolve,reject)=>{
    const tx=db.transaction(CACHE_STORE,"readwrite");
    let done=false;
    tx.oncomplete=()=>resolve(done);
    tx.onerror=tx.onabort=()=>reject(tx.error||Error("Result cache write aborted"));
    const store=tx.objectStore(CACHE_STORE);
    const put=()=>{store.put(value,id);done=true;};
    if(overwrite)put();else{const request=store.getKey(id);request.onsuccess=()=>{if(request.result===undefined)put();};}
  });
  if(written){
    await touchIndex(db,id,{bytes,usedAt:Date.now()});
    await evictOldest(db);
  }
  return written;
}
// Each distinct template is a locally saved revision; saving the same template
// updates its timestamp and selected case, never deletes another revision.
export async function saveLocalProject(doc, caseIndex=0, label="") {
  const serialized=JSON.stringify(doc), key=label?JSON.stringify([label,serialized]):serialized, db=await resultDB();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction(PROJECT_STORE,"readwrite");
    tx.oncomplete=()=>resolve();
    tx.onerror=tx.onabort=()=>reject(tx.error||Error("Project save aborted"));
    tx.objectStore(PROJECT_STORE).put({doc:JSON.parse(serialized),caseIndex,label,savedAt:Date.now()},key);
  });
}
export async function listLocalProjects() {
  const db=await resultDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(PROJECT_STORE,"readonly");
    const projects=[];
    const req=tx.objectStore(PROJECT_STORE).openCursor();
    req.onsuccess=()=>{
      const cursor=req.result;
      if(cursor){projects.push({...cursor.value,key:cursor.primaryKey});cursor.continue();}
    };
    tx.oncomplete=()=>resolve(projects.sort((a,b)=>b.savedAt-a.savedAt));
    tx.onerror=tx.onabort=()=>reject(tx.error||Error("Project list read aborted"));
  });
}
// Delete exactly one saved revision (including labeled imports). Results use a
// separate, shared resolved-input cache and must not be deleted with a snapshot.
export async function deleteLocalProject(key) {
  if(typeof key!=="string"||!key)throw Error("Invalid local project key");
  const db=await resultDB();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction(PROJECT_STORE,"readwrite");
    tx.oncomplete=()=>resolve();
    tx.onerror=tx.onabort=()=>reject(tx.error||Error("Project deletion aborted"));
    tx.objectStore(PROJECT_STORE).delete(key);
  });
}
// Imported results are stored under their own exact resolved input, never
// attached to whichever unrelated project happens to be open.
function importedConfig(cfg){
  if(cfg?.schema_version!==2||!Array.isArray(cfg.geometry)||!Array.isArray(cfg.materials)||!Number.isFinite(cfg.excitation?.center_hz))
    throw Error("Result does not contain a supported schema v2 input configuration");
  const doc=structuredClone(cfg);doc.units??="mm";doc.ports??=[];
  return doc;
}
function importedTemplate(cfg){
  if(cfg?.schema_version!==2||!Array.isArray(cfg.geometry)||!Array.isArray(cfg.materials))
    throw Error("Result does not contain a supported schema v2 project template");
  const doc=structuredClone(cfg);doc.units??="mm";doc.ports??=[];
  return doc;
}
function decodeImportedResult(data){
  const {editor_template_config,editor_resolved_config,editor_case_index,...result}=data??{};
  const resolved=importedConfig(editor_resolved_config??result.input_config);
  const doc=editor_template_config==null?resolved:importedTemplate(editor_template_config);
  const caseIndex=editor_template_config==null?0:Math.max(0,Math.trunc(Number(editor_case_index)||0));
  if(!hasValidS11(result)||!Array.isArray(result.patterns)||!Array.isArray(result.s11.frequency_hz)||
      !["real","imag","phase_deg","vswr"].every(k=>Array.isArray(result.s11[k])&&result.s11[k].length===result.s11.frequency_hz.length))
    throw Error("Result has incomplete or invalid frequency response");
  importedConfig(result.input_config);
  const key=JSON.stringify(resolveCase(resolved,{}));
  const run={result,frequency:result.patterns.findIndex(p=>p?.record?.radiation_valid),log:[]};
  return {doc,resolved,caseIndex,key,run};
}
async function importOneResult(data,{overwrite=false,approve=()=>true}={}){
  const {doc,resolved,caseIndex,key,run}=decodeImportedResult(data);
  if(!approve(doc)||(!sameResolvedInput(doc,resolved)&&!approve(resolved)))throw Error("Result import cancelled");
  const written=await cachePut(key,run,{overwrite});
  return {doc,caseIndex,written};
}
export async function importResultArchive(file,{overwrite=false,approve=()=>true}={}){
  const files=await openZip(file);
  const manifestFile=[...files.keys()].find(n=>n.split("/").pop()==="manifest.json");
  const manifest=manifestFile?await files.get(manifestFile)():null;
  const folder=manifestFile?.slice(0,manifestFile.lastIndexOf("/")+1)??"";
  const templateFile=folder+"project.json";
  const project=files.has(templateFile)?await files.get(templateFile)():null;
  const entries=Array.isArray(manifest?.cases)
    ?manifest.cases.filter(c=>c?.file).map(c=>({name:files.has(folder+c.file)?folder+c.file:c.file,label:c.label||c.id||c.file}))
    :[...files.keys()].filter(n=>n.endsWith(".result.json")).map(name=>({name,label:name.split("/").pop()}));
  if(!entries.length)throw Error("No simulation result JSON files found in ZIP");
  // A source template may contain parameter expressions in excitation and geometry.
  if(project&&(project.schema_version!==2||!Array.isArray(project.geometry)||!Array.isArray(project.materials)))
    throw Error("ZIP project.json is not a supported schema v2 template");
  if(project&&!approve(project))throw Error("Result import cancelled");
  let imported=0,kept=0,first=null,firstCaseIndex=0;
  const errors=[];
  for(const entry of entries){
    try{
      const read=files.get(entry.name);if(!read)throw Error("Result file missing");
      const {doc,caseIndex,written}=await importOneResult(await read(),{overwrite,approve});
      if(written)imported++;else kept++;
      if(!first){first=doc;firstCaseIndex=caseIndex;}
      // Legacy exports lack a source template. Save each resolved case as
      // its own project with an archive/case label for later review.
      if(!project)await saveLocalProject(doc,caseIndex,(manifest?.simulation||file.name||"Sweep")+" · "+entry.label);
    }catch(e){errors.push(entry.name+": "+e.message);}
  }
  if(!first)throw Error(errors[0]||"No valid results in ZIP");
  if(project)await saveLocalProject(project);
  return {doc:project??first,caseIndex:firstCaseIndex,imported,kept,errors,grouped:!!project};
}
// Bundled results use the same exact resolved-input cache key and never replace local runs.
export async function seedExampleResult(data){
  const {doc,key,run}=decodeImportedResult(data);
  bundledResults.set(key,run);
  let written=false;
  try { written=await cachePut(key,run,{overwrite:false}); } catch { /* memory fallback remains available */ }
  return {doc,written};
}
export async function importResultFile(data, options={}){
  const {doc,caseIndex,written}=await importOneResult(data,options);
  await saveLocalProject(doc,caseIndex);
  return {doc,caseIndex,imported:written?1:0,kept:written?0:1,errors:[],grouped:false};
}
export function clearResults() {
  if (sim.running) stop();
  runs=new Map();caseStates=new Map();cacheAttempts=new Map();logExpanded.clear();validationLogs.clear();
}
export const caseRunState = id => caseStates.get(id);
export const resultFor = id => runs.get(id);

// Called as the document resolves (including asynchronous geometry scripts).
// Only exact config matches are restored; in-flight simulations take priority.
export async function restoreResults(ctx) {
  const target=runs, states=caseStates, attempts=cacheAttempts;
  const jobs=[];
  for(const c of ctx.getCases()){
    if(!c.config)continue;
    const key=JSON.stringify(c.config);
    if(target.get(c.id)?.key===key || attempts.get(c.id)===key)continue;
    if(["queued","running"].includes(states.get(c.id)?.status))continue;
    attempts.set(c.id,key);
    jobs.push({id:c.id,key});
  }
  if(!jobs.length)return;
  const cached=await Promise.all(jobs.map(async j=>{
    let entry;
    try { entry=await cacheGet(j.key); } catch { /* bundled result does not depend on storage */ }
    if(!entry){
      entry=bundledResults.get(j.key);
      if(!entry){
        const resolved=JSON.parse(j.key);
        for(const [sourceKey,bundle] of bundledResults){
          if(sameResolvedInput(resolved,JSON.parse(sourceKey))){entry=bundle;break;}
        }
      }
    }
    return {...j,entry};
  }));
  if(runs!==target)return;
  const current=new Map(ctx.getCases().filter(c=>c.config).map(c=>[c.id,JSON.stringify(c.config)]));
  let changed=false;
  for(const {id,key,entry} of cached){
    if(!entry?.result || current.get(id)!==key || attempts.get(id)!==key ||
      target.get(id)?.key===key || ["queued","running"].includes(states.get(id)?.status))continue;
    if(!hasValidS11(entry.result)){states.set(id,{status:"failed",key,error:"Cached simulation has no valid S11. Check feed excitation and rerun."});changed=true;continue;}
    target.set(id,{result:entry.result,key,frequency:entry.frequency,log:entry.log,remoteJobId:entry.remoteJobId,runnerId:entry.runnerId,runnerUrl:entry.runnerUrl,runnerName:entry.runnerName,cached:true});
    states.set(id,{status:entry.result.postprocessing_incomplete?"partial":"done",key});changed=true;
  }
  if(changed)ctx.refresh();
}

// ---- runners: configured in the Runners tab (runners.js), used here to place cases
const healthNote = new Map(), healthAt = new Map(), needsToken = new Map();
let currentSlug = "", nextPoll = 0, pollTimer = 0, runnersUI = null, recoveryCtx = null;
function runnerState(r) {
  if (r.enabled === false) return { ready: false, slots: 0, note: "Runner disabled in the Runners tab" };
  if (r.kind === "browser") {
    const why = OpenEMS.unsupportedReason();
    if(pecTask?.local)return {ready:false,slots:0,note:"Browser PEC generation in progress"};
    return { ready: !why, slots: runnerSlots(r), note: why ? (isolationUnavailableReason() || why) : "" };
  }
  const info = registry.info(r.id);
  if (!info) return { ready: false, slots: 0, note: healthNote.get(r.id) || (r.url ? "Checking runner…" : "Enter runner URL") };
  const slots = runnerSlots(r, info);
  return { ready: slots > 0, slots, note: slots > 0 ? "" : isGpuRunner(info) ? "The runner reports no GPU slots" : `ncpu_per_job exceeds the runner's CPU limit (${info.ncpu})` };
}
// Open slots right now. A CPU remote also needs unallocated CPUs on its host; a GPU remote a free GPU slot.
function liveFree(r, used = 0) {
  const st = runnerState(r);
  if (!st.ready) return 0;
  let n = st.slots - used;
  if (r.kind === "remote") n = Math.min(n, remoteJobsAvailable(registry.info(r.id), r.perJob));
  return Math.max(0, n);
}
async function refreshHealth(id, { maxAge = 0, force = false } = {}) {
  const r = registry.get(id);
  if (r?.kind !== "remote") return;
  const token = registry.token(id).trim();
  if (!r.url) { registry.setHealth(id, null); healthNote.set(id, "Enter runner URL"); return; }
  // No token: ask once (a --demo runner answers); a runner that wants one is not asked again until the URL changes.
  if (force) needsToken.delete(id);
  const locked = needsToken.get(id);
  // Re-probe a locked runner once a minute: it may have been restarted with --demo.
  if (!token && locked?.url === r.url && Date.now() - locked.at < 60000) { registry.setHealth(id, null); healthNote.set(id, "This runner needs an access token"); return; }
  if (maxAge && registry.info(id) && Date.now() - (healthAt.get(id) ?? 0) < maxAge) return;
  const stale = () => { const n = registry.get(id); return !n || n.url !== r.url || registry.token(id).trim() !== token; };
  try {
    const info = validateHealth(await new RemoteRunner(r.url, token).health(8000));
    if (stale()) return;
    registry.setHealth(id, info); healthAt.set(id, Date.now()); healthNote.delete(id);
  } catch (e) {
    if (stale()) return;
    // Only the runner's own "no token" answer: a 403 for the origin or a proxy is shown as it is.
    if (!token && e.status === 403 && /Authorization header missing/.test(e.message)) { needsToken.set(id, { url: r.url, at: Date.now() }); healthNote.set(id, "This runner needs an access token"); }
    else healthNote.set(id, e.message);
    registry.setHealth(id, null);
  }
}
// Remote capacity is shown on both tabs, so poll while either is on the page.
function schedulePoll() {
  clearTimeout(pollTimer);
  if (!registry.list.some(r => r.kind === "remote" && r.enabled !== false)) return;
  pollTimer = setTimeout(async () => {
    if (!(ui?.box.isConnected || runnersUI?.box.isConnected)) return;
    nextPoll = Date.now() + 3000;
    await Promise.all(registry.list.filter(r => r.kind === "remote" && r.enabled !== false).map(r => refreshHealth(r.id)));
    updateProgress(); runnersUI?.update();
    if(recoveryCtx)void recoverRemote(recoveryCtx).catch(()=>{});
    schedulePoll();
  }, Math.max(0, nextPoll - Date.now()));
}
const eligibleRunners = id => { const a = registry.assignedRunner(currentSlug, id); return a === AUTO ? registry.list : [registry.get(a)].filter(Boolean); };
const canStartCase = id => {
  if (sim.aborting) return false;
  if (sim.running) return !!sim.batch?.canAdd?.(id);
  return eligibleRunners(id).some(r => runnerState(r).ready);
};
const fraction = () => sim.batch ? (sim.batch.finished + [...sim.active.values()].reduce((n,j)=>n+(j.progress?.fraction??0),0)) / sim.batch.total : sim.progress?.fraction ?? 0;
const runnerLabel = r => { const st = runnerState(r); return r.name + (r.enabled === false ? " (disabled)" : st.ready ? "" : r.kind === "browser" ? " (unsupported)" : " (offline)"); };
export const simStatus = () => sim.running ? `${Math.min(99,Math.round(Math.min(1,fraction()) * 100))}%` : [...caseStates.values()].some(s=>s.status==="failed"||s.status==="partial") ? "!" : runs.size ? "✓" : "";

// ctx: { getCase() -> {config?, error?, pending?, id, name}, slug, onBadge(text), notify(msg, isError), openRunners() }
// The Simulation tab only runs cases. Where they run is set in the Runners tab
// (registry) and per case with the runner selector on each case row.
export function renderRunPanel(box, ctx) {
  const c = ctx.getCase();
  const cases = ctx.getCases();
  const sweep = cases.length > 1;
  const pending = cases.some(x=>x.pending);
  currentSlug = ctx.slug();
  recoveryCtx = ctx;
  ctx.onBadge(simStatus());
  const states = registry.list.map(r => runnerState(r));
  const readyCount = states.filter(s => s.ready).length;
  const browser = registry.browser();
  const browserState = browser ? runnerState(browser) : null;
  const browserWhy = browser && browser.enabled !== false && !browserState.ready ? browserState.note : null;
  const isolationBlocked = browserWhy ? isolationUnavailableReason() : null;
  const runBtn = h("button", { type: "button", class: "primary", disabled: !canStartCase(c.id) || !c.config, onclick: () => start(ctx, false, c.id) }, sweep ? "Run case" : "Run");
  const validateBtn = h("button",{type:"button",disabled:!c.config||!pecPreviewAvailable(c),onclick:()=>validateMesh(ctx),title:pecPreviewUnavailableReason(c)||"Generate native PEC edges without time stepping; export VTP."},"Validate mesh / export PEC");
  const anyReady = () => registry.list.some(r => runnerState(r).ready);
  const allBtn = sweep ? h("button", { type: "button", class: "primary", disabled: sim.running || pending || !anyReady() || !cases.some(x=>x.config), onclick: () => start(ctx, true) }, `Run all (${cases.length})`) : null;
  if (sweep) runBtn.classList.remove("primary");
  if (sim.running && allBtn) allBtn.hidden = !sim.batch?.recovery;
  const abortBtn = h("button", { type: "button", hidden: !sim.running, disabled: sim.aborting, onclick: stop, title: "Stop the current simulation and remaining sweep. Completed results are retained." }, sim.aborting ? "Stopping…" : "Stop");
  const bar = h("div", { class: "sim-bar" }, h("div", { class: "sim-bar-fill" }));
  const stats = h("div", { class: "sim-stats" });
  const warningBox = h("div", { class: "note warn", role: "alert", hidden: true });
  const caseList=h("div",{class:"sim-case-list"});
  const counts=h("div",{class:"sim-counts"});
  const countRefs={};
  for(const [key,label] of [["done","Completed"],["running","Running"],["queued","Enqueued"],["other","Other"]]){
    const value=h("strong",{text:"0"});
    counts.append(h("div",{class:"sim-count","data-status":key},value,h("span",{text:label})));
    countRefs[key]=value;
  }
  const caseRows=cases.map(c=>{
    const label=c.label||c.id;
    const state=h("span",{class:"sim-case-state"});
    const percent=h("span",{class:"sim-case-percent"});
    const fill=h("div",{class:"sim-case-fill"});
    const track=h("div",{class:"sim-case-track",role:"progressbar","aria-label":label,"aria-valuemin":0,"aria-valuemax":100},fill);
    const detail=h("div",{class:"sim-case-detail"});
    const runner=h("select",{class:"sim-case-runner","aria-label":"Runner for "+label,title:"Runner for this case. Auto lets any ready runner take it."},
      h("option",{value:AUTO,text:"Auto"}),...registry.list.map(r=>h("option",{value:r.id,text:runnerLabel(r),disabled:r.enabled===false})));
    runner.value=registry.assignedRunner(currentSlug,c.id);
    runner.addEventListener("change",()=>{registry.assign(currentSlug,c.id,runner.value);updateProgress();});
    const startBtn=h("button",{type:"button",class:"sim-case-start small","aria-label":"Start "+c.id,disabled:!c.config,onclick:()=>start(ctx,false,c.id)},"Start");
    const stopBtn=h("button",{type:"button",class:"sim-case-stop small danger","aria-label":"Stop "+c.id,hidden:true,onclick:()=>sim.batch?.stopCase?.(c.id)},"Stop");
    const row=h("div",{class:"sim-case-row","data-case-id":c.id},h("div",{class:"sim-case-top"},h("strong",{class:"sim-case-name",text:label,title:c.id}),runner,state,percent,startBtn,stopBtn),track,detail);
    caseList.append(row);
    return {id:c.id,key:c.config?JSON.stringify(c.config):null,row,state,percent,fill,track,detail,startBtn,stopBtn,runner,available:!!c.config};
  });
  ui = { box, bar, stats, runBtn, abortBtn, warningBox, caseRows, countRefs, counts, caseList, allBtn, allAvailable:!pending&&cases.some(x=>x.config), caseId:c.id };

  const caseLine = c.config
    ? sweep ? `${c.label} · ${cases.length} cases` : "Single case"
    : c.pending ? "Geometry scripts are still running…" : `Cannot simulate: ${c.error}`;
  const runnerLine = h("span",{class:"hint sim-runner-summary"});
  ui.runnerLine = runnerLine;
  box.append(h("div", { class: "form-section sim-run" },
    h("div",{class:"sim-run-head"},h("h3",{text:"Simulation"}),h("span",{class:"hint sim-case-hint",title:c.name||"",text:`${caseLine}${pending&&!c.pending?" · preparing cases":""}`})),
    h("div", { class: "sim-controls" }, h("div",{class:"sim-run-actions"},allBtn,runBtn,validateBtn,abortBtn),
      h("div",{class:"sim-run-options"},runnerLine,h("button",{type:"button",class:"small",onclick:()=>ctx.openRunners?.(),title:"Add, remove and configure runners"},"Runners…"))),
    !readyCount && browserWhy ? h("div", { class: "note warn" },
      h("p", { text: isolationBlocked || "Browser simulation needs cross-origin isolation. The editor is preparing the service worker; it will reload once when ready." }),
      !isolationBlocked ? h("button", { type: "button", onclick: async e => {
        const button = e.currentTarget;
        button.disabled = true;
        button.textContent = "Checking isolation…";
        const error = await registerServiceWorker({ manual: true });
        if (error) { sim.error = error; ctx.refresh(); }
      } }, "Retry isolation") : null,
      h("a", { href: location.href, target: "_blank", rel: "noopener noreferrer" }, "Open editor directly (new tab)")) : null,
    h("div",{class:"sim-queue"},h("div",{class:"sim-queue-title"},"Case progress"),counts,bar,stats,caseList),warningBox,
    sim.cacheWarning ? h("p",{class:"hint",text:sim.cacheWarning}) : null));
  updateProgress();
  schedulePoll();
}

// Runners tab (the list itself is built once; later calls only refresh it).
export function renderRunnersTab(box, ctx) {
  currentSlug = ctx.slug();
  recoveryCtx = ctx;
  runnersUI = renderRunnersPanel(box, ctx, { registry, h, runnerState, refreshHealth,
    recover: () => recoverRemote(ctx), running: () => sim.running, schedulePoll, setError: e => { sim.error = e; } });
  runnersUI.update();
  schedulePoll();
}
function caseView(id,key) {
  const job=sim.active.get(id);
  const state=caseStates.get(id);
  if(!state||state.key!==key)return {status:"idle",progress:0,detail:"Not run"};
  const status=job?.remoteState==="queued"?"queued":state.status;
  const done=status==="done";
  const progress=done||status==="partial"?100:Math.round(100*Math.max(0,Math.min(.99,job?.progress?.fraction??state.progress??0)));
  const runnerName=job?.runnerName??state.runnerName;
  const where=runnerName?runnerName+" · ":"";
  const detail=job?.progress?.timestep!=null
    ? where+"Step "+job.progress.timestep+(job.progress.maxTimesteps?"/"+job.progress.maxTimesteps:"")+" · "+fmt(job.progress.speedMCellsPerSec,1)+" MC/s"
    : where+(job?.stage??state.error??({queued:"Waiting for resources",done:"Result available",partial:"Partial result available",failed:"Simulation failed",stopped:"Stopped",cancelled:"Cancelled",idle:"Not run"})[status]??"Preparing");
  return {status,progress,detail,job};
}
function updateResultLog() {
  const ref=resultLogUI;
  if(!ref?.pre.isConnected)return;
  const job=sim.active.get(ref.id), state=caseStates.get(ref.id), run=runs.get(ref.id);
  const validation=validationLogs.get(ref.id);
  const lines=state?.key===ref.key?(job?.log??state.log??(run?.key===ref.key?run.log:null)):run?.key===ref.key?run.log:null;
  const log=lines??(validation?.key===ref.key?validation.log:null)??[];
  const content=log.length?log.join("\n"):(state?.key===ref.key&&state?.error?state.error:"No log captured for this case yet.");
  ref.copy.disabled=!log.length&&!(state?.key===ref.key&&state?.error);
  if(ref.pre.textContent!==content){
    const follow=ref.pre.scrollHeight-ref.pre.scrollTop-ref.pre.clientHeight<24;
    ref.pre.textContent=content;
    if(follow)ref.pre.scrollTop=ref.pre.scrollHeight;
  }
}
function resultLog(caseId,key) {
  const pre=h("pre",{class:"sim-log","aria-label":"openEMS log for "+caseId});
  const copy=h("button",{type:"button",class:"icon log-copy","aria-label":"Copy openEMS log",title:"Copy openEMS log",disabled:true});
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  const path=document.createElementNS(svg.namespaceURI,"path");path.setAttribute("d","M8 8h12v12H8zM5 16H4V4h12v1");path.setAttribute("fill","none");path.setAttribute("stroke","currentColor");path.setAttribute("stroke-width","1.8");path.setAttribute("stroke-linejoin","round");svg.append(path);copy.append(svg);
  const feedback=h("span",{class:"log-copy-status",role:"status"});
  copy.addEventListener("click",async e=>{
    e.preventDefault();e.stopPropagation();
    const value=pre.textContent;
    try{
      if(navigator.clipboard?.writeText){
        try{await navigator.clipboard.writeText(value);}catch{legacyCopy(value);}
      }else legacyCopy(value);
      feedback.textContent="Copied";
    }catch{feedback.textContent="Copy failed";}
  });
  function legacyCopy(value){
    const field=h("textarea",{"aria-hidden":"true"});field.value=value;
    field.style.cssText="position:fixed;left:-9999px;top:0";document.body.append(field);
    try{field.select();if(!document.execCommand("copy"))throw Error("Clipboard unavailable");}
    finally{field.remove();copy.focus({preventScroll:true});}
  }
  const box=h("details",{class:"sim-log-box result-case-log",open:logExpanded.get(caseId)??false},
    h("summary",{},h("span",{text:"openEMS log · "+caseId}),h("span",{class:"log-copy-actions"},feedback,copy)),pre);
  box.addEventListener("toggle",()=>logExpanded.set(caseId,box.open));
  resultLogUI={id:caseId,key,pre,copy};
  return box;
}
function updateProgress() {
  updateResultLog();
  if (!ui) return;
  const counts={done:0,running:0,queued:0,other:0};
  let sum=0;
  for(const ref of ui.caseRows){
    const v=caseView(ref.id,ref.key);
    if(v.status==="done")counts.done++;else if(v.status==="running")counts.running++;else if(v.status==="queued")counts.queued++;else counts.other++;
    sum+=v.progress;
    ref.row.dataset.status=v.status;
    ref.state.textContent=({done:"Completed",running:"Running",queued:"Enqueued",partial:"Partial",failed:"Failed",stopped:"Stopped",cancelled:"Cancelled",idle:"Not run"})[v.status]??v.status;
    ref.percent.textContent=v.progress+"%";
    ref.fill.style.width=v.progress+"%";
    ref.track.setAttribute("aria-valuenow",String(v.progress));
    ref.detail.textContent=v.detail;
    ref.startBtn.disabled=!ref.available||!canStartCase(ref.id);
    const stoppable=sim.batch?.caseStopState?.(ref.id,ref.key);
    ref.stopBtn.hidden=!stoppable;
    ref.stopBtn.disabled=stoppable!=="ready"||sim.aborting;
    ref.stopBtn.textContent=stoppable==="requested"?"Stopping…":"Stop";
    ref.startBtn.hidden=!!stoppable;
    if(stoppable==="requested")ref.state.textContent="Stopping…";
    const wanted=registry.assignedRunner(currentSlug,ref.id);
    if(ref.runner.value!==wanted&&document.activeElement!==ref.runner)ref.runner.value=wanted;
    ref.runner.disabled=v.status==="running"||v.status==="queued";
    const hasFree=eligibleRunners(ref.id).some(r=>liveFree(r,sim.batch?.inflight.get(r.id)??0)>0);
    const rerun=v.status==="done"||v.status==="partial";
    ref.startBtn.textContent=rerun?"Rerun":!ref.startBtn.disabled&&!hasFree?"Enqueue":"Start";
    ref.startBtn.title=ref.startBtn.disabled?"Case unavailable, already submitted, or no enabled compatible runner":rerun?"Rerun this case (enqueue if runners are busy)":"Start or enqueue this case until runner capacity is available";
  }
  for(const k of Object.keys(counts))ui.countRefs[k].textContent=counts[k];
  const selectedRow=ui.caseRows.find(r=>r.id===ui.caseId);
  ui.runBtn.disabled=!selectedRow?.available||!canStartCase(ui.caseId);
  const selectedFree=eligibleRunners(ui.caseId).some(r=>liveFree(r,sim.batch?.inflight.get(r.id)??0)>0);
  const selectedStatus=selectedRow?caseView(selectedRow.id,selectedRow.key).status:"idle";
  ui.runBtn.textContent=selectedStatus==="done"||selectedStatus==="partial"?"Rerun":!ui.runBtn.disabled&&!selectedFree?"Enqueue":ui.caseRows.length>1?"Run case":"Run";
  const runnerStates=registry.list.map(r=>runnerState(r));
  if(ui.allBtn){
    const remaining=ui.caseRows.filter(r=>r.available&&canStartCase(r.id)&&!["done","partial"].includes(caseView(r.id,r.key).status)).length;
    ui.allBtn.hidden=sim.running&&!sim.batch?.recovery;
    ui.allBtn.disabled=!ui.allAvailable||(sim.running?(!sim.batch?.recovery||!remaining):!runnerStates.some(s=>s.ready));
    ui.allBtn.textContent=sim.running?`Run remaining (${remaining})`:`Run all (${ui.caseRows.length})`;
  }
  const slots=runnerStates.reduce((n,s)=>n+(s.ready?s.slots:0),0);
  ui.runnerLine.textContent=registry.list.length?`${runnerStates.filter(s=>s.ready).length} of ${registry.list.length} runner(s) ready · ${slots} concurrent case(s)`:"No runners configured";
  runnersUI?.update();
  const pct=sim.batch?Math.round(Math.min(1,fraction())*100):Math.round(sum/Math.max(1,ui.caseRows.length));
  ui.bar.firstChild.style.width=pct+"%";
  const el = sim.running ? Math.round((Date.now()-sim.startedAt)/1000):null;
  ui.stats.textContent=sim.batch?`${sim.batch.finished}/${sim.batch.total} finished · ${counts.running} running · ${counts.queued} enqueued · ${el} s`:sim.running?`${sim.stage} · ${el} s`:sim.summary||"";
  const selected=sim.active.get(ui.caseId);
  const message=sim.error||selected?.warning||sim.warning||"";
  ui.warningBox.hidden=!message;
  ui.warningBox.textContent=message;
}

// This uses the pinned solver's actual PEC operator dump, not a voxelization
// of the geometry preview. SetupFDTD deliberately returns 1 for --no-simulation.
// PEC inspection is a local editor tool, not a scheduled simulation case.
// Disabling or removing the browser runner only affects case scheduling.
function pecRunner(c){
  const preferred=sim.active.get(c?.id)?.runnerId??resultFor(c?.id)?.runnerId??
    registry.assignedRunner(currentSlug,c?.id);
  const remotes=registry.list.filter(r=>r.kind==="remote"&&r.enabled!==false&&registry.info(r.id)?.pec_preview===true);
  const exact=remotes.find(r=>r.id===preferred);
  if(exact)return exact;
  if(preferred==="browser"&&!OpenEMS.unsupportedReason()&&!sim.running)return null;
  return remotes[0]??null;
}
export function pecPreviewInProgress(){return !!pecTask;}
export function pecPreviewUnavailableReason(c){
  if(pecTask)return "PEC generation in progress";
  if(pecRunner(c))return "";
  const localBusy=[...sim.active.values()].some(j=>registry.get(j.runnerId)?.kind==="browser"||j.ems);
  if(localBusy||sim.running&&!sim.batch)return "Browser solver busy; use a PEC-capable remote runner";
  const why=OpenEMS.unsupportedReason();
  return why?(isolationUnavailableReason()||why)+"; a remote runner with PEC support is required":"";
}
export function pecPreviewAvailable(c){return !pecPreviewUnavailableReason(c);}
export async function validateMesh(ctx,{download=true}={}) {
  const c=ctx.getCase();
  if(!c.config||!pecPreviewAvailable(c))return;
  const runner=pecRunner(c),browser=registry.browser();
  const task={local:!runner,log:[],ems:null};
  pecTask=task;
  validationLogs.set(c.id,{key:JSON.stringify(c.config),log:task.log});
  ctx.refresh();
  try{
    let data,backend,meshLines;
    if(runner){
      const remote=new RemoteRunner(runner.url,registry.token(runner.id));
      task.remote=remote;
      const config=structuredClone(c.config);
      config.pec_preview=true;
      config.solver={...config.solver,resources:{...config.solver?.resources,cpus:runner.perJob}};
      const result=await remote.run(config,{onStatus:status=>{
        task.log.splice(0,task.log.length,...String(status.log??"").split("\n").slice(-2000));
        if(status.state!==task.state){task.state=status.state;ctx.notify("PEC · "+runner.name+" · "+status.state);}
      }});
      if(result.pec_preview!==true||typeof result.pec_vtp_base64!=="string")throw Error("Runner did not return a PEC preview");
      data=Uint8Array.from(atob(result.pec_vtp_base64),ch=>ch.charCodeAt(0));
      backend=result.generator??runner.name;meshLines=result.mesh_lines_mm;
    }else{
      const model=buildModel(structuredClone(c.config),{validationOnly:true});
      const requested=browser?.perJob??2,threads=Math.min(requested,navigator.hardwareConcurrency||requested);
      task.ems=new OpenEMS({threads:workerPoolSize(model,"basic",threads)});
      await task.ems.initialize();
      await task.ems.writeFile("model.xml",model.xml);
      const solver={};
      const run=await task.ems.run("model.xml",{engine:"basic",args:["--numThreads="+threads,"--debug-PEC","--debug-boxes","--no-simulation"],
        onLog:line=>{task.log.push(line);updateSolverDiagnostics(solver,line);}});
      if(![0,1].includes(run.exitCode)||!solver.timestep_s||!await task.ems.exists("PEC_dump.vtp"))
        throw Error("PEC debug export unavailable (exit "+run.exitCode+"). Inspect openEMS log.");
      data=await task.ems.readFile("PEC_dump.vtp");
      backend="Browser Basic";meshLines=model.meshLines;
    }
    if(!data?.byteLength)throw Error("PEC debug dump is empty");
    if(download){
      const blob=new Blob([data],{type:"application/octet-stream"});
      const link=h("a",{href:URL.createObjectURL(blob),download:ctx.slug()+"__"+c.id+".PEC_dump.vtp"});
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),4000);
    }
    const pec=await decodePEC(data);
    pec.volume=buildPECVolume(pec);
    pec.ownership=attributePEC(pec,c.config,c.geometryOwners);
    pec.backend=backend;
    pec.meshLines=meshLines;
    pec.raw=data;
    ctx.setPECPreview?.(c,pec);
    ctx.notify("PEC generated · "+pec.lineCount.toLocaleString()+" native edges · "+backend);
  }catch(e){ctx.notify("Mesh validation: "+e.message,true);}
  finally{task.ems?.terminate();pecTask=null;ctx.refresh();}
}
// The server is the authoritative job registry. A digest of the unmodified
// resolved input plus the case ID permits reattachment after reload without
// relying on browser storage for job IDs.
let recovering=false;
async function recoverRemote(ctx){
  if(recovering||sim.aborting||(sim.running&&!sim.batch))return;
  const projectRuns=runs, slug=ctx.slug();
  const cases=ctx.getCases().filter(c=>c.config&&!c.pending);
  const remotes=registry.list.filter(r=>r.kind==="remote"&&r.enabled!==false&&registry.info(r.id));
  if(!cases.length||!remotes.length)return;
  recovering=true;
  try{
    const inputs=await Promise.all(cases.map(async c=>({c,key:JSON.stringify(c.config),hash:await digest(JSON.stringify(c.config))})));
    // Query all connected runners before selecting; registry order is priority
    // descending. Do not let whichever HTTP response returns first win.
    const sources=await Promise.all(remotes.map(async rec=>{
      try{
        const client=new RemoteRunner(rec.url,registry.token(rec.id));
        const {jobs}=await client.jobs(inputs.map(i=>i.hash));
        return {rec,client,jobs};
      }catch{return null;}
    }));
    if(runs!==projectRuns||ctx.slug()!==slug)return;
    const validSources=sources.filter(source=>{
      if(!source)return false;
      const now=registry.get(source.rec.id);
      try{return now?.kind==="remote"&&now.enabled!==false&&remoteEndpoint(now.url)===source.client.url&&registry.token(now.id).trim()===source.client.token;}catch{return false;}
    }).sort((a,b)=>registry.get(b.rec.id).priority-registry.get(a.rec.id).priority);
    const current=new Map(ctx.getCases().filter(c=>c.config&&!c.pending).map(c=>[c.id,JSON.stringify(c.config)]));
    const matches=[];
    for(const {c,key,hash} of inputs){
      if(current.get(c.id)!==key||sim.active.has(c.id)||sim.batch?.starting.has(c.id))continue;
      for(const source of validSources){
        const state=caseStates.get(c.id);
        const job=source.jobs.filter(j=>j.case_id===c.id&&j.case_key===hash&&["queued","starting","running","done"].includes(j.state))
          .sort((a,b)=>Number(b.state!=="done")-Number(a.state!=="done")||b.created_at-a.created_at)[0];
        if(!job)continue;
        // An already processed high-priority copy must not make a lower
        // priority duplicate eligible on the next polling cycle.
        if(state?.key===key&&state.recoveryJobId===job.id)break;
        if(job.state==="done"){
          const cached=projectRuns.get(c.id)?.key===key?projectRuns.get(c.id):await cacheGet(key).catch(()=>null);
          if(cached?.remoteJobId===job.id)break;
        }
        matches.push({...c,remoteId:job.id,runnerId:source.rec.id,recovered:true});
        break;
      }
    }
    if(!matches.length||runs!==projectRuns||ctx.slug()!==slug||sim.aborting)return;
    if(sim.running&&sim.batch)await sim.batch.initialized;
    if(runs!==projectRuns||ctx.slug()!==slug||sim.aborting)return;
    if(sim.running){
      if(!sim.batch?.attachRecovered)return;
      for(const source of validSources){
        const group=matches.filter(c=>c.runnerId===source.rec.id);
        if(group.length)sim.batch.attachRecovered(group,source.client);
      }
    }else{
      void start(ctx,false,matches[0].id,matches);
    }
  }finally{recovering=false;}
}
async function start(ctx, all = false, id = ctx.getCase().id, recovery=null) {
  const chosen=ctx.getCases().find(c=>c.id===id);
  if(sim.running){
    if(all&&sim.batch?.recovery){
      for(const c of ctx.getCases()){
        if(c.config&&!c.pending&&sim.batch?.canAdd?.(c.id)&&!["done","partial"].includes(caseView(c.id,JSON.stringify(c.config)).status))sim.batch.add(c);
      }
    }else if(!all&&chosen?.config&&!chosen.pending&&sim.batch?.canAdd?.(id))sim.batch.add(chosen);
    return;
  }
  const cases = recovery??(all ? ctx.getCases() : chosen?[chosen]:[]);
  if (!cases.some(c=>c.config) || cases.some(c=>c.pending)) return;
  // Capture immutable resolved configs; selecting another case or editing the document
  // during the sweep cannot change the queued simulation inputs.
  ctx.archiveProject?.();
  const slug=ctx.slug();
  const snapshot=c=>({...c,runnerId:c.runnerId??registry.assignedRunner(slug,c.id),config:c.config?structuredClone(c.config):null});
  const queue = cases.map(snapshot);
  const runCases = runs, states = caseStates;
  const markQueued=c=>{states.set(c.id,{status:"queued",key:c.config?JSON.stringify(c.config):null});};
  for(const c of queue)markQueued(c);
  let initialized;
  const initialization=new Promise(resolve=>{initialized=resolve;});
  Object.assign(sim,{running:true,aborting:false,error:null,warning:null,cacheWarning:null,summary:"",log:[],progress:null,model:null,active:new Map(),
    batch:{total:queue.length,finished:0,remoteIds:new Map(),inflight:new Map(),starting:new Set(),recovery:!!recovery,initialized:initialization},stage:"preparing",startedAt:Date.now()});
  let completed=0, failed=0, stopped=0, partial=0;
  const publish=()=>{ctx.onBadge(simStatus());ctx.refresh();};
  publish();
  const tick=setInterval(updateProgress,1000);
  // Runner settings are frozen for the batch: editing the Runners tab or a
  // health poll flapping must not change where queued cases go.
  const rt=new Map();
  const inflight=sim.batch.inflight,batchDown=new Set(),pending=[],tasks=new Set();
  let moving=false;
  const retryAt=new Map();
  const ready=rid=>!!rt.get(rid)?.ready&&!batchDown.has(rid);
  const assignedPending=rid=>pending.filter(i=>i.c.targetRunner===rid).length;
  const view=()=>[...rt].map(([rid,r])=>({id:rid,ready:ready(rid),slots:r.slots,priority:r.rec.priority,free:Math.max(0,liveFree(r.rec,inflight.get(rid)??0)-assignedPending(rid))}));
  const runnerName=rid=>rt.get(rid)?.rec.name??registry.get(rid)?.name??"runner";
  const load=rid=>{
    const r=rt.get(rid), info=registry.info(rid);
    const local=inflight.get(rid)??0;
    // Health includes host-wide work; avoid double counting submitted jobs.
    const host=r.rec.kind!=="remote"||!info?0:isGpuRunner(info)
      ? Math.max(0,r.slots-remoteJobsAvailable(info,r.rec.perJob))+(info.queued_jobs??0)
      : Math.max(0,info.ncpu-info.free_cpu+(info.queued_cpus??0))/r.rec.perJob;
    return Math.max(local,host)+assignedPending(rid);
  };
  const score=rid=>load(rid)/Math.max(1,rt.get(rid).slots);
  const assign=(item,rid)=>{
    item.c.targetRunner=rid;
    const state=states.get(item.id);
    if(state)states.set(item.id,{...state,runnerName:runnerName(rid)});
  };
  const admissionOpen=rid=>Date.now()>=(retryAt.get(rid)??0)&&(registry.info(rid)?.queue_capacity??1)>0;
  const bestRunner=(exclude=null,admit=false)=>[...rt.keys()].filter(rid=>rid!==exclude&&ready(rid)&&(!admit||admissionOpen(rid))).sort((a,b)=>score(a)-score(b)||rt.get(b).rec.priority-rt.get(a).rec.priority)[0];
  const track=task=>{tasks.add(task);task.then(()=>tasks.delete(task),()=>tasks.delete(task));return task;};
  // A case that could not be scheduled is reported as failed.
  const abandon=(c,message)=>{
    states.set(c.id,{status:"failed",key:c.config?JSON.stringify(c.config):null,error:message});failed++;
    sim.error=message;ctx.notify(message,true);
    sim.batch.finished++;publish();
  };
  // Cancellation is scoped to the current case attempt, not to the runner or sweep.
  const latest=cid=>queue.findLast(c=>c.id===cid);
  const finishQueued=c=>{
    if(c.cancelledBeforeStart)return;
    c.cancelledBeforeStart=true;
    states.set(c.id,{status:"stopped",key:c.config?JSON.stringify(c.config):null});
    stopped++;sim.batch.finished++;publish();
  };
  const stopJob=job=>{
    if(job.remote){
      job.remote.abort().catch(e=>{job.warning="Remote cancellation not confirmed: "+e.message;updateProgress();});
    }else if(job.ems){
      const ems=job.ems;
      if(job.stage==="FDTD"){ems.abort();job.stopTimer=setTimeout(()=>ems.terminate(),1000);}
      else ems.terminate();
    }
  };
  sim.batch.caseStopState=(cid,key)=>{
    const c=latest(cid), state=states.get(cid), job=sim.active.get(cid);
    if(runs!==runCases||!c||!state||state.key!==key||!["queued","running"].includes(state.status)||job?.stage==="saving result")return null;
    return c.stopRequested?"requested":"ready";
  };
  sim.batch.stopCase=cid=>{
    const c=latest(cid), state=states.get(cid);
    if(sim.aborting||!c||sim.batch.caseStopState(cid,state?.key)!=="ready")return;
    c.stopRequested=true;
    const job=sim.active.get(cid);
    if(job)stopJob(job);
    else if(!sim.batch.starting.has(cid)&&!c.recovered){
      const index=pending.findIndex(i=>i.c===c);
      if(index>=0)pending.splice(index,1);
      finishQueued(c);
    }
    // Cases being submitted (or recovered) are cancelled by ID once attached.
    updateProgress();
  };
  const runCase=async (c,R)=>{
      const key=c.config ? JSON.stringify(c.config) : null;
      const remote=R.rec.kind==="remote";
      const job={id:c.id,progress:null,model:null,stage:"preparing",log:[],warning:null,ems:null,remote:null,stopTimer:null,runnerId:R.rec.id,runnerName:R.rec.name};
      sim.active.set(c.id,job);
      states.set(c.id,{status:remote?"queued":"running",key,runnerName:R.rec.name});
      let partialRun=null;
      let retained=runCases.get(c.id);
      if(retained?.key!==key)retained=null;
      publish();
      const releaseAwake=remote?()=>{}:keepAwake();
      try {
        if (!c.config) throw Error(c.error || "Case configuration unavailable");
        if(!retained){
          try{const cached=await cacheGet(key);if(cached?.result&&hasValidS11(cached.result))retained={...cached,key,cached:true};}catch{}
          if(retained)runCases.set(c.id,retained);
        }
        if(sim.aborting||(!remote&&c.stopRequested))throw Error("Stopped");
        let result;
        if(remote){
          job.remote=new RemoteRunner(R.rec.url,R.token);
          job.stage="connecting to remote job";updateProgress();
          const attachment=job.remote.attach(c.remoteId,{onStatus:status=>{
            // "unreachable" is a client-side network report, not a job state:
            // keep the last solver log and progress, and say what is happening.
            if(status.state==="unreachable"){
              job.warning=status.message;job.stage="Connection lost — retrying";
              ctx.onBadge(simStatus());updateProgress();return;
            }
            if(/^(Connection lost|Result download failed)/.test(job.warning||""))job.warning=null;
            job.remoteState=status.state;
            if(["queued","starting","running","done"].includes(status.state))states.set(c.id,{...states.get(c.id),status:status.state==="queued"?"queued":"running"});
            job.stage=status.state==="queued"?"Waiting for server resources":status.state==="starting"?"Starting native solver":status.state==="done"?"Retrieving result":"Native solver · "+status.state;
            job.log=(status.log||"").split("\n").slice(-2000);
            const parser=new ProgressParser();parser.maxTimesteps=c.config.solver?.max_timesteps??20000;parser.endCriteria=c.config.solver?.end_criteria??0.0001;
            for(const line of job.log){const progress=parser.line(line);if(progress)job.progress=progress;}
            ctx.onBadge(simStatus());updateProgress();
          },onQueued:async()=>{
            if(moving||sim.aborting||c.stopRequested||c.runnerId!==AUTO||!registry.info(R.rec.id)?.release_queued||c.migrationTarget||Date.now()<(c.nextMigrationAt??0))return false;
            const target=bestRunner(R.rec.id,true);
            if(!target||score(R.rec.id)-(1/Math.max(1,R.slots))<=score(target))return false;
            // Never move a job based on a stale GET alone: the source atomically checks queued state.
            moving=true;c.migrationTarget=target;c.nextMigrationAt=Date.now()+15000;
            try{
              const response=await job.remote.releaseQueued(c.remoteId);
              if(response.released===true)return true;
              c.migrationTarget=null;return false;
            }catch(e){
              if(e.status&&e.status<500)c.migrationTarget=null;
              return false; // ambiguous release: wait for authoritative cancellation state
            }finally{moving=false;}
          }});
          if(c.stopRequested)stopJob(job);
          result=await attachment;
          if(!hasValidS11(result))throw Error("Remote solver returned no valid S11");
        }else{
        const model=buildModel(c.config);
        job.model=model;
        job.stage="starting openEMS";
        job.ems=new OpenEMS({threads:workerPoolSize(model,R.rec.engine,R.rec.perJob)});
        await job.ems.initialize();
        if (sim.aborting||c.stopRequested) throw Error("Stopped");
        result=await runSimulation(job.ems,model,{
          config:c.config,engine:R.rec.engine,threads:R.rec.perJob,
          onLog:line=>{job.log.push(line);if(job.log.length>2000)job.log.splice(0,500);},
          onWarning:w=>{job.warning=w.fatal?"Invalid feed — "+w.message:w.message;updateProgress();},
          onProgress:p=>{job.progress=p;ctx.onBadge(simStatus());updateProgress();},
          onStage:s=>{job.stage=s;updateProgress();},
          onPartial:r=>{
            const previous=partialRun;
            partialRun={...previous,result:r,key,runnerName:R.rec.name,frequency:previous?.frequency>=0?previous.frequency:r.patterns.findIndex(p=>p.record.radiation_valid)};
            if(!retained)runCases.set(c.id,partialRun);
            publish();
          }
        });
        }
        if(remote&&c.config.probes?.some(p=>p.enabled!==false)&&!Array.isArray(result.diagnostic_probes))throw Error("Runner did not return diagnostic data; update the native runner checkout");
        result.aborted=!!(result.aborted||(!remote&&(sim.aborting||c.stopRequested)));
        const firstValid=result.patterns.findIndex(p=>p.record.radiation_valid);
        const run={...partialRun,result,key,remoteJobId:c.remoteId,runnerId:remote?R.rec.id:undefined,runnerUrl:remote?R.rec.url:undefined,runnerName:R.rec.name,log:job.log.slice(-2000),frequency:partialRun?.frequency>=0?partialRun.frequency:firstValid};
        const keepPrevious=!!retained&&(result.aborted||result.postprocessing_incomplete);
        if(!keepPrevious){runCases.set(c.id,run);publish();}
        job.stage="saving result";updateProgress();
        // Commit the cache before publishing completion, so an immediate reload
        // after the completion badge cannot race the persistent write.
        if(!keepPrevious&&!result.aborted)try{await cachePut(key,run);}catch(e){sim.cacheWarning="Result cache unavailable: "+e.message;}
        runCases.set(c.id,keepPrevious?retained:run);
        states.set(c.id,{status:result.aborted?"stopped":result.postprocessing_incomplete?"partial":"done",key});
        if(result.aborted)stopped++;else if(result.postprocessing_incomplete)partial++;else completed++;
        const s=summarize(result,c.config.excitation.center_hz);
        ctx.notify(`${c.id}: ${result.aborted?"Stopped":result.postprocessing_incomplete?"Partial result":"Done"} · S11 ${fmt(s.bestDb,1)} dB at ${ghz(s.bestHz)} · ${R.rec.name}`);
      } catch(e) {
        const released=e.jobState==="released"||(e.jobState==="cancelled"&&e.message==="Released for rebalancing"&&c.migrationTarget);
        if(released&&!sim.aborting&&!c.stopRequested){
          c.rebalanced=true;
          sim.batch.remoteIds.get(R.rec.id)?.delete(c.remoteId);
          c.remoteId=undefined;
          states.set(c.id,{status:"queued",key,runnerName:runnerName(c.migrationTarget)});
          return;
        }
        const stopping=sim.aborting||(!remote&&c.stopRequested);
        if(e.jobState==="cancelled"||e.jobState==="released"){
          if(retained)runCases.set(c.id,retained);
          const requested=sim.aborting||c.stopRequested;
          states.set(c.id,{status:requested?"stopped":"cancelled",key,error:e.message});
          if(requested)stopped++;
        } else if(retained){
          runCases.set(c.id,retained);
          states.set(c.id,{status:stopping?"stopped":"failed",key,error:e.message});
          if(stopping)stopped++;else {failed++;sim.error=c.id+": "+e.message;ctx.notify(sim.error,true);}
        } else if(partialRun){
          const result={...partialRun.result,postprocessing_pending:false,postprocessing_incomplete:true,aborted:stopping,solver_warnings:[...(partialRun.result.solver_warnings??[]),"Post-processing interrupted: "+e.message]};
          runCases.set(c.id,{...partialRun,result});
          states.set(c.id,{status:stopping?"stopped":"partial",key,error:e.message});
          if(stopping)stopped++;else {partial++;sim.error=c.id+": "+e.message;ctx.notify(sim.error,true);}
        } else if(stopping){states.set(c.id,{status:"stopped",key});stopped++;}
        else {states.set(c.id,{status:"failed",key,error:e.message});sim.error=c.id+": "+e.message;failed++;ctx.notify(sim.error,true);}
      } finally {
        releaseAwake();
        clearTimeout(job.stopTimer);
        job.ems?.terminate();
        job.ems=null;job.remote=null;
        const last=states.get(c.id);
        if(last)states.set(c.id,{...last,log:job.log.slice(-2000),progress:job.progress?.fraction??0,
          ...(c.recovered&&!c.rebalanced?{recoveryJobId:c.remoteId}:{})});
        sim.active.delete(c.id);
        if(!c.rebalanced)sim.batch.finished++;
        job.progress=null;
        // Publish each result immediately, without changing the user's selected case.
        publish();
      }
  };
  const submitRemote=async(R,cs)=>{
    const client=new RemoteRunner(R.rec.url,R.token);
    const payloads=await Promise.all(cs.map(async c=>{
      c.remoteId=crypto.randomUUID().replaceAll("-","");
      const config=structuredClone(c.config);
      // A GPU runner has no CPU allocation, so no CPU count is sent to it.
      if(R.gpu)delete config.solver?.resources?.cpus;
      else{config.solver??={};config.solver.resources??={};config.solver.resources.cpus=R.rec.perJob;}
      return {id:c.remoteId,config,case_id:c.id,case_key:await digest(JSON.stringify(c.config)),require_capacity:false};
    }));
    if(sim.aborting)throw Error("Stopped");
    if(!sim.batch.remoteIds.has(R.rec.id))sim.batch.remoteIds.set(R.rec.id,new Set());
    for(const c of cs)sim.batch.remoteIds.get(R.rec.id).add(c.remoteId);
    await client.submitBatch(crypto.randomUUID().replaceAll("-",""),null,payloads);
    if(sim.aborting){await Promise.allSettled(cs.map(c=>client.cancelJob(c.remoteId)));throw Error("Stopped");}
  };
  // Start `items` on one runner. A remote that rejects the submission is
  // skipped for the rest of the batch and its automatic cases move elsewhere.
  const launch=(rid,items)=>{
    const R=rt.get(rid);
    inflight.set(rid,(inflight.get(rid)??0)+items.length);
    for(const i of items){assign(i,rid);sim.batch.starting.add(i.id);}
    const release=i=>{inflight.set(rid,inflight.get(rid)-1);sim.batch.starting.delete(i.id);};
    track((async()=>{
      const fresh=items.filter(i=>!i.c.recovered);
      if(R.rec.kind==="remote"&&fresh.length){
        try{await submitRemote(R,fresh.map(i=>i.c));}
        catch(e){
          const capacity=/(CPU|GPU) capacity unavailable|Runner job queue full/.test(e.message);
          if(capacity)retryAt.set(rid,Date.now()+3000);
          else if(!sim.aborting)batchDown.add(rid);
          for(const i of items){
            release(i);
            if(sim.aborting){continue;}
            if(i.c.stopRequested){
              // A rejected submission may be ambiguous (the server accepted it but the response was lost).
              // Never silently reschedule a case the user stopped, or claim cancellation without confirmation.
              if(/Submission unconfirmed/.test(e.message)&&i.c.remoteId){
                try{await new RemoteRunner(R.rec.url,R.token).cancelJob(i.c.remoteId);finishQueued(i.c);}
                catch(cancelError){abandon(i.c,"Cancellation unconfirmed: "+cancelError.message);}
              }else finishQueued(i.c);
              continue;
            }
            if(capacity){i.c.remoteId=undefined;pending.push(i);}
            else if(i.runnerId===AUTO&&!/Submission unconfirmed/.test(e.message)){i.c.remoteId=undefined;i.c.targetRunner=null;pending.push(i);}
            else abandon(i.c,R.rec.name+": "+e.message);
          }
          pump();return;
        }
      }
      await Promise.all(items.map(i=>runCase(i.c,R).finally(()=>{
        release(i);
        if(i.c.rebalanced){
          i.c.rebalanced=false;
          const target=i.c.migrationTarget;i.c.migrationTarget=null;
          if(sim.aborting||i.c.stopRequested)finishQueued(i.c);
          else{assign(i,ready(target)?target:bestRunner());pending.push(i);}
        }
        pump();
      })));
    })());
  };
  const pump=()=>{
    if(sim.aborting||runs!==runCases)return;
    // Reserve actual free slots first (priority and pinned assignments), then
    // assign every remaining case to a concrete runner by projected queue depth.
    const unassigned=pending.filter(i=>!i.c.targetRunner||!ready(i.c.targetRunner));
    for(const item of unassigned)if(item.runnerId!==AUTO&&ready(item.runnerId))assign(item,item.runnerId);
    const first=unassigned.filter(i=>!i.c.targetRunner||!ready(i.c.targetRunner));
    for(const {runnerId,items} of dispatch(first,view()))for(const i of items)assign(i,runnerId);
    for(const item of first)if(item.runnerId===AUTO){const target=bestRunner();if(target)assign(item,target);}
    // Rebalance only locally waiting Auto cases; a manually pinned case never moves.
    for(const item of pending)if(item.runnerId===AUTO&&ready(item.c.targetRunner)){
      const source=item.c.targetRunner,target=bestRunner(source);
      if(target&&load(source)>rt.get(source).slots&&score(source)-1/Math.max(1,rt.get(source).slots)>score(target))assign(item,target);
    }
    // Submit remote queues now, even when all solver slots are busy. Browser
    // jobs stay assigned locally and launch only when a browser slot is free.
    for(const [rid,R] of rt){
      if(!ready(rid)||(R.rec.kind==="remote"&&!admissionOpen(rid)))continue;
      const limit=R.rec.kind==="remote"?Math.max(0,Math.min(64-(inflight.get(rid)??0),registry.info(rid)?.queue_capacity??64)):Math.max(0,R.slots-(inflight.get(rid)??0));
      const items=pending.filter(i=>i.c.targetRunner===rid).slice(0,limit);
      if(!items.length)continue;
      for(const item of items)pending.splice(pending.indexOf(item),1);
      launch(rid,items);
    }
    for(const item of unschedulable(pending,view())){
      pending.splice(pending.indexOf(item),1);
      const why=item.runnerId===AUTO?"No runner is available. Check the Runners tab.":runnerName(item.runnerId)+" is not available"+(rt.get(item.runnerId)?.note?": "+rt.get(item.runnerId).note:"");
      abandon(item.c,why);
    }
  };
  try {
    updateProgress();
    // Fresh capacity for every remote before deciding where cases go.
    await Promise.all(registry.list.filter(r=>r.kind==="remote"&&r.enabled!==false).map(r=>refreshHealth(r.id,{maxAge:5000})));
    for(const r of registry.list){
      const st=runnerState(r);
      rt.set(r.id,{rec:structuredClone(r),token:registry.token(r.id).trim(),ready:st.ready,slots:st.slots,note:st.note,gpu:r.kind==="remote"&&isGpuRunner(registry.info(r.id))});
    }
    for(const c of queue)if(!c.cancelledBeforeStart)pending.push({id:c.id,runnerId:c.runnerId,c});
    if(sim.aborting)throw Error("Stopped");
    if(recovery){
      // Reattachment: these jobs already run on their servers, so no slot limit.
      pending.length=0;
      const by=new Map();
      for(const c of queue){if(!by.has(c.runnerId))by.set(c.runnerId,[]);by.get(c.runnerId).push({id:c.id,runnerId:c.runnerId,c});}
      for(const [rid,items] of by){
        if(!rt.has(rid))continue;
        // Stop must be able to cancel these before runCase attaches to them.
        if(!sim.batch.remoteIds.has(rid))sim.batch.remoteIds.set(rid,new Set());
        for(const i of items)if(i.c.remoteId)sim.batch.remoteIds.get(rid).add(i.c.remoteId);
      }
      for(const [rid,items] of by)if(rt.has(rid))launch(rid,items);else for(const i of items)abandon(i.c,"Runner no longer exists");
    }
    sim.batch.canAdd=cid=>{
      if(sim.aborting||runs!==runCases||sim.active.has(cid)||sim.batch.starting.has(cid)||pending.some(p=>p.id===cid))return false;
      const a=registry.assignedRunner(slug,cid);
      return (a===AUTO?[...rt.keys()]:[a]).some(rid=>ready(rid));
    };
    sim.batch.add=c=>{
      if(!sim.batch.canAdd(c.id))return;
      ctx.archiveProject?.();
      const copy=snapshot(c);
      queue.push(copy);markQueued(copy);sim.batch.total++;
      pending.push({id:copy.id,runnerId:copy.runnerId,c:copy});
      pump();publish();
    };
    sim.batch.attachRecovered=(matches,client)=>{
      if(sim.aborting||runs!==runCases)return 0;
      let attached=0;
      for(const c of matches){
        const R=rt.get(c.runnerId);
        if(!R||R.rec.kind!=="remote"||remoteEndpoint(R.rec.url)!==client.url||R.token!==client.token)continue;
        if(sim.active.has(c.id)||sim.batch.starting.has(c.id)||pending.some(p=>p.id===c.id)||sim.batch.remoteIds.get(c.runnerId)?.has(c.remoteId))continue;
        const copy=snapshot(c);
        queue.push(copy);markQueued(copy);sim.batch.total++;
        if(!sim.batch.remoteIds.has(copy.runnerId))sim.batch.remoteIds.set(copy.runnerId,new Set());
        sim.batch.remoteIds.get(copy.runnerId).add(copy.remoteId);
        sim.batch.recovery=true;
        // These jobs have already been submitted; bypass queue admission and capacity checks.
        launch(copy.runnerId,[{id:copy.id,runnerId:copy.runnerId,c:copy}]);
        attached++;
      }
      if(attached)publish();
      return attached;
    };
    initialized();
    pump();publish();
    while(tasks.size||(!sim.aborting&&pending.length&&runs===runCases)){
      if(tasks.size){
        if(pending.length)await Promise.race([...tasks,new Promise(resolve=>setTimeout(resolve,3000))]);
        else await Promise.race(tasks);
      }else await new Promise(resolve=>setTimeout(resolve,3000));
      if(pending.length&&!sim.aborting)await Promise.all([...rt.values()].filter(r=>r.rec.kind==="remote").map(r=>refreshHealth(r.rec.id,{maxAge:2000})));
      pump();updateProgress();
    }
    sim.batch.canAdd=()=>false;
    sim.batch.attachRecovered=null;
  } catch(e){
    sim.error=e.message;
    for(const c of queue)if(states.get(c.id)?.status==="queued"){
      states.set(c.id,{...states.get(c.id),status:sim.aborting?"cancelled":"failed",error:e.message});
      if(!sim.aborting)failed++;
    }
    ctx.notify(sim.error,true);
  }
  finally {
    initialized();
    clearTimeout(sim.stopTimer);clearInterval(tick);
    for(const c of queue)if(states.get(c.id)?.status==="queued")states.set(c.id,{...states.get(c.id),status:"cancelled"});
    const cancelled=queue.length-completed-failed-stopped-partial;
    sim.summary=`${completed}/${queue.length} completed${partial?" · "+partial+" partial":""}${failed?" · "+failed+" failed":""}${stopped?" · "+stopped+" stopped":""}${cancelled?" · "+cancelled+" cancelled":""}`;
    Object.assign(sim,{ems:null,running:false,aborting:false,stage:"",batch:null,progress:null,active:new Map()});
    publish();
    ctx.notify(sim.summary,failed>0||partial>0);
  }
}
function stop() {
  if (!sim.running || sim.aborting) return;
  sim.aborting=true;
  if(ui?.abortBtn){ui.abortBtn.disabled=true;ui.abortBtn.textContent="Stopping…";}
  for(const [rid,ids] of sim.batch?.remoteIds??[]){
    const rec=registry.get(rid);
    if(!rec)continue;
    try{const client=new RemoteRunner(rec.url,registry.token(rid));for(const id of ids)client.cancelJob(id).catch(()=>{});}catch{/* runner no longer configured */}
  }
  for(const job of sim.active.values()){
    if(job.remote){job.remote.abort().catch(e=>{job.warning="Remote cancellation not confirmed: "+e.message;updateProgress();});continue;}
    if(job.ems){const ems=job.ems;if(job.stage==="FDTD"){ems.abort();job.stopTimer=setTimeout(()=>ems.terminate(),1000);}else ems.terminate();}
  }
  const ems=sim.ems;
  if(!ems)return;
  if(sim.stage==="FDTD"){ems.abort();sim.stopTimer=setTimeout(()=>ems.terminate(),1000);}
  else ems.terminate();
}


// The current sweep may have more results than the selected case. Snapshot only
// exact resolved-config matches; never export results from a prior edit.
function exportResult(run,project,caseIndex){
  return {...run.result,editor_template_config:project,editor_case_index:caseIndex,
    editor_resolved_config:JSON.parse(run.key)};
}
function sweepSnapshot(ctx){
  return ctx.getCases().map((c,caseIndex)=>{
    const key=c.config?JSON.stringify(c.config):null;
    const run=key&&runs.get(c.id)?.key===key?runs.get(c.id):null;
    const state=caseStates.get(c.id);
    const status=state?.key===key?state.status:"not-run";
    const available=!!run?.result&&!run.result.postprocessing_pending&&
      !["queued","running"].includes(status);
    return {id:c.id,label:c.label||c.id,status,caseIndex,run:available?run:null};
  });
}
let exportingSweep=false;
export function syncSweepDownload(box,ctx){
  let bar=box.querySelector("#sweepDownloadBar");
  if(!bar){
    bar=h("div",{id:"sweepDownloadBar",class:"result-summary-head"});
    bar.append(h("span",{class:"hint"}),h("button",{type:"button",class:"small result-download"}));
    bar.lastChild.addEventListener("click",async()=>{
      if(exportingSweep)return;
      const snapshot=sweepSnapshot(ctx),slug=ctx.slug(),project=ctx.getTemplate?.();
      const available=snapshot.filter(c=>c.run);
      if(!available.length)return;
      exportingSweep=true;syncSweepDownload(box,ctx);
      try{
        const manifest={schema_version:1,simulation:slug,exported_at_utc:new Date().toISOString(),
          total_cases:snapshot.length,exported_cases:available.length,
          cases:snapshot.map(c=>({id:c.id,label:c.label,status:c.status,
            file:c.run?slug+"__"+c.id+".result.json":null}))};
        // Serialize lazily per entry to avoid keeping all JSON strings in memory.
        function* entries(){
          yield {name:"manifest.json",text:JSON.stringify(manifest,null,1)};
          if(project)yield {name:"project.json",text:JSON.stringify(project)};
          for(const c of available)yield {name:slug+"__"+c.id+".result.json",text:JSON.stringify(exportResult(c.run,project,c.caseIndex))};
        }
        const blob=await makeZip(entries(),available.length+1+(project?1:0));
        const url=URL.createObjectURL(blob);
        const a=h("a",{href:url,download:slug+"__sweep.zip"});
        document.body.append(a);a.click();a.remove();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
        ctx.notify("Exported "+available.length+"/"+snapshot.length+" sweep results");
      }catch(e){ctx.notify("Sweep export failed: "+e.message,true);}
      finally{exportingSweep=false;syncSweepDownload(box,ctx);}
    });
    box.prepend(bar);
  }
  const cases=sweepSnapshot(ctx),count=cases.filter(c=>c.run).length;
  bar.hidden=cases.length<2;
  bar.style.display=bar.hidden?"none":"";
  bar.firstChild.textContent=count+"/"+cases.length+" results available";
  bar.lastChild.disabled=exportingSweep||!count;
  bar.lastChild.textContent=exportingSweep?"Preparing ZIP…":"Download sweep ZIP";
}

function shareControls(ctx,run,caseId){
  if(!run.remoteJobId||run.result.aborted||run.result.postprocessing_pending)return null;
  // Older cache entries know only the runner name; use it only if unambiguous.
  const matches=registry.list.filter(rec=>rec.kind==="remote"&&
    (run.runnerUrl?rec.url===run.runnerUrl:run.runnerId?rec.id===run.runnerId:rec.name===run.runnerName));
  const rec=matches.find(r=>r.id===run.runnerId)??(matches.length===1?matches[0]:null);
  if(!rec)return null;
  let busy=false;
  const client=()=>new RemoteRunner(rec.url,registry.token(rec.id));
  const share=h("button",{type:"button",class:"small result-download",onclick:async()=>{
    if(busy)return;
    if(!confirm("Share this case and its editable project? Only the selected case result will be included, even if the project defines a sweep. Anyone with the link can view its geometry, parameters, scripts and result until sharing is revoked or the runner removes the job."))return;
    busy=true;share.disabled=revoke.disabled=true;
    try{
      if(new URL(rec.url).protocol!=="https:")throw Error("Shared results require an HTTPS runner");
      const caseIndex=Math.max(0,ctx.getCases().findIndex(c=>c.id===caseId));
      const runner=client();
      const health=await runner.health();
      if(health.result_sharing!==true)throw Error("This runner has not enabled result sharing. Update and restart its service.");
      const response=await runner.shareResult(run.remoteJobId,{
        editor_template_config:ctx.getTemplate?.(),editor_resolved_config:JSON.parse(run.key),editor_case_index:caseIndex});
      if(!/^\/v1\/results\/[a-f0-9]{96}\.json$/.test(response.path))throw Error("Invalid share path returned by runner");
      const url=new URL(location.href);url.search="";url.hash="";
      const publicUrl=remoteEndpoint(rec.url)+response.path;
      // Verify the exact public route through the reverse proxy without sending
      // runner credentials. Stop downloading after headers; result JSON may be large.
      const check=await fetch(publicUrl,{credentials:"omit",referrerPolicy:"no-referrer",cache:"no-store",signal:AbortSignal.timeout(30000)});
      const contentType=check.headers.get("content-type")||"";
      try{await check.body?.cancel();}catch{}
      if(!check.ok)throw Error("Public result URL HTTP "+check.status+" — check the runner's reverse proxy and whether the job still exists.");
      if(!/^application\/(?:[\w.+-]*\+)?json\b/i.test(contentType))throw Error("Public result URL did not return JSON; check reverse proxy routing.");
      url.searchParams.set("open",publicUrl);
      try{await navigator.clipboard.writeText(url.href);ctx.notify("Shared result link copied");}
      catch{window.prompt("Copy shared result link",url.href);}
    }catch(e){ctx.notify("Share result failed: "+e.message,true);}
    finally{busy=false;share.disabled=revoke.disabled=false;}
  }},"Share case");
  const revoke=h("button",{type:"button",class:"small result-download",onclick:async()=>{
    if(busy||!confirm("Revoke the public link for this result?"))return;
    busy=true;share.disabled=revoke.disabled=true;
    try{await client().revokeShare(run.remoteJobId);ctx.notify("Result sharing revoked");}
    catch(e){ctx.notify("Revoke sharing failed: "+e.message,true);}
    finally{busy=false;share.disabled=revoke.disabled=false;}
  }},"Revoke link");
  return [share,revoke];
}
export function renderResults(box, ctx, run, caseId, stale) {
  box.replaceChildren();
  const current=ctx.getCase();
  const key=current.config?JSON.stringify(current.config):null;
  const logBox=resultLog(caseId,key);
  if (!run || stale) {
    const status=caseRunState(caseId);
    box.append(h("p", { class: status?.status==="failed" ? "note warn" : "hint", text: stale && status?.status!=="failed" ? "This case has changed. Run it again to update its results." : status?.status==="failed" ? "Failed: "+status.error : status?.status==="running" ? "Simulation running…" : status?.status==="queued" ? "Queued for simulation…" : status?.status==="cancelled" || status?.status==="stopped" ? "Simulation stopped before results were available." : "Run this case in the Simulation tab to see its results." }));
    box.append(logBox);updateResultLog();
    return;
  }
  const r = run.result;
  const s = summarize(r, r.input_config.excitation.center_hz);
  const latest=caseRunState(caseId);
  const diagnostic = r.diagnostics?.solver ?? {};
  const earlyExcitation = diagnostic.termination !== "converged" &&
    ((Number.isFinite(diagnostic.executed_timesteps) &&
      diagnostic.excitation_timesteps > diagnostic.executed_timesteps) ||
     (r.solver_warnings ?? []).some(message => /before (the )?excitation finished/i.test(message)));
  const oldCriteria = Number(r.input_config?.solver?.end_criteria ?? 0.0001);
  const tighterCriteria = Number.isFinite(oldCriteria) && oldCriteria > 0
    ? Math.min(1e-6, oldCriteria / 10) : 1e-6;
  const tighterDb = 10 * Math.log10(tighterCriteria);
  const recommendation = diagnostic.termination === "aborted" || r.aborted
    ? "Recommendation: rerun without stopping the solver and allow the excitation and energy decay to complete."
    : diagnostic.termination === "max_timesteps" || (diagnostic.max_timesteps > 0 && diagnostic.max_timesteps < diagnostic.excitation_timesteps)
      ? "Recommendation: increase Max timesteps in Simulation → Solver settings; allow enough time for the full excitation and subsequent energy decay, then rerun."
      : "Recommendation: in Simulation → Solver settings, reduce End criteria to " + tighterCriteria.toExponential(1) + " (" + fmt(tighterDb, 1) + " dB), then rerun. Keep the mesh and excitation unchanged initially. Increase Max timesteps only if the new run reaches its timestep limit. Confirm excitation completion, convergence and radiation results before trusting S11.";
  const f = r.s11.frequency_hz.map(v => v / 1e9);
  const ports = r.input_config.ports ?? r.input_config.sources ?? [];
  const driven = ports.find(p => Number(p.id ?? p.port_number ?? 1) === Number(r.port_id)) ?? ports.find(p => p.excite ?? p.enabled);
  const z0 = Number(driven?.impedance_ohm ?? 50);
  const smithFrequency = r.patterns[run.frequency]?.frequency_hz ?? r.patterns[0]?.frequency_hz ?? r.input_config.excitation.center_hz;
  const download = () => {
    const caseIndex=Math.max(0,ctx.getCases().findIndex(c=>c.id===caseId));
    const blob = new Blob([JSON.stringify(exportResult(run,ctx.getTemplate?.(),caseIndex), null, 1)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `${ctx.slug()}__${caseId}.result.json` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  appendChildren(box,
    h("div",{class:"result-summary-head"},
      h("h3",{text:run.cached?"Results · cached on this device":"Overview"}),
      h("button",{type:"button",class:"small result-download",onclick:download},"Download result.json"),
      ...(shareControls(ctx,run,caseId)??[])),
    latest?.status==="failed"||latest?.status==="stopped"?h("div",{class:"note warn",text:"Latest run "+latest.status+". Showing retained results when available."}):null,
    ["queued","running"].includes(latest?.status)&&!r.postprocessing_pending?h("div",{class:"note",text:"New run in progress. Showing previous results until a replacement is ready."}):null,
    r.postprocessing_pending ? h("div",{class:"note",text:"Port results available. Radiation post-processing is still running."}) : null,
    r.postprocessing_incomplete ? h("div",{class:"note warn",text:"Partial result: S11 and impedance are available, but some radiation results are unavailable."}) : null,
    r.aborted ? h("div", { class: "note warn", text: "Stopped early: the results use the time steps computed so far." }) : null,
    ...(r.solver_warnings ?? []).map(message=>h("div",{class:"note warn",text:message})),
    earlyExcitation ? h("div",{class:"note warn",text:recommendation}) : null,
    h("div", { class: "sim-kpis" },
      kpi("Best S11", `${fmt(s.bestDb, 1)} dB`, ghz(s.bestHz)+(r.diagnostics?.port_reliability ? (r.diagnostics.port_reliability.reliable[r.s11.frequency_hz.indexOf(s.bestHz)]===true ? " · temporal check passed" : " · reliability unconfirmed") : "")),
      kpi("−10 dB band", s.band ? `${fmt((s.band[1] - s.band[0]) / 1e6, 0)} MHz` : "none", s.band ? `${ghz(s.band[0])} – ${ghz(s.band[1])}` : ""),
      s.zin ? kpi("Zin", `${fmt(s.zin[0], 1)} ${s.zin[1] < 0 ? "−" : "+"} j${fmt(Math.abs(s.zin[1]), 1)} Ω`, `at ${ghz(s.zin[2])}`) : null,
      ...s.patterns.map(p => kpi(`Dmax ${ghz(p.f)}`, `${fmt(p.dmax)} dBi`, `efficiency ${p.eta === null ? "—" : fmt(p.eta * 100, 1) + "%"}${p.gain !== null ? ` · gain ${fmt(p.gain)} dBi` : ""}`)),
      kpi("Mesh / time", `${(r.mesh_total_cells / 1e6).toFixed(2)} M cells`, `${fmt(r.seconds, 0)} s · ${run?.runnerName??(r.generator==="remote native openEMS (GPU)"?"remote GPU":r.generator==="remote native openEMS"?"remote":"browser")}`)),
    h("div",{class:"result-section-head"},h("h3",{text:"Frequency response"})),
    h("div", { class: "sim-charts" },
      chartCard("S11 (dB)", lineChart({ series: [{ x: f, y: r.s11.logmag_db }], xLabel: "GHz", yLabel: "dB", hlines: [{ y: -10, label: "−10 dB" }], yMax: 0, xFmt: v => String(+v.toFixed(3)) })),
      chartCard("S11 phase", lineChart({ series: [{ x: f, y: r.s11.phase_deg }], xLabel: "GHz", yLabel: "Degrees", yMin: -180, yMax: 180 })),
      r.impedance ? chartCard("Input impedance (Ω)", lineChart({ series: [{ x: f, y: r.impedance.real_ohm, label: "R" }, { x: f, y: r.impedance.imag_ohm, label: "X" }],
        xLabel: "GHz", yLabel: "Ω  (R, X)", hlines: [{ y: 0 }], xFmt: v => String(+v.toFixed(3)) })) : null,
      chartCard("VSWR", lineChart({ series: [{ x: f, y: r.s11.vswr.map(v => v === null ? null : Math.min(v, 10)) }], xLabel: "GHz", yLabel: "VSWR", yMin: 1, hlines: [{ y: 2, label: "2:1" }], xFmt: v => String(+v.toFixed(3)) })),
      chartCard("Smith chart", smithChart({s11:r.s11,z0,frequencyHz:smithFrequency}))),
    diagnosticCards(r.diagnostics),
    r.diagnostic_probes?.length ? playbackPanel(r.diagnostic_probes, ctx) : null,
    r.patterns.length?h("div",{class:"result-section-head"},h("h3",{text:"Radiation patterns"})):null,
    ...r.patterns.map(p => patternCards(p)),logBox);
  updateResultLog();
}

const kpi = (label, value, sub) => h("div", { class: "kpi" }, h("div", { class: "kpi-label", text: label }), h("div", { class: "kpi-value", text: value }), sub ? h("div", { class: "kpi-sub", text: sub }) : null);
const chartCard = (title, svg) => h("figure", { class: "chart-card" }, h("figcaption", { text: title }), svg);

// Three principal cuts of the directivity: φ = 0° (xz), φ = 90° (yz) and θ = 90° (xy).
function patternCards(p) {
  const rec = p.record;
  if (!rec.radiation_valid) return h("div", { class: "note warn", text: `${ghz(p.frequency_hz)}: ${rec.radiation_warning}` });
  // Directivity still stands when the efficiency is non-physical; say so next
  // to the cuts instead of quietly showing an inflated realized gain.
  const efficiencyNote = rec.efficiency_valid === false
    ? h("div", { class: "note warn", text: `${ghz(p.frequency_hz)}: ${rec.radiation_warning}` }) : null;
  const th = rec.theta_deg, ph = rec.phi_deg, D = rec.directivity_dbi;
  const col = a => ph.findIndex(v => Math.abs(v - a) < 1e-6);
  const elevation = (a, b) => {
    const ia = col(a), ib = col(b), angle = [], value = [];
    if (ia >= 0) th.forEach((t, i) => { angle.push(t); value.push(D[i][ia]); });
    if (ib >= 0) [...th].reverse().forEach((t, k) => { const i = th.length - 1 - k; angle.push(360 - t); value.push(D[i][ib]); });
    return { angleDeg: angle, value };
  };
  const it90 = th.findIndex(v => Math.abs(v - 90) < 1e-6);
  const azimuth = it90 >= 0 ? { angleDeg: [...ph], value: D[it90] } : null;
  const rMax = Math.ceil((p.max_directivity_dbi ?? 0) / 5) * 5;
  return h("div", { class: "sim-pattern" }, h("h4", { text: `${ghz(p.frequency_hz)} · Dmax ${fmt(p.max_directivity_dbi)} dBi` }),
    efficiencyNote,
    rec.efficiency_normalized ? h("div",{class:"note",text:`Lossless efficiency normalized to 100% (raw ${fmt(rec.raw_radiation_efficiency*100,2)}%). Port sensitivity checks passed; raw power balance is preserved.`}) : null,
    h("div", { class: "sim-polars" },
      chartCard("φ = 0° cut (xz), angle = θ", polarChart({ series: [elevation(0, 180)], rMax, rMin: rMax - 30 })),
      chartCard("φ = 90° cut (yz), angle = θ", polarChart({ series: [elevation(90, 270)], rMax, rMin: rMax - 30 })),
      azimuth ? chartCard("θ = 90° cut (xy), angle = φ", polarChart({ series: [azimuth], rMax, rMin: rMax - 30 })) : null));
}

function diagnosticCards(d) {
  const root=h("details",{class:"sim-pattern",open:true},h("summary",{text:"Diagnostics"}));
  if(!d){root.append(h("p",{class:"hint",text:"This cached result predates diagnostics. Rerun to capture port waveforms and mesh statistics."}));return root;}
  const s=d.solver??{}, v=d.voltage, i=d.current;
  const sci=x=>Number.isFinite(x)?x.toExponential(3):"—";
  const ns=x=>Number.isFinite(x)?(x*1e9).toFixed(3)+" ns":"—";
  const duration=Number.isFinite(s.timestep_s)&&Number.isFinite(s.executed_timesteps)?s.timestep_s*s.executed_timesteps:null;
  root.append(h("div",{class:"sim-kpis"},
    kpi("FDTD timestep",Number.isFinite(s.timestep_s)?(s.timestep_s*1e15).toFixed(2)+" fs":"—"),
    kpi("Excitation",String(s.excitation_timesteps??"—")+" steps",ns(s.timestep_s*s.excitation_timesteps)),
    kpi("Executed",String(s.executed_timesteps??"—")+" steps",ns(duration)),
    kpi("Termination",s.termination??"unknown",Number.isFinite(s.final_energy_db)?s.final_energy_db+" dB":""),
    kpi("Peak voltage",sci(v?.peak_abs)+" V",String(v?.samples??0)+" samples"),
    kpi("Peak current",sci(i?.peak_abs)+" A",String(i?.samples??0)+" samples"),
    ...(d.mesh??[]).map(m=>kpi(m.axis.toUpperCase()+" min cell",sci(m.min_mm)+" mm",m.min_at_mm?.map(x=>x.toPrecision(8)).join(" → ")+" mm"))));
  const plots=[];
  for(const [label,p,unit] of [["Source excitation",d.source,"relative"],["Port voltage",v,"V"],["Port current",i,"A"]]){
    if(p?.time_s?.length>1) plots.push(chartCard(label+(p.preview_decimated?" (min/max preview)":""),lineChart({series:[{x:p.time_s.map(t=>t*1e9),y:p.value}],xLabel:"ns",yLabel:unit})));
  }
  const reliability=d.port_reliability;
  if(reliability?.frequency_hz?.length){
    const x=reliability.frequency_hz.map(f=>f/1e9);
    const flags=reliability.reliable??[];
    const stable=flags.filter(v=>v===true).length;
    root.append(h("p",{class:"hint",text:`Port temporal sensitivity: ${stable}/${x.length} samples passed. This is a tail-window comparison, not a guaranteed accuracy bound.${reliability.unavailable_reason?" "+reliability.unavailable_reason:""}`}));
    const errors=reliability.accepted_power_relative_error??[];
    if(errors.some(Number.isFinite)) plots.push(chartCard("Accepted-power sensitivity (%)",lineChart({series:[{x,y:errors.map(v=>Number.isFinite(v)?100*v:null)}],xLabel:"GHz",yLabel:"%",hlines:[{y:100*reliability.accepted_power_relative_tolerance,label:"Tolerance"}]})));
    const gamma=reliability.s11_complex_absolute_error??[];
    if(gamma.some(Number.isFinite)) plots.push(chartCard("Complex S11 sensitivity",lineChart({series:[{x,y:gamma}],xLabel:"GHz",yLabel:"|ΔΓ|",hlines:[{y:reliability.s11_absolute_tolerance,label:"Tolerance"}]})));
  }
  const p=d.power_spectrum;
  if(p?.frequency_hz?.length){
    const peak=p.incident.reduce((m,x)=>Number.isFinite(x)?Math.max(m,x):m,0);
    if(peak>0)for(const [key,label] of [["incident","Incident"],["reflected","Reflected"],["accepted","Accepted (signed)"]]){
      const x=p.frequency_hz.map(f=>f/1e9),y=p[key].map(v=>Number.isFinite(v)?v/peak:null);
      if(y.some(Number.isFinite))plots.push(chartCard(label+" spectral power / peak incident",lineChart({series:[{x,y}],xLabel:"GHz",yLabel:"Ratio"})));
    }
  }
  if(plots.length)root.append(h("div",{class:"sim-charts"},...plots));
  root.append(h("p",{class:"hint",text:"Waveforms retain bucket extrema for plotting; peak and RMS use every finite probe sample. Spectral power is normalized to peak incident for display, not calibrated transmitter watts."}));
  return root;
}

function playbackPanel(records,ctx){
  const root=h("details",{class:"sim-pattern",open:true},h("summary",{text:"Diagnostic probes and fields"}));
  const valid=records.filter(r=>r.time_s?.length||r.frequency_hz?.length||r.td||r.fd);
  for(const r of records)if(r.warning)root.append(h("p",{class:"note warn",text:r.name+": "+r.warning}));
  if(!valid.length)return root;
  const times=valid.flatMap(r=>[r.time_s,r.td?.time_s].filter(a=>a?.length));
  const frequencies=[...new Set(valid.flatMap(r=>[...(r.frequency_hz??[]),...(r.fd?.frequency_hz??[])]))].sort((a,b)=>a-b);
  const lo=times.length?Math.min(...times.map(a=>a[0])):0,hi=times.length?Math.max(...times.map(a=>a.at(-1))):0;
  let mode=times.length?"td":"fd",pos=0,playing=false,last=0,raf=0;
  const visible=new Set(valid.map(r=>r.id));
  const modeSelect=h("select",{"aria-label":"Playback mode"},times.length?h("option",{value:"td",text:"Recorded time domain"}):null,
    frequencies.length?h("option",{value:"fd",text:"Frequency-domain phase"}):null);
  const frequency=h("select",{"aria-label":"Frequency"},frequencies.map(f=>h("option",{value:f,text:ghz(f)})));
  const slider=h("input",{type:"range",min:0,max:1000,step:1,value:0,"aria-label":"Playback position",style:"width:100%"});
  const scale=h("input",{type:"range",min:1,max:50,value:10,step:1,"aria-label":"Arrow length (mm)"});
  const density=h("input",{type:"range",min:1,max:16,value:1,step:1,"aria-label":"Spatial display stride"});
  const speed=h("select",{"aria-label":"Playback speed"},[.25,.5,1,2,4].map(x=>h("option",{value:x,text:x+"×"})));speed.value="1";
  const readout=h("span",{class:"hint"}),charts=h("div",{class:"sim-charts"}),cursors=[];
  const play=h("button",{type:"button",class:"small"},"Play");
  function stop(){playing=false;cancelAnimationFrame(raf);play.textContent="Play";}
  function renderGraphs(){
    charts.replaceChildren();cursors.length=0;
    for(const r of valid.filter(r=>r.type!=="field_dump")){
      let x,y,unit=r.unit,xLabel;
      if(mode==="td"&&r.time_s?.length){x=r.time_s.map(t=>t*1e9);y=r.values;xLabel="ns";}
      else if(mode==="fd"&&r.frequency_hz?.length){x=r.frequency_hz.map(f=>f/1e9);y=r.real.map((a,i)=>a.map((v,j)=>Math.hypot(v,r.imag[i][j])));xLabel="GHz";}
      else continue;
      // Limit plotted points (not playback data) to keep SVG and spread operations bounded.
      const step=Math.max(1,Math.ceil(x.length/6000));
      const indices=x.map((_,i)=>i).filter(i=>i%step===0||i===x.length-1);
      const sx=indices.map(i=>x[i]);
      const chart=lineChart({series:Array.from({length:r.components},(_,j)=>({x:sx,y:indices.map(i=>y[i][j]),label:r.components===1?r.name:"XYZ"[j]})),xLabel,yLabel:unit});
      const cursor=document.createElementNS("http://www.w3.org/2000/svg","line");
      cursor.setAttribute("y1","10");cursor.setAttribute("y2","160");cursor.setAttribute("stroke","#f59e0b");cursor.setAttribute("stroke-width","1");
      chart.append(cursor);cursors.push({cursor,min:x[0],max:x.at(-1)});
      charts.append(chartCard(r.name+" ("+unit+")",chart));
      if(mode==="fd"){
        const phaseChart=lineChart({series:Array.from({length:r.components},(_,j)=>({x:sx,y:indices.map(i=>Math.atan2(r.imag[i][j],r.real[i][j])*180/Math.PI),label:r.components===1?r.name:"XYZ"[j]})),xLabel,yLabel:"Degrees",yMin:-180,yMax:180});
        charts.append(chartCard(r.name+" phase",phaseChart));
      }
    }
  }
  function update(){
    if(!root.isConnected)return;
    slider.value=String(Math.round(pos*1000));
    const time=lo+(hi-lo)*pos,f=Number(frequency.value),phase=360*pos;
    readout.textContent=mode==="td"?(time*1e9).toPrecision(5)+" ns":phase.toFixed(1)+"° · "+ghz(f);
    for(const {cursor,min,max} of cursors){
      const x=mode==="td"?time*1e9:f/1e9;
      cursor.style.display=x<min||x>max?"none":"";
      const p=46+(x-min)/(max-min||1)*504;cursor.setAttribute("x1",p);cursor.setAttribute("x2",p);
    }
    ctx.setDiagnosticFrame?.(diagnosticFrame(valid,{mode,time,frequency:f,phase,visible,scale:Number(scale.value),density:Number(density.value)}));
  }
  function tick(now){
    if(!root.isConnected||!playing){stop();return;}
    if(last)pos=(pos+(now-last)*Number(speed.value)/8000)%1;
    last=now;update();raf=requestAnimationFrame(tick);
  }
  play.onclick=()=>{if(playing)stop();else{playing=true;last=0;play.textContent="Pause";raf=requestAnimationFrame(tick);}};
  slider.oninput=()=>{pos=Number(slider.value)/1000;update();};
  modeSelect.onchange=()=>{stop();mode=modeSelect.value;pos=0;frequency.hidden=mode!=="fd";renderGraphs();update();};
  frequency.hidden=mode!=="fd";frequency.onchange=update;scale.oninput=update;density.oninput=update;
  root.append(h("div",{class:"actions"},modeSelect,frequency,play,speed,readout),
    slider,h("div",{class:"row"},h("label",{text:"Arrow length (mm)"}),scale),
    h("div",{class:"row"},h("label",{text:"Spatial stride"}),density),
    h("div",{class:"hint",text:"Arrows use fixed peak scaling per physical unit. Recorded field frames use nearest recorded time; probe samples are interpolated. Phase playback is not recorded time."}));
  for(const r of valid){
    const check=h("input",{type:"checkbox",checked:true});
    check.onchange=()=>{check.checked?visible.add(r.id):visible.delete(r.id);update();};
    root.append(h("label",{class:"check-inline"},check,r.name+" · "+r.unit));
  }
  root.append(charts);renderGraphs();requestAnimationFrame(update);
  return root;
}
