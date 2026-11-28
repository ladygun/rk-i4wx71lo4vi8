/* Offline support.
   Online: every file comes fresh from the network, so published changes show up on the next open.
   Offline or very slow network: the whole app comes from one saved copy, never a mix of old and new files.
   The saved copy is replaced in one go after an online visit (at most every 10 minutes).
   Only caches belonging to this app (named after its own scope) are ever touched. */
const SCOPE = self.registration.scope;
const PREFIX = 'rk-shell|' + SCOPE + '|';
const ASSETS = ['./', 'index.html', 'app.css', 'app.js', 'theme.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const SLOW_MS = 4000, REFRESH_MS = 10 * 60 * 1000;
const fromCache = new Set(); // pages that were opened from the saved copy

const ownCaches = async () => (await caches.keys()).filter(k => k.startsWith(PREFIX)).sort();
async function newest() {
  const keys = await ownCaches();
  return keys.length ? caches.open(keys[keys.length - 1]) : null;
}
let refreshing = null;
function refresh(force) {
  if (!refreshing) refreshing = doRefresh(force).catch(() => {}).finally(() => { refreshing = null; });
  return refreshing;
}
async function doRefresh(force) {
  const keys = await ownCaches();
  const last = keys.length ? Number(keys[keys.length - 1].slice(PREFIX.length)) : 0;
  if (!force && Date.now() - last < REFRESH_MS) return;
  const name = PREFIX + String(Date.now()).padStart(15, '0');
  const cache = await caches.open(name);
  try {
    await cache.addAll(ASSETS.map(u => new Request(new URL(u, SCOPE).href, { cache: 'no-cache' })));
  } catch (e) {
    await caches.delete(name);
    return;
  }
  await Promise.all((await ownCaches()).filter(k => k !== name).map(k => caches.delete(k)));
}

self.addEventListener('install', e => {
  e.waitUntil(refresh(true).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(self.clients.claim());
});
/* The page asks which app version is published (it cannot fetch itself). Replies only with the version string. */
self.addEventListener('message', e => {
  const port = e.ports && e.ports[0];
  if (!port || !e.data || e.data.type !== 'rk-version') return;
  e.waitUntil((async () => {
    let version = null;
    try {
      const r = await fetch(new URL('app.js', SCOPE).href, { cache: 'no-store' });
      if (r.ok) {
        const m = (await r.text()).match(/^const APP_VERSION = '([\w.:-]{1,40})';/m);
        if (m) version = m[1];
      }
    } catch (err) {}
    port.postMessage({ version });
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(SCOPE)) return;
  const key = url.origin + url.pathname;

  if (req.mode === 'navigate') {
    const net = fetch(req, { cache: 'no-cache' });
    e.waitUntil(net.then(r => (r.ok ? refresh(false) : null)).catch(() => {}));
    e.respondWith((async () => {
      const cache = await newest();
      const saved = cache ? (await cache.match(key)) || (await cache.match(SCOPE)) : null;
      if (!saved) return net;
      const useSaved = () => { if (e.resultingClientId) fromCache.add(e.resultingClientId); return saved; };
      try {
        const slow = new Promise(res => setTimeout(() => res(null), SLOW_MS));
        const r = await Promise.race([net, slow]);
        return r || useSaved();
      } catch (err) {
        return useSaved();
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const cache = await newest();
    const saved = cache ? await cache.match(key) : null;
    if (saved && fromCache.has(e.clientId)) return saved;
    try {
      return await fetch(req, { cache: 'no-cache' });
    } catch (err) {
      if (saved) return saved;
      throw err;
    }
  })());
});
