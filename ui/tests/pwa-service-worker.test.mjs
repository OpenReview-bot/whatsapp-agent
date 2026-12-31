import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createServer } from 'vite';

// #1058: the cockpit service worker keeps the app shell and nothing else.

const root = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://agent.example';

/** What the agent's server answers for a path: its HTML page for routes, the file's own type otherwise. */
function defaultType(pathname) {
  if (pathname.endsWith('.js')) return 'text/javascript';
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.startsWith('/api/crm/contacts/export')) return 'text/csv';
  return 'text/html; charset=utf-8';
}

const cacheKey = (request) => (typeof request === 'string' ? new URL(request, ORIGIN).href : request.url);

function loadWorker({ online = true, putFails = false, typeFor = defaultType, clients = { claim: async () => {} } } = {}) {
  const stores = new Map();
  const listeners = {};
  const network = [];
  const cacheFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    return {
      match: async (request) => entries.get(cacheKey(request)),
      put: async (request, response) => {
        if (putFails) throw new DOMException('quota exceeded', 'QuotaExceededError');
        entries.set(cacheKey(request), response);
      },
      keys: async () => [...entries.keys()].map((url) => ({ url })),
      delete: async (request) => entries.delete(cacheKey(request)),
    };
  };
  const context = {
    URL, Response, Headers, Promise, Set, Boolean, DOMException, MessageChannel, setTimeout, clearTimeout,
    location: { origin: ORIGIN },
    caches: { open: async (name) => cacheFor(name), keys: async () => [...stores.keys()], delete: async (name) => stores.delete(name) },
    fetch: async (request) => {
      network.push(request.url);
      if (!online) throw new TypeError('offline');
      // A same-origin browser fetch answers with type `basic`; Node's Response reports `default`.
      const { pathname } = new URL(request.url);
      const response = new Response(`body of ${pathname}`, { status: 200, headers: { 'Content-Type': typeFor(pathname) } });
      Object.defineProperty(response, 'type', { value: 'basic' });
      return response;
    },
  };
  context.self = {
    location: context.location,
    skipWaiting: () => {},
    clients,
    addEventListener: (type, handler) => { listeners[type] = handler; },
  };
  vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);
  const dispatch = async (url, init = {}) => {
    /** @type {Promise<Response | undefined>} */
    let answer = Promise.resolve(undefined);
    listeners.fetch({ request: { url: new URL(url, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors' }, respondWith: (promise) => { answer = promise; } });
    return answer;
  };
  const stored = () => {
    const paths = [];
    for (const name of ['wa-cockpit-page-v2', 'wa-cockpit-assets-v2']) {
      for (const url of (stores.get(name) ?? new Map()).keys()) paths.push(new URL(url).pathname);
    }
    return paths.toSorted();
  };
  return { dispatch, stored, network, stores, listeners };
}

await test('API calls, the event stream, media and writes are never answered from or stored in the cache', async () => {
  const worker = loadWorker();
  for (const url of ['/api/chats', '/api/messages/x?limit=5', '/api/events', '/v1/status', '/media/abc.ogg', '/assets/app.js?v=2']) {
    assert.equal(await worker.dispatch(url), undefined, url);
  }
  assert.equal(await worker.dispatch('/assets/app.js', { method: 'POST' }), undefined);
  assert.equal(await worker.dispatch('https://other.example/assets/app.js'), undefined);
  assert.deepEqual(worker.stored(), []);
});

await test('opening an API link as a page, such as the contacts export, never replaces the stored shell', async () => {
  const worker = loadWorker();
  await worker.dispatch('/', { mode: 'navigate' });
  for (const url of ['/api/crm/contacts/export', '/api/chats?x=1', '/v1/status', '/media/a.ogg']) {
    assert.equal(await worker.dispatch(url, { mode: 'navigate' }), undefined, url);
  }
  assert.deepEqual(worker.stored(), ['/']);
});

await test('a page opened with a query string is served but never kept as the shell', async () => {
  const worker = loadWorker();
  const response = await worker.dispatch('/?x=1', { mode: 'navigate' });
  assert.equal(await response.text(), 'body of /');
  assert.deepEqual(worker.stored(), []);
});

await test('a page that is not HTML is passed through and never kept as the shell', async () => {
  const worker = loadWorker({ typeFor: () => 'application/pdf' });
  const response = await worker.dispatch('/report.pdf', { mode: 'navigate' });
  assert.equal(await response.text(), 'body of /report.pdf');
  assert.deepEqual(worker.stored(), []);
});

await test('the server page fallback for a missing asset is not kept under the asset URL', async () => {
  const worker = loadWorker({ typeFor: () => 'text/html; charset=utf-8' });
  await worker.dispatch('/assets/gone-123.js');
  assert.deepEqual(worker.stored(), []);
});

await test('a full Cache Storage still returns what the network sent', async () => {
  const worker = loadWorker({ putFails: true });
  assert.equal(await (await worker.dispatch('/', { mode: 'navigate' })).text(), 'body of /');
  assert.equal(await (await worker.dispatch('/assets/app-1.js')).text(), 'body of /assets/app-1.js');
});

await test('storing many assets never evicts the stored page', async () => {
  const worker = loadWorker();
  await worker.dispatch('/', { mode: 'navigate' });
  for (let index = 0; index < 90; index += 1) await worker.dispatch(`/assets/chunk-${index}.js`);
  assert.ok(worker.stored().includes('/'));
  assert.equal(worker.stored().filter((path) => path.startsWith('/assets/')).length, 80);
});

await test('the page comes from the network first and its copy is kept as the shell', async () => {
  const worker = loadWorker();
  const response = await worker.dispatch('/chats/123', { mode: 'navigate' });
  assert.equal(await response.text(), 'body of /chats/123');
  assert.deepEqual(worker.network, [`${ORIGIN}/chats/123`]);
  assert.deepEqual(worker.stored(), ['/']);
});

await test('hashed assets and icons are kept, and the stored copy serves the next request', async () => {
  const worker = loadWorker();
  await worker.dispatch('/assets/index-abc123.js');
  await worker.dispatch('/icons/icon-192.png');
  await worker.dispatch('/assets/index-abc123.js');
  assert.deepEqual(worker.stored(), ['/assets/index-abc123.js', '/icons/icon-192.png']);
  assert.equal(worker.network.length, 2);
});

await test('offline with no stored page, the cockpit says the agent cannot be reached and shows no data', async () => {
  const worker = loadWorker({ online: false });
  const response = await worker.dispatch('/', { mode: 'navigate' });
  assert.equal(response.status, 503);
  const html = await response.text();
  assert.match(html, /The agent cannot be reached/);
  assert.doesNotMatch(html, /<script|onclick/);
});

await test('activating a new worker removes caches from older versions', async () => {
  const worker = loadWorker();
  worker.stores.set('wa-cockpit-shell-v1', new Map());
  worker.stores.set('wa-cockpit-page-v2', new Map());
  /** @type {Promise<void>} */
  let done = Promise.resolve();
  worker.listeners.activate({ waitUntil: (promise) => { done = promise; } });
  await done;
  assert.deepEqual([...worker.stores.keys()], ['wa-cockpit-page-v2']);
});

const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { syncCockpitServiceWorker } = await vite.ssrLoadModule('/src/pwa/service-worker.ts');

function host({ secure = true, registrations = [] } = {}) {
  const calls = [];
  return {
    calls,
    isSecureContext: secure,
    serviceWorker: {
      register: async (url, options) => { calls.push(['register', url, options]); return {}; },
      getRegistrations: async () => registrations.map((name) => ({ unregister: async () => { calls.push(['unregister', name]); return true; } })),
    },
  };
}

/** A cockpit window as the worker sees it; `holds` says whether it showed the clicked alert. */
function cockpitWindow(name, events, holds = false) {
  return {
    focus: async () => { events.push(`focus ${name}`); },
    postMessage: (message, ports) => {
      if (message.type === 'wa-notification-holds') { ports[0].postMessage(holds, []); ports[0].close(); return; }
      events.push(`${name} ${JSON.stringify(message)}`);
    },
  };
}

function clickOn(windows, events, tag) {
  const worker = loadWorker({ clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (url) => { events.push(`open ${url}`); } } });
  let done = Promise.resolve();
  worker.listeners.notificationclick({ notification: { data: { tag }, close: () => events.push('close') }, waitUntil: (promise) => { done = promise; } });
  return done;
}

await test('a click on an owner alert focuses the open cockpit and passes on only the tag', async () => {
  const events = [];
  await clickOn([cockpitWindow('a', events, true)], events, 'standdown:m-1');
  assert.deepEqual(events, ['close', 'focus a', `a ${JSON.stringify({ type: 'wa-notification-click', tag: 'standdown:m-1' })}`]);
});

await test('with two cockpit windows open, the click goes to the one that showed the alert', async () => {
  const events = [];
  await clickOn([cockpitWindow('settings', events), cockpitWindow('inbox', events, true)], events, 'draft:d-1');
  assert.deepEqual(events, ['close', 'focus inbox', `inbox ${JSON.stringify({ type: 'wa-notification-click', tag: 'draft:d-1' })}`]);
});

await test('when no window holds the alert, as after a reload, the first cockpit window is focused', async () => {
  const events = [];
  await clickOn([cockpitWindow('a', events), cockpitWindow('b', events)], events, 'draft:d-2');
  assert.deepEqual(events, ['close', 'focus a', `a ${JSON.stringify({ type: 'wa-notification-click', tag: 'draft:d-2' })}`]);
});

await test('a click with no cockpit open opens one', async () => {
  const events = [];
  const worker = loadWorker({ clients: { claim: async () => {}, matchAll: async () => [], openWindow: async (url) => { events.push(`open ${url}`); } } });
  let done = Promise.resolve();
  worker.listeners.notificationclick({ notification: { data: undefined, close: () => {} }, waitUntil: (promise) => { done = promise; } });
  await done;
  assert.deepEqual(events, ['open /']);
});

await test('registers /sw.js on a secure context with the whole origin as scope', async () => {
  const h = host();
  assert.equal(await syncCockpitServiceWorker({ demo: false }, h), 'registered');
  assert.deepEqual(h.calls, [['register', '/sw.js', { scope: '/', updateViaCache: 'none' }]]);
});

await test('skips registration on plain HTTP off loopback', async () => {
  const h = host({ secure: false });
  assert.equal(await syncCockpitServiceWorker({ demo: false }, h), 'skipped');
  assert.deepEqual(h.calls, []);
});

await test('demo mode never registers and removes any registration the origin holds', async () => {
  const h = host({ registrations: ['old'] });
  assert.equal(await syncCockpitServiceWorker({ demo: true }, h), 'removed');
  assert.deepEqual(h.calls, [['unregister', 'old']]);
  assert.equal(await syncCockpitServiceWorker({ demo: true }, host()), 'skipped');
});

await test('a browser without service workers is left alone', async () => {
  assert.equal(await syncCockpitServiceWorker({ demo: false }, { isSecureContext: true }), 'skipped');
  assert.equal(await syncCockpitServiceWorker({ demo: false }, undefined), 'skipped');
});
