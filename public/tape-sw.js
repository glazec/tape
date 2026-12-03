/* Tape offline support.
 *
 * Privacy rule: never cache HTML pages or API responses. Meeting content is
 * private and a shared device must not show it after sign out. Only hashed
 * build assets, icons and the offline screen are stored.
 */
const TAPE_CACHE_VERSION = "v1";
const TAPE_STATIC_CACHE = `tape-static-${TAPE_CACHE_VERSION}`;
const TAPE_SHELL_CACHE = `tape-shell-${TAPE_CACHE_VERSION}`;
const TAPE_OFFLINE_URL = "/offline.html";
const TAPE_PRECACHE = [
  TAPE_OFFLINE_URL,
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/brand/tape-mark.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(TAPE_SHELL_CACHE)
      .then((cache) => cache.addAll(TAPE_PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([TAPE_STATIC_CACHE, TAPE_SHELL_CACHE]);
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("tape-") && !keep.has(key))
          .map((key) => caches.delete(key)),
      );
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable();
      }
      await self.clients.claim();
    })(),
  );
});

// Build assets carry a content hash, so a cached copy is always correct.
function isHashedAsset(url) {
  return url.pathname.startsWith("/_next/static/");
}

// Bound the runtime cache as deploys leave old build assets behind.
const TAPE_STATIC_LIMIT = 250;

async function trimCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= TAPE_STATIC_LIMIT) return;
  await Promise.all(
    keys.slice(0, keys.length - TAPE_STATIC_LIMIT).map((key) => cache.delete(key)),
  );
}

async function serveAsset(event, refreshCached) {
  const { request } = event;
  let cache;
  let cached;
  try {
    cache = await caches.open(TAPE_STATIC_CACHE);
    cached = await cache.match(request);
    if (!cached && refreshCached) {
      // Icons on the offline screen are available before the runtime cache warms.
      cached = await caches.match(request, { cacheName: TAPE_SHELL_CACHE });
    }
  } catch {
    // Storage can be unavailable or evicted. The network can still serve assets.
  }

  if (cached && !refreshCached) return cached;

  const network = fetch(request).then((response) => {
    if (cache && response.status === 200 && response.type === "basic" && !response.redirected) {
      const stored = cache.put(request, response.clone()).then(() => trimCache(cache));
      event.waitUntil(stored.catch(() => {}));
    }
    return response;
  });

  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}

async function networkWithOfflineFallback(event) {
  try {
    const preloaded = await event.preloadResponse;
    if (preloaded) return preloaded;
    return await fetch(event.request);
  } catch {
    const offline = await caches.match(TAPE_OFFLINE_URL, { cacheName: TAPE_SHELL_CACHE });
    return offline || Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(networkWithOfflineFallback(event));
    return;
  }

  if (request.headers.has("Range")) return;
  const brandAsset = url.pathname.startsWith("/icons/") || url.pathname.startsWith("/brand/");
  if (isHashedAsset(url) || brandAsset) {
    event.respondWith(serveAsset(event, brandAsset));
  }
});
