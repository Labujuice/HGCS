// HGCS Service Worker: production offline launch + map tile cache.
// Install caches only stable URLs (never dev /src/* paths, which do not
// exist in a production build); hashed assets are runtime-cached on fetch.
const CACHE_NAME = 'hgcs-shell-v2';
const MAP_TILE_CACHE = 'hgcs-map-tiles-v1';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(SHELL.map((u) => cache.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k !== CACHE_NAME && k !== MAP_TILE_CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isTile(url) {
  return /tile\.openstreetmap\.org|arcgisonline\.com|basemaps\.cartocdn\.com|tile\.opentopomap\.org/.test(url.hostname)
    || url.pathname.includes('/tiles/');
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (isTile(url)) {
    // Stale-while-revalidate for map tiles: offline field use keeps seen tiles.
    event.respondWith(
      caches.open(MAP_TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        const network = fetch(request).then((res) => {
          if (res && res.status === 200) cache.put(request, res.clone());
          return res;
        }).catch(() => null);
        return cached || (await network) || new Response('Offline tile unavailable', { status: 503 });
      })
    );
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const network = fetch(request).then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return res;
        }).catch(() => cached || (request.mode === 'navigate'
          ? caches.match('/index.html')
          : new Response('Offline', { status: 503 })));
        // Navigations: network-first so updates land; assets: cache-first.
        return request.mode === 'navigate' ? network : (cached || network);
      })
    );
  }
});

// Cache management from the app (Settings view).
self.addEventListener('message', (event) => {
  const reply = (data) => event.ports && event.ports[0] && event.ports[0].postMessage(data);
  if (!event.data) return;
  if (event.data.type === 'HGCS_CACHE_STATS') {
    (async () => {
      const stats = {};
      for (const name of [CACHE_NAME, MAP_TILE_CACHE]) {
        const cache = await caches.open(name);
        stats[name] = (await cache.keys()).length;
      }
      reply({ type: 'HGCS_CACHE_STATS', stats });
    })();
  }
  if (event.data.type === 'HGCS_CLEAR_TILE_CACHE') {
    caches.delete(MAP_TILE_CACHE).then(() => reply({ type: 'HGCS_CLEAR_TILE_CACHE', ok: true }));
  }
});
