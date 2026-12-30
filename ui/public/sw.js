/*
 * #1058: the cockpit's service worker. It keeps the app shell (the page, its hashed scripts and
 * styles, icons and the manifest) so the installed cockpit opens without a network, and nothing
 * else. API calls, the live event stream, media and every other request go straight to the
 * network and are never stored, so no customer data ever lands in Cache Storage.
 *
 * The page is fetched from the network first, so an online cockpit always runs the UI that
 * matches the agent it talks to; the stored copy is only used when the agent cannot be reached.
 */
const CACHE = 'wa-cockpit-shell-v1';
const SHELL_PATHS = new Set(['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/favicon.png', '/apple-touch-icon.png']);
const MAX_ASSETS = 80;
const OFFLINE_PAGE = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WhatsApp Agent</title></head>'
  + '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6">'
  + '<h1>الوكيل مش متاح دلوقتي</h1><p>مقدرناش نوصل للوكيل. اتأكد إن الجهاز أو السيرفر شغال ومتصل بالإنترنت، وبعدين جرّب تاني.</p>'
  + '<p lang="en" dir="ltr">The agent cannot be reached. Check that its device or server is on and online, then try again.</p>'
  + '<p><a href="/">إعادة المحاولة / Try again</a></p></body></html>';

/** Which way a request goes: `page` (network first), `asset` (stored copy first) or `network` (never stored). */
function routeFor(request) {
  if (request.method !== 'GET') return 'network';
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return 'network';
  if (request.mode === 'navigate') return 'page';
  if (url.search) return 'network';
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || SHELL_PATHS.has(url.pathname)) return 'asset';
  return 'network';
}

function storable(response) {
  return response && response.status === 200 && response.type === 'basic'
    && !(response.headers.get('Cache-Control') || '').includes('no-store');
}

async function trimAssets(cache) {
  const keys = await cache.keys();
  const extra = keys.length - MAX_ASSETS;
  for (let index = 0; index < extra; index += 1) await cache.delete(keys[index]);
}

async function page(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (storable(response)) await cache.put('/', response.clone());
    return response;
  } catch {
    const stored = await cache.match('/');
    return stored || new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
}

async function asset(request) {
  const cache = await caches.open(CACHE);
  const stored = await cache.match(request);
  if (stored) return stored;
  const response = await fetch(request);
  if (storable(response)) {
    await cache.put(request, response.clone());
    await trimAssets(cache);
  }
  return response;
}

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (event) => {
  const route = routeFor(event.request);
  if (route === 'page') event.respondWith(page(event.request));
  else if (route === 'asset') event.respondWith(asset(event.request));
});
