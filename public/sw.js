// Evvy service worker (task 17 — offline support). Owns the offline shell:
//  - stale-while-revalidate for same-origin GET html/js/css/img, so pages and
//    modules added by other tasks work offline without list edits,
//  - network-first with cache fallback for the event info GETs attendees need
//    without a network (config, maps, agenda, announcements, pages, materials),
//  - never caches non-GET, /api/auth, /ws or the per-user ticket QR (the HTTP
//    cache is keyed by URL only, so shared per-user responses must not land in it),
//  - serves /offline.html when a navigation has no cached copy.
// Every network touch is raced against a timeout: a stalled connection must
// never leave a promise unsettled (a hung install would keep the SW from ever
// activating, and a hung fetch would block the response fallback).
const VERSION = 'evvy-v17.2';
const SHELL = [
  '/',
  '/hub.html',
  '/scan.html',
  '/css/evvy.css',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/offline.html',
];
const FETCH_TIMEOUT = 5000;   // install-time fetches
const NAV_TIMEOUT = 8000;     // runtime fetches before falling back

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

// GET /api/events/:slug/{config,map/v2,map,agenda,announcements,pages/*,materials}
const API_CACHE_RE = /^\/api\/events\/[^/]+\/(config|map\/v2|map|agenda|announcements|pages\/.+|materials)$/;
const STATIC_RE = /\.(html|js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?)$/;

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Precache the small shell, then walk the ES-module graph of the shell pages
// (script tags in the HTML, then relative import/export specifiers in each
// module) so /js/*.js comes along at runtime — no per-page list edits.
// Best-effort: whatever times out or fails is picked up by the SWR strategy
// on the next online visit.
async function precacheShell() {
  const cache = await caches.open(VERSION);
  await Promise.allSettled(SHELL.map((url) => withTimeout(cache.add(url), FETCH_TIMEOUT)));
  const seen = new Set();
  for (const page of ['/', '/hub.html', '/scan.html']) {
    await discoverModules(cache, new URL(page, self.location.origin).href, seen);
  }
}

const IMPORT_RE = /(?:^|[\s;})(])(?:import|export)\s+(?:[\w$*{}\s,]+\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
// Every script tag in a page (module or classic) — index.html loads
// js/main.js as a module AND event.js as a classic script.
const SCRIPT_SRC_RE = /<script[^>]*\ssrc\s*=\s*["']([^"']+)["'][^>]*>/g;

async function discoverModules(cache, url, seen) {
  if (seen.has(url) || seen.size > 100) return;
  seen.add(url);
  let text;
  try {
    const res = await withTimeout(fetch(url, { cache: 'no-cache' }), FETCH_TIMEOUT);
    if (!res.ok) return;
    await withTimeout(cache.put(url, res.clone()), FETCH_TIMEOUT);
    text = await res.text();
  } catch (e) {
    return; // timeout or offline install — the SWR strategy catches the rest
  }
  const specs = [];
  if (/\.m?js($|\?)/.test(url)) {
    for (const m of text.matchAll(IMPORT_RE)) specs.push(m[1]);
    for (const m of text.matchAll(DYNAMIC_IMPORT_RE)) specs.push(m[1]);
  } else {
    for (const m of text.matchAll(SCRIPT_SRC_RE)) specs.push(m[1]);
  }
  for (const spec of specs) {
    // Follow relative (./x.js), document-relative (js/x.js, event.js) and
    // absolute-path (/js/x.js) file references; skip bare package specifiers
    // ('react', 'dayjs/plugin/relativeTime') and external URLs (the origin
    // check below catches //host).
    const resolvable =
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      /\.m?js($|\?)/.test(spec);
    if (!resolvable) continue;
    const childUrl = new URL(spec, url);
    if (childUrl.origin !== self.location.origin) continue;
    await discoverModules(cache, childUrl.href, seen);
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(req);
  const refresh = withTimeout(fetch(req), NAV_TIMEOUT)
    .then((res) => {
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => undefined);
  return (
    cached ??
    (await refresh) ??
    (req.mode === 'navigate' ? await cache.match('/offline.html') : undefined) ??
    Response.error()
  );
}

async function networkFirst(req) {
  const cache = await caches.open(VERSION);
  try {
    const res = await withTimeout(fetch(req), NAV_TIMEOUT);
    if (res.ok) cache.put(req, res.clone()).catch(() => {}); // uncacheable is fine
    return res;
  } catch (e) {
    return (
      (await cache.match(req)) ??
      new Response(JSON.stringify({ error: 'offline' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    );
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // never cache non-GET
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;

  if (path === '/ws' || path.startsWith('/ws/')) return;
  // Per-user data with URL-only cache keys: auth responses and the caller's
  // own ticket QR must never be stored where another profile could read them.
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return;
  if (/^\/api\/events\/[^/]+\/ticket\.png$/.test(path)) return;

  if (path.startsWith('/api/')) {
    if (!API_CACHE_RE.test(path)) return; // live data passes through untouched
    event.respondWith(networkFirst(req));
    return;
  }

  if (req.mode === 'navigate' || STATIC_RE.test(path)) {
    event.respondWith(staleWhileRevalidate(req));
  }
  // everything else: browser default
});
