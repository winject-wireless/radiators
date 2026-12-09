// Runners tab: the list of places simulations can run. Each card edits one
// runner of the registry (runners.js); the Simulation tab only picks among them.
import { remoteGPUs, isGpuRunner, remoteJobsAvailable } from "./runners.js";
import { registerServiceWorker, isolationUnavailableReason } from "../platform.js";

const ENGINES = [["cpu", "CPU (experimental)"], ["basic", "Basic"], ["webgpu", "WebGPU (experimental)"]];

// d: { registry, h, runnerState(r), refreshHealth(id), healthNote, recover(id), running(), schedulePoll() }
export function renderRunnersPanel(box, ctx, d) {
  if (box.__runners) return box.__runners;
  const { registry, h } = d;
  const refs = new Map();
  const collapsedKey = "radiators.runners.collapsed";
  let collapsed = new Set();
  try { const saved=JSON.parse(localStorage.getItem(collapsedKey)); if(Array.isArray(saved))collapsed=new Set(saved); } catch { /* storage unavailable */ }
  function saveCollapsed() {
    try { localStorage.setItem(collapsedKey, JSON.stringify([...collapsed])); } catch { /* storage unavailable */ }
  }
  let drag = null;
  const list = h("div", { class: "runner-list" });
  const empty = h("p", { class: "hint", text: "No runners. Add the browser runner or a remote runner to run simulations." });
  const addRemote = h("button", { type: "button", onclick: () => { registry.add("remote"); changed(); } }, "Add remote runner");
  const addBrowser = h("button", { type: "button", onclick: () => { registry.add("browser"); changed(); }, title: "The in-browser openEMS WebAssembly build. One per browser." }, "Add browser runner");
  const lock = h("p", { class: "hint", hidden: true, text: "Runners cannot be edited while a simulation is running." });
  // Structural change (add / remove / rename): rebuild this tab and the Simulation tab.
  const changed = () => { rebuild(); d.schedulePoll(); ctx.refresh(); };

  function field(label, input, hint) {
    return h("label", { class: "runner-field" }, label, input, hint ? h("span", { class: "hint", text: hint }) : null);
  }
  function numberInput(label, value, min, max, onchange) {
    const input = h("input", { type: "number", min, max, value, "aria-label": label });
    input.addEventListener("change", () => onchange(input));
    return input;
  }
  const PRIORITY_HINT = "Higher runs first; equal priorities share the queue.";
  function syncOrder() {
    registry.list.forEach((rec, i) => {
      const card = refs.get(rec.id);
      if(card && card.el !== list.children[i])list.insertBefore(card.el,list.children[i]||null);
      const priority = card?.el.querySelector('input[aria-label="Priority"]');
      if(priority)priority.value=rec.priority;
      if(card)card.rank.textContent=String(i+1);
    });
  }
  function moveRunner(id, index) {
    if(d.running() || !registry.move(id,index))return;
    syncOrder(); update(); d.schedulePoll(); ctx.refresh();
  }
  function clearDrag() {
    if(!drag)return;
    for(const card of refs.values())card.el.classList.remove("runner-dragging","runner-drop-before","runner-drop-after");
    drag=null;
  }
  function decorate(r, el, details, summary) {
    const head=el.querySelector(".runner-head");
    const rank=h("span",{class:"runner-rank",text:String(registry.list.findIndex(x=>x.id===r.id)+1)});
    const grip=h("button",{type:"button",class:"runner-grip","aria-label":"Reorder "+r.name,title:"Drag to change priority; use arrow keys to move"},"⠿");
    const toggle=h("button",{type:"button",class:"runner-collapse","aria-controls":details.id});
    const setCollapsed=value=>{
      if(value)collapsed.add(r.id);else collapsed.delete(r.id);
      details.hidden=value;
      toggle.textContent=value?"▸":"▾";
      toggle.setAttribute("aria-expanded",String(!value));
      toggle.setAttribute("aria-label",(value?"Expand ":"Collapse ")+(registry.get(r.id)?.name||r.name));
      el.classList.toggle("runner-collapsed",value);
    };
    toggle.addEventListener("click",()=>{setCollapsed(!collapsed.has(r.id));saveCollapsed();});
    grip.addEventListener("keydown",e=>{
      if(!["ArrowUp","ArrowDown","Home","End"].includes(e.key)||d.running())return;
      e.preventDefault();
      const i=registry.list.findIndex(x=>x.id===r.id);
      moveRunner(r.id,e.key==="Home"?0:e.key==="End"?registry.list.length-1:i+(e.key==="ArrowUp"?-1:1));
      grip.focus();
    });
    grip.addEventListener("pointerdown",e=>{
      if(e.button!==0||d.running()||drag)return;
      drag={id:r.id,pointer:e.pointerId,startY:e.clientY,index:registry.list.findIndex(x=>x.id===r.id),moved:false};
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener("pointermove",e=>{
      if(!drag||drag.id!==r.id||drag.pointer!==e.pointerId)return;
      if(!drag.moved&&Math.abs(e.clientY-drag.startY)<5)return;
      drag.moved=true;
      el.classList.add("runner-dragging");
      const from=registry.list.findIndex(x=>x.id===r.id);
      let target=from;
      const others=registry.list.filter(x=>x.id!==r.id);
      target=others.findIndex(x=>{const rect=refs.get(x.id).el.getBoundingClientRect();return e.clientY<rect.top+rect.height/2;});
      if(target<0)target=others.length;
      drag.index=target;
      for(const card of refs.values())card.el.classList.remove("runner-drop-before","runner-drop-after");
      if(target!==from){
        const other=others[target]||others.at(-1);
        refs.get(other?.id)?.el.classList.add(target===others.length?"runner-drop-after":"runner-drop-before");
      }
    });
    grip.addEventListener("pointerup",e=>{
      if(!drag||drag.id!==r.id||drag.pointer!==e.pointerId)return;
      const {index,moved}=drag;clearDrag();
      if(moved)moveRunner(r.id,index);
    });
    grip.addEventListener("pointercancel",clearDrag);
    grip.addEventListener("lostpointercapture",clearDrag);
    head.prepend(grip,rank,toggle);
    el.append(summary,details);
    setCollapsed(collapsed.has(r.id));
    return {rank,grip,toggle};
  }
  function priorityInput(r) {
    const input = numberInput("Priority", r.priority, -99, 99, () => {
      const next = registry.update(r.id, { priority: input.value });
      input.value = next.priority;
      syncOrder(); d.schedulePoll(); ctx.refresh();
    });
    input.title = PRIORITY_HINT;
    return field("Priority", input);
  }
  function nameInput(r) {
    const input = h("input", { type: "text", value: r.name, maxlength: 60, "aria-label": "Runner name", class: "runner-name" });
    input.addEventListener("change", () => {
      const next = registry.update(r.id, { name: input.value.trim() || (r.kind === "browser" ? "Browser" : "Remote") });
      input.value = next.name;
      const card=input.closest(".runner-card");
      card?.querySelector("button.danger")?.setAttribute("aria-label", "Remove " + next.name);
      card?.querySelector(".runner-grip")?.setAttribute("aria-label","Reorder "+next.name);
      const toggle=card?.querySelector(".runner-collapse");
      if(toggle)toggle.setAttribute("aria-label",(collapsed.has(r.id)?"Expand ":"Collapse ")+next.name);
      ctx.refresh();
    });
    return input;
  }
  function enabledInput(r) {
    const input = h("input", { type: "checkbox", checked: r.enabled !== false, "aria-label": "Enable runner" });
    input.addEventListener("change", () => { registry.update(r.id, { enabled: input.checked }); changed(); });
    return h("label", { class: "runner-enable", title: "Allow this runner to receive new simulations" }, input, "Enabled");
  }
  const removeButton = r => h("button", { type: "button", class: "small danger", "aria-label": "Remove " + r.name, onclick: () => {
    if (!confirm("Remove runner “" + (registry.get(r.id)?.name ?? r.name) + "”? Cases assigned to it go back to Auto.")) return;
    registry.remove(r.id); collapsed.delete(r.id); saveCollapsed(); changed();
  } }, "Remove");

  function browserCard(r) {
    const status = h("span", { class: "runner-status" });
    const detail = h("span", { class: "hint" });
    const engine = h("select", { "aria-label": "openEMS engine" }, ...ENGINES.map(([value, text]) => h("option", { value, text, disabled: value === "webgpu" && !navigator.gpu })));
    engine.value = r.engine;
    engine.addEventListener("change", () => { registry.update(r.id, { engine: engine.value }); ctx.refresh(); });
    let pool, perJob;
    const save = () => {
      const next = registry.update(r.id, { pool: pool.value, perJob: perJob.value });
      pool.value = next.pool; perJob.value = next.perJob; perJob.max = next.pool;
      update(); ctx.refresh();
    };
    pool = numberInput("CPU pool", r.pool, 1, 64, save);
    perJob = numberInput("ncpu_per_job", r.perJob, 1, r.pool, save);
    const banner = h("div", { class: "note warn", hidden: true });
    const bannerText = h("p");
    const retry = h("button", { type: "button", onclick: async e => {
      e.currentTarget.disabled = true; e.currentTarget.textContent = "Checking isolation…";
      const error = await registerServiceWorker({ manual: true });
      if (error) { d.setError?.(error); ctx.refresh(); }
    } }, "Retry isolation");
    const direct = h("a", { href: location.href, target: "_blank", rel: "noopener noreferrer" }, "Open editor directly (new tab)");
    banner.append(bannerText, retry, direct);
    const el = h("div", { class: "runner-card", "data-runner-id": r.id, "data-kind": "browser" },
      h("div", { class: "runner-head" }, nameInput(r), h("span", { class: "runner-kind", text: "Browser" }), enabledInput(r), status));
    const details=h("div",{class:"runner-details",id:"runner-details-"+r.id},
      h("div", { class: "runner-fields" }, field("Engine", engine), field("ncpu_pool", pool), field("ncpu_per_job", perJob), priorityInput(r)),
      banner,h("div",{class:"runner-detail-actions"},removeButton(r)));
    const chrome=decorate(r,el,details,h("div",{class:"runner-summary"},detail));
    return { el, ...chrome, inputs: [chrome.grip,engine, pool, perJob, ...el.querySelectorAll(".runner-name, button.danger, .runner-field input, .runner-enable input")], update() {
      const rec = registry.get(r.id) ?? r;
      const st = d.runnerState(rec);
      status.textContent = rec.enabled === false ? "Disabled" : st.ready ? "Ready" : "Unavailable";
      status.dataset.state = rec.enabled === false ? "disabled" : st.ready ? "ok" : "bad";
      detail.textContent = st.ready ? rec.engine.toUpperCase()+" · "+rec.pool+" CPU pool · "+st.slots+" concurrent case(s) maximum" : st.note;
      const blockedByIsolation = !st.ready && !!isolationUnavailableReason();
      banner.hidden = rec.enabled === false || st.ready;
      bannerText.textContent = isolationUnavailableReason() || "Browser simulation needs cross-origin isolation. The editor is preparing the service worker; it will reload once when ready.";
      retry.hidden = blockedByIsolation;
    } };
  }

  function remoteCard(r) {
    const status = h("span", { class: "runner-status" });
    const connection = h("span", { class: "hint" });
    const capacity = h("span", { class: "hint" });
    const url = h("input", { type: "url", value: r.url, placeholder: "https://runner.example.com", "aria-label": "Remote runner URL" });
    const token = h("input", { type: "password", value: registry.token(r.id), placeholder: "Runner token (none for a --demo runner)", autocomplete: "off", "aria-label": "Remote runner token" });
    const perJob = numberInput("ncpu_per_job", r.perJob, 1, 4096, () => {
      const next = registry.update(r.id, { perJob: perJob.value });
      perJob.value = next.perJob; update(); ctx.refresh();
    });
    const perJobField = field("ncpu_per_job", perJob);
    let timer;
    const soon = () => { clearTimeout(timer); timer = setTimeout(async () => { await d.refreshHealth(r.id); update(); ctx.refresh(); }, 500); };
    url.addEventListener("input", () => {
      registry.update(r.id, { url: url.value });
      token.value = registry.token(r.id);   // the token belongs to the URL it was entered for
      update(); soon();
    });
    token.addEventListener("input", () => { registry.setToken(r.id, token.value); update(); soon(); });
    const test = h("button", { type: "button", onclick: async () => {
      test.disabled = true;
      try { await d.refreshHealth(r.id, { force: true }); update(); ctx.refresh(); if (registry.info(r.id)) await d.recover(); }
      catch (e) { ctx.notify(e.message, true); }
      finally { test.disabled = d.running(); }
    } }, "Test connection");
    const specs = h("p", { class: "hint" });
    const el = h("div", { class: "runner-card", "data-runner-id": r.id, "data-kind": "remote" },
      h("div", { class: "runner-head" }, nameInput(r), h("span", { class: "runner-kind", text: "Remote" }), enabledInput(r), status));
    const details=h("div",{class:"runner-details",id:"runner-details-"+r.id},
      h("div", { class: "runner-fields" }, field("Runner URL", url), field("Access token", token), perJobField, priorityInput(r)),
      specs,h("div",{class:"runner-detail-actions"},test,removeButton(r)));
    const chrome=decorate(r,el,details,h("div",{class:"runner-summary"},connection,capacity));
    function update() {
      const rec = registry.get(r.id) ?? r;
      const st = d.runnerState(rec), info = registry.info(r.id);
      status.textContent = rec.enabled === false ? "Disabled" : st.ready ? "Ready" : "Unavailable";
      status.dataset.state = rec.enabled === false ? "disabled" : st.ready ? "ok" : "bad";
      const gpus = info ? remoteGPUs(info) : [];
      // A GPU runner schedules on GPU slots only; the CPU count per job does not apply.
      perJobField.hidden = isGpuRunner(info);
      const gpuSlots = gpus.reduce((n, d) => n + (Number.isInteger(d.slots) ? d.slots : 0), 0);
      const gpuFree = gpus.reduce((n, d) => n + (Number.isInteger(d.free_slots) ? Math.max(0, d.free_slots) : 0), 0);
      const gpuLabel = gpus.length ? "GPU: " + gpus.map(d => d.name || "device " + d.index).join(", ") + " · " + gpuFree + "/" + gpuSlots + " GPU slot(s) free · " : "";
      connection.textContent = info ? "Connected · Detached jobs" + (gpus.length ? " · GPU engine" : "") + (info.demo ? " · Demo runner, no token" : "") : st.note;
      capacity.textContent = rec.enabled === false ? "Not accepting new cases" : !info ? "Capacity unavailable"
        : gpus.length ? gpuLabel.replace(/ · $/, "")
        : "ncpu: " + info.ncpu + " · free CPU: " + info.free_cpu + " · " + remoteJobsAvailable(info, rec.perJob) + " job(s) available";
      const host=info?.host;
      const gib=n=>Number.isFinite(n)?(n/1073741824).toFixed(1)+" GiB":null;
      specs.textContent=info ? [info.engine,host?.cpu_model,host?.logical_cpus?host.logical_cpus+" logical CPUs":null,
        host?.memory_total_bytes?("RAM "+(gib(host.memory_available_bytes)||"—")+" free / "+gib(host.memory_total_bytes)):null,
        ...gpus.filter(g=>Number.isFinite(g.memory_total_mib)).map(g=>(g.name||"GPU "+g.index)+": "+(Number.isFinite(g.memory_free_mib)?(g.memory_free_mib/1024).toFixed(1):"—")+"/"+(g.memory_total_mib/1024).toFixed(1)+" GiB VRAM free"),
        Number.isInteger(info.active_jobs)?info.active_jobs+" active · "+(info.queued_jobs??0)+" queued":null].filter(Boolean).join(" · ") : "";
      if (info && !st.ready) connection.textContent = st.note;
      test.disabled = d.running();
    }
    return { el, ...chrome, inputs: [chrome.grip,url, token, perJob, ...el.querySelectorAll(".runner-name, button.danger, .runner-field input, .runner-enable input")], update };
  }

  function rebuild() {
    clearDrag(); list.replaceChildren(); refs.clear();
    for (const r of registry.list) {
      const card = r.kind === "browser" ? browserCard(r) : remoteCard(r);
      refs.set(r.id, card); list.append(card.el);
    }
    update();
  }
  function update() {
    const running = d.running();
    if(running)clearDrag();
    for (const r of registry.list) {
      const card = refs.get(r.id);
      if (!card) continue;
      card.update();
      for (const input of card.inputs) input.disabled = running;
    }
    empty.hidden = registry.list.length > 0;
    addBrowser.hidden = !!registry.browser();
    addRemote.disabled = addBrowser.disabled = running;
    lock.hidden = !running;
  }
  box.append(h("div", { class: "form-section runners" },
    h("div", { class: "sim-run-head" }, h("h3", { text: "Runners" }),
      h("span", { class: "hint sim-case-hint", text: "Highest priority first" })),
    h("div", { class: "sim-run-actions" }, addRemote, addBrowser), lock, empty, list));
  const api = { box, update, rebuild };
  box.__runners = api;
  rebuild();
  return api;
}
