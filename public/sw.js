const CACHE_NAME = 'tunl-v1.0.7';
const APP_SHELL = [
  './',
  './index.html',
  './home.js',
  './mp.js',
  './mp.md',
  './play/',
  './play/index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(APP_SHELL.map((url) => cache.add(url)))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept cross-origin requests (Supabase, fonts, CDNs)
  if (url.origin !== self.location.origin) return;
  // Never cache dynamic backend config, relay endpoints, or API responses
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/mp/') ||
    url.pathname === '/ws' ||
    url.pathname.startsWith('/ws/') ||
    url.pathname.endsWith('/config.json')
  ) return;

  // Cache-first for static app icons
  if (url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-first with cache fallback for HTML, CSS, JS, and manifest
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          if (url.pathname.startsWith('/ads')) {
            return (await caches.match('./ads/index.html')) || caches.match('./index.html');
          }
          if (url.pathname.startsWith('/jobs')) {
            return (await caches.match('./jobs/index.html')) || caches.match('./index.html');
          }
          if (url.pathname.startsWith('/play')) {
            return (await caches.match('./play/index.html')) || caches.match('./index.html');
          }
          if (url.pathname.startsWith('/connect')) {
            return (await caches.match('./connect/index.html')) || caches.match('./index.html');
          }
          return caches.match('./index.html');
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});
