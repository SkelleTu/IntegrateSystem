const CACHE_NAME = "aura-system-pwa-v5";
const FAILOVER_PARAM = "__aura_failover";

const FAILOVER_TARGETS = Object.freeze({
  "https://integrated-system-gzyu.onrender.com": "https://integrated-system-1c86.onrender.com",
  "https://integrated-system-1c86.onrender.com": "https://integrated-system-gzyu.onrender.com",
});

function getTargetOrigin(origin) {
  return FAILOVER_TARGETS[origin] || null;
}

async function isFailoverAttempt(requestUrl, clientId) {
  if (requestUrl.searchParams.get(FAILOVER_PARAM) === "1") return true;
  if (!clientId) return false;

  try {
    const client = await self.clients.get(clientId);
    if (!client?.url) return false;
    return new URL(client.url).searchParams.get(FAILOVER_PARAM) === "1";
  } catch {
    return false;
  }
}

async function isRenderSuspension(response) {
  if (response.status !== 503) return false;

  const routing = response.headers.get("x-render-routing") || "";
  if (/suspend/i.test(routing)) return true;

  // Render's suspension page is distinct from application-level API 503s.
  // Read a clone so the original response remains available to the browser.
  try {
    const body = (await response.clone().text()).slice(0, 12000).toLowerCase();
    return (
      body.includes("this service has been suspended by its owner") ||
      body.includes("service suspended by its owner") ||
      body.includes("monthly quota exceeded")
    );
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

  const targetOrigin = getTargetOrigin(self.location.origin);
  if (!targetOrigin) return;

  event.respondWith(
    (async () => {
      try {
        const response = await fetch(event.request);
        if (
          !(await isRenderSuspension(response)) ||
          (await isFailoverAttempt(requestUrl, event.clientId))
        ) {
          return response;
        }

        if (event.request.mode === "navigate") {
          const fallback = new URL(requestUrl.pathname + requestUrl.search, targetOrigin);
          fallback.searchParams.set(FAILOVER_PARAM, "1");
          fallback.hash = requestUrl.hash;
          return Response.redirect(fallback.toString(), 302);
        }

        if (requestUrl.pathname.startsWith("/api/")) {
          await notifyClientToFailover(event.clientId, targetOrigin);
        }
        return response;
      } catch (error) {
        if (await isFailoverAttempt(requestUrl, event.clientId)) {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          throw error;
        }

        if (event.request.mode === "navigate") {
          const fallback = new URL(requestUrl.pathname + requestUrl.search, targetOrigin);
          fallback.searchParams.set(FAILOVER_PARAM, "1");
          fallback.hash = requestUrl.hash;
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
