
/* Play Media Service Worker
   Offline app shell only.
   Personal media files are never cached or uploaded. */

const CACHE_PREFIX = 'play-media-shell-';
const CACHE_VERSION = 'v2.1.8'; // Increment when deploying updated app files.
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const SHELL_FILES = [
  './',
  './index.html',
  './MediaPlayer1.html',
  './MediaPlayer2.html',
  './manifest.webmanifest',
  './media-access.js',
  './icons/favicon.svg',
  './icons/icon-192.webp',
  './icons/icon-512.webp',
  './icons/icon-maskable-512.webp',
  './logo.svg'
];

const SHELL_URLS = SHELL_FILES.map(
  path => new URL(path, self.registration.scope).href
);

/* INSTALL */
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    try {
      await cache.addAll(SHELL_URLS);
      await self.skipWaiting();
    } catch (error) {
      await caches.delete(CACHE_NAME);
      console.error('Play Media: shell installation failed:', error);
      throw error;
    }
  })());
});

/* ACTIVATE */
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();

    await Promise.all(
      keys
        .filter(key =>
          key.startsWith(CACHE_PREFIX) &&
          key !== CACHE_NAME
        )
        .map(key => caches.delete(key))
    );

    await self.clients.claim();
  })());
});

/* FETCH */
self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept requests to other origins.
  if (url.origin !== self.location.origin) return;

  // Navigation: network first, cached app shell as offline fallback.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        return await fetch(request);
      } catch (_) {
        const cached = await caches.match(request);

        if (cached) return cached;

        const fallback = await caches.match(
          new URL('./index.html', self.registration.scope).href
        );

        return fallback || Response.error();
      }
    })());

    return;
  }

  // Only cache the explicitly listed application shell files.
  if (SHELL_URLS.includes(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);

      if (cached) return cached;

      try {
        const response = await fetch(request);

        if (response.ok) {
          await cache.put(request, response.clone());
        }

        return response;
      } catch (_) {
        return Response.error();
      }
    })());
  }
});
