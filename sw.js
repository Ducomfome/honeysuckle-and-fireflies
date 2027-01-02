const CACHE_NAME = 'hf-reader-v12';
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/capitulo-1',
  '/capitulo-1.html',
  '/capitulo-2',
  '/capitulo-2.html',
  '/capitulo-3',
  '/capitulo-3.html',
  '/capitulo-4',
  '/capitulo-4.html',
  '/capitulo-5',
  '/capitulo-5.html',
  '/capitulo-6',
  '/capitulo-6.html',
  '/manifest.webmanifest',
  '/assets/en-cap01.js',
  '/assets/en-cap02.js',
  '/assets/en-cap03.js',
  '/assets/en-cap04.js',
  '/assets/en-cap05.js',
  '/assets/en-cap06.js',
  '/assets/voices-cap01.js',
  '/assets/voices-cap02.js',
  '/assets/voices-cap03.js',
  '/assets/voices-cap04.js',
  '/assets/voices-cap05.js',
  '/assets/voices-cap06.js',
  '/assets/icon-180.png',
  '/assets/icon-192.png',
  '/assets/icon-512.png',
  '/assets/lottie.jpg',
  '/assets/natalie.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(CORE_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Nunca intercepta streams externos nem rotas de API ao vivo
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('/')))
  );
});
