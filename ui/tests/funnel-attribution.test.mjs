import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

// One module instance per test, loaded up front, so each starts with no in-flight request.
const shared = await vite.ssrLoadModule('/src/marketing/attribution.ts?shared');
const expired = await vite.ssrLoadModule('/src/marketing/attribution.ts?expired');
const legacy = await vite.ssrLoadModule('/src/marketing/attribution.ts?legacy');
const live = await vite.ssrLoadModule('/src/marketing/attribution.ts?live');

function installBrowser(search) {
  const storage = new Map();
  const calls = [];
  globalThis.window = {
    location: { search, pathname: '/lp/clinics' },
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, value); },
      removeItem: (key) => { storage.delete(key); },
    },
  };
  globalThis.document = { cookie: '' };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true, json: async () => ({ captured: true, token: `TOKEN${calls.length}` }) };
  };
  return { storage, calls };
}

await test('#463 two callers on one cookie-less landing share one capture request', async () => {
  const { calls } = installBrowser('?gclid=g-1');
  const { resolveFunnelRef } = shared;
  const [first, second] = await Promise.all([resolveFunnelRef(), resolveFunnelRef()]);
  assert.equal(calls.length, 1);
  assert.equal(first, 'TOKEN1');
  assert.equal(second, 'TOKEN1');
});

await test('#463 an expired session fallback token is discarded and the new click is captured', async () => {
  const { storage, calls } = installBrowser('?gclid=g-fresh');
  storage.set('wa_attr_ref', JSON.stringify({ token: 'OLDTOKEN', expiresAt: Date.now() - 1 }));
  const { resolveFunnelRef } = expired;
  assert.equal(await resolveFunnelRef(), 'TOKEN1');
  assert.equal(calls.length, 1);
  // A legacy unstamped value is treated as expired too.
  const legacyBrowser = installBrowser('?gclid=g-legacy');
  legacyBrowser.storage.set('wa_attr_ref', 'LEGACYTOKEN');
  const { resolveFunnelRef: resolveAgain } = legacy;
  assert.equal(await resolveAgain(), 'TOKEN1');
});

await test('#463 a live session fallback token is reused without a request', async () => {
  const { storage, calls } = installBrowser('?gclid=g-again');
  storage.set('wa_attr_ref', JSON.stringify({ token: 'LIVETOKEN', expiresAt: Date.now() + 60_000 }));
  const { resolveFunnelRef } = live;
  assert.equal(await resolveFunnelRef(), 'LIVETOKEN');
  assert.equal(calls.length, 0);
});
