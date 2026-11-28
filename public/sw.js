'use strict';
// Swictionary service worker. Keeps the app shell cached on phones so the page opens
// immediately even while Render's free server is waking up.
const CACHE = 'swictionary-shell-v1';
const SHELL = [
  '/', '/swictionary.html', '/vendor/qrcode.js', '/manifest.webmanifest',
  '/img/icon-192.png', '/img/icon-512.png', '/img/apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('message', (e) => {
  if (e.data !== 'refresh') return;
  e.waitUntil(caches.open(CACHE).then(async (c) => {
    for (const u of SHELL) { try { const r = await fetch(u, { cache: 'no-store' }); if (r.ok) await c.put(u, r); } catch (_) {} }
    const clients = await self.clients.matchAll();
    for (const cl of clients) cl.postMessage('refreshed');
  }));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (/^\/(info|bug|bugs|stats|stats\.json|api\/)/.test(url.pathname)) return;
  const isNav = req.mode === 'navigate';
  const key = isNav ? '/swictionary.html' : url.pathname;
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const cached = await c.match(key);
    const live = fetch(req).then((r) => { if (r && r.ok) c.put(key, r.clone()); return r; }).catch(() => null);
    if (cached) { e.waitUntil(live); return cached; }
    const r = await live;
    return r || new Response('Swictionary is waking up. Please try again in a moment.', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }));
});
