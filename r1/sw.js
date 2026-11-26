/* R1 Project service worker: makes the app and saved maps work without signal.
 *
 * - Saved map regions live in TILE_CACHE under a version-free key (z/x/y), so a
 *   region keeps working after the map provider publishes a newer data build.
 * - Tiles you merely look at are kept in VIEW_CACHE as a bonus (trimmed).
 * - Fonts and icons are cached on first use; the map style is network-first.
 * - The app shell is served from cache and refreshed in the background.
 */
const SHELL_CACHE = "r1-shell-v1";
const TILE_CACHE = "r1-tiles-v1";
const VIEW_CACHE = "r1-view-v1";
const ASSET_CACHE = "r1-assets-v1";
const TILE_HOST = "tiles.openfreemap.org";
const TILE_KEY = "https://r1.offline/tiles/";
const VIEW_LIMIT = 1500;

const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "core.js",
  "app.js",
  "manifest.webmanifest",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      Promise.all(SHELL.map((url) => cache.add(url).catch(() => null)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}

async function trim(cacheName, limit) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - limit; i++) await cache.delete(keys[i]);
}

async function tile(request, z, x, y) {
  const saved = await caches.open(TILE_CACHE);
  const hit = await saved.match(TILE_KEY + z + "/" + x + "/" + y);
  if (hit) return hit;
  const view = await caches.open(VIEW_CACHE);
  const seen = await view.match(request.url);
  if (seen) return seen;
  const res = await fetch(request);
  if (res.ok) {
    view.put(request.url, res.clone()).then(() => {
      if (Math.random() < 0.02) trim(VIEW_CACHE, VIEW_LIMIT);
    }).catch(() => {});
  }
  return res;
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request.url, res.clone()).catch(() => {});
  return res;
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([fetch(request), timeout(4000)]);
    if (res.ok) cache.put(request.url, res.clone()).catch(() => {});
    return res;
  } catch (err) {
    const hit = await cache.match(request.url);
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  const fresh = fetch(request)
    .then((res) => {
      if (res.ok) cache.put(request, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => null);
  if (hit) return hit;
  const res = await fresh;
  if (res) return res;
  if (request.mode === "navigate") {
    const index = await cache.match("index.html");
    if (index) return index;
  }
  return Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.hostname === TILE_HOST) {
    const m = /\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(url.pathname);
    if (m) event.respondWith(tile(request, m[1], m[2], m[3]));
    else if (/\/(fonts|sprites)\//.test(url.pathname)) event.respondWith(cacheFirst(request, ASSET_CACHE));
    else event.respondWith(networkFirst(request, ASSET_CACHE));
    return;
  }

  // The connectivity probe must always hit the network.
  if (url.searchParams.has("probe")) return;

  if (url.origin === self.location.origin || url.hostname === "unpkg.com") {
    event.respondWith(staleWhileRevalidate(request));
  }
  // Routing and search requests go straight to the network.
});
