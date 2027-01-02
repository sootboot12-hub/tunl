const CACHE_NAME = 'tunl-v2.0.0';
// Persistent content-addressed vendor cache: survives app deploys so unchanged engine bundles
// (three.min.js, sculta.wasm, rapier3d.min.js) are never re-downloaded when only UI JS changes.
const VENDOR_CACHE_NAME = 'tunl-vendor-v1';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

const IMMUTABLE_EXT_RE = /\.(?:js|mjs|css|wasm|png|jpe?g|webp|svg|ico)$/i;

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
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== VENDOR_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    req.headers.has('range') ||
    /\.(?:mp4|webm|m4v|mov)$/i.test(url.pathname) ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/mp/') ||
    url.pathname.startsWith('/a2a/') ||
    url.pathname === '/ws' ||
    url.pathname.startsWith('/ws/')
  ) return;

  const isVendorVersioned = url.pathname.startsWith('/vendor/') && Boolean(url.searchParams.get('v'));
  const isAppImmutable = Boolean(url.searchParams.get('v')) && IMMUTABLE_EXT_RE.test(url.pathname);

  if (isVendorVersioned || url.pathname.includes('/icons/') || isAppImmutable) {
    const targetCache = isVendorVersioned ? VENDOR_CACHE_NAME : CACHE_NAME;
    event.respondWith(
      caches.open(targetCache).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.ok && res.type === 'basic') {
              cache.put(req, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});
