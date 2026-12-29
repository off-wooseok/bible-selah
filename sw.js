/* ==========================================================================
   Bible Selah Service Worker (Offline PWA)
   - App Shell: Network-first with cache fallback (always fresh when online)
   - 66-Book Bible JSONs: Cache-first in persistent data cache (instant offline)
   - Study JSONs & CDN assets: Stale-while-revalidate
   - Never caches GitHub API sync calls (api.github.com)
   ========================================================================== */

const SHELL_CACHE = 'bible-selah-shell-v20261225-21';
const DATA_CACHE = 'bible-selah-data-v1';
const CDN_CACHE = 'bible-selah-cdn-v1';

const CORE_SHELL_URLS = [
  './',
  './index.html',
  './styles.css?v=20261225-21',
  './firebase-config.js?v=20261225-21',
  './app.js?v=20261225-21',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

const CORE_DATA_URLS = [
  './data/books.json',
  './data/study/vocab.json?v=20261225-3',
  './data/study/grammar.json',
  './data/study/red-letter.json?v=20261225-21'
];

const CDN_HOSTS = new Set([
  'cdn.tailwindcss.com',
  'unpkg.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com'
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then((cache) => cache.addAll(CORE_SHELL_URLS).catch(() => {})),
      caches.open(DATA_CACHE).then((cache) => cache.addAll(CORE_DATA_URLS).catch(() => {}))
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, DATA_CACHE, CDN_CACHE]);
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept GitHub / Firebase Auth / Firestore API calls (must always talk live)
  if (
    url.hostname === 'api.github.com' ||
    url.hostname === 'firestore.googleapis.com' ||
    url.hostname === 'identitytoolkit.googleapis.com' ||
    url.hostname === 'securetoken.googleapis.com' ||
    url.hostname === 'apis.google.com' ||
    url.hostname === 'accounts.google.com' ||
    url.hostname.endsWith('.firebaseapp.com')
  ) {
    return;
  }

  // Same-origin requests
  if (url.origin === self.location.origin) {
    // 1. Static 66-book Bible JSONs -> Cache-first in persistent DATA_CACHE
    if (url.pathname.includes('/data/bible/')) {
      event.respondWith(
        caches.open(DATA_CACHE).then(async (cache) => {
          const cached = await cache.match(req, { ignoreSearch: true });
          if (cached) return cached;
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        })
      );
      return;
    }

    // 2. Study JSONs & catalog -> Stale-while-revalidate in DATA_CACHE
    if (url.pathname.includes('/data/')) {
      event.respondWith(
        caches.open(DATA_CACHE).then(async (cache) => {
          const cached = await cache.match(req);
          const networkPromise = fetch(req).then((res) => {
            if (res && res.ok) cache.put(req, res.clone());
            return res;
          }).catch(() => null);
          return cached || (await networkPromise) || (await cache.match(req, { ignoreSearch: true }));
        })
      );
      return;
    }

    // 3. App shell (HTML / CSS / JS / manifest / icons) -> Network-first with cache fallback
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        } catch (err) {
          const exact = await cache.match(req);
          if (exact) return exact;
          if (req.mode === 'navigate') {
            return (await cache.match('./index.html')) || (await cache.match('./'));
          }
          return cache.match(req, { ignoreSearch: true });
        }
      })
    );
    return;
  }

  // Known CDN assets (Tailwind, Lucide, Google Fonts) -> Stale-while-revalidate
  if (CDN_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(CDN_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const net = fetch(req).then((res) => {
          if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
          return res;
        }).catch(() => null);
        return cached || (await net);
      })
    );
  }
});
