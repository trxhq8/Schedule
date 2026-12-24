/* Service worker for "My Planner".
   Strategy: NETWORK-FIRST for everything.
   This is the important part for Abdullah's use case — when he pushes a new
   version to GitHub and a friend opens/refreshes the app, the browser tries
   the network FIRST and always gets the newest file if there's a connection.
   The cache is only a fallback for when there's no internet at all, so it
   never causes a stale/old version to be shown while online.

   BUMP APP_VERSION every time you deploy a real update — it changes the cache
   name, which makes the old cache get deleted automatically on activate. */
const APP_VERSION = 'v1.130.1';
const CACHE_NAME = `my-planner-${APP_VERSION}`;
const STATIC_CACHE = 'my-planner-static-v1'; // libraries/fonts with versioned URLs — kept across deploys
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png'
];
const LIBS = [
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js',
  'https://cdn.jsdelivr.net/npm/lucide@0.460.0/dist/umd/lucide.min.js'
];
const STATIC_HOSTS = ['www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', (event) => {
  self.skipWaiting(); // activate the new SW immediately, don't wait for old tabs to close
  event.waitUntil(Promise.all([
    // v1.111.1: precache past the browser HTTP cache (it could hand back the previous build for 10 min)
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS.map((u) => new Request(u, { cache: 'reload' })))).catch(()=>{}),
    // the app can't start offline without these, so keep them from the first visit on
    caches.open(STATIC_CACHE).then((cache) => Promise.all(LIBS.map((u) => cache.match(u).then((hit) => hit || cache.add(u).catch(()=>{}))))).catch(()=>{})
  ]));
});

self.addEventListener('activate', (event) => {
  let upgradedP;
  event.waitUntil(upgradedP =
    Promise.all([
      // delete caches from older app versions (the library cache stays)
      caches.keys().then((names) => {
        const old = names.filter((n) => n !== CACHE_NAME && n !== STATIC_CACHE);
        // our own ?v= files (old hq.html / planner-data.js versions) piled up in the library cache forever — drop them; current ones re-cache on use
        caches.open(STATIC_CACHE).then((c) => c.keys().then((ks) => Promise.all(ks.filter((r) => new URL(r.url).origin === self.location.origin).map((r) => c.delete(r))))).catch(() => {});
        return Promise.all(old.map((n) => caches.delete(n))).then(() => old.some((n) => n.startsWith('my-planner-v')));
      }),
      self.clients.claim() // take control of any already-open tabs immediately
    ]).then(([upgraded]) => upgraded)
  );
  // an upgrade (an older build's cache was here): a window may still be showing that older page —
  // e.g. a home-screen app that won the 3s race with its cached copy. Reload those once into this build.
  // Not inside waitUntil: a navigation waits for activation to finish, so awaiting it there would deadlock.
  upgradedP.then((upgraded) => { if (!upgraded) return;
    // v1.130.0: ask the page to reload itself — WindowClient.navigate() on iPadOS home-screen apps could leave a black, frozen page
    setTimeout(() => self.clients.matchAll({ type: 'window' }).then((cs) => cs.forEach((c) => { try { c.postMessage({ type: 'reload', v: APP_VERSION }); } catch (e) {} })), 300);
  }).catch(() => {});
});

/* App files: network first, but never wait more than 3s — a weak connection
   used to keep the splash up until the request finally failed. Libraries and
   fonts: cache first (their URLs are versioned). Everything else (Firestore,
   sign-in, AI, weather) is left alone: Firebase keeps its own offline copy and
   uploads queued changes by itself when the connection is back. */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url; try { url = new URL(req.url); } catch (e) { return; }
  // pages (hq.html, any .html — the HQ frame, agent pages): network first, never cache first — even with ?v= (v1.106.0: an
  // iPhone kept an old hq.html?v=16 forever). Its cached copy is only an offline fallback, and never the planner's index.html.
  if (url.origin === self.location.origin && /\.html?$/i.test(url.pathname) && !/\/index\.html?$/i.test(url.pathname)) { event.respondWith(networkFirstPage(req, 5000)); return; }
  // versioned data files (?v=hash, e.g. planner-data.js) never change under the same URL: cache first
  if (url.origin === self.location.origin && url.searchParams.has('v')) { event.respondWith(cacheFirst(req)); return; }
  // v1.111.1 (his phone on 5G kept the old build after «refresh»): the page itself waits up to 8 s for the network, never the HTTP cache
  if (url.origin === self.location.origin) { event.respondWith(networkFirst(req, req.mode === 'navigate' ? 8000 : 3000)); return; }
  if (STATIC_HOSTS.includes(url.hostname)) { event.respondWith(cacheFirst(req)); return; }
});
async function networkFirst(req, ms) {
  const cache = await within(caches.open(CACHE_NAME), 2500);
  if (!cache) return fetch(req);
  const net = fetch(req, req.mode === 'navigate' ? { cache: 'no-cache' } : undefined).then((r) => { if (r && r.ok) cache.put(req, r.clone()).catch(()=>{}); return r; });
  const cached = (await within(cache.match(req, { ignoreSearch: req.mode === 'navigate' }), 2500)) || (req.mode === 'navigate' ? await within(cache.match('./index.html'), 1500) : null);
  if (!cached) return net.catch(() => caches.match('./index.html'));
  return Promise.race([net, new Promise((res) => setTimeout(() => res(cached), ms))]).catch(() => cached);
}
async function networkFirstPage(req, ms) {
  const cache = await within(caches.open(CACHE_NAME), 2500);
  if (!cache) return fetch(req);
  const net = fetch(req, { cache: 'no-cache' }).then((r) => { if (r && r.ok) cache.put(req, r.clone()).catch(()=>{}); return r; });
  const cached = await within(cache.match(req), 2500) || await within(cache.match(req, { ignoreSearch: true }), 1500);
  if (!cached) return net;
  return Promise.race([net, new Promise((res) => setTimeout(() => res(cached), ms))]).catch(() => cached);
}
// v1.130.0: iPadOS can wake the worker with a Cache API call that never answers; a library <script> then blocked the
// whole boot (black screen until a refresh). Never wait on the cache more than 2.5 s — go to the network instead.
const within = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res(undefined), ms))]);
async function cacheFirst(req) {
  const cache = await within(caches.open(STATIC_CACHE), 2500);
  if (!cache) return fetch(req);
  const hit = await within(cache.match(req), 2500);
  if (hit) return hit;
  const r = await fetch(req);
  if (r && (r.ok || r.type === 'opaque')) cache.put(req, r.clone()).catch(()=>{});
  return r;
}

/* ---- Reminders (Firebase Cloud Messaging, data-only web push) ----
   The sender (GitHub Action in .github/workflows/reminders.yml) sends
   {title, body, url, tag}; we always show a notification for every push
   (iOS revokes the subscription if a push shows nothing). */
self.addEventListener('push', (event) => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch (e) { msg = { data: { body: event.data && event.data.text() } }; }
  const d = msg.data || {};
  const n = msg.notification || {};
  const title = d.title || n.title || 'My Planner';
  const options = {
    body: d.body || n.body || '',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || './', ck: d.ck || '', day: d.day || '' }
  };
  // v1.126.3: a number on the app icon that stays until he opens the app
  event.waitUntil(self.registration.showNotification(title, options).then(async () => {
    if (!self.navigator.setAppBadge) return;
    const list = await self.registration.getNotifications().catch(() => []);
    await self.navigator.setAppBadge(Math.max(1, list.length));
  }).catch(() => {}));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const nd = event.notification.data || {};
  const url = nd.url || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      // v1.129.0: a row reminder tapped = that row ticked (the open app ticks it; no reload)
      for (const c of list) { if ('focus' in c) { if (nd.ck) c.postMessage({ type: 'tick', ck: nd.ck, day: nd.day }); else if (c.navigate) c.navigate(url).catch(()=>{}); return c.focus(); } }
      return self.clients.openWindow(url);
    })
  );
});
