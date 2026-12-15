// FauxNotes Service Worker - offline app-shell caching (zero dependencies).
const CACHE_NAME = "fauxnotes-shell-v1";
const SHELL_ASSETS = [
  "/",
  "/static/css/app.css",
  "/static/js/app.js",
  "/static/js/api.js",
  "/static/js/ink.js",
  "/static/js/model.js",
  "/static/js/offline.js",
  "/static/js/compat.js",
  "/static/icon.png",
  "/static/favicon.ico",
  "/static/manifest.webmanifest",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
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

  // Network-first with cache fallback so updates apply immediately on Wi-Fi
  // while the app still opens cleanly in Airplane Mode.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const root = await caches.match("/");
          if (root) return root;
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      }),
  );
});
