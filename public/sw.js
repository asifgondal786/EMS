/* Cache the public shell only. Authenticated API responses are never cached. */
'use strict';
const CACHE = 'ecms-shell-v42';
const SHELL = [
  '/', '/index.html', '/style.css', '/app.js', '/offline-store.js',
  '/vault-crypto.js', '/vault-store.js', '/session-snapshot.js',
  '/field-conditions.js', '/route-generation.js', '/manifest.json',
  '/icons/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png',
  '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png',
  '/socket.io/socket.io.js',
];
const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('ecms-shell-') && key !== CACHE).map((key) => caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !SHELL_PATHS.has(url.pathname)) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    } catch {
      const cached = await caches.match(request);
      if (cached) return cached;
      if (request.mode === 'navigate') return (await caches.match('/index.html')) || new Response('App shell is not available offline', { status: 503 });
      return new Response('Offline resource unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    }
  })());
});
