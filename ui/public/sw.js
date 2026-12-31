/*
 * #1058: the cockpit's service worker. It keeps the app shell (the page, its hashed scripts and
 * styles, icons and the manifest) so the installed cockpit opens without a network, and nothing
 * else. API calls, the live event stream, media and every other request go straight to the
 * network and are never stored, so no customer data ever lands in Cache Storage.
 *
 * The page is fetched from the network first, so an online cockpit always runs the UI that
 * matches the agent it talks to; the stored copy is only used when the agent cannot be reached.
 */
const PAGE_CACHE = 'wa-cockpit-page-v2';
const ASSET_CACHE = 'wa-cockpit-assets-v2';
const CACHES = new Set([PAGE_CACHE, ASSET_CACHE]);
const SHELL_FILES = new Set(['/manifest.webmanifest', '/favicon.svg', '/favicon.png', '/apple-touch-icon.png']);
/** Paths that only ever go to the network, whether fetched or opened as a page (an export link included). */
const NETWORK_ONLY = ['/api/', '/v1/', '/media/', '/mcp', '/events', '/oauth', '/webhooks/', '/healthz', '/metrics'];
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
  if (NETWORK_ONLY.some((prefix) => url.pathname === prefix.replace(/\/$/, '') || url.pathname.startsWith(prefix))) return 'network';
  if (request.mode === 'navigate') return 'page';
  if (url.search) return 'network';
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || SHELL_FILES.has(url.pathname)) return 'asset';
  return 'network';
}

function contentType(response) {
  return (response.headers.get('Content-Type') || '').toLowerCase();
}

function storable(response) {
  return Boolean(response) && response.status === 200 && response.type === 'basic'
    && !(response.headers.get('Cache-Control') || '').includes('no-store');
}

/**
 * Only the cockpit's HTML page is kept as the shell; any other document opened as a page is not,
 * and neither is a page opened with a query string, whose answer may depend on that query.
 */
function storablePage(request, response) {
  return !new URL(request.url).search && storable(response) && contentType(response).startsWith('text/html');
}

/** An asset URL answered with HTML is the server's page fallback for a missing file, never the file. */
function storableAsset(response) {
  return storable(response) && !contentType(response).startsWith('text/html');
}

/** Cache Storage is best effort: a full or broken store never costs the owner a working response. */
async function quietly(work, fallback) {
  try { return await work(); } catch { return fallback; }
}

async function trimAssets(cache) {
  const keys = await cache.keys();
  const extra = keys.length - MAX_ASSETS;
  for (let index = 0; index < extra; index += 1) await cache.delete(keys[index]);
}

async function page(request) {
  let response;
  try {
    response = await fetch(request);
  } catch {
    const stored = await quietly(async () => (await caches.open(PAGE_CACHE)).match('/'), undefined);
    return stored || new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  if (storablePage(request, response)) {
    const copy = response.clone();
    await quietly(async () => (await caches.open(PAGE_CACHE)).put('/', copy), undefined);
  }
  return response;
}

async function asset(request) {
  const stored = await quietly(async () => (await caches.open(ASSET_CACHE)).match(request), undefined);
  if (stored) return stored;
  const response = await fetch(request);
  if (storableAsset(response)) {
    const copy = response.clone();
    await quietly(async () => {
      const cache = await caches.open(ASSET_CACHE);
      await cache.put(request, copy);
      await trimAssets(cache);
    }, undefined);
  }
  return response;
}

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (!CACHES.has(name)) await caches.delete(name);
    await self.clients.claim();
  })());
});
/**
 * #1058: a click on an owner alert focuses the cockpit window that showed it and tells that window
 * which alert was clicked, so it can open that conversation. Each open window is asked whether it
 * holds the alert; with none answering yes, the first window is focused, and with no cockpit open
 * one is opened. The alert carries only its tag, never a chat or a number.
 */
const HOLDS_WAIT_MS = 400;
function holdsAlert(client, tag) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (answer) => { clearTimeout(timer); channel.port1.close(); resolve(answer); };
    const timer = setTimeout(() => finish(false), HOLDS_WAIT_MS);
    channel.port1.addEventListener('message', (message) => finish(message.data === true));
    channel.port1.start();
    try {
      client.postMessage({ type: 'wa-notification-holds', tag }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  const tag = data && typeof data.tag === 'string' ? data.tag : '';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.length === 0) {
      await self.clients.openWindow('/');
      return;
    }
    const answers = tag ? await Promise.all(windows.map((client) => holdsAlert(client, tag))) : [];
    const chosen = windows[answers.indexOf(true)] ?? windows[0];
    await chosen.focus();
    chosen.postMessage({ type: 'wa-notification-click', tag }, []);
  })());
});
self.addEventListener('fetch', (event) => {
  const route = routeFor(event.request);
  if (route === 'page') event.respondWith(page(event.request));
  else if (route === 'asset') event.respondWith(asset(event.request));
});
