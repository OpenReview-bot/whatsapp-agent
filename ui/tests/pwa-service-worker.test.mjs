import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createServer } from 'vite';

// #1058: the cockpit service worker keeps the app shell and nothing else.

const root = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://agent.example';

const cacheKey = (request) => (typeof request === 'string' ? new URL(request, ORIGIN).href : request.url);

function loadWorker({ online = true } = {}) {
  const stores = new Map();
  const listeners = {};
  const network = [];
  const cacheFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    return {
      match: async (request) => entries.get(cacheKey(request)),
      put: async (request, response) => { entries.set(cacheKey(request), response); },
      keys: async () => [...entries.keys()].map((url) => ({ url })),
      delete: async (request) => entries.delete(cacheKey(request)),
    };
  };
  const context = {
    URL, Response, Headers, Promise, Set,
    location: { origin: ORIGIN },
    caches: { open: async (name) => cacheFor(name), keys: async () => [...stores.keys()], delete: async (name) => stores.delete(name) },
    fetch: async (request) => {
      network.push(request.url);
      if (!online) throw new TypeError('offline');
      // A same-origin browser fetch answers with type `basic`; Node's Response reports `default`.
      const response = new Response(`body of ${new URL(request.url).pathname}`, { status: 200 });
      Object.defineProperty(response, 'type', { value: 'basic' });
      return response;
    },
  };
  context.self = {
    location: context.location,
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    addEventListener: (type, handler) => { listeners[type] = handler; },
  };
  vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);
  const dispatch = async (url, init = {}) => {
    /** @type {Promise<Response | undefined>} */
    let answer = Promise.resolve(undefined);
    listeners.fetch({ request: { url: new URL(url, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors' }, respondWith: (promise) => { answer = promise; } });
    return answer;
  };
  const stored = () => [...(stores.get('wa-cockpit-shell-v1') ?? new Map()).keys()].map((url) => new URL(url).pathname).toSorted();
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
  worker.stores.set('wa-cockpit-shell-v0', new Map());
  /** @type {Promise<void>} */
  let done = Promise.resolve();
  worker.listeners.activate({ waitUntil: (promise) => { done = promise; } });
  await done;
  assert.deepEqual([...worker.stores.keys()], []);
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
