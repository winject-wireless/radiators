// Offline cache for the CSXCAD editor (browser / installed PWA only; the
// Capacitor Android build serves files from the APK and skips this).
// CACHE_VERSION is replaced by prepare.py with a content hash of the build.
const CACHE = "csxcad-CACHE_VERSION";
// BUILD-INFO.txt is here because the result cache keys every stored result by
// the openEMS build, and that must work offline too.
const SHELL = [
  "./", "./index.html", "./help.html", "./app.css", "./manifest.webmanifest", "./icon.png", "./wordmark.png", "./app-icon-192.png", "./app-icon-512.png",
  "./js/main.js", "./js/current-plane.js", "./js/params.js", "./js/schema.js", "./js/geometry.js", "./js/cad-priority.js",
  "./js/checks.js", "./js/viewport.js", "./js/section-cut.js", "./js/camera-clip.js", "./js/platform.js", "./js/scriptcore.js", "./js/script-worker.js", "./js/code-editor.js",
  "./vendor/codemirror/lib/codemirror.js", "./vendor/codemirror/lib/codemirror.css", "./vendor/codemirror/mode/javascript/javascript.js",
  "./vendor/codemirror/addon/hint/show-hint.js", "./vendor/codemirror/addon/hint/show-hint.css", "./vendor/codemirror/addon/edit/closebrackets.js",
  "./vendor/codemirror/addon/edit/matchbrackets.js", "./vendor/codemirror/addon/comment/comment.js", "./vendor/codemirror/addon/selection/active-line.js",
  "./js/sim/wasm-diagnostics.js", "./js/sim/probe-playback.js", "./js/sim/remote.js", "./js/sim/runners.js", "./js/sim/runners-panel.js", "./js/sim/diagnostics.js", "./js/sim/radiation.js", "./js/sim/mesh.js", "./js/sim/mesh-view.js", "./js/sim/pec-view.js", "./js/sim/pec-owners.js", "./js/sim/model.js", "./js/sim/port-audit.js", "./js/sim/port-reliability.js", "./js/sim/run.js", "./js/sim/plot.js", "./js/sim/panel.js", "./js/sim/zip.js",
  "./vendor/openems/openems.js", "./vendor/openems/openems-core.js", "./vendor/openems/openems-post.js",
  "./vendor/openems/webgpu-worker.js", "./vendor/openems/openems-worker.js", "./vendor/openems/openems.mjs", "./vendor/openems/openems.wasm",
  "./vendor/openems/BUILD-INFO.txt",
  "./vendor/manifold/manifold.js", "./vendor/manifold/manifold.wasm", "./vendor/manifold/LICENSE",
  "./vendor/three.module.min.js", "./vendor/addons/controls/OrbitControls.js", "./vendor/addons/environments/RoomEnvironment.js", "./vendor/addons/controls/TransformControls.js",
];
const SHELL_PATHS = new Set(SHELL.map(p => p.replace(/^\.\//, "")));
// One missing file must not fail the whole install: this worker also supplies
// cross-origin isolation, without which in-browser simulation is unavailable.
// (site/csxcad/check.mjs verifies every SHELL path exists in the build.)
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(async c => {
    // Revalidate the app shell (a deploy changes it), but let the HTTP cache
    // serve the large versioned vendor assets the page has usually just
    // fetched: forcing a reload of all of it costs ~6 MB and can make install
    // slow enough to delay taking control.
    const revalidated = p => !p.startsWith("./vendor/") || p.endsWith("BUILD-INFO.txt");
    const results = await Promise.allSettled(SHELL.map(p => c.add(revalidated(p) ? new Request(p, { cache: "reload" }) : p)));
    const missing = SHELL.filter((_, i) => results[i].status === "rejected");
    if (missing.length) console.warn("sw: not cached for offline use:", missing.join(" "));
    // Without skipWaiting a superseded worker never activates, so its ~10 MB
    // cache would never be deleted. Keep this build and the newest other one
    // (the worker still controlling open tabs); drop any earlier leftovers.
    const keys = await caches.keys();
    const stale = keys.filter(k => k.startsWith("csxcad-") && k !== CACHE).slice(0, -1);
    await Promise.all(stale.map(k => caches.delete(k)));
    // A different script URL is a legacy-worker migration, not an ordinary
    // content-hashed update of sw.js. Activate it from inside the worker:
    // Chromium can leave the new worker waiting if the legacy-controlled,
    // non-isolated document cannot deliver its skip-waiting message.
    // First installation activates naturally; same-script updates still
    // require the user's reload consent.
    const activeScript = self.registration.active?.scriptURL;
    if (activeScript && activeScript !== self.location.href) await self.skipWaiting();
  }));
});
// No automatic skipWaiting for ordinary same-script updates: an open session
// keeps its original worker and cache until the user accepts a reload.
self.addEventListener("message", e => {
  if (e.data?.type === "skip-waiting") e.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("csxcad-") && k !== CACHE)
    .map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Cross-origin isolation: GitHub Pages cannot send headers, so this worker adds
// COOP / COEP / CORP to every response. The page then gets SharedArrayBuffer, which the
// threaded openEMS (vendor/openems) needs. Everything the editor loads is same-origin.
function isolate(r) {
  if (!r || r.status === 0) return r;
  const headers = new Headers(r.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
}
// Write to Cache Storage only when the entry is new or the validators changed:
// openems.wasm alone is 4 MB, and re-writing it on every load is pure cost.
async function store(request, response, cached) {
  const fresh = h => (h.get("etag") || "") + "|" + (h.get("last-modified") || "") + "|" + (h.get("content-length") || "");
  if (cached && fresh(cached.headers) === fresh(response.headers) && fresh(response.headers) !== "||") return;
  try { (await caches.open(CACHE)).put(request, response); } catch { /* quota or opaque response */ }
}
// Always read from this build's own cache. A bare caches.match() searches every
// cache, so it could answer from a newer build that has installed but not
// activated — exactly the mixed-build state this worker avoids.
async function cached(request) {
  return (await caches.open(CACHE)).match(request, { ignoreSearch: true });
}
// The module graph and vendor assets of this build are served cache-first: that
// is what must not mix across versions, and it keeps the 4 MB wasm from being
// rewritten on every load. Navigations stay network-first, so a new deploy is
// picked up (and its worker update check triggered) on the next page load
// rather than only after the reload prompt.
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (e.request.cache === "only-if-cached" && e.request.mode !== "same-origin") return;
  const scope = new URL(self.registration.scope);
  const relative = url.pathname.slice(scope.pathname.length);
  const navigation = e.request.mode === "navigate" || relative === "";
  const shell = !navigation && SHELL_PATHS.has(relative);
  // Bundled examples are not part of the versioned shell, but still must be
  // revalidated rather than trusted to the browser's HTTP freshness lifetime.
  const revalidate = navigation || shell || relative.startsWith("examples/");
  e.respondWith((async () => {
    const hit = await cached(e.request);
    if (shell && hit) return isolate(hit);
    try {
      const response = await fetch(revalidate ? new Request(e.request, { cache: "no-cache" }) : e.request);
      if (response.ok) await store(e.request, response.clone(), hit);
      return isolate(response);
    } catch (error) {
      if (hit) return isolate(hit);
      throw error;
    }
  })());
});
