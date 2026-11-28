/* Offline support, network first: when online the phone always gets the latest files
   (so published changes show up on the next open, no version bump needed).
   The cache is only used when offline or when the network is too slow. */
const CACHE = 'rk-shell';
const ASSETS = ['./', 'index.html', 'app.css', 'app.js', 'theme.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const SLOW_MS = 4000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = () => cache.match(req, { ignoreSearch: true })
      .then(hit => hit || (req.mode === 'navigate' ? cache.match('index.html') : undefined));
    const net = fetch(req, { cache: 'no-cache' }).then(res => {
      if (res.ok && res.type === 'basic') { const copy = res.clone(); e.waitUntil(cache.put(req, copy)); }
      return res;
    });
    net.catch(() => {});
    try {
      // Slow kitchen wifi: after SLOW_MS show the cached copy, the fresh one still lands in the cache.
      const slow = new Promise(res => setTimeout(() => cached().then(hit => hit && res(hit)), SLOW_MS));
      return await Promise.race([net, slow]);
    } catch (err) {
      return (await cached()) || Response.error();
    }
  })());
});
