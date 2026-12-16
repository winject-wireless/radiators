#!/usr/bin/env node
// Real browser regression: service-worker isolation, editor boot, WASM FDTD,
// NF2FF, result charts, 3D pattern toggle and JSON download.
import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { chromium } from "playwright";

const dipoleFixture = JSON.parse(await readFile(new URL("../../../tests/fixtures/dipole_2450.json", import.meta.url), "utf8"));
const base = process.argv[2] || "http://localhost:8080/";
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const errors = [];
async function assertDefaultIsometric(page) {
  await page.waitForFunction(() => window.__csxcad?.viewport?._fitted);
  const pose = await page.evaluate(() => {
    const {camera,controls,gizmo} = window.__csxcad.viewport;
    return {ortho:camera.isOrthographicCamera,linked:controls.object===camera&&gizmo.camera===camera,
      direction:camera.position.clone().sub(controls.target).normalize().toArray()};
  });
  assert.ok(pose.ortho && pose.linked, "Startup must use the orthographic camera");
  const expected=[1,-1,1].map(n=>n/Math.sqrt(3));
  assert.ok(pose.direction.every((n,i)=>Math.abs(n-expected[i])<1e-6), "Startup must have an isometric viewing angle");
  const toggle=page.locator("#projectionToggle");
  assert.equal(await toggle.getAttribute("aria-pressed"),"true");
  assert.equal(await toggle.getAttribute("data-projection"),"orthographic");
  assert.ok(await toggle.locator('[data-projection-icon="orthographic"]').isVisible());
}
page.on("pageerror", e => { errors.push(e.message); console.error(e); });
page.on("console", msg => { if (msg.type()==="error" && /WebGLProgram|shader error/i.test(msg.text())) errors.push(msg.text()); });
try {
  // Help contents must stay reachable from any scroll position without
  // occupying reading space or shifting the article when opened.
  const helpContext=await browser.newContext({viewport:{width:360,height:740},isMobile:true,hasTouch:true});
  const help=await helpContext.newPage();
  try {
    const helpUrl = new URL("help.html",base).href;
    const preferenceKey = "radiators-csxcad-prefs-v1";
    const theme = () => help.evaluate(() => ({
      selected: document.documentElement.dataset.theme || null,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      background: getComputedStyle(document.body).backgroundColor
    }));
    await help.emulateMedia({colorScheme:"dark"});
    await help.goto(helpUrl);
    assert.deepEqual(await theme(),{selected:null,scheme:"dark",background:"rgb(9, 11, 15)"});
    await help.evaluate(key=>localStorage.setItem(key,JSON.stringify({theme:"light"})),preferenceKey);
    await help.reload();
    assert.deepEqual(await theme(),{selected:"light",scheme:"light",background:"rgb(243, 245, 248)"});
    const other = await help.context().newPage();
    try {
      await other.goto(helpUrl);
      await help.emulateMedia({colorScheme:"light"});
      await other.evaluate(key=>localStorage.setItem(key,JSON.stringify({theme:"dark"})),preferenceKey);
      await help.waitForFunction(()=>document.documentElement.dataset.theme==="dark");
      assert.deepEqual(await theme(),{selected:"dark",scheme:"dark",background:"rgb(9, 11, 15)"});
      await other.evaluate(key=>localStorage.removeItem(key),preferenceKey);
      await help.waitForFunction(()=>!document.documentElement.dataset.theme);
      assert.deepEqual(await theme(),{selected:null,scheme:"light",background:"rgb(243, 245, 248)"});
    } finally {await other.close();}
    console.log("Help editor theme preference and system fallback: PASS");
    const toc=help.locator("#contents"),button=help.locator("#tocToggle");
    assert.ok(await button.isVisible(),"Mobile contents button missing");
    assert.equal(await button.getAttribute("aria-expanded"),"false");
    assert.equal(await toc.isVisible(),false,"Mobile contents should start closed");
    await help.locator("#troubleshooting").evaluate(el=>el.scrollIntoView({behavior:"instant"}));
    const before=await help.evaluate(()=>scrollY);
    assert.ok(before>1000,"Test did not scroll into help");
    const buttonRect=await button.boundingBox();
    assert.ok(buttonRect.y>=0&&buttonRect.y+buttonRect.height<100,"Contents button must stay in header");
    await button.click();
    assert.equal(await button.getAttribute("aria-expanded"),"true");
    assert.ok(await toc.isVisible());
    assert.ok(await toc.evaluate(el=>el.scrollHeight>el.clientHeight),"Long contents must scroll independently");
    assert.equal(await help.evaluate(()=>scrollY),before,"Opening contents moved the article");
    await help.keyboard.press("Escape");
    assert.equal(await button.getAttribute("aria-expanded"),"false");
    await button.click();
    await toc.getByRole("link",{name:/Simulation domain and mesh/}).click();
    await help.waitForURL(/#mesh$/);
    assert.equal(await button.getAttribute("aria-expanded"),"false");
    assert.equal(await toc.isVisible(),false);
    await help.waitForFunction(()=>{const r=document.querySelector("#mesh").getBoundingClientRect();return r.top>=0&&r.top<150;});
    assert.ok(await help.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Mobile help overflows horizontally");
    await help.setViewportSize({width:1280,height:900});
    await help.waitForFunction(()=>document.querySelector("#contents").open);
    assert.ok(await toc.isVisible(),"Desktop sidebar must remain visible");
    assert.equal(await button.isVisible(),false);
    console.log("Help sticky mobile contents and desktop sidebar: PASS");
  } finally {await helpContext.close();}
  // Simulate upgrading an already-installed non-isolating editor worker.
  // The previous worker can be active when navigator.serviceWorker.ready resolves.
  const legacyHtml = new URL("../www/legacy-test.html", import.meta.url);
  const legacyWorker = new URL("../www/sw-legacy.js", import.meta.url);
  await writeFile(legacyHtml, "<!doctype html><title>Legacy editor</title>");
  await writeFile(legacyWorker, 'self.addEventListener("install",e=>e.waitUntil(self.skipWaiting()));self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));self.addEventListener("fetch",e=>e.respondWith(fetch(e.request)));');
  const upgrade = await browser.newPage();
  try {
    await upgrade.goto(new URL("legacy-test.html", base).href);
    await upgrade.evaluate(async () => {
      await navigator.serviceWorker.register("./sw-legacy.js", { scope: "./" });
      await navigator.serviceWorker.ready;
      sessionStorage.setItem("csxcad-coi-reload", "1");
    });
    await upgrade.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith("/sw-legacy.js"));
    await upgrade.goto(new URL("?example=examples__parametric_yagi.json", base).href);
    try {
      await upgrade.waitForFunction(() => crossOriginIsolated && navigator.serviceWorker.controller?.scriptURL.endsWith("/sw.js"), {}, { timeout: 100000 });
    } catch (error) {
      // Preserve the failing condition and report the lifecycle state instead
      // of an opaque timeout if the Chromium worker upgrade regresses again.
      console.error("Isolation upgrade state:", await upgrade.evaluate(async()=>{
        const r=await navigator.serviceWorker.getRegistration();
        const worker=w=>w?{url:w.scriptURL,state:w.state}:null;
        return {isolated:crossOriginIsolated,controller:worker(navigator.serviceWorker.controller),
          active:worker(r?.active),waiting:worker(r?.waiting),installing:worker(r?.installing),
          reloadAttempted:sessionStorage.getItem("csxcad-coi-reload-v2")};
      }).catch(e=>String(e)));
      throw error;
    }
    console.log("Legacy service worker upgrade: PASS");
  } finally {
    await upgrade.close();
    await Promise.all([unlink(legacyHtml), unlink(legacyWorker)]);
  }
  const blocked = await browser.newContext({ serviceWorkers: "block" });
  try {
    const blockedPage = await blocked.newPage();
    await blockedPage.goto(base);
    await blockedPage.locator('[data-dock="sim"]').click();
    assert.ok(await blockedPage.getByRole("button", { name: "Run", exact: true }).isDisabled());
    assert.ok(await blockedPage.getByRole("link", { name: "Open editor directly (new tab)" }).isVisible());
    // Exercise the real Window.fetch receiver with intercepted HTTP responses.
    // A JS stub alone does not detect WebIDL "Illegal invocation" errors.
    const seen=[];
    let freeCPU=6;
    await blockedPage.route("**/remote-test/v1/**",async route=>{
      const req=route.request(), path=new URL(req.url()).pathname, method=req.method();
      seen.push({method,path,authorization:req.headers().authorization});
      let data;
      if(path.endsWith("/health"))data={api_version:1,ncpu:8,free_cpu:freeCPU,max_cpus:8,memory_limit:false,max_memory_gib:null,detached_jobs:true,batch_submission:true};
      else if(method==="GET"&&path.endsWith("/jobs"))data={jobs:[]};
      else if(method==="POST"&&path.endsWith("/batches"))data={ids:req.postDataJSON().jobs.map(j=>j.id)};
      else if(method==="POST")data={id:req.postDataJSON().id};
      else if(path.endsWith("/result"))data={s11:{logmag_db:[-12]}};
      else data={state:"done"};
      await route.fulfill({status:200,json:data});
    });
    assert.equal(await blockedPage.evaluate(async () => (await import("./js/sim/remote.js")).remoteEndpoint("http://192.168.253.106:8765/")), "http://192.168.253.106:8765");
    const endpoint=new URL("remote-test",base).href;
    await blockedPage.locator('[data-dock="runners"]').click();
    await blockedPage.getByRole("button",{name:"Add remote runner"}).click();
    const remoteCard=blockedPage.locator('.runner-card[data-kind="remote"]');
    await remoteCard.getByLabel("Remote runner URL").fill(endpoint);
    await remoteCard.getByLabel("Remote runner token").fill("  test-token  ");
    await remoteCard.getByRole("button",{name:"Test connection"}).click();
    await remoteCard.getByText("Connected · Detached jobs").waitFor();
    await remoteCard.getByText("ncpu: 8 · free CPU: 6", {exact:false}).waitFor();
    assert.equal(await remoteCard.getByLabel("CPU pool").count(),0);
    freeCPU=0;
    await remoteCard.getByText("ncpu: 8 · free CPU: 0",{exact:false}).waitFor();
    freeCPU=6;
    await remoteCard.getByText("ncpu: 8 · free CPU: 6",{exact:false}).waitFor();
    await blockedPage.waitForFunction(()=>[...document.querySelectorAll("button")].some(b=>b.textContent==="Test connection"&&!b.disabled));
    const received=await blockedPage.evaluate(async endpoint=>{
      const {RemoteRunner}=await import("./js/sim/remote.js");
      return new RemoteRunner(endpoint,"test-token").run({schema_version:2});
    },endpoint);
    assert.deepEqual(received,{s11:{logmag_db:[-12]}});
    assert.deepEqual(seen.filter(x=>!(x.method==="GET"&&(x.path.endsWith("/health")||x.path.endsWith("/jobs")))).map(x=>x.method),["POST","GET","GET"]);
    assert.ok(seen.every(x=>x.authorization==="Bearer test-token"));
    console.log("Remote runner native fetch / health / submission / polling / result: PASS");
    const batchIds=await blockedPage.evaluate(async endpoint=>{
      const {RemoteRunner}=await import("./js/sim/remote.js");
      const ids=["1".repeat(32),"2".repeat(32)];
      const c=new RemoteRunner(endpoint,"test-token");
      return (await c.submitBatch("a".repeat(32),null,ids.map(id=>({id,config:{schema_version:2}})))).ids;
    },endpoint);
    assert.deepEqual(batchIds,["1".repeat(32),"2".repeat(32)]);
    await blockedPage.reload();
    await blockedPage.evaluate(()=>{if(!Object.values(JSON.parse(sessionStorage.getItem("radiators.runner.tokens"))).some(t=>t.token==="test-token"))throw Error("Runner token not retained");});
    const afterReload=await blockedPage.evaluate(async ({endpoint,id})=>{
      const {RemoteRunner}=await import("./js/sim/remote.js");
      return new RemoteRunner(endpoint,"test-token").attach(id);
    },{endpoint,id:batchIds[1]});
    assert.deepEqual(afterReload,{s11:{logmag_db:[-12]}});
    assert.equal(seen.filter(x=>x.method==="POST").length,2,"reattach does not submit another job");
    console.log("Remote batch submission / attachment after reload: PASS");
    // A runner that reports only the exit code must still surface the cause in its log.
    const failure=await blockedPage.evaluate(async endpoint=>{
      const {RemoteRunner}=await import("./js/sim/remote.js");
      const log='Traceback (most recent call last):\n  File "simulate_v2.py", line 258\nValueError: Mesh exceeds cell budget: 7932232 > 7500000\n';
      const error="Native openEMS exited with code 1; inspect log (the solver field data is deleted)";
      let captured;
      const client=new RemoteRunner(endpoint,"test-token",async()=>new Response(JSON.stringify({state:"failed",error,log}),{headers:{"Content-Type":"application/json"}}));
      try{await client.attach("3".repeat(32),{onStatus:s=>{captured=s.log;}});}catch(e){return {message:e.message,log:captured};}
      throw Error("Expected failure");
    },endpoint);
    assert.equal(failure.message,"Mesh exceeds cell budget: 7932232 > 7500000");
    assert.match(failure.log,/Traceback/);
    console.log("Remote failure reason and complete log: PASS");
    // A transient network loss must not cancel a job that may be hours in:
    // the client backs off and keeps polling, and sends no DELETE.
    const flaky=[];
    await blockedPage.route("**/remote-flaky/v1/**",async route=>{
      const req=route.request(), path=new URL(req.url()).pathname, method=req.method();
      flaky.push({method,path});
      const polls=flaky.filter(x=>x.method==="GET"&&!x.path.endsWith("/result")).length;
      if(method==="POST")return route.fulfill({status:200,json:{id:req.postDataJSON().id}});
      if(path.endsWith("/result"))return route.fulfill({status:200,json:{s11:{logmag_db:[-9]}}});
      if(polls===1)return route.abort("connectionfailed");                                   // offline
      if(polls===2)return route.fulfill({status:502,contentType:"text/html",body:"<html>bad gateway</html>"}); // proxy error page
      return route.fulfill({status:200,json:{state:"done"}});
    });
    const flakyEndpoint=new URL("remote-flaky",base).href;
    const recovered=await blockedPage.evaluate(async endpoint=>{
      const {RemoteRunner}=await import("./js/sim/remote.js");
      const notes=[];
      const result=await new RemoteRunner(endpoint,"test-token").run({schema_version:2},{onStatus:s=>notes.push(s)});
      return {result,notes};
    },flakyEndpoint);
    assert.deepEqual(recovered.result,{s11:{logmag_db:[-9]}});
    const unreachable=recovered.notes.filter(n=>n.state==="unreachable");
    assert.equal(unreachable.length,2,"both failures reported as unreachable");
    assert.match(unreachable[1].error,/HTTP 502/);                       // status kept, not a JSON parse error
    assert.ok(unreachable[1].retry_ms>unreachable[0].retry_ms,"backs off");
    assert.ok(!flaky.some(x=>x.method==="DELETE"),"never cancels the remote job on network loss");
    console.log("Remote runner keeps the job through network loss and proxy errors: PASS");
    // A fresh profile outside automation starts with the browser runner and the three default remote runners.
    {
      const fresh=await browser.newContext({serviceWorkers:"block"});
      try{
        await fresh.addInitScript(()=>Object.defineProperty(navigator,"webdriver",{get:()=>false}));
        const freshPage=await fresh.newPage();
        const seen=new Set();
        await freshPage.route("https://therooftoppri.nz/**",route=>{
          const url=new URL(route.request().url());seen.add(url.pathname.split("/")[1]+"/"+url.pathname.split("/")[2]);
          return route.fulfill({headers:{"access-control-allow-origin":"*"},json:{api_version:1,demo:true,ncpu:4,free_cpu:4,max_cpus:4,detached_jobs:true,batch_submission:true}});
        });
        await freshPage.goto(new URL("?debug=1",base).href);
        await freshPage.waitForFunction(()=>window.__csxcad?.state?.doc,{},{timeout:20000});
        await freshPage.locator('[data-dock="runners"]').click();
        const names=await freshPage.locator(".runner-card .runner-name").evaluateAll(e=>e.map(x=>x.value));
        assert.deepEqual(names,["Browser","OpenEMS 1","OpenEMS 2","OpenEMS 3"]);
        const urls=await freshPage.getByLabel("Remote runner URL").evaluateAll(e=>e.map(x=>x.value));
        assert.deepEqual(urls,[1,2,3].map(n=>"https://therooftoppri.nz/openems-"+n));
        await freshPage.locator('.runner-card[data-kind="remote"]').last().getByText("Connected · Detached jobs · Demo runner, no token").waitFor();
        assert.deepEqual([...seen].sort(),["openems-1/v1","openems-2/v1","openems-3/v1"],"every default runner is probed without a token");
        const last=freshPage.locator('.runner-card[data-kind="remote"]').last();
        await last.getByRole("button",{name:"Collapse OpenEMS 3"}).click();
        assert.equal(await last.getByLabel("Remote runner URL").isVisible(),false);
        assert.equal(await last.getByText(/free CPU:/).isVisible(),true,"capacity stays visible when collapsed");
        const grip=last.getByRole("button",{name:"Reorder OpenEMS 3"});
        await grip.press("Home");
        assert.equal(await freshPage.locator(".runner-card .runner-name").first().inputValue(),"OpenEMS 3");
        await freshPage.reload();
        await freshPage.locator('[data-dock="runners"]').click();
        const first=freshPage.locator(".runner-card").first();
        assert.equal(await first.locator(".runner-name").inputValue(),"OpenEMS 3","drag priority persists");
        assert.equal(await first.getByLabel("Remote runner URL").isVisible(),false,"collapsed state persists");
        await first.getByRole("button",{name:"Expand OpenEMS 3"}).click();
        assert.equal(await first.getByLabel("Remote runner URL").isVisible(),true);
        // Use compact cards so the adjacent drop target fits inside the dock.
        await first.getByRole("button",{name:"Collapse OpenEMS 3"}).click();
        await freshPage.locator(".runner-card").nth(1).getByRole("button",{name:"Collapse Browser"}).click();
        await first.getByRole("button",{name:"Reorder OpenEMS 3"}).scrollIntoViewIfNeeded();
        const grab=await first.getByRole("button",{name:"Reorder OpenEMS 3"}).boundingBox();
        const next=await freshPage.locator(".runner-card").nth(1).boundingBox();
        await freshPage.mouse.move(grab.x+grab.width/2,grab.y+grab.height/2);
        await freshPage.mouse.down();
        await freshPage.mouse.move(grab.x+grab.width/2,next.y+next.height*.75,{steps:8});
        await freshPage.mouse.up();
        assert.equal(await freshPage.locator(".runner-card .runner-name").nth(1).inputValue(),"OpenEMS 3","pointer drag changes priority");
        assert.ok(Number(await freshPage.locator(".runner-card").first().locator('input[aria-label="Priority"]').inputValue())>Number(await freshPage.locator(".runner-card").nth(1).locator('input[aria-label="Priority"]').inputValue()));
      }finally{await fresh.close();}
      console.log("Fresh profile: browser runner plus the three default remote runners: PASS");
    }
    // Several runners: Run all spreads auto cases over every ready runner, a
    // pinned case stays on its runner and a runner that rejects work is skipped.
    {
      const fakeResult={schema_version:2,name:"fake",s11:{frequency_hz:[2.4e9,2.5e9],real:[0,0],imag:[0,0],logmag_db:[-5,-12],phase_deg:[0,0],vswr:[2,1.5]},
        impedance:{frequency_hz:[2.4e9,2.5e9],real_ohm:[50,50],imag_ohm:[0,0]},patterns:[],mesh_total_cells:1000,seconds:1,generator:"remote native openEMS",diagnostics:{},solver_warnings:[],input_config:{excitation:{center_hz:2.45e9},solver:{}}};
      const submitted={a:[],b:[]},cpusSent={a:[],b:[]},batchSizes={a:[],b:[]};let bRejects=false,bGpu=false,holdJobs=false,rebalanceMode=false,bFinished=false,aFinished=false;
      const stoppedJobs=new Set(),jobCases=new Map(),releasedJobs=new Set(),jobPayloads={a:[],b:[]},recoveryJobs={a:[],b:[]},statusRequests=[];
      for(const key of ["a","b"]){
        await blockedPage.route(`**/runner-${key}/v1/**`,async route=>{
          const req=route.request(),path=new URL(req.url()).pathname,method=req.method();
          if(path.endsWith("/health")){
            // A GPU runner has no CPU budget: it reports GPU slots and no ncpu / free_cpu.
            if(key==="b"&&bGpu)return route.fulfill({json:{api_version:1,engine_type:"gpu",slots:2,free_slots:2,devices:[{kind:"gpu",index:0,name:"Mock GPU",slots:2,free_slots:2}],detached_jobs:true,batch_submission:true}});
            return route.fulfill({json:{api_version:1,ncpu:8,free_cpu:8,max_cpus:8,memory_limit:false,max_memory_gib:null,detached_jobs:true,batch_submission:true,release_queued:rebalanceMode}});
          }
          if(method==="GET"&&path.endsWith("/jobs"))return route.fulfill({json:{jobs:recoveryJobs[key]}});
          if(method==="POST"&&path.endsWith("/batches")){
            if(key==="b"&&bRejects)return route.fulfill({status:400,json:{error:"rejected"}});
            const jobs=req.postDataJSON().jobs;jobPayloads[key].push(...jobs);submitted[key].push(...jobs.map(j=>j.case_id));
            for(const j of jobs){jobCases.set(j.id,j.case_id);assert.equal(j.require_capacity,false,"individual cases can queue on a busy server");}
            cpusSent[key].push(...jobs.map(j=>j.config.solver?.resources?.cpus));batchSizes[key].push(jobs.length);
            return route.fulfill({json:{ids:jobs.map(j=>j.id)}});
          }
          if(path.endsWith("/result"))return route.fulfill({json:fakeResult});
          if(method==="POST"&&path.endsWith("/release-queued")){
            const released=path.split("/").at(-2);
            if(!rebalanceMode||key!=="a"||jobCases.get(released)!=="case-0003")return route.fulfill({status:409,json:{error:"Job is no longer queued"}});
            releasedJobs.add(released);return route.fulfill({json:{released:true}});
          }
          const jobId=path.split("/").at(-1);
          if(method==="GET")statusRequests.push({key,jobId});
          if(method==="DELETE"){stoppedJobs.add(jobId);return route.fulfill({json:{}});}
          if(rebalanceMode){
            const state=releasedJobs.has(jobId)?"cancelled":(key==="a"?aFinished:bFinished)?"done":["case-0003","case-0004"].includes(jobCases.get(jobId))?"queued":"running";
            return route.fulfill({json:{state,log:"",error:releasedJobs.has(jobId)?"Released for rebalancing":null}});
          }
          return route.fulfill({json:{state:stoppedJobs.has(jobId)?"cancelled":holdJobs?(["case-0003","case-0004"].includes(jobCases.get(jobId))?"queued":"running"):"done",log:""}});
        });
      }
      // Replace the earlier test runner with two fresh ones.
      await blockedPage.locator('[data-dock="runners"]').click();
      const cards=blockedPage.locator('.runner-card[data-kind="remote"]');
      while(await cards.count()){
        blockedPage.once("dialog",d=>d.accept());
        await cards.first().getByRole("button",{name:/^Remove/}).click();
      }
      for(const [i,key] of ["a","b"].entries()){
        await blockedPage.getByRole("button",{name:"Add remote runner"}).click();
        const card=blockedPage.locator('.runner-card[data-kind="remote"]').nth(i);
        await card.getByLabel("Runner name").fill("Runner "+key.toUpperCase());await card.getByLabel("Runner name").press("Tab");
        const fresh=blockedPage.locator('.runner-card[data-kind="remote"]').nth(i);
        await fresh.getByLabel("Remote runner URL").fill(new URL("runner-"+key,base).href);
        await fresh.getByLabel("Remote runner token").fill("tok-"+key);
        await fresh.getByText("Connected · Detached jobs").waitFor();
        assert.equal(await fresh.getByRole("spinbutton",{name:"ncpu_per_job"}).inputValue(),"2","ncpu_per_job belongs to the runner");
      }
      await blockedPage.goto(new URL("?debug=1",base).href);
      await blockedPage.waitForFunction(()=>window.__csxcad?.state?.doc,{},{timeout:20000});
      const doc=await blockedPage.evaluate(()=>structuredClone(window.__csxcad.state.doc));
      doc.parameters={...(doc.parameters||{}),smoke_case:1};
      doc.sweep={enabled:true,mode:"product",parameters:{smoke_case:{values:[1,2,3,4]}}};
      await blockedPage.locator("#openFile").setInputFiles({name:"runners-sweep.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(doc))});
      await blockedPage.waitForFunction(()=>document.querySelector("#resultCase")?.options.length===4);
      await blockedPage.locator('[data-dock="sim"]').click();
      assert.equal(await blockedPage.locator("#sim").getByLabel("CPU pool").count(),0,"the Simulation tab has no runner settings");
      const rows=blockedPage.locator("#sim .sim-case-row[data-case-id]");
      assert.equal(await rows.count(),4);
      const ids=await rows.evaluateAll(r=>r.map(x=>x.dataset.caseId));
      const finished=()=>blockedPage.waitForFunction(()=>/4\/4 completed/.test(document.querySelector("#sim .sim-stats")?.textContent||"")||document.querySelector("#simBadge")?.textContent==="✓",{},{timeout:30000}).catch(async e=>{
        console.error("DEBUG",await blockedPage.evaluate(()=>({stats:document.querySelector("#sim .sim-stats")?.textContent,status:document.querySelector("#status")?.textContent,badge:document.querySelector("#simBadge")?.textContent,rows:[...document.querySelectorAll("#sim .sim-case-row[data-case-id]")].map(r=>r.dataset.status+" "+r.querySelector(".sim-case-detail")?.textContent),warn:document.querySelector("#sim .note.warn")?.textContent})));throw e;});
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.equal(submitted.a.length,2,"auto cases spread equally: "+JSON.stringify(submitted));
      assert.equal(submitted.b.length,2);
      // Recover an existing remote job, then submit another case without waiting
      // for recovery to finish. The recovered job must never be submitted again.
      const recoveredJob=jobPayloads.a[0];
      const recoveredIndex=ids.indexOf(recoveredJob.case_id);
      const secondRecoveredJob=jobPayloads.b[0];
      const secondRecoveredIndex=ids.indexOf(secondRecoveredJob.case_id);
      const newIndex=ids.findIndex(id=>id!==recoveredJob.case_id&&id!==secondRecoveredJob.case_id);
      await blockedPage.locator('[data-dock="runners"]').click();
      const priority=cards.first().getByRole("spinbutton",{name:"Priority"});
      await priority.fill("5");await priority.press("Tab");
      recoveryJobs.a=[{id:recoveredJob.id,case_id:recoveredJob.case_id,case_key:recoveredJob.case_key,state:"running",created_at:Date.now()/1000}];
      const duplicateId="f".repeat(32);
      recoveryJobs.b=[{...recoveryJobs.a[0],id:duplicateId,created_at:Date.now()/1000+1}];
      submitted.a.length=submitted.b.length=0;holdJobs=true;
      assert.equal(await cards.first().getByText("Server jobs / recovery",{exact:true}).count(),0);
      await blockedPage.locator('[data-dock="sim"]').click();
      await rows.nth(recoveredIndex).getByRole("button",{name:"Stop "+ids[recoveredIndex],exact:true}).waitFor();
      assert.equal(await rows.nth(recoveredIndex).getByRole("button",{name:"Start "+ids[recoveredIndex],exact:true}).isHidden(),true,"recovered job cannot be duplicated");
      const startAfterRecovery=rows.nth(newIndex).getByRole("button",{name:"Start "+ids[newIndex],exact:true});
      await startAfterRecovery.click();
      await rows.nth(newIndex).getByRole("button",{name:"Stop "+ids[newIndex],exact:true}).waitFor();
      // Recover another runner while the first recovered job and new case are active.
      recoveryJobs.b.push({id:secondRecoveredJob.id,case_id:secondRecoveredJob.case_id,case_key:secondRecoveredJob.case_key,state:"running",created_at:Date.now()/1000});
      await blockedPage.locator('[data-dock="runners"]').click();

      await blockedPage.locator('[data-dock="sim"]').click();
      await rows.nth(secondRecoveredIndex).getByRole("button",{name:"Stop "+ids[secondRecoveredIndex],exact:true}).waitFor();
      holdJobs=false;recoveryJobs.a=[];recoveryJobs.b=[];
      await blockedPage.getByText("3/3 completed",{exact:true}).first().waitFor();
      assert.deepEqual([...submitted.a,...submitted.b],[ids[newIndex]],"only the new case is submitted during recovery");
      assert.ok(statusRequests.some(x=>x.key==="a"&&x.jobId===recoveredJob.id));
      assert.ok(!statusRequests.some(x=>x.jobId===duplicateId),"lower priority duplicate is not attached");
      // Stop a server-queued case and an executing remote case without stopping the sweep.
      submitted.a.length=submitted.b.length=0;
      await blockedPage.locator('[data-dock="runners"]').click();
      await priority.fill("0");await priority.press("Tab");
      for(const card of await cards.all()){
        const cpu=card.getByRole("spinbutton",{name:"ncpu_per_job"});
        await cpu.fill("8");await cpu.press("Tab");
      }
      await blockedPage.locator('[data-dock="sim"]').click();
      holdJobs=true;
      await rows.nth(0).getByRole("button",{name:"Start "+ids[0],exact:true}).click();
      await rows.nth(0).getByText("Running",{exact:true}).waitFor();
      await rows.nth(1).getByRole("button",{name:"Start "+ids[1],exact:true}).click();
      await rows.nth(1).getByText("Running",{exact:true}).waitFor();
      const enqueue=rows.nth(2).getByRole("button",{name:"Start "+ids[2],exact:true});
      assert.equal(await rows.nth(2).getAttribute("data-status"),"done");
      assert.equal(await enqueue.textContent(),"Rerun","completed cases keep Rerun even when runners are busy");
      assert.equal(await enqueue.isEnabled(),true,"busy runners still accept explicit reruns");
      await enqueue.click();
      await rows.nth(3).getByRole("button",{name:"Start "+ids[3],exact:true}).click();
      await rows.nth(2).getByText("Enqueued",{exact:true}).waitFor();
      await rows.nth(2).getByText(/Waiting for server resources/).waitFor();
      await rows.nth(2).getByRole("button",{name:"Stop "+ids[2],exact:true}).click();
      await rows.nth(2).getByText("Stopped",{exact:true}).waitFor();
      await rows.nth(0).getByRole("button",{name:"Stop "+ids[0],exact:true}).click();
      await rows.nth(0).getByText("Stopped",{exact:true}).waitFor();
      holdJobs=false;
      await blockedPage.getByText("2/4 completed · 2 stopped",{exact:true}).first().waitFor();
      assert.deepEqual([...stoppedJobs].map(id=>jobCases.get(id)).sort(),[ids[0],ids[2]].sort(),"only the selected remote jobs were cancelled");
      assert.ok([...submitted.a,...submitted.b].includes(ids[2]),"enqueued case was already submitted to its server");
      assert.ok(cpusSent.a.slice(-2).every(n=>n===8)&&cpusSent.b.slice(-2).every(n=>n===8),"busy-runner test uses its configured CPU allocation");
      // Both queues are submitted immediately. When B empties first, only the
      // unstarted Auto case on A is released and re-submitted to B.
      submitted.a.length=submitted.b.length=0;rebalanceMode=true;
      await blockedPage.locator('[data-dock="runners"]').click();
      for(const card of await cards.all()){
        const response=blockedPage.waitForResponse(r=>r.url().endsWith("/v1/health")&&r.ok());
        await card.getByRole("button",{name:"Test connection"}).click();
        await response;
        await card.getByRole("button",{name:"Test connection"}).isEnabled();
      }
      await blockedPage.locator('[data-dock="sim"]').click();
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await rows.nth(2).getByText(/Runner A · Waiting for server resources/).waitFor();
      await rows.nth(3).getByText(/Runner B · Waiting for server resources/).waitFor();
      assert.equal(submitted.a.length,2);assert.equal(submitted.b.length,2);
      bFinished=true;
      await blockedPage.waitForFunction(()=>document.querySelectorAll("#sim .sim-case-row")[2]?.dataset.status==="done",{},{timeout:30000});
      assert.deepEqual([...releasedJobs].map(id=>jobCases.get(id)),[ids[2]],"only a queued job moves");
      assert.equal(submitted.b.filter(id=>id===ids[2]).length,1,"released case submitted to destination exactly once");
      aFinished=true;await finished();rebalanceMode=false;
      await blockedPage.locator('[data-dock="runners"]').click();
      for(const card of await cards.all()){
        const cpu=card.getByRole("spinbutton",{name:"ncpu_per_job"});
        await cpu.fill("2");await cpu.press("Tab");
      }
      await blockedPage.locator('[data-dock="sim"]').click();
      // Pin the first case to Runner B and run everything again.
      submitted.a.length=submitted.b.length=0;
      const select=rows.nth(0).locator("select.sim-case-runner");
      // Resetting priority preserves the current order among ties; the browser
      // may follow Runner A after the earlier priority-recovery test.
      assert.deepEqual((await select.locator("option").allTextContents()).sort(),["Auto","Browser (unsupported)","Runner A","Runner B"].sort());
      await select.selectOption({label:"Runner B"});
      await blockedPage.reload();
      await blockedPage.locator('[data-dock="sim"]').click();
      assert.equal(await blockedPage.locator("#sim .sim-case-row").first().locator("select.sim-case-runner option:checked").textContent().then(t=>t.replace(/ \(offline\)$/,"")),"Runner B","assignment survives a reload");
      await blockedPage.locator('[data-dock="runners"]').click();
      for(const i of [0,1]){const t=blockedPage.locator('.runner-card[data-kind="remote"]').nth(i);await t.getByLabel("Remote runner token").fill("tok-"+"ab"[i]);await t.getByText("Connected · Detached jobs").waitFor();}
      await blockedPage.locator('[data-dock="sim"]').click();
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.ok(submitted.b.includes(ids[0])&&!submitted.a.includes(ids[0]),"a pinned case stays on its runner: "+JSON.stringify(submitted));
      assert.equal(submitted.a.length+submitted.b.length,4);
      // Priority: a higher-priority runner takes the whole queue while it has room.
      submitted.a.length=submitted.b.length=0;
      await blockedPage.locator('[data-dock="runners"]').click();
      const prio=blockedPage.locator('.runner-card[data-kind="remote"]').nth(1).getByRole("spinbutton",{name:"Priority"});
      await prio.fill("1");await prio.press("Tab");
      assert.equal(await blockedPage.locator('.runner-card .runner-name').first().inputValue(),"Runner B","the list is sorted by priority");
      await blockedPage.locator('[data-dock="sim"]').click();
      await blockedPage.locator("#sim .sim-case-row").first().locator("select.sim-case-runner").selectOption("auto");
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.equal(submitted.b.length,4,"higher priority first: "+JSON.stringify(submitted));
      // Disabled runners keep settings, survive reload, and receive no new work.
      submitted.a.length=submitted.b.length=0;
      await blockedPage.locator('[data-dock="runners"]').click();
      const toggleB=blockedPage.locator('.runner-card[data-kind="remote"]').first();
      await toggleB.getByRole("checkbox",{name:"Enable runner"}).uncheck();
      await toggleB.getByText("Disabled",{exact:true}).waitFor();
      await blockedPage.reload();
      await blockedPage.locator('[data-dock="runners"]').click();
      assert.equal(await toggleB.getByRole("checkbox",{name:"Enable runner"}).isChecked(),false,"disabled state survives reload");
      assert.equal(await toggleB.getByLabel("Runner name").inputValue(),"Runner B");
      await blockedPage.locator('[data-dock="sim"]').click();
      assert.equal(await rows.first().locator("select.sim-case-runner option").filter({hasText:"Runner B (disabled)"}).isDisabled(),true);
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.equal(submitted.a.length,4,"enabled runner receives all cases");
      assert.equal(submitted.b.length,0,"disabled runner receives no cases");
      await blockedPage.locator('[data-dock="runners"]').click();
      await toggleB.getByRole("checkbox",{name:"Enable runner"}).check();
      await toggleB.getByText("Ready",{exact:true}).waitFor();
      await blockedPage.locator('[data-dock="sim"]').click();
      // A runner that rejects the submission is skipped; its auto cases move to the other.
      submitted.a.length=submitted.b.length=cpusSent.a.length=cpusSent.b.length=0;bRejects=true;
      await blockedPage.locator("#sim .sim-case-row").first().locator("select.sim-case-runner").selectOption("auto");
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.deepEqual(submitted.a.sort(),[...ids].sort(),"rejected work is rerouted: "+JSON.stringify(submitted));
      assert.equal(submitted.b.length,0);
      assert.equal(cpusSent.a.length,4,"CPU allocation captured for all four failover jobs");
      assert.ok(cpusSent.a.every(n=>n===2),"a CPU runner is sent ncpu_per_job: "+cpusSent.a);
      // A GPU runner: GPU slots only, so no ncpu_per_job field and no CPU count sent.
      submitted.a.length=submitted.b.length=cpusSent.a.length=cpusSent.b.length=batchSizes.a.length=batchSizes.b.length=0;bRejects=false;bGpu=true;
      await blockedPage.locator('[data-dock="runners"]').click();
      const gpuCard=blockedPage.locator('.runner-card[data-kind="remote"]').first();
      assert.equal(await gpuCard.getByLabel("Runner name").inputValue(),"Runner B");
      await gpuCard.getByRole("button",{name:"Test connection"}).click();
      await gpuCard.getByText(/Mock GPU · 2\/2 GPU slot\(s\) free/).waitFor();
      assert.equal(await gpuCard.getByRole("spinbutton",{name:"ncpu_per_job"}).isVisible(),false,"a GPU runner has no CPU allocation");
      assert.equal(await blockedPage.locator('.runner-card[data-kind="remote"]').nth(1).getByRole("spinbutton",{name:"ncpu_per_job"}).isVisible(),true,"a CPU runner keeps it");
      await blockedPage.locator('[data-dock="sim"]').click();
      await blockedPage.getByRole("button",{name:"Run all (4)",exact:true}).click();
      await finished();
      assert.equal(submitted.b.length,2,"the higher-priority GPU runner takes its 2 GPU slots: "+JSON.stringify(submitted));
      assert.equal(submitted.a.length,2,"and the rest spills over to the CPU runner");
      assert.ok(cpusSent.b.every(n=>n===undefined),"no CPU count is sent to a GPU runner: "+cpusSent.b);
      assert.ok(Math.max(...batchSizes.b)<=2,"at most the GPU slots are submitted at once: "+batchSizes.b);
      // A --demo runner needs no token; a runner that wants one says so and is not polled again.
      {
        const seenAuth=[];let lockedHits=0;
        await blockedPage.route("**/runner-demo/v1/**",route=>{seenAuth.push(route.request().headers()["authorization"]);return route.fulfill({json:{api_version:1,demo:true,ncpu:4,free_cpu:4,max_cpus:4,detached_jobs:true,batch_submission:true,jobs:[]}});});
        await blockedPage.route("**/runner-locked/v1/**",route=>{lockedHits++;return route.fulfill({status:403,json:{error:"Authorization header missing (check reverse proxy)"}});});
        await blockedPage.locator('[data-dock="runners"]').click();
        for(const key of ["demo","locked"]){
          await blockedPage.getByRole("button",{name:"Add remote runner"}).click();
          const added=blockedPage.locator('.runner-card[data-kind="remote"]').last();
          await added.getByLabel("Runner name").fill("Runner "+key);await added.getByLabel("Runner name").press("Tab");
          await blockedPage.locator('.runner-card[data-kind="remote"]').last().getByLabel("Remote runner URL").fill(new URL("runner-"+key,base).href);
        }
        const demoCard=blockedPage.locator('.runner-card[data-kind="remote"]').nth(-2),lockedCard=blockedPage.locator('.runner-card[data-kind="remote"]').last();
        await demoCard.getByText("Connected · Detached jobs · Demo runner, no token").waitFor();
        assert.ok(seenAuth.length>0&&seenAuth.every(a=>a===undefined),"no Authorization header is sent without a token: "+seenAuth);
        await lockedCard.getByText("This runner needs an access token").first().waitFor();
        const hits=lockedHits;
        await blockedPage.waitForTimeout(3600);
        assert.ok(lockedHits<=hits+1,"a runner that needs a token is not polled again: "+hits+" -> "+lockedHits);
        // Leave no extra runners or routes behind for the sections that follow.
        for(let n=0;n<2;n++){
          blockedPage.once("dialog",d=>d.accept());
          await blockedPage.locator('.runner-card[data-kind="remote"]').last().getByRole("button",{name:/^Remove/}).click();
        }
        await blockedPage.unroute("**/runner-demo/v1/**");await blockedPage.unroute("**/runner-locked/v1/**");
      }
      console.log("Several runners: equal spread, pinned cases, failover, persisted assignment, GPU runner, demo runner: PASS");
    }
  // Geometry scripts are code from a document: the worker must not be able to
  // reach stored data or the network, including through the prototype chain or
  // a dynamically imported module (an own undefined property on self is not
  // enough; fetch/indexedDB/caches/navigator live on WorkerGlobalScope).
    const probe = await blockedPage.evaluate(async () => {
        const worker = new Worker(new URL("./js/script-worker.js", location.href), { type: "module" });
        const ready = new Promise(resolve => {
          const handler = e => { if (e.data?.ready) { worker.removeEventListener("message", handler); resolve(); } };
          worker.addEventListener("message", handler);
        });
        await ready;
        const run = source => new Promise(resolve => {
          const handler = e => { if (e.data?.ready) return; worker.removeEventListener("message", handler); resolve(e.data); };
          worker.addEventListener("message", handler);
          worker.postMessage({ id: 1, source, argsJSON: null });
        });
        const report = body => `const args = {}; function generate() { return []; }
          let out; try { out = (() => { ${body} })(); } catch (e) { out = "threw: " + e.message; }
          throw new Error("PROBE " + out);`;
        const attempts = {
          directFetch: "return typeof fetch;",
          prototypeFetch: "let p = self; while (p) { if (Object.getOwnPropertyDescriptor(p, 'fetch')) return 'found on chain'; p = Object.getPrototypeOf(p); } return 'absent';",
          prototypeIndexedDB: "return String(Object.getOwnPropertyDescriptor(WorkerGlobalScope.prototype, 'indexedDB'));",
          workerGlobalCaches: "let p = self; while (p) { if (Object.getOwnPropertyDescriptor(p, 'caches')) return 'found on chain'; p = Object.getPrototypeOf(p); } return 'absent';",
          navigatorBeacon: "return typeof navigator;",
          spawnWorker: "return typeof Worker;",
          // A dynamic import cannot be blocked by inspecting the source; the
          // guarantee is that an imported module shares this stripped realm,
          // which is what the checks above establish.
          wasmStreaming: "return typeof WebAssembly;",
        };
        const results = {};
        for (const [name, body] of Object.entries(attempts)) {
          const answer = await run(report(body));
          results[name] = String(answer.error || "").replace(/^PROBE /, "");
        }
        const imported = await run(`const args = {}; function generate() { return []; }
          throw new Error("PROBE pending");`);
        results.workerRuns = String(imported.error || "");
        worker.terminate();
      return results;
    });
    assert.equal(probe.directFetch, "undefined", "fetch is gone from the worker realm");
    assert.equal(probe.prototypeFetch, "absent", "fetch is not reachable through the prototype chain");
    assert.equal(probe.prototypeIndexedDB, "undefined", "indexedDB accessor removed from WorkerGlobalScope.prototype");
    assert.equal(probe.workerGlobalCaches, "absent", "Cache Storage is not reachable through the prototype chain");
    assert.equal(probe.navigatorBeacon, "undefined", "navigator (and sendBeacon) is gone");
    assert.equal(probe.spawnWorker, "undefined", "a script cannot spawn a fresh, unstripped worker");
    assert.equal(probe.wasmStreaming, "undefined", "no WebAssembly streaming path to the network");
    assert.match(probe.workerRuns, /PROBE pending/, "scripts still run");
    console.log("Geometry script sandbox: network and storage capabilities revoked: PASS");

  } finally { await blocked.close(); }

  await page.goto(new URL("?example=examples__parametric_yagi.json&debug=1", base).href);
  await page.waitForFunction(() => crossOriginIsolated && window.__csxcad?.viewport && document.querySelector("#sim .sim-controls"), { }, { timeout: 90000 });
  await assertDefaultIsometric(page);
  console.log("Desktop startup isometric projection: PASS");
  // Repair a thick imported current probe, then change its shared normal position.
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.name),"Yagi 2.45 GHz");
  await page.waitForFunction(async()=>{
    const {resultFor}=await import("./js/sim/panel.js");
    const run=resultFor(window.__csxcad.state.derived.case.id);
    return run?.cached && run.result?.s11?.frequency_hz?.length===101;
  },{}, {timeout:30000});
  console.log("Bundled Yagi simulation restores from exact cache key: PASS");
  await page.waitForFunction(()=>window.__csxcad.state.dock==="results");
  assert.ok(await page.locator("#resultCharts").getByText("Best S11",{exact:true}).isVisible());
  // Display color belongs to each object and must not invalidate results.
  await page.evaluate(()=>window.__csxcad.viewport.onPick({kind:"geometry",index:0}));
  const nativePicker=page.locator('input[type="color"][aria-label="Object color"]');
  const oldColor=await nativePicker.inputValue();
  const originalColor=await page.evaluate(()=>window.__csxcad.viewport.parts.children[0].children[0].material.color.getHexString());
  assert.equal(oldColor,"#"+originalColor);
  await nativePicker.fill("#00aaee");
  await page.waitForFunction(()=>window.__csxcad.state.doc.geometry[0].editor_color==="#00aaee");
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.parts.children[0].children[0].material.color.getHexString()),"00aaee");
  assert.ok(await page.evaluate(async()=>{
    const {resultFor}=await import("./js/sim/panel.js");
    return !!resultFor(window.__csxcad.state.derived.case.id)?.result;
  }));
  await page.getByRole("button",{name:"Reset object color"}).click();
  assert.equal(await nativePicker.inputValue(),oldColor);
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.geometry[0].editor_color),undefined);
  console.log("Per-object display color and material reset preserve cached simulation: PASS");
  // Actual renderer: no fake transverse thickness and no diagonal excitation.
  const portShapes = await page.evaluate(async () => {
    const { buildLumpedPortOverlay } = await import("./js/viewport.js");
    const { Vector3, Box3 } = await import("three");
    return [
      {start:[19.5,0,0],stop:[19.5,0,5.5],direction:"z"},
      {start:[19,-0.5,0],stop:[20,-0.5,5.5],direction:"z"},
      {start:[19,-0.5,0],stop:[20,0.5,5.5],direction:"z"},
      {start:[20,0.5,5.5],stop:[19,-0.5,0],direction:"z"},
      {start:[0,-1,-1],stop:[4,1,1],direction:"x"},
      {start:[-1,4,-1],stop:[1,0,1],direction:"y"}
    ].map(p => {
      const g=buildLumpedPortOverlay(p,0xff4d5e);
      const body=g.getObjectByName("lumped-port-region") ?? g.getObjectByName("lumped-port-line");
      g.updateMatrixWorld(true);
      const size=new Box3().setFromObject(body).getSize(new Vector3()).toArray().map(x=>Math.round(x*1e6)/1e6);
      const arrow=g.getObjectByName("lumped-port-arrow");
      const direction=new Vector3(0,1,0).applyQuaternion(arrow.quaternion).toArray().map(x=>Math.round(x)||0);
      const outline=!!g.getObjectByName("lumped-port-outline");
      const axis=!!g.getObjectByName("lumped-port-axis");
      g.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
      return {size,direction,outline,axis};
    });
  });
  assert.deepEqual(portShapes,[
    {size:[0,0,5.5],direction:[0,0,1],outline:false,axis:false},
    {size:[1,0,5.5],direction:[0,0,1],outline:true,axis:true},
    {size:[1,1,5.5],direction:[0,0,1],outline:true,axis:true},
    {size:[1,1,5.5],direction:[0,0,-1],outline:true,axis:true},
    {size:[4,2,2],direction:[1,0,0],outline:true,axis:true},
    {size:[2,4,2],direction:[0,-1,0],outline:true,axis:true}
  ]);
  console.log("Lumped port line, plane and volume bounds and axial arrows: PASS");
  // Regression: a later PEC surface and its cell grid must not paint over
  // a feed in front, but must occlude a feed behind the conductor.
  const feedDepth=await page.evaluate(async()=>{
    const {buildLumpedPortOverlay}=await import("./js/viewport.js");
    const T=await import("three");
    const scene=new T.Scene();
    scene.background=new T.Color(0x000000);
    const camera=new T.OrthographicCamera(-2,2,2,-2,0.1,20);
    camera.position.set(0,0,5);
    camera.lookAt(0,0,0);
    const renderer=new T.WebGLRenderer({antialias:false});
    const target=new T.WebGLRenderTarget(64,64);
    const feed=buildLumpedPortOverlay({start:[0,-1,0],stop:[0,1,0],direction:"y"},0xff0000);
    scene.add(feed);
    const pec=new T.Group();
    const surface=new T.Mesh(new T.PlaneGeometry(4,4),new T.MeshBasicMaterial({color:0x00aacc,side:T.DoubleSide}));
    surface.renderOrder=20;
    const grid=new T.LineSegments(new T.BufferGeometry().setFromPoints([
      new T.Vector3(-2,0.2,0),new T.Vector3(2,0.2,0)
    ]),new T.LineBasicMaterial({color:0x245c70,depthTest:true,depthWrite:false}));
    grid.renderOrder=21;
    pec.add(surface,grid);
    scene.add(pec);
    const pixels=new Uint8Array(64*64*4);
    const countRed=z=>{
      pec.position.z=z;
      renderer.setRenderTarget(target);
      renderer.render(scene,camera);
      renderer.readRenderTargetPixels(target,0,0,64,64,pixels);
      let count=0;
      for(let i=0;i<pixels.length;i+=4)if(pixels[i]>200&&pixels[i+1]<40&&pixels[i+2]<40)count++;
      return count;
    };
    const behind=countRed(-1),front=countRed(1);
    const depthMaterials=[];
    for(const p of [
      {start:[0,-1,0],stop:[0,1,0],direction:"y"},
      {start:[-1,-1,0],stop:[1,1,0],direction:"y"},
      {start:[-1,-1,-1],stop:[1,1,1],direction:"y"}
    ]){
      const g=buildLumpedPortOverlay(p,0xff0000);
      g.traverse(o=>{
        if(["lumped-port-line","lumped-port-axis","lumped-port-arrow"].includes(o.name)){
          depthMaterials.push(o.material.depthTest&&o.material.depthWrite);
        }
        o.geometry?.dispose();o.material?.dispose();
      });
    }
    renderer.setRenderTarget(null);
    target.dispose();
    scene.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
    renderer.dispose();
    return {behind,front,depthMaterials};
  });
  assert.ok(feedDepth.behind>0,"PEC behind the feed must not cover it");
  assert.equal(feedDepth.front,0,"PEC in front must occlude the feed");
  assert.deepEqual(feedDepth.depthMaterials,[true,true,true,true,true,true]);
  console.log("Lumped feed depth against PEC volume and cell grid: PASS");

  const coax=await page.evaluate(async()=>{
    const {buildCoaxPortOverlay}=await import("./js/viewport.js");
    const {Box3,Vector3}=await import("three");
    const p={type:"coaxial",start:[3,4,-10],stop:[3,4,0],propagation_direction:"z",inner_radius:.5,outer_inner_radius:1.67,outer_radius:2,feed_shift_mm:1,measurement_shift_mm:6,excite:true,dielectric_material:"polyethylene"};
    const g=buildCoaxPortOverlay(p,0xff4d5e);g.updateMatrixWorld(true);
    const air=buildCoaxPortOverlay({...p,dielectric_material:undefined},0xff4d5e);
    const airEmpty=!air.getObjectByName("coax-dielectric");
    air.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
    const sizes=["coax-center","coax-shield","coax-dielectric"].map(n=>new Box3().setFromObject(g.getObjectByName(n)).getSize(new Vector3()).toArray().map(v=>Math.round(v*1000)/1000));
    const planes=["coax-excitation","coax-measurement"].map(n=>g.getObjectByName(n).position.z);
    g.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
    return {sizes,planes,airEmpty};
  });
  assert.deepEqual(coax,{sizes:[[1,1,10],[4,4,10],[3.34,3.34,10]],planes:[-9,-4],airEmpty:true});
  console.log("Coax conductor, dielectric, shield and plane positions: PASS");
  // The picker must work without IndexedDB, including asynchronous helix scripts.
  const exampleContext=await browser.newContext({serviceWorkers:"block"});
  try {
    await exampleContext.addInitScript(()=>Object.defineProperty(globalThis,"indexedDB",{configurable:true,value:undefined}));
    const examplePage=await exampleContext.newPage();
    await examplePage.goto(new URL("?debug=1",base).href);
    await examplePage.waitForFunction(()=>window.__csxcad?.state.derived?.case);
    await examplePage.locator("#menuButton").click();
    await examplePage.locator('[data-action="examples"]').click();
    await examplePage.locator("#dialog .example-list button").filter({hasText:"Helical 2.45 GHz"}).click();
    await examplePage.waitForFunction(async()=>{
      const {resultFor}=await import("./js/sim/panel.js");
      const s=window.__csxcad?.state;
      return s?.doc.name==="Helical 2.45 GHz" && s.dock==="results" && resultFor(s.derived.case.id)?.result?.s11?.frequency_hz?.length===401;
    },{}, {timeout:30000});
    await examplePage.locator("#resultCharts").getByText("Best S11",{exact:true}).waitFor({state:"visible",timeout:30000});
    console.log("Bundled helix picker loads results even without IndexedDB: PASS");
  } finally { await exampleContext.close(); }
  // Public URL round-trip: a fresh browser must import the result and original
  // template without the example seeding path or running a new simulation.
  const sharedContext=await browser.newContext({serviceWorkers:"block"});
  try{
    const sharedPage=await sharedContext.newPage();
    const resultUrl=new URL("examples/examples__parametric_yagi.result.json",base).href;
    const originalTemplateUrl=new URL("examples/examples__parametric_yagi.json",base).href;
    const expected=await sharedPage.request.get(originalTemplateUrl).then(r=>r.json());
    const url=new URL("?debug=1",base);url.searchParams.set("open",resultUrl);
    await sharedPage.goto(url.href);
    await sharedPage.waitForFunction(()=>{
      const s=window.__csxcad?.state;
      return s?.doc?.name==="Yagi 2.45 GHz"&&s.dock==="results";
    },{}, {timeout:30000});
    await sharedPage.locator("#resultCharts").getByText("Best S11",{exact:true}).waitFor({state:"visible",timeout:30000});
    assert.deepEqual(await sharedPage.evaluate(()=>window.__csxcad?.state?.doc?.parameters??null),expected.parameters??null);
    await sharedPage.goto(new URL("?example=parametric_yagi&debug=1",base).href);
    await sharedPage.waitForFunction(()=>{
      const s=window.__csxcad?.state;
      return s?.doc?.name==="Yagi 2.45 GHz"&&s.dock==="results";
    },{}, {timeout:30000});
    await sharedPage.locator("#resultCharts").getByText("Best S11",{exact:true}).waitFor({state:"visible",timeout:30000});
    console.log("Shared result URL and short example link: PASS");
  }finally{await sharedContext.close();}
  const original=structuredClone(dipoleFixture);
  const probeDoc={...original,probes:[{name:"current_driven",type:"current",start:[-5,-5,0],stop:[5,5,10]}]};
  const openConfig=doc=>page.locator("#openFile").setInputFiles({name:"probe-edit.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(doc))});
  // Same-colored intersecting solids have an actual depth-tested seam,
  // independent of silhouettes, material changes, and selection.
  const seamDoc=structuredClone(original);
  const material=seamDoc.materials[0].name;
  seamDoc.geometry=[
    {name:"seam-boom",shape:"box",material,start:[-30,-8,-8],stop:[30,8,8]},
    {name:"seam-rod",shape:"cylinder",material,start:[0,0,-25.8],stop:[0,0,25.8],radius:4}
  ];
  await openConfig(seamDoc);
  await page.waitForFunction(()=>window.__csxcad.state.doc.geometry[0].name==="seam-boom"&&window.__csxcad.viewport.intersectionOutlines.children.length===1);
  const seam=await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    v.setSelection(null);
    const line=v.intersectionOutlines.children[0], p=line.geometry.getAttribute("position");
    const z=[...new Set(Array.from({length:p.count},(_,i)=>Math.round(p.getZ(i))))].sort((a,b)=>a-b);
    const visible=line.visible;
    const appearance=()=>v.parts.children.map(g=>g.children.filter(o=>o.isMesh&&!o.userData.outlineHull).map(o=>({
      opacity:o.material.opacity,transparent:o.material.transparent,depthWrite:o.material.depthWrite,visible:o.visible,color:o.material.color.getHex()
    })));
    const before=appearance();
    v.setSelection({kind:"geometry",index:0});
    const visibleWhenSelected=line.visible;
    const unchangedAppearance=JSON.stringify(appearance())===JSON.stringify(before);
    v.setSelection(null);
    return {z,visible,visibleWhenSelected,unchangedAppearance,depthTest:line.material.depthTest,depthWrite:line.material.depthWrite,restored:line.visible};
  });
  assert.deepEqual(seam,{z:[-8,8],visible:true,visibleWhenSelected:true,unchangedAppearance:true,depthTest:true,depthWrite:false,restored:true});
  // Select through the actual tree: camera focus is now an explicit action.
  const pose=()=>page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    return {position:v.camera.position.toArray(),target:v.controls.target.toArray(),zoom:v.camera.zoom};
  });
  const beforeSelection=await pose();
  await page.getByText("seam-boom",{exact:true}).first().click();
  await page.getByRole("button",{name:"Focus object",exact:true}).waitFor({state:"visible"});
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(()=>!!window.__csxcad.viewport._focus),false,"Selection must not start camera focus");
  const selectionBounds=await page.evaluate(()=>{
    const v=window.__csxcad.viewport,h=v.selectionBox;
    const result={visible:h.visible,min:h.box.min.toArray(),max:h.box.max.toArray()};
    const ref=v.selection;
    v.setSelection(null);
    result.cleared=!h.visible;
    v.setSelection(ref);
    result.restored=h.visible;
    v.setPECMode("edges");
    result.hiddenInPEC=!h.visible;
    v.setPECMode("cad");
    result.restoredInCAD=h.visible;
    return result;
  });
  assert.ok(selectionBounds.visible&&selectionBounds.cleared&&selectionBounds.restored&&selectionBounds.hiddenInPEC&&selectionBounds.restoredInCAD,"Selection bounds follow selection and CAD visibility");
  assert.ok(selectionBounds.min.every((n,i)=>Number.isFinite(n)&&n<=selectionBounds.max[i]));
  const afterSelection=await pose();
  for(const k of ["position","target"])assert.ok(afterSelection[k].every((n,i)=>Math.abs(n-beforeSelection[k][i])<1e-6), "Selection changed camera "+k);
  assert.ok(Math.abs(afterSelection.zoom-beforeSelection.zoom)<1e-6,"Selection changed zoom");
  await page.getByRole("button",{name:"Focus object",exact:true}).click();
  assert.equal(await page.evaluate(()=>!!window.__csxcad.viewport._focus),true,"Explicit focus must start camera animation");
  await page.waitForFunction(()=>!window.__csxcad.viewport._focus);
  console.log("Selection bounds, unchanged appearance and camera, explicit focus: PASS");
  await page.getByRole("button",{name:"Hide seam-rod",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.intersectionOutlines.children.length),0);
  await page.getByRole("button",{name:"Show seam-rod",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.intersectionOutlines.children.length),1);
  console.log("CAD intersections render both rod/boom seams and respect visibility: PASS");
  const wireDoc=structuredClone(seamDoc);
  wireDoc.geometry.push({name:"smooth-loop",shape:"wire",material,wire_diameter:2,
    points:Array.from({length:33},(_,i)=>{const a=.1+i*(2*Math.PI-.2)/32;return [40+6*Math.cos(a),6*Math.sin(a),0];})});
  await openConfig(wireDoc);
  await page.waitForFunction(()=>window.__csxcad.state.doc.geometry[2]?.name==="smooth-loop"&&window.__csxcad.viewport.parts.children.length===3);
  const smooth=await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    v.setSelection(null);
    const [box,rod,wire]=v.parts.children;
    return {wireEdges:wire.children.some(o=>o.isLineSegments),wireSilhouette:wire.children.some(o=>o.userData.outlineHull&&o.visible),
      boxEdges:box.children.some(o=>o.isLineSegments),rodEdges:rod.children.some(o=>o.isLineSegments),
      seams:v.intersectionOutlines.children.length};
  });
  assert.deepEqual(smooth,{wireEdges:false,wireSilhouette:true,boxEdges:true,rodEdges:true,seams:1});
  console.log("Round wire retains silhouette but no tessellation edges: PASS");
  // Compare outline weights at two zoom levels in both camera projections.
  // Both feature edges and intersection seams must fade below a device pixel.
  const weights=await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    const sample=()=>{
      v.updateOutlineStyle();
      return {width:v.outlineWidth.value,
        feature:v.parts.children[0].children.find(o=>o.isLineSegments).material.opacity,
        seam:v.intersectionOutlines.children[0].material.opacity};
    };
    v.setProjection(false);
    v.view("fit");
    const perspectiveNear=sample();
    v.camera.position.sub(v.controls.target).multiplyScalar(16).add(v.controls.target);
    v.controls.update();
    const perspectiveFar=sample();
    v.setProjection(true);
    v.view("fit");
    const orthoNear=sample();
    v.camera.zoom/=16;
    v.camera.updateProjectionMatrix();
    const orthoFar=sample();
    v.setProjection(false);
    v.view("fit");
    v.updateOutlineStyle();
    return [[perspectiveNear,perspectiveFar],[orthoNear,orthoFar]];
  });
  for(const [near,far] of weights){
    assert.ok(near.width>0&&near.width<=1.35&&far.width<near.width/4);
    assert.ok(far.feature<near.feature&&far.seam<near.seam);
  }
  console.log("CAD outlines become thinner at distant perspective and orthographic zoom: PASS");


  await openConfig(probeDoc);
  await page.getByRole("button",{name:"Edit current_driven",exact:true}).click();
  await page.getByRole("button",{name:"Flatten to XY plane",exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.state.doc.probes[0].stop),[5,5,0]);
  await page.getByLabel("Current plane Z position",{exact:true}).fill("5 mm");
  await page.getByLabel("Current plane Z position",{exact:true}).press("Tab");
  assert.deepEqual(await page.evaluate(()=>[window.__csxcad.state.doc.probes[0].start[2],window.__csxcad.state.doc.probes[0].stop[2]]),[5,5]);
  await page.getByLabel("Current plane normal",{exact:true}).selectOption("x");
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.state.doc.probes[0].stop),[-5,5,15]);
  await openConfig(original);
  await page.waitForFunction(()=>!(window.__csxcad.state.doc.probes??[]).length);
  console.log("Current probe plane editor: PASS");
  // A single input accepts explicit dB or a bare linear ratio.
  await page.locator('[data-dock="sim"]').click();
  const solverSettings=page.locator('#sim details[data-sim-section="Solver settings"]');
  if(!await solverSettings.evaluate(el=>el.open)) await solverSettings.locator("summary").click();
  const criteria=solverSettings.getByLabel("End criteria",{exact:true});
  assert.equal(await criteria.count(),1);
  assert.equal(await solverSettings.getByLabel("End criteria (dB)",{exact:true}).count(),0);
  await criteria.fill("-60 dB"); await criteria.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.solver.end_criteria),1e-6);
  assert.equal(await criteria.inputValue(),"-60 dB");
  await criteria.fill("0.00001"); await criteria.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.solver.end_criteria),1e-5);
  assert.equal(Number(await criteria.inputValue()),1e-5);
  await criteria.fill("-40"); await criteria.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.solver.end_criteria),1e-5);
  assert.ok(await solverSettings.locator(".field.invalid").count());
  await criteria.fill("-40dB"); await criteria.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.solver.end_criteria),1e-4);
  await openConfig(original);
  await page.waitForFunction(value=>JSON.stringify(window.__csxcad.state.doc.solver)===JSON.stringify(value),original.solver);
  console.log("Solver convergence units: PASS");
  await page.locator("#meshToggle").click();
  assert.match(await page.locator("#meshReadout").textContent(),/Generated mesh preview.*Min/);
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.meshView.children.length>0));
  await page.getByLabel("Mesh view plane").selectOption("XY");
  assert.match(await page.locator("#meshReadout").textContent(),/Z =/);
  await page.locator("#meshSmallest").click();
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.meshView.children.some(o=>o.name==="mesh-smallest")));
  const meshExpandedHeight=await page.locator("#meshTools").evaluate(el=>el.getBoundingClientRect().height);
  const meshSummary=page.locator("#meshDetails > summary");
  const savedSlice=await page.locator("#meshSlice").inputValue();
  await meshSummary.click();
  assert.equal(await page.locator("#meshPlane").isVisible(),false);
  assert.equal(await page.locator("#meshToggle").getAttribute("aria-pressed"),"true");
  assert.ok(await page.locator("#meshTools").evaluate(el=>el.getBoundingClientRect().height)<meshExpandedHeight);
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.meshView.children.some(o=>o.name==="mesh-smallest")));
  await meshSummary.click();
  assert.equal(await page.locator("#meshPlane").inputValue(),"XY");
  assert.equal(await page.locator("#meshSlice").inputValue(),savedSlice);
  await page.getByLabel("Mesh view plane").selectOption("3D");
  assert.ok(await page.getByLabel("Mesh slice index").isDisabled());
  await page.locator("#meshToggle").click();
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.meshView.children.length),0);
  console.log("Mesh canvas preview: PASS");
  // Budget errors must flag Checks even before the mesh viewer is opened.
  const overBudget=structuredClone(original);
  overBudget.mesh={...overBudget.mesh,grid_mode:"uniform",uniform_step_mm:1,max_cells:5000};
  await openConfig(overBudget);
  await page.waitForFunction(()=>window.__csxcad.state.doc.mesh.max_cells===5000&&window.__csxcad.state.doc.mesh.grid_mode==="uniform");
  const budgetError=await page.evaluate(()=>window.__csxcad.state.derived.checks.list.find(c=>c.level==="error"&&c.where==="mesh"&&/exceeds cell budget/.test(c.msg))?.msg);
  assert.ok(budgetError,"Mesh cell budget must be a blocking check");
  assert.equal(await page.locator("#checkBadge").getAttribute("data-status"),"error");
  assert.equal(await page.locator("#checkBadgeMobile").getAttribute("data-status"),"error");
  await page.locator("#meshToggle").click();
  const readout=await page.locator("#meshReadout").textContent();
  assert.match(readout,/Diagnostic mesh \(over solver limits\).*7,128,000 cells/);
  assert.match(budgetError,/7,128,000 cells.*Solver remains blocked/);
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.meshView.children.length>0),"Over-budget diagnostic mesh must remain visible");
  assert.equal(await page.locator("#checkBadge").getAttribute("data-status"),"error");
  await page.locator("#meshToggle").click();
  await openConfig(original);
  await page.waitForFunction(()=>window.__csxcad.state.doc.mesh.grid_mode!=="uniform"&&!window.__csxcad.state.derived.checks.list.some(c=>c.level==="error"&&/cell budget/.test(c.msg)));
  console.log("Mesh budget check shield: PASS");
  // Per-port eye controls are view-only and keep excitation unchanged.
  const portDoc=await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc));
  await page.getByRole("button",{name:"Hide feed",exact:true}).click();
  assert.ok(await page.evaluate(()=>{
    const {state,viewport:v}=window.__csxcad;
    return state.hiddenPorts.has("1")&&v.overlays.children.some(g=>g.userData.ref?.kind==="port"&&!g.visible);
  }));
  assert.equal(await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc)),portDoc);
  await page.getByRole("button",{name:"Show feed",exact:true}).click();
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.overlays.children.some(g=>g.userData.ref?.kind==="port"&&g.visible)));
  const portVisibility=await page.evaluate(async()=>{
    const {buildPECVolume}=await import("./js/sim/pec-view.js");
    const {attributePEC}=await import("./js/sim/pec-owners.js");
    const v=window.__csxcad.viewport;
    const positions=[],indices=[];
    for(const [offset,x] of [[0,0],[8,10]]){
      for(let i=0;i<8;i++)positions.push(x+(i&1?.1:-.1),i&2?.1:-.1,i&4?2:1);
      for(let i=0;i<8;i++)for(const mask of [1,2,4])if(!(i&mask))indices.push(offset+i,offset+(i|mask));
    }
    const data={positions:Float32Array.from(positions),indices:Uint32Array.from(indices),pointCount:16};
    data.volume=buildPECVolume(data);
    const port=(id,x)=>({id,name:"feed"+id,type:"coaxial",start:[x,0,0],stop:[x,0,4],propagation_direction:"z",
      inner_radius:.5,outer_inner_radius:1,outer_radius:1.5,measurement_shift_mm:2});
    data.ownership=attributePEC(data,{ports:[port(5,0),port(9,10)],geometry:[]});
    const ids=data.ownership.groups.filter(g=>g.edgeCount).map(g=>g.portId);
    v.setPECGeometry(data);v.setPECMode("pec");
    v.setSectionPlane({enabled:true,point:[0,0,1.5],azimuth:0,elevation:90});
    const colors=data.ownership.groups.filter(g=>g.edgeCount).map(g=>g.color.slice(1));
    const caps=()=>{v._refreshSectionCuts();return v.sectionCuts.children.filter(o=>o.name==="section-hatched-cap"&&o.renderOrder===26).map(o=>o.material.color.getHexString()).sort();};
    const initial=caps();
    v.setPECVisibility(new Set(),new Set(["5"]));
    const hidden=caps();
    const surfaces=v.pecView.children.every(o=>o.material.every(m=>m.userData.pecPortId==="5"?!m.visible:m.visible));
    v.setPECMode("edges");
    const edges=v.pecView.getObjectByName("native-pec-edges").material.every(m=>m.userData.pecPortId==="5"?!m.visible:m.visible);
    v.setPECVisibility(new Set());v.setPECMode("pec");const restored=caps();
    const sameBuffer=v.pecView.getObjectByName("native-pec-edges").geometry.index.count===indices.length;
    v.setSectionPlane({enabled:false});v.setPECGeometry(null);v.setPECMode("cad");
    return {ids,colors,initial,hidden,surfaces,edges,restored,sameBuffer};
  });
  assert.deepEqual(portVisibility.ids,["5","9"]);
  assert.deepEqual(portVisibility.initial,portVisibility.colors.slice().sort());
  assert.deepEqual(portVisibility.hidden,[portVisibility.colors[1]]);
  assert.deepEqual(portVisibility.restored,portVisibility.initial);
  assert.ok(portVisibility.surfaces&&portVisibility.edges&&portVisibility.sameBuffer);
  console.log("Individual port CAD and PEC visibility, section colors and immutable model: PASS");
  const assertCanvasIcons=async p=>{
    const buttons=await p.locator(".canvas-icons > button").evaluateAll(nodes=>nodes.map(b=>{
      const r=b.getBoundingClientRect();
      return {name:b.getAttribute("aria-label"),icon:!!b.querySelector("svg"),text:b.textContent.trim(),width:r.width,height:r.height};
    }));
    assert.deepEqual(buttons.map(b=>b.name),["Domain","Refinement boxes","Grid","Mesh","X-ray"]);
    assert.ok(buttons.every(b=>b.icon&&!b.text&&b.width>20&&b.width<=36&&b.height>20&&b.height<=36));
    assert.equal(await p.locator('[data-toggle="ports"]').count(),0);
  };
  await assertCanvasIcons(page);

  // A disabled browser runner must not disable local PEC inspection.
  await page.locator('[data-dock="runners"]').click();
  const pecBrowserToggle=page.locator('.runner-card[data-kind="browser"]').getByRole("checkbox",{name:"Enable runner"});
  await pecBrowserToggle.uncheck();
  await page.locator('[data-dock="sim"]').click();
  assert.equal(await page.getByRole("button",{name:"Validate mesh / export PEC"}).isEnabled(),true);
  await page.locator('[data-dock="params"]').click();
  // Exercise the real WASM PEC dump, its decoder and indexed viewport geometry.
  await page.locator("#meshToggle").click();
  assert.equal(await page.locator("#pecGenerate").isEnabled(),true);
  // Capture the synchronous running state before the asynchronous solver can finish.
  const pecRunning=await page.locator("#pecGenerate").evaluate(button=>{
    button.click();
    const progress=document.querySelector("#pecProgress");
    const details=document.querySelector("#meshDetails");
    const visible=()=>!!progress&&!progress.hidden&&progress.getBoundingClientRect().height>0;
    const expandedVisible=visible();
    details.open=false;
    const minimizedVisible=visible();
    details.open=true;
    return {disabled:button.disabled,visible:expandedVisible,minimizedVisible,indeterminate:!!progress&&!progress.hasAttribute("value"),readout:document.querySelector("#pecReadout").textContent};
  });
  assert.deepEqual(pecRunning,{disabled:true,visible:true,minimizedVisible:true,indeterminate:true,readout:"Generating PEC…"});
  await page.waitForFunction(()=>!document.querySelector("#pecMode").disabled&&document.querySelector("#pecProgress").hidden,{}, {timeout:120000});
  assert.equal(await page.locator("#pecProgress").isVisible(),false);
  assert.match(await page.locator("#pecReadout").textContent(),/[1-9][0-9,]* native PEC edges/);
  const nativePEC=await page.evaluate(()=>{
    const v=window.__csxcad.viewport,g=v.pecView.getObjectByName("native-pec-edges")?.geometry;
    const surface=v.pecView.getObjectByName("native-pec-volume");
    let span=0;
    if(g)for(const p of g.attributes.position.array)span=Math.max(span,Math.abs(p));
    return {edges:g?.index.count/2,span,solid:!!surface?.isMesh&&surface.visible&&surface.geometry.index.count>0,pecOnly:v.pecView.visible&&!v.parts.visible};
  });
  assert.ok(nativePEC.edges>0&&nativePEC.solid&&nativePEC.pecOnly);
  assert.ok(nativePEC.span>10&&nativePEC.span<200,"PEC coordinates must align with mm CAD");
  assert.match(await page.locator("#pecReadout").textContent(),/[1-9][0-9,]* complete PEC cells/);
  // The eye toggle is preview-only and must hide native volume as well.
  const firstPart=original.geometry[0].name;
  const beforeVisibility=await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc));
  await page.getByRole("button",{name:"Hide "+firstPart,exact:true}).click();
  await page.waitForFunction(full=>{
    const raw=window.__csxcad.viewport.pecView.getObjectByName("native-pec-edges");
    const surface=window.__csxcad.viewport.pecView.getObjectByName("native-pec-volume");
    return raw&&raw.geometry.index.count/2===full&&raw.material.some(m=>!m.visible)&&surface?.visible;
  },nativePEC.edges,{timeout:10000});
  assert.match(await page.locator("#pecReadout").textContent(),/visible objects/);
  assert.equal(await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc)),beforeVisibility);
  await page.getByRole("button",{name:"Show "+firstPart,exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.pecView.getObjectByName("native-pec-edges").geometry.index.count/2),nativePEC.edges,"cached full PEC restores immediately");
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.pecView.getObjectByName("native-pec-edges").material.every(m=>m.visible)));
  await page.locator("#pecMode").selectOption("overlay");
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.pecView.visible&&window.__csxcad.viewport.parts.visible));
  // CAD priority subtraction: true closed meshes, not depth-sorted fills.
  const priority=await page.evaluate(async()=>{
    const THREE=await import("three");
    const {CadPriorityCache,initCadCSG}=await import("./js/cad-priority.js");
    const {sectionFrame,sectionContours}=await import("./js/section-cut.js");
    if(!await initCadCSG())throw Error("CAD Boolean kernel failed to initialize");
    const box=(start,stop,priority)=>({shape:"box",start,stop,priority});
    const a=box([-5,-5,-5],[5,5,5],10);
    const b=box([-2,-2,-6],[2,2,6],20);
    const c=box([3,-6,-6],[6,6,6],30);
    const sheet=box([-4,-4,0],[4,4,0],100);
    const cache=new CadPriorityCache(),parts=[a,b,c,sheet],before=JSON.stringify(parts);
    const result=cache.resolve(parts);
    const area=t=>{
      const g=new THREE.BufferGeometry();
      g.setAttribute("position",new THREE.BufferAttribute(t.positions,3));
      g.setIndex(new THREE.BufferAttribute(t.indices,1));
      const material=new THREE.MeshBasicMaterial(),mesh=new THREE.Mesh(g,material);
      const plane=new THREE.Plane(new THREE.Vector3(0,0,1),0);
      const cut=sectionContours([{mesh,flat:t.flat}],plane,sectionFrame(plane,20));
      const p=new THREE.Vector3(),q=new THREE.Vector3(),r=new THREE.Vector3();
      let sum=0;
      for(let i=0;i<cut.triangles.length;i+=9){
        p.fromArray(cut.triangles,i);q.fromArray(cut.triangles,i+3);r.fromArray(cut.triangles,i+6);
        sum+=q.sub(p).cross(r.sub(p)).length()/2;
      }
      g.dispose();material.dispose();return sum;
    };
    const first=result.get(a),rebuilds=cache.rebuilds;
    const cached=cache.resolve(structuredClone(parts));
    const reuse=cache.rebuilds===rebuilds&&[...cached.values()][0].display===first.display;
    const restored=cache.resolve([a]).get(a);
    const wire=(d,priority)=>({shape:"wire",points:[[0,0,-10],[0,0,10]],wire_diameter:d,priority});
    const jacket=wire(8,10),core=wire(4,20),wires=new CadPriorityCache().resolve([jacket,core]);
    const outer=wires.get(jacket),inner=wires.get(core);
    const same=box([-2,-2,-6],[2,2,6],10);
    const equal=new CadPriorityCache().resolve([a,same]).get(a);
    const complete=new CadPriorityCache().resolve([a,box([-6,-6,-6],[6,6,6],20)]).get(a);
    return {resolved:first.resolved,error:first.error,area:area(first.display),raw:area(first.raw),reuse,
      restored:!restored.resolved&&area(restored.display),unchanged:before===JSON.stringify(parts),
      sheets:result.get(sheet).display.flat,core:area(inner.display),jacket:area(outer.display),
      jacketResolved:outer.resolved,jacketError:outer.error,equal:!equal.resolved&&area(equal.display),
      complete:complete.resolved&&complete.display.indices.length===0};
  });
  assert.equal(priority.error,null,JSON.stringify(priority));
  assert.ok(priority.resolved&&Math.abs(priority.area-64)<1e-5,JSON.stringify(priority));
  assert.equal(priority.raw,100);
  assert.ok(priority.reuse&&priority.unchanged&&priority.sheets&&priority.complete,JSON.stringify(priority));
  assert.equal(priority.restored,100);assert.equal(priority.equal,100);
  assert.ok(priority.jacketResolved&&Math.abs(priority.jacket-3*priority.core)<.001,JSON.stringify(priority));
  console.log("CAD priority Booleans, hollow wire sections, immutable input, visibility and cache: PASS");
  // Actual coax verification helix dimensions, including the two shorts
  // and the port-generated physical materials at the rounded wire end.
  const coaxJunction=await page.evaluate(async()=>{
    const THREE=await import("three");
    const {CadPriorityCache}=await import("./js/cad-priority.js");
    const {coaxCADParts,buildCoaxPortOverlay}=await import("./js/viewport.js");
    const {sectionFrame,sectionContours}=await import("./js/section-cut.js");
    const points=[[0,0,15],[0,0,25],...Array.from({length:25},(_,i)=>[
      15*Math.cos(i*Math.PI/12),-15*Math.sin(i*Math.PI/12),25+5*i/24]),[0,0,30],[0,0,40]];
    // Exact endpoint coordinates, as in the saved fixture.
    points[26]=[15,0,30];
    const wire=(name,wire_diameter,priority,material)=>({name,shape:"wire",points,wire_diameter,priority,material});
    const wires=[wire("jacket",5,10,"jacket"),wire("shield",3.5,20,"copper"),
      wire("insulation",2.95,30,"pe"),wire("core",.9,40,"copper")];
    const short=(name,z)=>({name,shape:"cylinder",start:[0,0,z],stop:[0,0,z+1],radius:1.75,priority:100,material:"copper"});
    const load=short("load_short",40),rear=short("rear_short",-1);
    const port={type:"coaxial",start:[0,0,0],stop:[0,0,15],propagation_direction:"z",inner_radius:.45,
      outer_inner_radius:1.475,outer_radius:1.75,feed_shift_mm:2,measurement_shift_mm:8,
      excite:true,priority:100,metal_material:"copper",dielectric_material:"pe"};
    const parts=coaxCADParts(port),cache=new CadPriorityCache(),all=[...wires,load,rear,...parts];
    const resolved=cache.resolve(all);
    const area=(part,z)=>{
      const t=resolved.get(part).display,g=new THREE.BufferGeometry();
      g.setAttribute("position",new THREE.BufferAttribute(t.positions,3));g.setIndex(new THREE.BufferAttribute(t.indices,1));
      const material=new THREE.MeshBasicMaterial(),mesh=new THREE.Mesh(g,material);
      const plane=new THREE.Plane(new THREE.Vector3(0,0,1),-z);
      const cut=sectionContours([{mesh}],plane,sectionFrame(plane,50));
      const a=new THREE.Vector3(),b=new THREE.Vector3(),c=new THREE.Vector3();let sum=0;
      for(let i=0;i<cut.triangles.length;i+=9){
        a.fromArray(cut.triangles,i);b.fromArray(cut.triangles,i+3);c.fromArray(cut.triangles,i+6);
        sum+=b.sub(a).cross(c.sub(a)).length()/2;
      }
      g.dispose();material.dispose();return sum;
    };
    // Probe the actual longitudinal cut near the feed joint, including
    // a one-degree tilt. Every sample in material must have one owner.
    const longitudinal=(degrees)=>{
      const angle=degrees*Math.PI/180,normal=new THREE.Vector3(0,Math.cos(angle),Math.sin(angle));
      const plane=new THREE.Plane().setFromNormalAndCoplanarPoint(normal,new THREE.Vector3(0,0,15));
      const frame=sectionFrame(plane,50);
      const caps=[...wires,...parts].map(part=>{
        const t=resolved.get(part).display,g=new THREE.BufferGeometry();
        g.setAttribute("position",new THREE.BufferAttribute(t.positions,3));g.setIndex(new THREE.BufferAttribute(t.indices,1));
        const material=new THREE.MeshBasicMaterial(),mesh=new THREE.Mesh(g,material);
        const triangles=sectionContours([{mesh}],plane,frame).triangles;
        g.dispose();material.dispose();
        return {name:part.name,triangles};
      });
      const contains=(tri,x,z)=>{
        const cross=(ax,az,bx,bz)=>(bx-ax)*(z-az)-(bz-az)*(x-ax);
        for(let i=0;i<tri.length;i+=9){
          const a=cross(tri[i],tri[i+2],tri[i+3],tri[i+5]);
          const b=cross(tri[i+3],tri[i+5],tri[i+6],tri[i+8]);
          const c=cross(tri[i+6],tri[i+8],tri[i],tri[i+2]);
          if((a>=-1e-9&&b>=-1e-9&&c>=-1e-9)||(a<=1e-9&&b<=1e-9&&c<=1e-9)){
            const area=(tri[i+3]-tri[i])*(tri[i+8]-tri[i+2])-(tri[i+5]-tri[i+2])*(tri[i+6]-tri[i]);
            if(Math.abs(area)>1e-12)return true;
          }
        }
        return false;
      };
      return [14.5,15.5].map(z=>[.23,1.05,1.6,2.05].map(x=>caps.filter(c=>contains(c.triangles,x,z)).map(c=>c.name)));
    };
    const axial=[longitudinal(0),longitudinal(1)];
    const materials=new Map([["copper",{name:"copper",type:"pec",editor_color:"#b87333"}],
      ["pe",{name:"pe",type:"dielectric",editor_color:"#e8dfbc",editor_opacity:.3}]]);
    const overlay=buildCoaxPortOverlay(port,0xff4d5e,{parts,resolvedCAD:resolved,materials});
    const colors=parts.map(p=>overlay.getObjectByName(p.name).material.color.getHexString());
    const diagnosticPlanes=["coax-excitation","coax-measurement"].every(n=>overlay.getObjectByName(n).userData.coaxDiagnosticPlane);
    const result={errors:all.map(p=>[p.name,resolved.get(p)?.error]).filter(x=>x[1]),
      resolved:wires.map(w=>resolved.get(w).resolved),
      feed:wires.map(w=>area(w,14.5)),load:wires.map(w=>area(w,40.5)),
      short:area(load,40.5),portArea:parts.reduce((sum,p)=>sum+area(p,14.5),0),
      colors,axial,diagnosticPlanes,markerDepth:overlay.getObjectByName("coax-measurement").material.depthTest};
    overlay.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
    return result;
  });
  assert.deepEqual(coaxJunction.errors,[],JSON.stringify(coaxJunction));
  assert.ok(coaxJunction.resolved.every(Boolean),JSON.stringify(coaxJunction));
  for(const end of [coaxJunction.feed,coaxJunction.load]){
    assert.ok(end[0]>0&&end.slice(1).every(a=>a<.002),JSON.stringify(coaxJunction));
  }
  assert.ok(Math.abs(coaxJunction.short-coaxJunction.portArea)<.001&&coaxJunction.short>9,JSON.stringify(coaxJunction));
  assert.deepEqual(coaxJunction.colors,["b87333","b87333","e8dfbc"]);
  assert.ok(coaxJunction.markerDepth&&coaxJunction.diagnosticPlanes);
  for(const axial of coaxJunction.axial)assert.deepEqual(axial,[[["coax-center"],["coax-dielectric"],["coax-shield"],["jacket"]],[["core"],["insulation"],["shield"],["jacket"]]],"Longitudinal feed junction must have exactly one material owner at each sample");
  console.log("Coax helix feed and load-short priority-resolved sections: PASS");
  const cellCut=await page.evaluate(async()=>{
    const T=await import("three");
    const {sectionFrame,pecCellSection}=await import("./js/section-cut.js");
    const positions=new Float32Array([0,0,0,1,1,1,1,0,0,3,1,1]);
    const plane=new T.Plane(new T.Vector3(0,0,1),-.5),frame=sectionFrame(plane,4);
    const area=tri=>{
      const a=new T.Vector3(),b=new T.Vector3(),c=new T.Vector3();let sum=0;
      for(let i=0;i<tri.length;i+=9){
        a.fromArray(tri,i);b.fromArray(tri,i+3);c.fromArray(tri,i+6);
        sum+=b.sub(a).cross(c.sub(a)).length()/2;
      }
      return sum;
    };
    const cut=(indices,p=plane)=>area(pecCellSection(positions,indices,p,sectionFrame(p,4)));
    return [cut([0,1]),cut([2,3]),cut([0,1,2,3]),cut([0,1,2,3],new T.Plane(new T.Vector3(1,0,0),-1))];
  });
  assert.deepEqual(cellCut,[1,2,3,1],"Adjacent PEC cells retain their own cross-sectional areas, including grid-aligned cuts");
  // Analytical section regressions: filled solid, hollow tube, and crossed sheet.
  const sectionGeometry=await page.evaluate(async()=>{
    const THREE=await import("three");
    const {sectionFrame,sectionContours}=await import("./js/section-cut.js");
    const {tessellate}=await import("./js/geometry.js");
    const plane=new THREE.Plane(new THREE.Vector3(0,0,1),0);
    const frame=sectionFrame(plane,20);
    const cut=(geometry,flat=false)=>{
      const mesh=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial());
      const result=sectionContours([{mesh,flat}],plane,frame);
      let area=0;const a=new THREE.Vector3(),b=new THREE.Vector3(),c=new THREE.Vector3();
      for(let i=0;i<result.triangles.length;i+=9){
        a.fromArray(result.triangles,i);b.fromArray(result.triangles,i+3);c.fromArray(result.triangles,i+6);
        area+=b.sub(a).cross(c.sub(a)).length()/2;
      }
      mesh.material.dispose();geometry.dispose();
      return {area,lines:result.lines.length/6};
    };
    const shell=tessellate({shape:"cylindrical_shell",start:[0,0,-5],stop:[0,0,5],radius:3,thickness:2});
    const geo=new THREE.BufferGeometry();
    geo.setAttribute("position",new THREE.BufferAttribute(shell.positions,3));geo.setIndex(new THREE.BufferAttribute(shell.indices,1));
    const sheet=new THREE.PlaneGeometry(4,6);sheet.rotateX(Math.PI/2);
    const pecSheet=new THREE.PlaneGeometry(4,6);pecSheet.rotateX(Math.PI/2);pecSheet.userData.sectionSheets=new Uint8Array([1,1]);
    return {solid:cut(new THREE.BoxGeometry(4,6,8)),shell:cut(geo),sheet:cut(sheet,true),pecSheet:cut(pecSheet)};
  });
  assert.ok(Math.abs(sectionGeometry.solid.area-24)<1e-5&&sectionGeometry.solid.lines>=4,"Solid section must have exact area and edge lines");
  assert.ok(Math.abs(sectionGeometry.shell.area-12*Math.PI)<.3&&sectionGeometry.shell.lines>8,"Hollow tube section must preserve bore");
  for(const sheet of [sectionGeometry.sheet,sectionGeometry.pecSheet])assert.ok(sheet.area===0&&sheet.lines>0,"Crossed sheet must draw lines without hatching");
  // Real framebuffer regression: a transparent retained surface or a solid
  // behind a hatched cap must never alter the cap pixels.
  const capDepth=await page.evaluate(async()=>{
    const T=await import("three");
    const {hatchedSectionMaterial}=await import("./js/section-cut.js");
    const scene=new T.Scene(),camera=new T.OrthographicCamera(-2,2,2,-2,.1,20);
    camera.position.set(0,0,5);camera.lookAt(0,0,0);
    const renderer=new T.WebGLRenderer({antialias:false}),target=new T.WebGLRenderTarget(64,64);
    const cap=new T.Mesh(new T.PlaneGeometry(3,3),hatchedSectionMaterial(0xcc9955,.28));
    cap.renderOrder=24;
    const behind=new T.Mesh(new T.PlaneGeometry(3,3),new T.MeshBasicMaterial({
      color:0x00ff00,transparent:true,opacity:.85,depthWrite:false
    }));
    behind.position.z=-1;behind.renderOrder=30;
    scene.add(cap,behind);
    const read=()=>{const p=new Uint8Array(64*64*4);renderer.setRenderTarget(target);renderer.render(scene,camera);renderer.readRenderTargetPixels(target,0,0,64,64,p);return p;};
    behind.visible=false;const bare=read();
    behind.visible=true;const obscured=read();
    behind.position.z=1;const front=read();
    const equal=(a,b)=>a.every((v,i)=>v===b[i]);
    const result={opaque:!cap.material.transparent&&cap.material.depthWrite&&cap.material.opacity===1,
      behind:equal(bare,obscured),front:!equal(bare,front)};
    renderer.setRenderTarget(null);target.dispose();renderer.dispose();
    scene.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
    return result;
  });
  assert.deepEqual(capDepth,{opaque:true,behind:true,front:true},"Hatched cut faces must occlude geometry behind, not geometry in front");
  // The section plane is a view-only cut shared by every CAD and native PEC material.
  const cutDoc=await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc));
  await page.locator("#sectionToggle").click();
  assert.ok(await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    return v.sectionSphere.visible&&!v.sectionSelected&&!v.sectionGizmo.object&&
      document.querySelector("#sectionTools").parentElement.classList.contains("viewport-wrap");
  }));
  // Minimize the mesh controls so the overlay cannot intercept the sphere click.
  // The active PEC overlay must remain visible for the following section tests.
  await page.locator("#meshDetails > summary").click();
  assert.ok(await page.evaluate(()=>{const v=window.__csxcad.viewport;return v.pecView.visible&&v.parts.visible;}));
  const sectionSummary=page.locator("#sectionDetails > summary");
  const sectionExpanded=await page.locator("#sectionTools").boundingBox();
  await sectionSummary.click();
  const sectionMinimized=await page.locator("#sectionTools").boundingBox();
  assert.ok(sectionMinimized.height<sectionExpanded.height&&sectionMinimized.width<sectionExpanded.width);
  assert.equal(await page.locator("#cutX").isVisible(),false);
  assert.equal(await page.locator("#sectionToggle").getAttribute("aria-pressed"),"true");
  assert.ok(await page.evaluate(()=>{const v=window.__csxcad.viewport;return v.sectionEnabled&&v.sectionSphere.visible&&v.pecView.visible&&v.parts.visible;}));
  // Select the actual sphere in the canvas with both control boxes minimized.
  await page.waitForTimeout(100);
  const pointPixel=await page.evaluate(()=>{
    const v=window.__csxcad.viewport,r=v.renderer.domElement.getBoundingClientRect();
    const p=v.sectionSphere.getWorldPosition(v.sectionPoint.clone()).project(v.camera);
    return {x:r.left+(p.x+1)*r.width/2,y:r.top+(1-p.y)*r.height/2};
  });
  await page.mouse.click(pointPixel.x,pointPixel.y);
  await page.waitForFunction(()=>{
    const v=window.__csxcad.viewport;
    return v.sectionSelected&&v.sectionGizmo.object===v.sectionPivot&&v.sectionGizmo.enabled;
  });
  // Exercise the TransformControls object-change path and its live XYZ readout.
  await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    v.sectionPivot.position.set(2,3,4);
    v.sectionGizmo.dispatchEvent({type:"objectChange"});
  });
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.viewport.sectionPoint.toArray()),[2,3,4]);
  await sectionSummary.click();
  assert.ok(await page.evaluate(()=>{const v=window.__csxcad.viewport;return v.sectionSelected&&v.sectionGizmo.object===v.sectionPivot&&v.sectionGizmo.enabled;}));
  assert.equal(await page.locator("#cutX").inputValue(),"2");
  assert.equal(await page.locator("#cutY").inputValue(),"3");
  assert.equal(await page.locator("#cutZ").inputValue(),"4");
  await page.locator("#cutReset").click();
  await page.locator('[data-cut-preset="YZ"]').click();
  await page.waitForFunction(()=>window.__csxcad.viewport.sectionCuts.children.some(o=>o.name==="section-hatched-cap")&&
    window.__csxcad.viewport.sectionCuts.children.some(o=>o.name==="section-intersection-line"));
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.sectionCuts.children.filter(o=>o.name==="section-hatched-cap")
    .every(o=>!o.material.transparent&&o.material.opacity===1&&o.material.depthWrite)));
  const pecCutColors=await page.evaluate(async()=>{
    const v=window.__csxcad.viewport,data=v._pecSectionData;
    const g=data?.groups.find(g=>g.owner>=0&&g.cellCorners?.length);
    if(!g)return {available:false};
    const p=data.positions,a=g.cellCorners[0]*3,b=g.cellCorners[1]*3;
    const point=[0,1,2].map(i=>(p[a+i]+p[b+i])/2);
    const has=color=>v.sectionCuts.children.some(o=>o.name==="section-hatched-cap"&&o.renderOrder===26&&o.material.color.getHexString()===color);
    const redraw=()=>v._refreshSectionCuts();
    const original=g.color;
    v.setSectionPlane({enabled:true,point,azimuth:0,elevation:90});
    redraw();const initial=has(original.slice(1).toLowerCase());
    v.setPECColor(g.key,"#fe03a7");redraw();
    const recolor=has("fe03a7");
    v.setPECVisibility(new Set([g.owner]));redraw();const hidden=!has("fe03a7");
    v.setPECVisibility(new Set());v.setPECColor(g.key,original);redraw();
    return {available:true,initial,recolor,hidden};
  });
  assert.deepEqual(pecCutColors,{available:true,initial:true,recolor:true,hidden:true},"Native PEC section colors follow surface owners and visibility");
  await page.locator("#cutReset").click();
  await page.locator('[data-cut-preset="YZ"]').click();
  // Signed offsets must be editable even when the mobile numeric keypad
  // has no minus key; incomplete edits must not move the clipping plane.
  for(const [axis,value] of [["X","-3.5"],["Y","-2.25"],["Z","-1.5"]]){
    const field=page.locator("#cut"+axis);
    assert.equal(await field.getAttribute("type"),"text");
    assert.equal(await field.getAttribute("inputmode"),"text");
    await field.fill(value);
    await field.press("Enter");
    assert.equal(await field.inputValue(),value);
  }
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.viewport.sectionPoint.toArray()),[-3.5,-2.25,-1.5]);
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.sectionPlane.constant),3.5);
  const signedX=page.locator("#cutX");
  await signedX.fill("-");
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.sectionPoint.x),-3.5);
  await signedX.press("Enter");
  assert.equal(await signedX.inputValue(),"-3.5");
  await signedX.fill("invalid");
  await signedX.press("Enter");
  assert.equal(await signedX.inputValue(),"-3.5");
  await page.locator("#cutReset").click();
  await page.locator('[data-cut-preset="YZ"]').click();
  await page.locator("#cutX").fill("3.5");
  const cutState=()=>page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    const mats=root=>{
      const a=[];root.traverse(o=>{if(o.material)a.push(...[].concat(o.material));});return a;
    };
    const cad=mats(v.parts),pec=mats(v.pecView);
    return {enabled:v.sectionEnabled,normal:v.sectionPlane.normal.toArray(),constant:v.sectionPlane.constant,
      cad:cad.length>0&&cad.every(m=>m.clippingPlanes?.[0]===v.sectionPlane),
      pec:pec.length>0&&pec.every(m=>m.clippingPlanes?.[0]===v.sectionPlane),
      clear:[...cad,...pec].every(m=>!m.clippingPlanes?.length),
      edges:v.pecView.getObjectByName("native-pec-edges").geometry.index.count/2,
      outline:v.sectionOutline.visible};
  });
  let cut=await cutState();
  assert.ok(cut.enabled&&cut.cad&&cut.pec&&!cut.outline);
  assert.deepEqual(cut.normal,[1,0,0]);
  assert.equal(cut.constant,-3.5);
  await page.locator("#cutElevation").evaluate(el=>{el.value="30";el.dispatchEvent(new Event("input",{bubbles:true}));});
  cut=await cutState();
  assert.ok(Math.abs(cut.normal[0]-Math.sqrt(3)/2)<1e-9&&Math.abs(cut.normal[2]-.5)<1e-9);
  await sectionSummary.click();
  assert.deepEqual(await cutState(),cut,"Minimizing must not alter CAD or PEC clipping");
  await sectionSummary.click();
  assert.equal(await page.locator("#cutElevation").inputValue(),"30");
  assert.equal(await page.locator("#cutX").inputValue(),"3.5");
  await page.locator("#cutFlip").click();
  assert.ok((await cutState()).normal[0]<0);
  await page.locator("#cutShowPlane").check();
  assert.equal((await cutState()).outline,true);
  await page.locator("#cutShowPlane").uncheck();
  assert.equal((await cutState()).outline,false);
  await page.locator("#meshDetails > summary").click();
  await page.locator("#pecMode").selectOption("edges");
  assert.ok(await page.evaluate(()=>{const v=window.__csxcad.viewport;return v.pecView.getObjectByName("native-pec-edges").visible&&!v.pecView.getObjectByName("native-pec-volume").visible;}));
  await page.locator("#pecMode").selectOption("pec");
  assert.ok(await page.evaluate(()=>window.__csxcad.viewport.pecView.visible&&!window.__csxcad.viewport.parts.visible));
  await page.locator("#pecMode").selectOption("cad");
  assert.ok(await page.evaluate(()=>!window.__csxcad.viewport.pecView.visible&&window.__csxcad.viewport.parts.visible));
  cut=await cutState();
  assert.ok(cut.cad&&cut.pec&&cut.edges===nativePEC.edges,"Mode changes must preserve clipping and native PEC geometry");
  await page.locator("#cutReset").click();
  cut=await cutState();
  assert.deepEqual(cut.normal,[0,0,1]);assert.equal(Math.abs(cut.constant),0);
  await page.locator("#sectionToggle").click();
  cut=await cutState();assert.ok(!cut.enabled&&cut.clear&&!cut.outline);
  await page.waitForFunction(()=>window.__csxcad.viewport.sectionCuts.children.length===0);
  assert.ok(await page.evaluate(()=>{const v=window.__csxcad.viewport;return !v.sectionSphere.visible&&!v.sectionGizmo.object&&!v.sectionSelected;}));
  assert.equal(await page.evaluate(()=>JSON.stringify(window.__csxcad.state.doc)),cutDoc);
  console.log("Shared section plane, XYZ offset, angles, flip, and mode changes: PASS");
  await page.locator("#meshToggle").click();
  await page.locator('[data-dock="runners"]').click();
  await pecBrowserToggle.check();
  await page.locator('[data-dock="params"]').click();
  console.log("Native PEC preview with browser scheduling disabled and CAD/PEC display modes: PASS");
  // Switching projection must retain the orbit pose and scale at the target.
  const cameraPose = () => page.evaluate(() => {
    const { camera, controls, gizmo } = window.__csxcad.viewport;
    const distance = camera.position.distanceTo(controls.target);
    return {position:camera.position.toArray(),rotation:camera.quaternion.toArray(),
      target:controls.target.toArray(),scale:camera.projectionMatrix.elements[5]/(camera.isOrthographicCamera?1:distance),
      ortho:!!camera.isOrthographicCamera,linked:controls.object===camera&&gizmo.camera===camera};
  });
  // Test an ordinary view and a close dolly. Establish the actual rendered
  // camera before recording the pose: depth compensation may move its physical
  // eye while retaining the virtual eye's target-plane scale.
  const projection = page.locator("#projectionToggle");
  let beforeProjection;
  for (const close of [false,true]) {
    const depth = await page.evaluate(close => {
      const v = window.__csxcad.viewport;
      v.setProjection(false);
      const damping = v.controls.enableDamping;
      v.controls.enableDamping = false;
      v.controls.update();
      const center = v.bounds.getCenter(v.controls.target.clone());
      v.controls.target.copy(center).addScalar(12);
      const factor = close ? 1 : Math.max(40,v.bounds.getSize(center).length());
      v.camera.position.copy(v.controls.target).add({x:25*factor,y:-17*factor,z:13*factor});
      v.camera.zoom=close?1.7:1;
      v.camera.updateProjectionMatrix();
      v.controls.update();
      const initialScale=v.camera.projectionMatrix.elements[5]/v.camera.position.distanceTo(v.controls.target);
      v._updateClipPlanes();
      v.camera.updateMatrixWorld();
      const finalScale=v.camera.projectionMatrix.elements[5]/v.camera.position.distanceTo(v.controls.target);
      const forward=v.camera.getWorldDirection(center).toArray();
      const bounds=v.bounds.clone();
      if(v.domainBox&&(v.options.domain||v.meshView.children.length))bounds.union(v.domainBox);
      for(const group of [v.meshView,v.pecView,v.radiation,v.sections,v.diagnosticObjects])
        if(group.visible&&group.children.length)bounds.union(new bounds.constructor().setFromObject(group));
      if(v.grid?.visible)bounds.union(new bounds.constructor().setFromObject(v.grid));
      const position=v.camera.position.toArray(), min=bounds.min.toArray(), max=bounds.max.toArray();
      let lo=0,hi=0;
      for(let i=0;i<3;i++){
        const a=(min[i]-position[i])*forward[i],b=(max[i]-position[i])*forward[i];
        lo+=Math.min(a,b);hi+=Math.max(a,b);
      }
      v.controls.enableDamping=damping;
      return {initialScale,finalScale,lo,hi,near:v.camera.near,far:v.camera.far};
    },close);
    assert.ok(Math.abs(depth.initialScale-depth.finalScale)<1e-8,"depth compensation changed scale");
    assert.ok(depth.near>0&&depth.near<depth.lo&&depth.far>depth.hi,"camera clipping planes do not enclose the scene");
    beforeProjection = await cameraPose();
    for (const ortho of [true,false]) {
      await projection.click();
      const after = await cameraPose();
      assert.equal(after.ortho,ortho);
      assert.equal(await projection.getAttribute("aria-pressed"),String(ortho));
      assert.equal(await projection.getAttribute("data-projection"),ortho?"orthographic":"perspective");
      assert.ok(await projection.locator(`[data-projection-icon="${ortho?"orthographic":"perspective"}"]`).isVisible());
      assert.ok(after.linked);
      for (const key of ["position","rotation","target"]) assert.ok(after[key].every((v,i)=>Math.abs(v-beforeProjection[key][i])<1e-8),key+" changed");
      assert.ok(Math.abs(after.scale-beforeProjection.scale)<1e-8,"projection scale changed");
    }
  }
  const assertNavigatorCorner=async p=>{
    const rect=await p.locator("#viewNavigator").evaluate(el=>{
      const n=el.getBoundingClientRect(),v=el.parentElement.getBoundingClientRect();
      const section=el.querySelector("#sectionToggle"),projection=el.querySelector("#projectionToggle");
      const b=section.getBoundingClientRect(),p=projection.getBoundingClientRect();
      return {direct:el.parentElement.classList.contains("viewport-wrap"),top:n.top-v.top,right:v.right-n.right,
        sectionIcon:b.width>0&&b.height>0&&Math.abs(b.width-p.width)<1&&Math.abs(b.height-p.height)<1&&
          Math.abs(b.left-n.left)<1&&Math.abs(b.bottom-p.bottom)<1&&b.right<=p.left&&
          !!section.querySelector("svg")&&section.getAttribute("aria-label")==="Section view"};
    });
    assert.ok(rect.direct&&rect.top>=0&&rect.top<=6&&rect.right>=0&&rect.right<=6,"Navigator not in canvas corner: "+JSON.stringify(rect));
    assert.ok(rect.sectionIcon,"Section icon must remain visible beside projection on desktop and mobile");
  };
  await assertNavigatorCorner(page);
  const cube=page.locator("#orientationCube");
  assert.equal(await cube.locator("polygon").count(),26);
  assert.equal(await cube.locator("polygon[data-region=face]").count(),6);
  assert.equal(await cube.locator("polygon[data-region=edge]").count(),12);
  assert.equal(await cube.locator("polygon[data-region=corner]").count(),8);
  assert.equal(await cube.locator("[data-view-step]").count(),6);
  // Focus feedback must follow the SVG region, never draw a rectangular UA ring.
  const focusTarget=cube.locator('polygon[data-direction="0,-1,0"]');
  await focusTarget.focus();
  assert.equal(await focusTarget.evaluate(el=>getComputedStyle(el).outlineStyle),"none");
  await focusTarget.evaluate(el=>el.blur());
  // The corner geometry itself (not just its decorative dot) must be enlarged.
  const cornerArea=await page.evaluate(()=>{
    const v=window.__csxcad.viewport;
    const region=v.orientationFaces.find(r=>r.polygon.dataset.direction==="1,-1,1");
    const p=region.points;
    return p[1].clone().sub(p[0]).cross(p[2].clone().sub(p[0])).length()/2;
  });
  assert.ok(cornerArea>0.14,"Corner hit region is too small: "+cornerArea);
  for (const [direction,region] of [[[1,-1,1],"corner"],[[1,-1,0],"edge"],[[0,-1,0],"face"]]) {
    const cell=cube.locator(`polygon[data-direction="${direction.join(",")}"][data-region="${region}"]:visible`).first();
    await cell.click();
    assert.equal(await cell.evaluate(el=>document.activeElement===el),false,"Pointer activation retained SVG focus");
    const pose=await cameraPose();
    const delta=pose.position.map((v,i)=>v-pose.target[i]);
    const norm=Math.hypot(...delta),expected=Math.hypot(...direction);
    assert.ok(delta.every((v,i)=>Math.abs(v/norm-direction[i]/expected)<1e-6),"cube did not snap "+region);
    assert.deepEqual(pose.target,beforeProjection.target);
    assert.ok(Math.abs(pose.scale-beforeProjection.scale)<1e-8);
  }
  const beforeArrow=await cameraPose();
  await cube.locator('[data-view-step="right"]').click();
  const afterArrow=await cameraPose();
  assert.ok(afterArrow.position.some((v,i)=>Math.abs(v-beforeArrow.position[i])>1),"arrow did not orbit");
  assert.deepEqual(afterArrow.target,beforeArrow.target);
  assert.ok(Math.abs(afterArrow.scale-beforeArrow.scale)<1e-8);
  await cube.locator('[data-view-step="roll-right"]').click();
  const afterRoll=await cameraPose();
  assert.ok(afterRoll.position.every((v,i)=>Math.abs(v-afterArrow.position[i])<1e-8),"roll moved camera");
  assert.ok(afterRoll.rotation.some((v,i)=>Math.abs(v-afterArrow.rotation[i])>0.1),"roll did not rotate");
  await page.evaluate(()=>window.__csxcad.viewport.view("fit"));
  console.log("Projection preserves pose/scale and orientation cube snaps and rotates: PASS");
  // Desktop splitter can resize the dock via pointer and keyboard.
  const dock=page.locator(".dock"),splitter=page.locator("#dockResize");
  const initialDock=(await dock.boundingBox()).height;
  const split=await splitter.boundingBox();
  await page.mouse.move(split.x+split.width/2,split.y+split.height/2);
  await page.mouse.down();
  await page.mouse.move(split.x+split.width/2,split.y+split.height/2-120,{steps:8});
  await page.mouse.up();
  const resized=(await dock.boundingBox()).height;
  assert.ok(resized>initialDock+90,"Desktop dock did not resize");
  await splitter.focus();
  await page.keyboard.press("ArrowDown");
  assert.ok((await dock.boundingBox()).height<resized);
  const savedDock=(await dock.boundingBox()).height;
  assert.equal(await page.getByLabel("openEMS engine").inputValue(),"cpu");
  // Verify per-document units and non-destructive display changes.
  const initialHz=await page.evaluate(()=>window.__csxcad.state.doc.excitation.center_hz);
  const center=page.getByLabel("Center frequency",{exact:true});
  await page.locator("#menuButton").click();
  await page.getByRole("menuitem",{name:"Workspace units…"}).click();
  await page.getByLabel("Workspace Frequency").selectOption("MHz");
  await page.getByRole("button",{name:"Apply",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.workspace_units.frequency),"MHz");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.excitation.center_hz),initialHz);
  await page.locator('[data-dock="sim"]').click();
  assert.equal(Number(await center.inputValue()),initialHz/1e6);
  await center.fill("1 GHz");
  await center.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.excitation.center_hz),1e9);
  await center.fill(String(initialHz)+" Hz");
  await center.press("Tab");
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.excitation.center_hz),initialHz);
  // Restore GHz display for the remaining simulation smoke test.
  await page.locator("#menuButton").click();
  await page.getByRole("menuitem",{name:"Workspace units…"}).click();
  await page.getByLabel("Workspace Frequency").selectOption("GHz");
  await page.getByRole("button",{name:"Apply",exact:true}).click();
  // Local mesh refinement editor: generate a feed box, edit its resolution,
  // select an XYZ corner and remove it without changing the solver fixture.
  const originalRefinements=await page.evaluate(()=>structuredClone(window.__csxcad.state.doc.mesh.refinements||[]));
  await page.locator('#panelModel [data-side-tab="mesh"]').click();
  assert.equal(await page.locator("#panelModel").isVisible(),false);
  assert.equal(await page.locator("#panelMesh").isVisible(),true);
  const section=page.locator("#meshSettings .refinement-section");
  await section.getByRole("button",{name:"+ Around feed",exact:true}).click();
  const newIndex=originalRefinements.length;
  const box=section.locator('[data-refinement="'+newIndex+'"]');
  const added=await page.evaluate(i=>window.__csxcad.state.doc.mesh.refinements[i],newIndex);
  assert.equal(added.resolution_mm,.25);
  assert.ok(added.start.every((v,i)=>v<added.stop[i]));
  const refinementToggle=page.getByRole("button",{name:"Refinement boxes",exact:true});
  const domainToggle=page.getByRole("button",{name:"Domain",exact:true});
  const overlayState=()=>page.evaluate(i=>{
    const {viewport,state}=window.__csxcad;
    return {domain:viewport.overlays.children.find(o=>o.userData.overlay==="domain")?.visible,
      refinement:viewport.overlays.children.find(o=>o.userData.ref?.kind==="refinement"&&o.userData.ref.index===i)?.visible,
      box:structuredClone(state.doc.mesh.refinements[i])};
  },newIndex);
  assert.equal(await refinementToggle.getAttribute("aria-pressed"),"true");
  const originalDomain=(await overlayState()).domain;
  await refinementToggle.click();
  assert.deepEqual(await overlayState(),{domain:originalDomain,refinement:false,box:added});
  await domainToggle.click();
  assert.deepEqual(await overlayState(),{domain:!originalDomain,refinement:false,box:added});
  await refinementToggle.click();
  assert.deepEqual(await overlayState(),{domain:!originalDomain,refinement:true,box:added});
  await domainToggle.click();
  assert.deepEqual(await overlayState(),{domain:originalDomain,refinement:true,box:added});
  await box.getByLabel("Refinement "+(newIndex+1)+" resolution",{exact:true}).fill("0.5 mm");
  await box.getByLabel("Refinement "+(newIndex+1)+" resolution",{exact:true}).press("Tab");
  assert.equal(await page.evaluate(i=>window.__csxcad.state.doc.mesh.refinements[i].resolution_mm,newIndex),.5);
  const enabled=box.getByLabel("Enable refinement "+(newIndex+1),{exact:true});
  assert.equal(await enabled.isChecked(),true);
  await enabled.uncheck();
  assert.equal(await enabled.isChecked(),false);
  assert.equal(await box.getByRole("button",{name:"Edit in 3D",exact:true}).isDisabled(),true);
  assert.equal(await page.evaluate(i=>window.__csxcad.viewport.overlays.children.some(o=>o.userData.ref?.kind==="refinement"&&o.userData.ref.index===i),newIndex),false);
  assert.equal(await page.evaluate(i=>window.__csxcad.state.doc.mesh.refinements[i].resolution_mm,newIndex),.5);
  await enabled.check();
  assert.equal(await enabled.isChecked(),true);
  await refinementToggle.click();
  await box.getByRole("button",{name:"Edit in 3D",exact:true}).click();
  assert.equal(await refinementToggle.getAttribute("aria-pressed"),"true");
  assert.equal(await page.evaluate(()=>window.__csxcad.viewport.gizmo.object?.userData.handleKey),"mesh.refinements."+newIndex+".start");
  assert.equal(await page.evaluate(i=>window.__csxcad.viewport.overlays.children.find(o=>o.userData.ref?.kind==="refinement"&&o.userData.ref.index===i)?.visible,newIndex),true);
  await box.getByRole("button",{name:"Remove refinement "+(newIndex+1),exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.state.doc.mesh.refinements||[]),originalRefinements);
  // Independent X/Y/Z object mesh controls, including a non-planar coil.
  const savedDipole=await page.evaluate(()=>structuredClone(window.__csxcad.state.doc));
  const coilDoc=structuredClone(savedDipole);
  coilDoc.geometry.push({name:"mesh-test-coil",shape:"wire",material:coilDoc.materials[0].name,wire_diameter:2,
    points:Array.from({length:25},(_,i)=>[30+5*Math.cos(i*Math.PI/6),5*Math.sin(i*Math.PI/6),i/2])});
  await openConfig(coilDoc);
  const rod=page.locator('#meshSettings details[data-mesh-object="mesh-test-coil"]');
  await rod.waitFor({state:"visible"});
  const rodName=await rod.getAttribute("data-mesh-object");
  assert.equal(await rod.evaluate(e=>e.open),false);
  await rod.locator(":scope > summary").click();
  await rod.getByLabel(rodName+" mesh mode",{exact:true}).selectOption("xyz");
  assert.equal(await rod.evaluate(e=>e.open),true);
  for(const [axis,value] of [["X","1 mm"],["Y","2 mm"],["Z","0.5 mm"]]){
    const input=rod.getByLabel(rodName+" "+axis+" resolution",{exact:true});
    await input.fill(value);await input.press("Tab");
  }
  const mesh=await page.evaluate(n=>window.__csxcad.state.doc.geometry.find(g=>g.name===n).mesh,rodName);
  assert.deepEqual(mesh.resolution_xyz_mm,[1,2,.5]);
  assert.equal(mesh.cells_across_radius,undefined);
  assert.equal(mesh.resolution_mm,undefined);
  const y=rod.getByLabel(rodName+" Y resolution",{exact:true});
  await y.fill("");await y.press("Tab");
  assert.deepEqual(await page.evaluate(n=>window.__csxcad.state.doc.geometry.find(g=>g.name===n).mesh.resolution_xyz_mm,rodName),[1,null,.5]);
  await rod.locator(":scope > summary").click();
  assert.equal(await rod.evaluate(e=>e.open),false);
  await rod.locator(":scope > summary").click();
  await rod.getByRole("button",{name:"Reset",exact:true}).click();
  assert.equal(await page.evaluate(n=>window.__csxcad.state.doc.geometry.find(g=>g.name===n).mesh,rodName),undefined);
  // Script mesh tree shows actual generated geometry only. Shared controls
  // live in the parent and continue to support inheritance and overrides.
  const scriptDoc=structuredClone(savedDipole);
  scriptDoc.scripts={...scriptDoc.scripts,mesh_pair:{source:'const args={material:{type:"material"}}; function generate(a){return [{name:"a",shape:"box",material:a.material,start:[35,0,0],stop:[39,4,4]},{name:"b",shape:"box",material:a.material,start:[45,0,0],stop:[49,4,4]}]}'}};
  scriptDoc.geometry.push(
    {name:"helix",script:"helix",args:{material:scriptDoc.materials[0].name,origin:[30,0,10],axis:[0,0,1],diameter:10,height:12,turns:2,wire_diameter:1}},
    {name:"pair",script:"mesh_pair",args:{material:scriptDoc.materials[0].name},mesh:{resolution_xyz_mm:[1,2,3]}});
  page.once("dialog",dialog=>dialog.accept()); // trusted test-generated source only
  await openConfig(scriptDoc);
  const helix=page.locator('#meshSettings [data-mesh-script="helix"]');
  const coil=helix.locator('details[data-mesh-object="helix/coil"]');
  await coil.waitFor({state:"visible"});
  assert.equal(await helix.locator(":scope > details").count(),1);
  assert.equal(await helix.locator(".mesh-shared-settings").count(),0);
  await coil.locator(":scope > summary").click();
  await coil.getByRole("button",{name:"Override",exact:true}).click();
  const hz=coil.getByLabel("helix/coil Z resolution",{exact:true});
  await hz.fill("0.5 mm");await hz.press("Tab");
  assert.deepEqual(await page.evaluate(()=>window.__csxcad.state.doc.geometry.find(g=>g.name==="helix").mesh_overrides.coil.resolution_xyz_mm),[null,null,.5]);
  await coil.getByRole("button",{name:"Inherit",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__csxcad.state.doc.geometry.find(g=>g.name==="helix").mesh_overrides),undefined);
  const pair=page.locator('#meshSettings [data-mesh-script="pair"]');
  const shared=pair.locator(":scope > .mesh-shared-settings");
  await shared.waitFor({state:"visible"});
  await pair.locator('details[data-mesh-object="pair/b"]').waitFor({state:"visible"});
  assert.equal(await pair.locator(":scope > details").count(),2);
  assert.equal(await pair.getByText("Script defaults",{exact:false}).count(),0);
  const pz=shared.getByLabel("pair Z resolution",{exact:true});
  await pz.fill("1.5 mm");await pz.press("Tab");
  await page.waitForFunction(()=>window.__csxcad.state.derived.expanded[3]?.objects?.every(o=>o.mesh?.resolution_xyz_mm?.[2]===1.5));
  const part=pair.locator('details[data-mesh-object="pair/a"]');
  await part.locator(":scope > summary").click();
  await part.getByRole("button",{name:"Override",exact:true}).click();
  const az=part.getByLabel("pair/a Z resolution",{exact:true});
  await az.fill("0.5 mm");await az.press("Tab");
  await page.waitForFunction(()=>{const o=window.__csxcad.state.derived.expanded[3]?.objects;return o?.[0]?.mesh?.resolution_xyz_mm?.[2]===.5&&o?.[1]?.mesh?.resolution_xyz_mm?.[2]===1.5;});
  await part.getByRole("button",{name:"Inherit",exact:true}).click();
  await page.waitForFunction(()=>window.__csxcad.state.derived.expanded[3]?.objects?.every(o=>o.mesh?.resolution_xyz_mm?.[2]===1.5));
  await page.locator('#panelMesh [data-side-tab="model"]').click();
  assert.equal(await page.locator("#panelModel").isVisible(),true);
  await openConfig(savedDipole);
  await page.waitForFunction(()=>window.__csxcad.state.doc.geometry.length===2&&window.__csxcad.state.doc.geometry.every(g=>!g.script));
  const doc=await page.evaluate(()=>structuredClone(window.__csxcad.state.doc));
  doc.parameters={...(doc.parameters||{}), smoke_case:1};
  doc.sweep={enabled:true,mode:"product",parameters:{smoke_case:{values:[1,2]}}};
  await page.locator("#openFile").setInputFiles({name:"sweep-smoke.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(doc))});
  await page.waitForFunction(()=>document.querySelector("#resultCase")?.options.length===2);
  await page.locator('[data-dock="sim"]').click();
  assert.match(await page.locator("#sim .sweep-axis-notice").textContent(),/smoke_case.*not referenced by active simulation inputs/);
  await page.locator('[data-dock="checks"]').click();
  assert.ok(await page.locator("#checks").getByText("Parameter 'smoke_case' is not referenced by active simulation inputs.",{exact:false}).isVisible());
  const hasParallelCPU=await page.evaluate(()=>navigator.hardwareConcurrency>=2);
  await page.locator('[data-dock="runners"]').click();
  const browserCard=page.locator('.runner-card[data-kind="browser"]');
  await browserCard.getByRole("checkbox",{name:"Enable runner"}).uncheck();
  await browserCard.getByText("Disabled",{exact:true}).waitFor();
  await page.locator('[data-dock="sim"]').click();
  assert.equal(await page.getByRole("button",{name:/^Run all/}).isDisabled(),true,"no enabled runners");
  await page.locator('[data-dock="runners"]').click();
  await browserCard.getByRole("checkbox",{name:"Enable runner"}).check();
  await browserCard.getByRole("spinbutton", { name: "CPU pool" }).fill(hasParallelCPU?"2":"1");
  await browserCard.getByRole("spinbutton", { name: "CPU pool" }).press("Tab");
  await browserCard.getByRole("spinbutton", { name: "ncpu_per_job" }).fill("1");
  await browserCard.getByRole("spinbutton", { name: "ncpu_per_job" }).press("Tab");
  await page.locator('[data-dock="sim"]').click();
  const caseStarts=page.locator("#sim .sim-case-start");
  assert.equal(await caseStarts.count(),2);
  if(hasParallelCPU){
    await caseStarts.nth(0).click();
    await caseStarts.nth(1).click();
    await page.getByText(/0\/2 finished · 2 running/).waitFor({timeout:10000});
    assert.equal(await caseStarts.nth(0).isDisabled(),true);
    assert.equal(await caseStarts.nth(1).isDisabled(),true);
  }else await page.getByRole("button", { name: "Run all (2)", exact: true }).click();
  assert.equal(await page.locator("#sim .sim-case-track").count(),2);
  assert.equal(await page.locator("#sim .sim-log-box").count(),0);
  await page.locator('[data-dock="results"]').click();
  await page.waitForFunction(()=>document.querySelector("#resultCase")?.options[0].textContent.includes("done"),{}, {timeout:240000});
  assert.ok(await page.locator("#resultCharts").getByText("Best S11",{exact:true}).isVisible());
  assert.match(await page.locator("#resultCase option").nth(1).textContent(),/queued|running|done/);
  await page.waitForFunction(()=>[...document.querySelector("#resultCase").options].every(o=>o.textContent.includes("done")),{}, {timeout:240000});
  await page.waitForFunction(()=>document.querySelector("#simBadge")?.textContent==="✓");
  await page.locator("#resultCase").selectOption("1");
  assert.ok(await page.locator("#resultCharts").getByText("Best S11",{exact:true}).isVisible());
  const caseLog=page.locator("#resultCharts .result-case-log");
  assert.match(await caseLog.locator("summary").textContent(),/case-0002/);
  await caseLog.locator("summary").click();
  assert.match(await caseLog.locator("pre").textContent(),/openEMS|Timestep/i);
  const logText=await caseLog.locator("pre").textContent();
  await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
  await caseLog.getByRole("button",{name:"Copy openEMS log"}).click();
  await caseLog.getByText("Copied",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),logText);
  assert.equal(await caseLog.evaluate(el=>el.open),true);
  await page.locator("#meshToggle").click();
  assert.match(await page.locator("#meshReadout").textContent(),/Recorded solver mesh/);
  await page.locator("#meshToggle").click();
  await page.locator("#resultCase").selectOption("0");
  assert.ok(await page.locator("#resultCharts").getByText("Best S11", { exact: true }).isVisible());
  assert.ok(await page.locator("#resultCharts svg").count() >= 4);
  assert.ok(await page.locator("#patternSelect").isVisible());
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.radiation.children.length), 1);
  const pattern = page.locator("#patternSelect");
  const selected = await pattern.inputValue();
  const quad = page.locator("#patternQuadToggle");
  assert.equal(await quad.getAttribute("aria-pressed"), "false");
  await quad.click();
  assert.equal(await quad.getAttribute("aria-pressed"), "true");
  assert.ok(await page.evaluate(() => {
    const v = window.__csxcad.viewport, q = v.radiationQuad;
    return q?.visible && q.isMesh && q.parent === v.radiation.children[0] &&
      q.geometry.attributes.gridCoord.count === q.geometry.attributes.position.count &&
      q.geometry.attributes.position.count === q.parent.geometry.index.count &&
      !!v._radiationDepthTarget?.depthTexture;
  }));
  await page.waitForFunction(() => {
    const v = window.__csxcad.viewport;
    return v._radiationDepthTarget?.width > 1 && v.renderer.getRenderTarget() === null;
  });
  await pattern.selectOption("-1");
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.radiation.children.length), 0);
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.radiationQuad), null);
  assert.equal(await page.evaluate(() => window.__csxcad.viewport._radiationDepthTarget), null);
  await pattern.selectOption(selected);
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.radiation.children.length), 1);
  assert.ok(await page.evaluate(() => window.__csxcad.viewport.radiationQuad?.visible));
  await quad.click();
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.radiationQuad.visible), false);
  // Three independent cuts; selection uses the real geometry-editor gizmo.
  const sectionCount = name => page.evaluate(n => window.__csxcad.viewport.sections.children.filter(x => x.userData.section === n && x.isLine).length, name);
  for (const name of ["XY","YZ","XZ"]) assert.equal(await sectionCount(name),1);
  const assertPlanes = async (point) => {
    const planes = await page.evaluate(() => {
      const v = window.__csxcad.viewport;
      const items = {};
      for (const [name,axis] of [["XY",2],["YZ",0],["XZ",1]]) {
        const square=v.sections.children.find(x=>x.isMesh&&x.userData.section===name);
        const line=v.sections.children.find(x=>x.isLine&&x.userData.section===name);
        const positions=line?.geometry.attributes.position.array||[];
        items[name]={position:square?.position.toArray(),coordinates:Array.from(positions).filter((_,i)=>i%3===axis)};
      }
      return {items,grid:v.grid.position.toArray(),minZ:v.bounds.min.z};
    });
    assert.deepEqual(planes.grid,[0,0,0]);
    assert.ok(planes.minZ<0,"Dipole must extend below global XY");
    for(const [name,axis] of [["XY",2],["YZ",0],["XZ",1]]) {
      const expected=[0,0,0];expected[axis]=point[axis];
      assert.deepEqual(planes.items[name].position,expected,name+" plane origin");
      assert.ok(planes.items[name].coordinates.every(x=>Math.abs(x-point[axis])<1e-5),name+" intersection offset");
    }
  };
  await assertPlanes([0,0,0]);
  await page.locator('[data-section="XY"]').click();
  assert.equal(await sectionCount("XY"),0);
  await page.locator('[data-section="XY"]').click();
  assert.equal(await sectionCount("XY"),1);
  assert.ok(await page.locator("#probeReadout").isVisible());
  assert.match(await page.locator("#probeGain").textContent(), /-?\d+\.\d+ dBi/);
  assert.match(await page.locator("#probeFrequency").textContent(), /2\.4500 GHz/);
  assert.match(await page.locator("#probeFrequency").textContent(), /Radiated power \(global\) .+ W/);
  // Use the same picker callback as a click on the sampling sphere, and verify
  // that the attached translation gizmo exposes every axis.
  await page.evaluate(() => window.__csxcad.viewport.onHandle("result-probe"));
  const probeState = () => page.evaluate(() => {
    const { viewport, state } = window.__csxcad;
    const g = viewport.gizmo;
    return { key: g.object?.userData.handleKey, axes: [g.showX,g.showY,g.showZ],
      point: g.object?.position.toArray(), doc: JSON.stringify(state.doc) };
  });
  const before = await probeState();
  assert.equal(before.key,"result-probe");
  assert.deepEqual(before.axes,[true,true,true]);
  // Exercise the TransformControls drag events used by the XYZ editing handles.
  await page.evaluate(() => {
    const g = window.__csxcad.viewport.gizmo;
    g.dragging = true;
    g.object.position.set(20,10,15);
    g.dispatchEvent({type:"objectChange"});
    g.dragging = false;
  });
  const after = await probeState();
  assert.deepEqual(after.point,[20,10,15]);
  assert.equal(after.doc,before.doc);
  assert.match(await page.locator("#probePosition").textContent(), /X 20.0.*Y 10.0.*Z 15.0/);
  await assertPlanes([0,0,0]);
  // Projected marker radius stays constant across camera dolly and viewport resize.
  const projectedRadius=()=>page.evaluate(()=>{
    const v=window.__csxcad.viewport, o=v.handles.children.find(h=>h.userData.handleKey==="result-probe");
    v.camera.updateMatrixWorld();
    const depth=v.camera.isOrthographicCamera?1:Math.max(v.camera.near,-o.position.clone().applyMatrix4(v.camera.matrixWorldInverse).z);
    return o.scale.x*v.renderer.domElement.clientHeight*Math.abs(v.camera.projectionMatrix.elements[5])/(2*depth);
  });
  await page.waitForTimeout(150);
  const r0=await projectedRadius();
  await page.evaluate(()=>{const v=window.__csxcad.viewport;v.camera.position.lerp(v.controls.target,0.25);v.markDirty();});
  await page.waitForTimeout(150);
  assert.ok(Math.abs(await projectedRadius()-r0)<0.5);
  assert.ok(r0>=5 && r0<=8);
  await page.locator("#sectionFollow").click();
  await assertPlanes([20,10,15]);
  await page.locator("#probeToggle").click();
  assert.equal(await page.evaluate(() => window.__csxcad.viewport.handles.children.some(x=>x.userData.handleKey==="result-probe")),false);
  assert.equal(await page.locator("#sectionFollow").getAttribute("aria-pressed"),"false");
  assert.ok(await page.locator("#sectionFollow").isDisabled());
  await assertPlanes([0,0,0]);
  await page.locator("#probeToggle").click();
  assert.ok(await page.locator("#probeReadout").isVisible());
  assert.ok(await page.locator("#sectionFollow").isEnabled());
  await assertPlanes([0,0,0]);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download result.json" }).click(),
  ]);
  const result = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(result.aborted, false);
  assert.equal(result.editor_template_config.schema_version,2);
  assert.ok(result.editor_template_config.sweep);
  assert.equal(result.editor_resolved_config.schema_version,2);
  assert.equal(result.editor_case_index,await page.evaluate(()=>window.__csxcad.state.caseIndex));
  assert.deepEqual(result.mesh_lines_mm.map(a=>a.length-1),result.mesh_cells);
  assert.ok(result.s11.logmag_db.some(Number.isFinite));
  assert.ok(result.impedance.real_ohm.some(Number.isFinite));
  assert.ok(result.patterns.some(p => p.record.radiation_valid && Number.isFinite(p.max_directivity_dbi)));
  // Completed sweep cases must restore after a real reload, without running FDTD.
  await page.reload();
  await page.waitForFunction(()=>window.__csxcad?.viewport && [...document.querySelector("#resultCase").options].length===2 && [...document.querySelector("#resultCase").options].every(o=>o.textContent.includes("done")),{}, {timeout:90000});
  assert.ok(Math.abs((await dock.boundingBox()).height-savedDock)<3,"Dock height not restored");
  await page.locator('[data-dock="results"]').click();
  assert.ok(await page.locator("#resultCharts").getByText("Results · cached on this device",{exact:true}).isVisible());
  assert.ok(await page.locator("#resultCharts").getByText("Best S11",{exact:true}).isVisible());
  // Round-trip a sweep archive including its original project template.
  const [archive]=await Promise.all([page.waitForEvent("download"),page.getByRole("button",{name:"Download sweep ZIP"}).click()]);
  const archiveBytes=await readFile(await archive.path());
  page.once("dialog",dialog=>dialog.dismiss()); // keep matching results
  await page.locator("#openFile").setInputFiles({name:"sweep-roundtrip.zip",mimeType:"application/zip",buffer:archiveBytes});
  await page.waitForFunction(()=>[...document.querySelector("#resultCase").options].length===2 && [...document.querySelector("#resultCase").options].every(o=>o.textContent.includes("done")),{}, {timeout:90000});
  // A different document must not delete the saved sweep or its results.
  const savedName=await page.evaluate(()=>window.__csxcad.state.doc.name);
  await page.locator("#menuButton").click();
  await page.locator('[data-action="save-local"]').click();
  await page.getByText("Saved to local projects",{exact:true}).waitFor();
  await page.locator("#menuButton").click();
  await page.locator('[data-action="new"]').click();
  await page.waitForFunction(()=>document.querySelector("#resultCase").options.length===1);
  await page.locator("#menuButton").click();
  await page.locator('[data-action="local-projects"]').click();
  await page.locator("#dialog .example-list button").filter({has:page.getByText(savedName,{exact:true})}).first().click();
  await page.waitForFunction(()=>[...document.querySelector("#resultCase").options].length===2 && [...document.querySelector("#resultCase").options].every(o=>o.textContent.includes("done")),{}, {timeout:90000});
  await page.locator('[data-dock="results"]').click();
  assert.ok(await page.locator("#resultCharts").getByText("Best S11",{exact:true}).isVisible());
  // Opening the mesh overlay must not stretch unrelated desktop controls.
  const meshToggle=page.locator("#meshToggle");
  if(await meshToggle.getAttribute("aria-pressed")==="true") await meshToggle.click();
  const overlayHeights=()=>page.evaluate(()=>{
    const selectors=[".view-toolbar.top-left > .toggles", "#caseWrap", "#patternWrap", "#radiationTools .seg"];
    return Object.fromEntries(selectors.map(s=>[s,document.querySelector(s).getBoundingClientRect().height]));
  });
  const closedOverlay=await overlayHeights();
  await meshToggle.click();
  await page.locator("#meshTools").waitFor({state:"visible"});
  const openOverlay=await overlayHeights();
  assert.equal(await page.locator(".view-toolbar.top-left").evaluate(el=>getComputedStyle(el).alignItems),"flex-start");
  for(const [selector,height] of Object.entries(closedOverlay)){
    assert.ok(height>0,"Missing desktop control: "+selector);
    assert.ok(Math.abs(openOverlay[selector]-height)<1,
      selector+" stretched when mesh opened: "+height+" -> "+openOverlay[selector]);
  }
  await meshToggle.click();
  console.log("Desktop mesh toolbar sizing: PASS");
  // Mobile Results selector stays in the header and swipe navigates without
  // requiring a tap on the select. Vertical scrolling does not change cases.
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>matchMedia("(max-width:760px)").matches);
  const toolbar=await page.locator(".view-toolbar.top-left").boundingBox();
  assert.ok(toolbar.height<150,"Mobile toolbar too tall: "+toolbar.height);
  await assertCanvasIcons(page);
  await assertNavigatorCorner(page);
  const casePatternRow=await page.evaluate(()=>{
    const a=document.querySelector("#caseWrap").getBoundingClientRect(),b=document.querySelector("#patternWrap").getBoundingClientRect();
    return Math.abs(a.top-b.top)<1&&a.right<=b.left+1;
  });
  assert.ok(casePatternRow,"Case and pattern selectors should share a mobile toolbar row");
  const probe=await page.locator("#probeReadout").boundingBox();
  assert.ok(probe && probe.height<140,"Mobile probe too tall");
  // ResizeObserver and the on-demand renderer may settle on different frames.
  // Wait for the actual projection to converge rather than sampling immediately.
  await page.waitForFunction(expected=>{
    const v=window.__csxcad.viewport,o=v.handles.children.find(h=>h.userData.handleKey==="result-probe");
    if(!o)return false;
    v.camera.updateMatrixWorld();
    const depth=v.camera.isOrthographicCamera?1:Math.max(v.camera.near,-o.position.clone().applyMatrix4(v.camera.matrixWorldInverse).z);
    const radius=o.scale.x*v.renderer.domElement.clientHeight*Math.abs(v.camera.projectionMatrix.elements[5])/(2*depth);
    return Math.abs(radius-expected)<2;
  },r0,{timeout:10000});
  await page.locator('.mobile-nav [data-sheet="results"]').click();
  await page.waitForFunction(()=>document.body.dataset.sheet==="results");
  const body=page.locator("#resultBody");
  const swipe=async(dx,dy)=>body.evaluate((el,{dx,dy})=>{
    const point=(x,y)=>({clientX:x,clientY:y});
    const a=new Event("touchstart",{bubbles:true});
    Object.defineProperty(a,"touches",{value:[point(200,200)]});
    el.dispatchEvent(a);
    const b=new Event("touchend",{bubbles:true});
    Object.defineProperty(b,"changedTouches",{value:[point(200+dx,200+dy)]});
    el.dispatchEvent(b);
  },{dx,dy});
  await body.evaluate(el=>{el.scrollTop=(el.scrollHeight-el.clientHeight)*0.57;});
  const scrollRatio=()=>body.evaluate(el=>el.scrollTop/Math.max(1,el.scrollHeight-el.clientHeight));
  const ratio=await scrollRatio();
  assert.ok(ratio>0.5);
  await swipe(-100,5);
  assert.equal(await page.locator("#resultCase").inputValue(),"1");
  assert.ok(Math.abs(await scrollRatio()-ratio)<0.04,"Swipe reset the results scroll");
  await swipe(5,100);
  assert.equal(await page.locator("#resultCase").inputValue(),"1");
  await swipe(100,5);
  assert.equal(await page.locator("#resultCase").inputValue(),"0");
  assert.ok(Math.abs(await scrollRatio()-ratio)<0.04);
  await page.locator("#resultCase").selectOption("1");
  assert.ok(Math.abs(await scrollRatio()-ratio)<0.04);
  await page.locator("#resultCase").selectOption("0");
  assert.ok(await page.locator("#resultCase").isVisible());
  await body.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  assert.ok(await page.locator("#resultCase").isVisible());
  const strayOptionalText=await page.locator("#resultCharts").evaluate(el=>[...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE&&/^(null|undefined|false)$/.test(n.textContent.trim())).map(n=>n.textContent));
  assert.deepEqual(strayOptionalText,[],"Optional result content rendered as text");
  await page.locator('.mobile-nav [data-sheet="params"]').click();
  await page.locator(".param-help summary").click();
  assert.equal(await page.locator(".param-help code").filter({hasText:"2*gap + 1"}).first().isVisible(),true);
  assert.equal(await page.locator(".param-actions").getByRole("button",{name:"Open sweep"}).isVisible(),true);
  assert.ok(!(await page.locator("#params").textContent()).includes("Swept in Simulation:"));
  const sizing=await page.locator("#params .ptable input[type=text]").first().evaluate(el=>({font:parseFloat(getComputedStyle(el).fontSize),height:el.getBoundingClientRect().height}));
  assert.ok(sizing.font>=12 && sizing.font<=14 && sizing.height<=36);
  await page.locator('.mobile-nav [data-sheet="sim"]').click();
  assert.equal(await splitter.isVisible(),false);
  assert.ok(!(await page.locator("#sim .sim-case-hint").textContent()).includes("Local WASM"));
  assert.match(await page.locator("#sim .sim-case-hint").textContent(),/#1.*smoke_case=1.*2 cases/);
  const axis=await page.locator(".sweep-axis").first().boundingBox();
  assert.ok(axis.height<52,"Sweep axis is not compact: "+axis.height);
  const runCard=page.locator("#sim details.sim-run");
  const simCollapse=runCard.locator("summary");
  await simCollapse.click();
  assert.equal(await page.locator("#simRunContent").isVisible(),false);
  assert.equal(await page.locator("#sim .sim-case-hint").isVisible(),true);
  const sweepCard=page.locator("#sim .sim-sweep-card");
  await sweepCard.locator("summary").click();
  assert.equal(await sweepCard.locator(".sweep-axis").first().isVisible(),false);
  const cardStyle=card=>card.evaluate(el=>{
    const c=getComputedStyle(el),h=getComputedStyle(el.querySelector("summary")),m=getComputedStyle(el.querySelector("summary"),"::before");
    return {background:c.backgroundColor,border:c.border,borderRadius:c.borderRadius,padding:c.padding,height:el.getBoundingClientRect().height,font:h.fontSize,weight:h.fontWeight,marker:m.clipPath};
  });
  assert.deepEqual(await cardStyle(runCard),await cardStyle(sweepCard),"Collapsed simulation and sweep styles match");
  await simCollapse.click();
  assert.equal(await page.locator("#simRunContent").isVisible(),true);
  await page.locator('.mobile-nav [data-sheet="params"]').click();
  await page.getByRole("button",{name:"Open sweep",exact:true}).click();
  await sweepCard.locator(".sweep-axis").first().waitFor({state:"visible"});
  // The shortcut must scroll the panel, never its clipped workspace.
  await page.waitForFunction(()=>{
    const workspace=document.querySelector(".workspace"), panel=document.querySelector("#panelSim");
    return document.body.dataset.sheet==="sim" &&
      Math.abs(panel.getBoundingClientRect().bottom-workspace.getBoundingClientRect().bottom)<2;
  });
  const sweepLayout=await page.evaluate(()=>{
    const workspace=document.querySelector(".workspace"),body=document.querySelector("#sim");
    const summary=body.querySelector(".sim-sweep-card > summary").getBoundingClientRect(),r=body.getBoundingClientRect();
    return {workspaceScroll:workspace.scrollTop,pageScroll:window.scrollY,summaryVisible:summary.top>=r.top-2&&summary.bottom<=r.bottom+2};
  });
  assert.deepEqual(sweepLayout,{workspaceScroll:0,pageScroll:0,summaryVisible:true},"Params → Open sweep must preserve mobile sheet layout");
  assert.equal(await page.locator("#sim").getByText("Advanced · native CI resources",{exact:true}).count(),0);

  assert.deepEqual(errors, []);
  // Real mobile emulation (touch, DPR, mobile viewport), not just a resized
  // desktop window. Compare computed text sizes across form roles.
  const phone=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true});
  try {
    const mobilePage=await phone.newPage();
    await mobilePage.goto(new URL("?debug=1",base).href);
    await mobilePage.waitForFunction(()=>crossOriginIsolated&&window.__csxcad?.viewport&&document.querySelector("#sim .sim-controls"),{},{timeout:90000});
    await assertDefaultIsometric(mobilePage);
    console.log("Mobile startup isometric projection: PASS");
    const assertNavVisible=async()=>{
      const layout=await mobilePage.evaluate(()=>{
        const nav=document.querySelector(".mobile-nav"),r=nav.getBoundingClientRect(),w=document.querySelector(".workspace").getBoundingClientRect();
        return {top:r.top,bottom:r.bottom,workspaceBottom:w.bottom,visible:Math.min(innerHeight,visualViewport?.height??innerHeight),buttons:[...nav.querySelectorAll("button")].map(b=>b.getBoundingClientRect().bottom)};
      });
      assert.ok(layout.bottom<=layout.visible+1,"Mobile nav clipped: "+JSON.stringify(layout));
      assert.ok(layout.buttons.every(y=>y<=layout.visible+1),"Mobile nav buttons clipped");
      assert.ok(layout.workspaceBottom<=layout.top+1,"Workspace overlaps mobile nav");
    };
    await assertNavVisible();
    // Compact chrome must clip its own text, never wrap or paint into neighbors.
    for (const width of [320,390]) {
      await mobilePage.setViewportSize({width,height:844});
      await assertNavigatorCorner(mobilePage);
      await assertCanvasIcons(mobilePage);
      const layout=await mobilePage.evaluate(()=>{
        // Icon-only canvas controls have their own size and accessibility
        // assertions. Only text controls have a .control-label to measure.
        const buttons=[...document.querySelectorAll(".view-presets > button,.toggles:not(.canvas-icons) > button,.mobile-nav > button")];
        return buttons.map(b=>{
          const label=b.querySelector(".control-label"),br=b.getBoundingClientRect(),lr=label.getBoundingClientRect(),s=getComputedStyle(label);
          return {text:label.textContent,contained:lr.left>=br.left-1&&lr.right<=br.right+1&&lr.top>=br.top-1&&lr.bottom<=br.bottom+1,nowrap:s.whiteSpace==="nowrap",clipped:s.overflowX==="hidden",oneLine:lr.height<=parseFloat(s.lineHeight)+1};
        });
      });
      assert.ok(layout.every(v=>v.contained&&v.nowrap&&v.clipped&&v.oneLine),JSON.stringify(layout));
    }
    assert.equal(await mobilePage.locator(".mobile-nav > button").count(),8,"All eight mobile panels have navigation buttons");
    await mobilePage.locator('.mobile-nav [data-sheet="runners"]').click();
    await mobilePage.waitForFunction(()=>document.body.dataset.sheet==="runners");
    await mobilePage.locator("#panelRunners").waitFor({state:"visible"});
    assert.equal(await mobilePage.getByLabel("openEMS engine").inputValue(),"cpu");
    assert.ok(await mobilePage.locator('.mobile-nav [data-sheet="runners"]').evaluate(b=>b.classList.contains("active")));
    await mobilePage.locator('#panelRunners .sheet-close').click();
    await mobilePage.waitForFunction(()=>document.body.dataset.sheet==="");
    const statusLayout=await mobilePage.evaluate(()=>{
      const shield=document.querySelector("#checkBadgeMobile"),badge=document.querySelector("#simBadgeMobile"),slot=badge.parentElement,svg=slot.querySelector("svg"),label=slot.parentElement.querySelector(".control-label");
      const originalStatus=shield.dataset.status,originalText=badge.textContent;
      const shields=["ok","warn","error"].map(status=>{
        shield.dataset.status=status;
        const marks=[...shield.querySelectorAll("[data-mark]")].filter(m=>getComputedStyle(m).display!=="none");
        return {status,mark:marks.map(m=>m.dataset.mark),color:getComputedStyle(shield).color};
      });
      shield.dataset.status=originalStatus;
      const progress=["","0%","99%","✓","!"].map(text=>{
        badge.textContent=text;
        const r=badge.getBoundingClientRect(),sr=slot.getBoundingClientRect(),lr=label.getBoundingClientRect();
        return {text,icon:getComputedStyle(svg).display!=="none",badge:getComputedStyle(badge).display!=="none",contained:!text||(r.left>=sr.left-1&&r.right<=sr.right+1&&r.top>=sr.top-1&&r.bottom<=sr.bottom+1&&r.bottom<=lr.top+1)};
      });
      badge.textContent=originalText;
      return {shields,progress};
    });
    assert.ok(statusLayout.shields.every(s=>s.mark.length===1&&s.mark[0]===s.status));
    assert.equal(new Set(statusLayout.shields.map(s=>s.color)).size,3);
    assert.ok(statusLayout.progress.every(p=>p.icon===!p.text&&p.badge===!!p.text&&p.contained),JSON.stringify(statusLayout));
    console.log("Mobile chrome clipping, colored check shield and exclusive progress/icon slot: PASS");
    const brand = mobilePage.locator(".topbar .brand");
    assert.equal(await brand.evaluate(el=>el.tagName),"DIV","Brand must not navigate to the old viewer");
    await mobilePage.waitForFunction(()=>{const img=document.querySelector(".brand-logo");return img?.complete&&img.naturalWidth>0;});
    assert.ok((await mobilePage.locator(".brand-logo").boundingBox()).width>=24,"Mobile logo too small");
    // Reproduce an installed app whose visible viewport is smaller than the CSS viewport.
    await mobilePage.evaluate(()=>{
      Object.defineProperty(visualViewport,"height",{configurable:true,get:()=>innerHeight-48});
      visualViewport.dispatchEvent(new Event("resize"));
    });
    await mobilePage.waitForFunction(()=>document.body.getBoundingClientRect().height<=innerHeight-47);
    await assertNavVisible();
    await mobilePage.evaluate(()=>{delete visualViewport.height;visualViewport.dispatchEvent(new Event("resize"));});
    await mobilePage.waitForFunction(()=>Math.abs(document.body.getBoundingClientRect().height-innerHeight)<=1);
    await mobilePage.locator('.mobile-nav [data-sheet="sim"]').click();
    await mobilePage.waitForFunction(()=>document.body.dataset.sheet==="sim");
    const fonts=await mobilePage.evaluate(()=>{
      const sim=document.querySelector("#sim");
      const font=sel=>parseFloat(getComputedStyle(sim.querySelector(sel)).fontSize);
      return {runner:font(".sim-case-runner"),button:font(".sim-run-actions button"),hint:font(".sim-case-hint"),section:font(".sim-setup-card summary")};
    });
    for(const k of ["button","section"])assert.equal(fonts[k],13,k+" font");
    assert.equal(fonts.hint,12);assert.equal(fonts.runner,12,"compact per-case runner selector");
    // The engine and CPU settings live in the Runners tab, reached from the Simulation tab.
    await mobilePage.getByRole("button",{name:"Runners…"}).click();
    await mobilePage.waitForFunction(()=>document.body.dataset.sheet==="runners");
    assert.equal(await mobilePage.getByLabel("openEMS engine").inputValue(),"cpu");
    const runnerFonts=await mobilePage.evaluate(()=>[...document.querySelectorAll("#runners input, #runners select")].map(e=>parseFloat(getComputedStyle(e).fontSize)));
    assert.ok(runnerFonts.length&&runnerFonts.every(f=>f>=13),"Runner fields stay readable on mobile: "+runnerFonts);
    await mobilePage.locator('.mobile-nav [data-sheet="sim"]').click();
    await mobilePage.waitForFunction(()=>document.body.dataset.sheet==="sim");
    assert.equal(await mobilePage.locator(".sim-run-actions").getByRole("button",{name:"Stop",exact:true}).isVisible(),false);
    assert.match(await mobilePage.locator(".editor-build").textContent(),/^Build [0-9a-f]{12}$/);
    // Touch JSON uses the real textarea so the OS owns selection and IME.
    await mobilePage.locator("#menuButton").click();
    await mobilePage.locator('[data-action="json"]').click();
    const json=mobilePage.locator("#jsonText");
    await json.waitFor({state:"visible"});
    assert.equal(await mobilePage.locator("#panelJson .CodeMirror").count(),0);
    await mobilePage.waitForFunction(()=>document.body.classList.contains("json-max"));
    await mobilePage.evaluate(async()=>{await document.fonts.ready;});
    await mobilePage.waitForTimeout(300); // sheet transition before layout measurement
    const jsonSnapshot=()=>json.evaluate(el=>({height:el.getBoundingClientRect().height,value:el.value,focus:document.activeElement===el,start:el.selectionStart,end:el.selectionEnd}));
    await json.focus();
    await json.evaluate(el=>el.setSelectionRange(0,0));
    const beforeJson=await jsonSnapshot();
    await mobilePage.keyboard.insertText("!");
    await mobilePage.waitForFunction(()=>document.querySelector("#jsonStatus").classList.contains("error"));
    const invalidJson=await jsonSnapshot();
    assert.ok(Math.abs(invalidJson.height-beforeJson.height)<=1,"JSON validation resized editor: "+JSON.stringify([beforeJson.height,invalidJson.height]));
    assert.ok(invalidJson.focus,"JSON validation stole editor focus");
    assert.equal(invalidJson.value,"!"+beforeJson.value);
    assert.equal(await mobilePage.locator("#jsonApply").isDisabled(),true);
    await mobilePage.keyboard.press("Backspace");
    await mobilePage.waitForFunction(()=>!document.querySelector("#jsonStatus").classList.contains("error"));
    assert.equal((await jsonSnapshot()).value,beforeJson.value);
    await json.evaluate(el=>el.setSelectionRange(0,10));
    // Simulate the soft keyboard changing the visible viewport while selecting.
    await mobilePage.evaluate(()=>{
      Object.defineProperty(visualViewport,"height",{configurable:true,get:()=>innerHeight-280});
      visualViewport.dispatchEvent(new Event("resize"));
    });
    await mobilePage.waitForFunction(()=>document.body.getBoundingClientRect().height<=innerHeight-279);
    const selected=await jsonSnapshot();
    assert.ok(selected.focus,"Keyboard resize blurred JSON");
    assert.deepEqual([selected.start,selected.end],[0,10],"Keyboard resize lost selection");
    assert.equal(selected.value,beforeJson.value);
    await mobilePage.evaluate(()=>{delete visualViewport.height;visualViewport.dispatchEvent(new Event("resize"));});
    await mobilePage.waitForFunction(()=>Math.abs(document.body.getBoundingClientRect().height-innerHeight)<=1);
    await mobilePage.locator("#panelJson .sheet-close").click();
    // Check the four bundled examples, then use
    // temporary test-only rows to keep regression coverage of long lists.
    await mobilePage.locator("#menuButton").click();
    await mobilePage.locator('[data-action="examples"]').click();
    await mobilePage.locator("#dialog .example-list > .example-row > .project-open").first().waitFor({state:"visible"});
    const picker=mobilePage.locator("#dialog .example-list");
    assert.equal(await picker.getByRole("button",{name:/^Copy link for /}).count(),4);
    const layout=await picker.evaluate(el=>{
      const rows=[...el.querySelectorAll(":scope > .example-row")];
      const rects=rows.map(row=>{
        const r=row.getBoundingClientRect(),children=[...row.querySelectorAll("button,strong,small")].map(c=>c.getBoundingClientRect());
        return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,
          contained:children.every(c=>c.top>=r.top-1&&c.bottom<=r.bottom+1&&c.left>=r.left-1&&c.right<=r.right+1)};
      });
      return {count:rows.length,scrollable:el.scrollHeight>el.clientHeight,
        contained:rects.every(r=>r.contained),
        separated:rects.every((r,i)=>i===0||r.top>=rects[i-1].bottom+2)};
    });
    assert.equal(layout.count,4,"Cantenna, Yagi, helical and race track loop examples should be bundled");
    assert.match(await picker.innerText(),/Race Track Loop Yagi/);
    assert.match(await picker.innerText(),/Helical 2\.45 GHz/);
    assert.match(await picker.innerText(),/Yagi 2\.45 GHz/);
    assert.match(await picker.innerText(),/Cantenna 2\.45 GHz/);
    assert.match(await picker.innerText(),/simulation included/);
    assert.ok(layout.contained,"Example text escapes its row");
    assert.ok(layout.separated,"Example rows overlap");
    const overflow=await picker.evaluate(el=>{
      const row=el.querySelector(":scope > .example-row");
      const clones=Array.from({length:12},()=>row.cloneNode(true));
      el.append(...clones);
      const rows=[...el.querySelectorAll(":scope > .example-row")];
      const rects=rows.map(row=>{
        const r=row.getBoundingClientRect();
        return {top:r.top,bottom:r.bottom,contained:[...row.querySelectorAll("button,strong,small")].every(c=>{
          const b=c.getBoundingClientRect();
          return b.top>=r.top-1&&b.bottom<=r.bottom+1&&b.left>=r.left-1&&b.right<=r.right+1;
        })};
      });
      el.scrollTop=el.scrollHeight;
      const result={scrollable:el.scrollHeight>el.clientHeight&&el.scrollTop>0,
        contained:rects.every(r=>r.contained),
        separated:rects.every((r,i)=>i===0||r.top>=rects[i-1].bottom+2)};
      clones.forEach(c=>c.remove());
      return result;
    });
    assert.ok(overflow.scrollable,"Long example list must scroll");
    assert.ok(overflow.contained,"Example text escapes its row");
    assert.ok(overflow.separated,"Example rows overlap");
    await mobilePage.locator("#dialogActions").getByRole("button",{name:"Close",exact:true}).click();
    // Reproduce the opposing shell/cap assembly on a mobile WebGL viewport.
    const assembly=structuredClone(dipoleFixture);
    assembly.materials=[{name:"pec-metal",type:"pec"}];
    assembly.parameters={L:30,d_diameter:4,g_r:1};
    assembly.sweep={mode:"product",parameters:{g_r:{values:[124,62,31]}}};
    assembly.geometry=[
      {name:"d",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,0],stop:[0,0,{$param:"L"}],radius:{$expr:"d_diameter/2-0.5/2"},thickness:.5,transform:{translate:[0,0,{$expr:"2+d_diameter/2"}]}},
      {name:"g",shape:"cylindrical_shell",material:"pec-metal",start:[0,0,0],stop:[0,0,{$expr:"-L"}],radius:{$expr:"d_diameter/2-0.5/2"},thickness:.5,transform:{translate:[0,0,{$expr:"-d_diameter/2"}]}},
      ...[[4,-1],[-2,1]].map(([z,axis],i)=>({name:i?"g_cap":"d_cap",script:"hemisphere",args:{center:[0,0,z],axis:[0,0,axis],radius:{$expr:"d_diameter/2"},thickness:.5,rings:10,segments:32,material:"pec-metal"}}))
    ];
    assembly.ports=[{id:1,name:"feed",type:"lumped",start:[0,0,-.1],stop:[0,0,2.1],direction:"z",impedance_ohm:50,excite:true}];
    await mobilePage.locator("#openFile").setInputFiles({name:"shell-assembly.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(assembly))});
    // The previous Yagi also has four parts, and the imported shell caps expand
    // asynchronously. Wait for the actual imported document and both scripts.
    await mobilePage.waitForFunction(()=>{
      const {state,viewport}=window.__csxcad??{};
      return state?.doc?.geometry?.map(g=>g.name).join(",")==="d,g,d_cap,g_cap" &&
        state.derived?.expanded?.[2]?.objects?.length>0 &&
        state.derived?.expanded?.[3]?.objects?.length>0 &&
        viewport?.parts.children.length===4;
    },{}, {timeout:30000});
    await mobilePage.locator('.mobile-nav [data-sheet="mesh"]').click();
    const generatedNames=await mobilePage.evaluate(()=>window.__csxcad.state.derived.expanded.slice(2).flatMap(e=>e.objects.map(o=>o.name)));
    for(const name of generatedNames)await mobilePage.locator('[data-mesh-object="'+name+'"]').waitFor({state:"visible"});
    const group=mobilePage.locator('[data-mesh-script="d_cap"]');
    const child=group.locator("details.mesh-child").first();
    assert.equal(await group.locator(":scope > details").count(),await group.locator(":scope > details.mesh-child").count());
    assert.equal(await group.getByText("Script defaults",{exact:false}).count(),0);
    assert.equal(await child.evaluate(e=>e.open),false);
    await child.locator(":scope > summary").click();
    assert.equal(await child.evaluate(e=>e.open),true);
    await group.locator(":scope > summary").click();
    assert.equal(await child.isVisible(),false);
    await group.locator(":scope > summary").click();
    assert.equal(await child.evaluate(e=>e.open),true);
    assert.equal(await mobilePage.evaluate(()=>window.__csxcad.state.doc.geometry.length),4);
    await mobilePage.locator('#panelMesh .sheet-close').click();
    const render=await mobilePage.evaluate(async()=>{
      const {NearestFilter}=await import("three");
      const v=window.__csxcad.viewport;
      v.setSelection(null);v.scene.updateMatrixWorld(true);
      return v.parts.children.map((g,i)=>{
        const mesh=g.children[0];mesh.geometry.computeBoundingBox();
        const bb=mesh.geometry.boundingBox;
        const z=[19,-17,3,-1][i];
        v.raycaster.ray.origin.set(10,0,z);v.raycaster.ray.direction.set(-1,0,0);
        const hit=v.raycaster.intersectObject(mesh,false)[0];
        const normals=mesh.geometry.getAttribute("normal");
        let flatCap=false,smoothWall=false;
        for(let j=0;j<normals.count;j++){
          const nz=Math.abs(normals.getZ(j));
          flatCap ||= nz>0.99999;
          smoothWall ||= nz<0.00001;
        }
        return {z:[bb.min.z,bb.max.z],visible:g.visible,opaque:!mesh.material.transparent&&mesh.material.opacity===1&&mesh.material.depthWrite,
          front:mesh.material.side===0,hit:hit?.point.x??null,
          toon:mesh.material.isMeshToonMaterial===true,flatCap,smoothWall,
          celRamp:mesh.material.gradientMap?.minFilter===NearestFilter &&
            mesh.material.gradientMap?.magFilter===NearestFilter &&
            mesh.material.gradientMap.image.width===5 &&
            mesh.material.gradientMap.image.height===1 &&
            Array.from(mesh.material.gradientMap.image.data).join(",")==="72,114,155,205,255",
          outline:g.children.some(o=>o.userData.outlineHull&&o.visible),
          edges:g.children.some(o=>o.isLineSegments&&o.geometry.type==="EdgesGeometry")};
      });
    });
    assert.deepEqual(render.map(r=>r.z.map(z=>Math.round(z*1e6)/1e6)),[[4,34],[-32,-2],[2,4],[-2,0]]);
    assert.ok(render.every(r=>r.visible&&r.opaque&&r.front&&r.hit>0),"Closed metal shells must expose their near faces");
    assert.ok(render.every(r=>r.toon&&r.celRamp&&r.outline&&r.edges),"CAD solids must have five-level cel shading and outlines");
    assert.ok(render.slice(0,2).every(r=>r.flatCap&&r.smoothWall),"Shell cap and wall normals must remain separate");
    // A close mobile dolly must not slice the shell/cap assembly. The depth
    // planner backs the physical eye away and compensates with lens zoom;
    // a tiny absolute near plane is neither required nor sufficient.
    const closeView=await mobilePage.evaluate(async()=>{
      const {cameraDepthRange}=await import("./js/camera-clip.js");
      const v=window.__csxcad.viewport;
      v.setProjection(false);
      const damping=v.controls.enableDamping;
      v.controls.enableDamping=false;
      try{
        v.controls.update();
        v.controls.target.set(0,0,1);
        v.camera.position.set(0,-.25,1);
        v.camera.zoom=1;
        v.camera.updateProjectionMatrix();
        v.controls.update();
        const initialScale=v.camera.projectionMatrix.elements[5]/v.camera.position.distanceTo(v.controls.target);
        const initialPosition=v.camera.position.toArray();
        v.markDirty();
        // Observe the real render loop, not just the depth planner in isolation.
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const {camera}=v;
        const bounds=v.bounds.clone();
        if(v.domainBox&&(v.options.domain||v.meshView.children.length))bounds.union(v.domainBox);
        for(const group of [v.meshView,v.pecView,v.radiation,v.sections,v.diagnosticObjects])
          if(group.visible&&group.children.length)bounds.union(new bounds.constructor().setFromObject(group));
        if(v.grid?.visible)bounds.union(new bounds.constructor().setFromObject(v.grid));
        const forward=camera.getWorldDirection(camera.position.clone()).toArray();
        const position=camera.position.toArray();
        const [lo,hi]=cameraDepthRange(position,forward,bounds.min.toArray(),bounds.max.toArray());
        return {initialScale,scale:camera.projectionMatrix.elements[5]/camera.position.distanceTo(v.controls.target),
          initialPosition,position,forward,target:v.controls.target.toArray(),near:camera.near,far:camera.far,lo,hi};
      }finally{v.controls.enableDamping=damping;}
    });
    assert.ok(closeView.near>0&&closeView.near<closeView.lo&&closeView.far>closeView.hi,
      "Mobile close-up clips the scene: "+JSON.stringify(closeView));
    assert.ok(Math.abs(closeView.scale/closeView.initialScale-1)<1e-8,"Mobile depth compensation changed zoom");
    assert.deepEqual(closeView.target,[0,0,1],"Mobile depth compensation changed orbit target");
    assert.ok(closeView.position[1]<closeView.initialPosition[1]&&Math.abs(closeView.position[0])<1e-8&&Math.abs(closeView.position[2]-1)<1e-8,
      "Mobile close-up must back the eye away along the viewing axis");
    console.log("Mobile close-up shell/cap frustum and compensated zoom: PASS");
  } finally {await phone.close();}
  // Deletion is scoped to one exact revision, survives reload, and does not
  // recreate a deleted active draft during automatic archive on navigation.
  const deletionPage=await browser.newPage();
  try{
    await deletionPage.goto(new URL("?debug=1",base).href);
    await deletionPage.waitForFunction(()=>crossOriginIsolated&&window.__csxcad?.state.doc&&document.querySelector("#sim .sim-controls"),{},{timeout:90000});
    const name=await deletionPage.evaluate(async()=>{
      const {saveLocalProject}=await import("./js/sim/panel.js");
      const current=structuredClone(window.__csxcad.state.doc);
      await saveLocalProject(current);
      await saveLocalProject({...current,description:"Other revision"},0,"Keep this revision");
      return current.name;
    });
    const show=async()=>{
      await deletionPage.locator("#menuButton").click();
      await deletionPage.locator('[data-action="local-projects"]').click();
      await deletionPage.getByRole("heading",{name:"Local projects"}).waitFor();
    };
    await show();
    const button=deletionPage.getByRole("button",{name:"Delete "+name,exact:true});
    deletionPage.once("dialog",d=>d.dismiss());
    await button.click();
    assert.equal(await button.count(),1,"Cancellation must retain the project");
    deletionPage.once("dialog",d=>d.accept());
    await button.click();
    await deletionPage.getByText("Deleted local project",{exact:true}).waitFor();
    assert.equal(await button.count(),0,"Deleted revision must disappear");
    assert.equal(await deletionPage.getByRole("button",{name:"Delete Keep this revision",exact:true}).count(),1);
    await deletionPage.locator("#dialogActions").getByRole("button",{name:"Close",exact:true}).click();
    await deletionPage.reload();
    await deletionPage.waitForFunction(()=>crossOriginIsolated&&window.__csxcad?.state.doc&&document.querySelector("#sim .sim-controls"),{},{timeout:90000});
    await deletionPage.locator("#menuButton").click();
    await deletionPage.locator('[data-action="new"]').click();
    await show();
    assert.equal(await button.count(),0,"Auto archive must not resurrect deleted active revision after reload");
    assert.equal(await deletionPage.getByRole("button",{name:"Delete Keep this revision",exact:true}).count(),1);
    await deletionPage.getByRole("button",{name:"Save current project",exact:true}).click();
    await deletionPage.getByText("Saved to local projects",{exact:true}).waitFor();
    await show();
    assert.equal(await button.count(),1,"Explicit save may recreate a deleted revision");
    console.log("Local project deletion, cancellation and persistence: PASS");
  }finally{await deletionPage.close();}
  console.log("Browser CSXCAD + streaming sweep + mobile navigation: PASS");
} finally {
  await browser.close();
}
