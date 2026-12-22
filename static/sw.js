// FauxNotes Service Worker - offline app-shell caching (zero dependencies).
const CACHE_NAME = "fauxnotes-shell-v1";
const ANSWER_MS = 2500; // away from home the PC's address often hangs instead of failing
let offlineUntil = 0; // after one failure, load the rest of the page from the cache at once
const SHELL_ASSETS = [
  "/",
  "/static/css/app.css",
  "/static/js/app.js",
  "/static/js/api.js",
  "/static/js/grain.js",
  "/static/js/ink.js",
  "/static/js/model.js",
  "/static/js/offline.js",
  "/static/js/pdf.js",
  "/static/js/pictures.js",
  "/static/js/predict.js",
  "/static/js/wet.js",
  "/static/js/compat.js",
  "/static/icon.png",
  "/static/icon-32.png",
  "/static/favicon.ico",
  "/static/manifest.webmanifest",
];

/** addAll stores all files or none, so the offline copy never mixes two versions. */
const cacheShell = () => caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS));

self.addEventListener("install", (event) => {
  event.waitUntil(
    cacheShell()
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept API or SSE calls; the app handles offline data via IndexedDB.
  if (url.pathname.startsWith("/api/")) return;

  // Network-first so updates apply immediately on Wi-Fi, but never wait long for a PC that isn't there.
  event.respondWith(answer(event, req));
});

async function answer(event, req) {
  const page = req.mode === "navigate";
  const cached = (await caches.match(req)) || (page ? await caches.match("/") : undefined);
  if (cached && Date.now() < offlineUntil) return cached;
  const network = fetch(req);
  let timer;
  try {
    const res = await (cached
      ? Promise.race([network, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ANSWER_MS); })])
      : network);
    if (page && res.ok) event.waitUntil(cacheShell().catch(() => {}));
    return res;
  } catch {
    network.catch(() => {});
    offlineUntil = Date.now() + 10000;
    return cached || new Response("Offline", { status: 503, statusText: "Offline" });
  } finally {
    clearTimeout(timer);
  }
}
