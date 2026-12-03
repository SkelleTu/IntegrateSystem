const CACHE_NAME = "aura-system-pwa-v4";
const FAILOVER_PARAM = "__aura_failover";

// Production is canonical on Workspace 1. Workspace 2 is intentionally not
// a failover target: it is suspended/retired and must never receive users.
const CANONICAL_ORIGIN = "https://integrated-system-gzyu.onrender.com";

function isCanonicalOrigin(url) {
  return new URL(url).origin === CANONICAL_ORIGIN;
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("aura-system-pwa-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      ),
    ]),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) return;

  // Never redirect, rewrite, or fail over to another Render workspace.
  // Application/API 503s must remain on the canonical production origin.
  if (!isCanonicalOrigin(requestUrl)) return;

  event.respondWith(
    (async () => {
      try {
        return await fetch(event.request);
      } catch (error) {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
