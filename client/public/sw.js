const CACHE_NAME = "aura-system-pwa-v3";
const FAILOVER_PARAM = "__aura_failover";

const FAILOVER_TARGETS = {
  "https://integrated-system-gzyu.onrender.com":
    "https://integrated-system-1c86.onrender.com",
  "https://integrated-system-1c86.onrender.com":
    "https://integrated-system-gzyu.onrender.com",
};

function isRenderSuspension(response) {
  // Application-level HTTP 503 responses (for example, a module dependency
  // being unavailable) must not switch workspaces. Only Render's own router
  // suspension response is authoritative for an origin-level failover.
  if (response.status !== 503) return false;
  const routing = response.headers.get("x-render-routing") || "";
  return /suspend/i.test(routing);
}

async function isFailoverAttempt(requestUrl, clientId) {
  if (requestUrl.searchParams.get(FAILOVER_PARAM) === "1") return true;
  if (!clientId) return false;

  try {
    const client = await self.clients.get(clientId);
    if (!client || !client.url) return false;
    return new URL(client.url).searchParams.get(FAILOVER_PARAM) === "1";
  } catch {
    return false;
  }
}

async function notifyClientToFailover(clientId, targetUrl) {
  if (!clientId) return;
  const client = await self.clients.get(clientId).catch(() => null);
  client?.postMessage({
    type: "AURA_AUTOMATIC_FAILOVER",
    target: targetUrl,
    marker: FAILOVER_PARAM,
  });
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

  const targetOrigin = FAILOVER_TARGETS[self.location.origin];
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(event.request);
        if (!targetOrigin || !isRenderSuspension(response)) return response;
        if (await isFailoverAttempt(requestUrl, event.clientId)) return response;

        if (event.request.mode === "navigate") {
          const fallback = new URL(requestUrl.pathname + requestUrl.search, targetOrigin);
          fallback.searchParams.set(FAILOVER_PARAM, "1");
          return Response.redirect(fallback.toString(), 302);
        }

        if (requestUrl.pathname.startsWith("/api/")) {
          await notifyClientToFailover(event.clientId, targetOrigin);
        }
        return response;
      } catch (error) {
        if (!targetOrigin || (await isFailoverAttempt(requestUrl, event.clientId))) {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          throw error;
        }

        if (event.request.mode === "navigate") {
          const fallback = new URL(requestUrl.pathname + requestUrl.search, targetOrigin);
          fallback.searchParams.set(FAILOVER_PARAM, "1");
          return Response.redirect(fallback.toString(), 302);
        }

        if (requestUrl.pathname.startsWith("/api/")) {
          await notifyClientToFailover(event.clientId, targetOrigin);
        }

        const cached = await caches.match(event.request);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
