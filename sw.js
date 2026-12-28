
/* Play Media Service Worker
   Offline app shell only.
   Personal media files are never cached or uploaded. */

const CACHE_PREFIX = 'play-media-shell-';
const CACHE_VERSION = 'v2.2.1'; // Increment when deploying updated app files.
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const SHELL_FILES = [
  './',
  './index.html',
  './MediaPlayer1.html',
  './MediaPlayer2.html',
  './manifest.webmanifest',
  './media-access.js',
  './media-language.js',
  './mediabunny.js',
  './icons/favicon.svg',
  './icons/icon-192.webp',
  './icons/icon-512.webp',
  './icons/icon-maskable-512.webp',
  './logo.svg'
];

const SHELL_URLS = SHELL_FILES.map(
  path => new URL(path, self.registration.scope).href
);

// Pinned browser build used by media-language.js. It is cached separately so
// a temporary CDN outage cannot prevent installation of the local app shell.
const EXTERNAL_SHELL_URLS = [
  'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.cjs'
];

/* INSTALL */
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    try {
      await cache.addAll(SHELL_URLS);
      try {
        await cache.addAll(EXTERNAL_SHELL_URLS);
      } catch (error) {
        console.warn('Play Media: optional media inspection library was not cached:', error);
      }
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

  // Only the explicitly pinned media library is allowed cross-origin.
  const isExternalShell = EXTERNAL_SHELL_URLS.includes(url.href);
  if (url.origin !== self.location.origin && !isExternalShell) return;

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

  // Only cache the explicitly listed application shell files and pinned library.
  if (SHELL_URLS.includes(url.href) || isExternalShell) {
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
