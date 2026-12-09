// Runner registry and scheduler for the Simulation panel (pure logic, no DOM).
//
// A runner is a place where one case can be solved: the in-browser openEMS wasm
// build ("browser") or a native runner service ("remote"). Any number of
// runners can be configured; the Runners tab edits this list and the
// Simulation tab only runs cases on it. Tokens never go into localStorage or
// projects: they live in tab-scoped session storage, keyed by runner ID.
import { remoteEndpoint } from "./remote.js";

export const BROWSER_ID = "browser";
export const AUTO = "auto";
const LIST_KEY = "radiators.runners", ASSIGN_KEY = "radiators.runner.assign", TOKEN_KEY = "radiators.runner.tokens";
// Keys written by the single-runner editor; read once to migrate.
const LEGACY = { runner: "radiators.runner", url: "radiators.runner.url", token: "radiators.runner.session-token", cpu: "radiators.cpu." };

const newId = () => (globalThis.crypto?.randomUUID?.().replaceAll("-", "") ?? Math.random().toString(16).slice(2).padEnd(12, "0")).slice(0, 12);
const int = (v, d) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= 1 ? n : d; };
const ENGINES = ["cpu", "basic", "webgpu"];
// Higher priority runs first; equal priorities share the queue.
const priorityOf = v => Math.max(-99, Math.min(99, Math.trunc(Number(v)) || 0));

export function defaultBrowserRunner(hw = 4) {
  return { id: BROWSER_ID, kind: "browser", name: "Browser", engine: "cpu", pool: Math.max(1, Math.min(hw, 16)), perJob: 2, priority: 0, enabled: true };
}
// Normalise a stored record so a hand-edited or old entry cannot break the UI.
export function sanitizeRunner(r, hw = 4) {
  if (!r || typeof r !== "object") return null;
  const id = typeof r.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(r.id) ? r.id : null;
  if (!id) return null;
  if (r.kind === "browser") {
    const pool = Math.min(int(r.pool, Math.max(1, Math.min(hw, 16))), 64);
    return { id, kind: "browser", name: String(r.name || "Browser").slice(0, 60), engine: ENGINES.includes(r.engine) ? r.engine : "cpu", pool, perJob: Math.min(pool, int(r.perJob, 2)), priority: priorityOf(r.priority), enabled: r.enabled !== false };
  }
  if (r.kind === "remote") return { id, kind: "remote", name: String(r.name || "Remote").slice(0, 60), url: String(r.url || ""), perJob: int(r.perJob, 2), priority: priorityOf(r.priority), enabled: r.enabled !== false };
  return null;
}

// GPU runners report their devices in health and schedule on GPU slots only: no CPU
// budget, so ncpu_per_job does not apply to them. CPU runners report ncpu / free_cpu.
export const remoteGPUs = info => Array.isArray(info?.devices) ? info.devices.filter(d => d?.kind === "gpu") : [];
export const isGpuRunner = info => remoteGPUs(info).length > 0;
const gpuSum = (info, key) => remoteGPUs(info).reduce((n, d) => n + (Number.isInteger(d[key]) ? Math.max(0, d[key]) : 0), 0);
// Cases that could start on this remote right now.
export function remoteJobsAvailable(info, perJob) {
  if (!info) return 0;
  return isGpuRunner(info) ? gpuSum(info, "free_slots") : Math.floor(info.free_cpu / perJob);
}

// Slots = how many cases may be in flight on this runner at once.
export function runnerSlots(runner, info) {
  if (runner.enabled === false) return 0;
  if (runner.kind === "browser") return Math.max(1, Math.floor(runner.pool / runner.perJob));
  if (!info) return 0;
  return isGpuRunner(info) ? gpuSum(info, "slots") : Math.max(0, Math.floor(info.ncpu / runner.perJob));
}

export function validateHealth(info) {
  if (info?.api_version !== 1 || !info.detached_jobs || !info.batch_submission)
    throw Error("Update remote runner: it must support API version 1 with detached jobs and batch submission");
  if (isGpuRunner(info)) {
    const ok = remoteGPUs(info).every(d => Number.isInteger(d.slots) && d.slots >= 1 && Number.isInteger(d.free_slots) && d.free_slots >= 0 && d.free_slots <= d.slots);
    if (!ok) throw Error("Update remote runner for GPU capacity reporting");
    return info;
  }
  if (!Number.isInteger(info.ncpu) || info.ncpu < 1 || !Number.isInteger(info.free_cpu) || info.free_cpu < 0 || info.free_cpu > info.ncpu)
    throw Error("Update remote runner for CPU capacity reporting");
  return info;
}

// Remote runners a fresh profile starts with, after the browser runner. They run
// without a token (--demo); a profile that already has a runner list keeps its own.
export const DEFAULT_REMOTES = [1, 2, 3].map(n => ({ id: "openems-" + n, kind: "remote", name: "OpenEMS " + n, url: "https://therooftoppri.nz/openems-" + n, perJob: 2, priority: 0, enabled: true }));

export class RunnerRegistry {
  // `local` is localStorage-like ({get,set,remove} with JSON values), `session`
  // a Storage-like object for tokens. `seed` = remote runners to add on a fresh profile.
  constructor({ local, session, hw = 4, seed = [] } = {}) {
    this.local = local; this.session = session; this.hw = hw; this.seed = seed;
    this.list = []; this.tokens = new Map(); this.health = new Map(); this.down = new Map();
    this.listeners = new Set();
    this.load();
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  load() {
    const stored = this.local.get(LIST_KEY);
    let list = Array.isArray(stored) ? stored.map(r => sanitizeRunner(r, this.hw)).filter(Boolean) : null;
    let legacyToken = "";
    if (!list) {
      // First run with the multi-runner editor: carry over the old single choice.
      const cpu = this.local.get(LEGACY.cpu + "browser") || {};
      const browser = { ...defaultBrowserRunner(this.hw), ...(cpu.pool ? { pool: cpu.pool } : {}), ...(cpu.perJob ? { perJob: cpu.perJob } : {}) };
      // The runner the user had selected keeps winning for Auto cases.
      const url = this.local.get(LEGACY.url);
      const wasRemote = this.local.get(LEGACY.runner) === "remote";
      list = [sanitizeRunner({ ...browser, priority: url && !wasRemote ? 1 : 0 }, this.hw)];
      // Only a profile that has never stored anything about runners gets the defaults: not one that
      // is migrating a single-runner choice, and not one whose stored list is damaged.
      const hadRunnerSettings = [LEGACY.runner, LEGACY.url, LEGACY.cpu + "browser", LEGACY.cpu + "remote"].some(k => this.local.get(k) != null);
      if (stored == null && !hadRunnerSettings) list.push(...this.seed.map(r => sanitizeRunner(r, this.hw)).filter(Boolean));
      if (url) {
        const rcpu = this.local.get(LEGACY.cpu + "remote") || {};
        list.push(sanitizeRunner({ id: newId(), kind: "remote", name: "Remote", url, perJob: rcpu.perJob, priority: wasRemote ? 1 : 0 }, this.hw));
        try { const t = JSON.parse(this.session.getItem(LEGACY.token)); if (t?.token && safeEndpoint(t.url) === safeEndpoint(url)) legacyToken = t.token; } catch { /* no token */ }
      }
      this.list = list;
      const remote = list.find(r => r.kind === "remote");
      if (remote && legacyToken) this.tokens.set(remote.id, legacyToken);
      this.save();
      this.saveTokens();
    } else this.list = list;
    this.sort();
    this.loadTokens();
  }
  // Priority order: highest first, otherwise the order the runners were added.
  sort() { this.list.sort((a, b) => b.priority - a.priority); }
  // A deliberate drag establishes strict priorities in displayed order.
  // Ordinary numeric edits can still create ties for load sharing.
  move(id, index) {
    const from = this.list.findIndex(r => r.id === id);
    if (from < 0 || !Number.isInteger(index) || this.list.length > 199) return false;
    const to = Math.max(0, Math.min(this.list.length - 1, index));
    if (from === to) return false;
    const [runner] = this.list.splice(from, 1);
    this.list.splice(to, 0, runner);
    const top = Math.min(99, this.list.length - 1);
    this.list = this.list.map((rec, i) => ({ ...rec, priority: top - i }));
    this.save(); this.emit(); return true;
  }
  save() { this.local.set(LIST_KEY, this.list); }
  loadTokens() {
    let stored = {};
    try { stored = JSON.parse(this.session.getItem(TOKEN_KEY)) || {}; } catch { /* none */ }
    for (const r of this.list) {
      if (r.kind !== "remote" || this.tokens.has(r.id)) continue;
      const t = stored[r.id];
      // A token only applies to the URL it was entered for.
      if (t?.token && safeEndpoint(t.url) === safeEndpoint(r.url)) this.tokens.set(r.id, t.token);
    }
  }
  saveTokens() {
    const out = {};
    for (const r of this.list) {
      const token = this.tokens.get(r.id);
      const url = r.kind === "remote" ? safeEndpoint(r.url) : null;
      if (token?.trim() && url) out[r.id] = { url, token: token.trim() };
    }
    try { if (Object.keys(out).length) this.session.setItem(TOKEN_KEY, JSON.stringify(out)); else this.session.removeItem(TOKEN_KEY); } catch { /* storage unavailable */ }
  }

  get(id) { return this.list.find(r => r.id === id) ?? null; }
  browser() { return this.list.find(r => r.kind === "browser") ?? null; }
  add(kind) {
    if (kind === "browser") {
      if (this.browser()) return this.browser();
      const r = defaultBrowserRunner(this.hw);
      this.list.push(r); this.sort(); this.save(); this.emit(); return r;
    }
    const n = this.list.filter(r => r.kind === "remote").length + 1;
    const r = { id: newId(), kind: "remote", name: "Remote " + n, url: "", perJob: 2, priority: 0, enabled: true };
    this.list.push(r); this.sort(); this.save(); this.emit(); return r;
  }
  remove(id) {
    this.list = this.list.filter(r => r.id !== id);
    this.tokens.delete(id); this.health.delete(id); this.down.delete(id);
    // Pinned cases go back to Auto for good (the browser runner's id is fixed).
    const all = this.local.get(ASSIGN_KEY) || {};
    for (const slug of Object.keys(all)) {
      for (const caseId of Object.keys(all[slug])) if (all[slug][caseId] === id) delete all[slug][caseId];
      if (!Object.keys(all[slug]).length) delete all[slug];
    }
    this.local.set(ASSIGN_KEY, all);
    this.save(); this.saveTokens(); this.emit();
  }
  update(id, patch) {
    const i = this.list.findIndex(r => r.id === id);
    if (i < 0) return null;
    const before = this.list[i];
    const next = sanitizeRunner({ ...before, ...patch, id }, this.hw);
    // Keep half-typed values (an unfinished URL) rather than rejecting them.
    if (next?.kind === "remote" && "url" in patch) next.url = String(patch.url ?? "").trim();
    if (!next) return before;
    this.list[i] = next;
    this.sort();
    if (next.kind === "remote") {
      // A token only follows the endpoint it was entered for; reformatting the URL
      // or typing it after the token keeps it.
      const was = safeEndpoint(before.url), now = safeEndpoint(next.url);
      if (was !== now) {
        this.health.delete(id); this.down.delete(id);
        if (was !== null) { this.tokens.delete(id); this.loadTokens(); }
      }
    }
    this.save(); this.saveTokens(); this.emit();
    return next;
  }
  setToken(id, token) {
    this.tokens.set(id, String(token ?? ""));
    this.health.delete(id); this.down.delete(id);
    this.saveTokens(); this.emit();
  }
  token(id) { return this.tokens.get(id) ?? ""; }

  // ---- per-case assignment (stored by project slug, never by value of a runner)
  assignments(slug) {
    const all = this.local.get(ASSIGN_KEY) || {};
    const mine = all[slug] || {};
    const out = new Map();
    for (const [caseId, runnerId] of Object.entries(mine)) if (this.get(runnerId)) out.set(caseId, runnerId);
    return out;
  }
  assign(slug, caseId, runnerId) {
    const all = this.local.get(ASSIGN_KEY) || {};
    const mine = { ...(all[slug] || {}) };
    if (!runnerId || runnerId === AUTO) delete mine[caseId]; else mine[caseId] = runnerId;
    if (Object.keys(mine).length) all[slug] = mine; else delete all[slug];
    this.local.set(ASSIGN_KEY, all);
    this.emit();
  }
  assignedRunner(slug, caseId) { return this.assignments(slug).get(caseId) ?? AUTO; }

  // ---- state shared by the UI and the scheduler
  info(id) { return this.health.get(id) ?? null; }
  setHealth(id, info) { if (info) this.health.set(id, info); else this.health.delete(id); this.down.delete(id); this.emit(); }
  markDown(id, why) { this.down.set(id, why); this.emit(); }
  slots(id) { const r = this.get(id); return r ? runnerSlots(r, this.info(id)) : 0; }
}

function safeEndpoint(url) { try { return remoteEndpoint(url); } catch { return null; } }

// ---- scheduling -------------------------------------------------------------
// queue: [{ id, runnerId }] in submission order, runnerId = a runner ID or AUTO.
// runners: [{ id, ready, free, priority }]  free = open slots now. Returns the work to
// start now as [{ runnerId, items }] and removes those items from `queue`.
// Pinned items go to their runner first; automatic items then go one at a time
// to the highest-priority runner with an open slot; among runners of equal
// priority, to the one with the most open slots, so a sweep spreads over them
// in proportion to their capacity instead of filling the first.
export function dispatch(queue, runners) {
  const free = new Map(runners.filter(r => r.ready && r.free > 0).map(r => [r.id, r.free]));
  const order = runners.map(r => r.id);
  const priority = new Map(runners.map(r => [r.id, r.priority ?? 0]));
  const out = new Map();
  const take = (item, runnerId) => {
    if (!out.has(runnerId)) out.set(runnerId, []);
    out.get(runnerId).push(item);
    free.set(runnerId, free.get(runnerId) - 1);
  };
  const remaining = [];
  for (const item of queue) {
    if (item.runnerId !== AUTO && free.get(item.runnerId) > 0) take(item, item.runnerId);
    else remaining.push(item);
  }
  const rest = [];
  for (const item of remaining) {
    if (item.runnerId !== AUTO) { rest.push(item); continue; }
    let best = null;
    for (const id of order) {
      if (!(free.get(id) > 0)) continue;
      if (best === null || priority.get(id) > priority.get(best) ||
        (priority.get(id) === priority.get(best) && free.get(id) > free.get(best))) best = id;
    }
    if (best === null) rest.push(item); else take(item, best);
  }
  queue.splice(0, queue.length, ...rest);
  return [...out].map(([runnerId, items]) => ({ runnerId, items }));
}

// Items that can never start: pinned to a runner that is not usable, or
// automatic while no runner is usable.
export function unschedulable(queue, runners) {
  const usable = new Set(runners.filter(r => r.ready && r.slots > 0).map(r => r.id));
  return queue.filter(item => item.runnerId === AUTO ? usable.size === 0 : !usable.has(item.runnerId));
}
