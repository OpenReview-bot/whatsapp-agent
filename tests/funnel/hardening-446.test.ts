import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { FableFunnelEngine, clampFunnelTimeoutMs, FUNNEL_MAX_RESPONSE_BYTES } from '../../src/funnel/engine';
import { FunnelRegistry } from '../../src/funnel/registry';
import type { FunnelMethodConfig, FunnelTarget } from '../../src/funnel/types';
import { createApiServer } from '../../src/server/api';
import { MemoryStore } from '../../src/domain/memory-store';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { GeminiClient } from '../../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { SSEBroadcaster } from '../../src/server/sse';
import { testDataDir } from '../helpers/test-data-dir';

const PUBLIC_IP = '93.184.216.34';
const publicLookup = async () => [PUBLIC_IP];

function methodWith(target: Partial<FunnelTarget> & { url: string }): FunnelMethodConfig {
  return {
    method: 'STOCK_CHECK',
    description: 'stock',
    mode: 'ALL_SETTLED',
    timeoutMs: 1000,
    targets: [{ id: 't1', name: 'Target 1', enabled: true, ...target }],
  };
}

describe('#446 registry: internal targets need an explicit flag', () => {
  test('private/loopback http targets are rejected without allowInternal', () => {
    const registry = new FunnelRegistry();
    for (const url of [
      'http://127.0.0.1:3000/api/stock',
      'http://10.0.0.5/stock',
      'http://wh1.internal/stock',
      'https://192.168.1.10/stock',
      'http://2130706433/stock', // integer spelling of 127.0.0.1
    ]) {
      expect(() => registry.registerMethod(methodWith({ url }))).toThrow();
    }
  });

  test('public http targets are rejected (https required) without allowInternal', () => {
    const registry = new FunnelRegistry();
    expect(() => registry.registerMethod(methodWith({ url: 'http://partner.example.com/stock' }))).toThrow();
    expect(() => registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock' }))).not.toThrow();
  });

  test('allowInternal permits private http but never metadata destinations', () => {
    const registry = new FunnelRegistry();
    expect(() => registry.registerMethod(methodWith({ url: 'http://127.0.0.1:3000/api/stock', allowInternal: true }))).not.toThrow();
    expect(() => registry.registerMethod(methodWith({ url: 'http://169.254.169.254/latest/meta-data', allowInternal: true }))).toThrow(/metadata/i);
    expect(() => registry.registerMethod(methodWith({ url: 'http://[fd00:ec2::254]/', allowInternal: true }))).toThrow();
  });

  test('rejects invalid header syntax without replacing a valid registration', () => {
    const registry = new FunnelRegistry();
    const valid = methodWith({ url: 'https://partner.example.com/stock' });
    registry.registerMethod(valid);
    const invalidTargets: Partial<FunnelTarget>[] = [{ headers: { 'X Bad': 'value' } }, { headers: { 'X-Test': 'bad\nvalue' } }, { authHeader: 'bad\nvalue' }];
    for (const target of invalidTargets) {
      expect(() => registry.registerMethod(methodWith({ url: 'https://partner.example.com/bad', ...target }))).toThrow();
      expect(registry.getMethod('STOCK_CHECK')?.targets[0]?.url).toBe('https://partner.example.com/stock');
    }
  });

  test('registration shape caps: target count, duplicate ids, header count', () => {
    const registry = new FunnelRegistry();
    const many = Array.from({ length: 65 }, (_, i) => ({
      id: `t${i}`, name: `T${i}`, url: 'https://partner.example.com/x', enabled: true,
    }));
    expect(() => registry.registerMethod({ ...methodWith({ url: 'https://partner.example.com/x' }), targets: many })).toThrow();
    const dup = [
      { id: 't1', name: 'A', url: 'https://partner.example.com/a', enabled: true },
      { id: 't1', name: 'B', url: 'https://partner.example.com/b', enabled: true },
    ];
    expect(() => registry.registerMethod({ ...methodWith({ url: 'https://partner.example.com/x' }), targets: dup })).toThrow();
    const headers = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`x-h${i}`, 'v']));
    expect(() => registry.registerMethod(methodWith({ url: 'https://partner.example.com/x', headers }))).toThrow();
  });
});

describe('#446 dispatch: SSRF guard at full width', () => {
  test('dispatch refuses an unflagged private target even if it reached the registry', async () => {
    let fetchCalls = 0;
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'http://127.0.0.1:3000/api/stock', allowInternal: true }));
    // Simulate a pre-flag registry entry: strip the flag after registration.
    const stored = registry.getMethod('STOCK_CHECK');
    if (stored?.targets[0]) delete stored.targets[0].allowInternal;
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => { fetchCalls += 1; return new Response('{}', { status: 200 }); },
      lookupImpl: async () => ['127.0.0.1'],
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(fetchCalls).toBe(0);
    expect(receipt.results[0]?.success).toBe(false);
    expect(receipt.results[0]?.statusCode).toBe(403);
  });

  test('public target resolving to a private address is blocked (DNS rebinding class)', async () => {
    let fetchCalls = 0;
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock' }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => { fetchCalls += 1; return new Response('{}', { status: 200 }); },
      lookupImpl: async () => ['10.0.0.5'],
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(fetchCalls).toBe(0);
    expect(receipt.results[0]?.success).toBe(false);
    expect(receipt.results[0]?.statusCode).toBe(403);
  });

  test('flagged internal target still dispatches', async () => {
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'http://127.0.0.1:3000/api/stock', allowInternal: true }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => new Response(JSON.stringify({ stock: 3 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      lookupImpl: async () => ['127.0.0.1'],
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(receipt.results[0]?.success).toBe(true);
    expect(receipt.results[0]?.data).toEqual({ stock: 3 });
  });

  test('cross-origin redirect to an internal address is blocked and never followed', async () => {
    const seen: string[] = [];
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock', authHeader: ['Bearer', 'target-secret'].join(' ') }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async (url) => {
        seen.push(url instanceof Request ? url.url : url.toString());
        return new Response(null, { status: 307, headers: { Location: 'http://127.0.0.1:3000/admin' } });
      },
      lookupImpl: publicLookup,
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(seen).toHaveLength(1);
    expect(receipt.results[0]?.success).toBe(false);
    expect(receipt.results[0]?.statusCode).toBe(403);
  });

  test('same-origin 307 redirect is followed after per-hop revalidation', async () => {
    const seen: string[] = [];
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock' }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async (url) => {
        seen.push(url instanceof Request ? url.url : url.toString());
        if (seen.length === 1) return new Response(null, { status: 307, headers: { Location: '/stock/final' } });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
      lookupImpl: publicLookup,
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(seen).toHaveLength(2);
    expect(receipt.results[0]?.success).toBe(true);
    expect(receipt.results[0]?.data).toEqual({ ok: true });
  });
});

describe('#446 dispatch: bounded response reads and caller-header hygiene', () => {
  test('preserves upstream error status without consuming oversized body', async () => {
    let cancelled = false;
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock' }));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(FUNNEL_MAX_RESPONSE_BYTES + 1)); },
      cancel() { cancelled = true; },
    });
    const engine = new FableFunnelEngine({ registry, lookupImpl: publicLookup,
      fetcher: async () => new Response(stream, { status: 429 }) });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(receipt.results[0]?.statusCode).toBe(429);
    expect(cancelled).toBe(true);
  });

  test('oversized response body is aborted mid-stream at the cap', async () => {
    let produced = 0;
    const chunk = new Uint8Array(256 * 1024).fill(97);
    const totalChunks = 16; // 4 MiB total
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= totalChunks) { controller.close(); return; }
        produced += 1;
        controller.enqueue(chunk);
      },
    });
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/big' }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      lookupImpl: publicLookup,
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(receipt.results[0]?.success).toBe(false);
    expect(receipt.results[0]?.error).toMatch(/cap|exceed/i);
    // The reader stopped near the cap instead of draining all 4 MiB.
    expect(produced * chunk.byteLength).toBeLessThanOrEqual(FUNNEL_MAX_RESPONSE_BYTES + 2 * chunk.byteLength);
    expect(produced).toBeLessThan(totalChunks);
  });

  test('caller-supplied Authorization/Cookie never reach the target; registered authHeader wins', async () => {
    let seen = new Headers();
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith({ url: 'https://partner.example.com/stock', authHeader: ['Bearer', 'registered'].join(' ') }));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async (_url, init) => { seen = new Headers(init?.headers); return new Response('{}', { status: 200 }); },
      lookupImpl: publicLookup,
    });
    await engine.dispatch({
      method: 'STOCK_CHECK',
      payload: {},
      headers: { Authorization: ['Bearer', 'caller'].join(' '), Cookie: 'session=caller', 'X-Trace': 'keep' },
    });
    expect(seen.get('authorization')).toBe(['Bearer', 'registered'].join(' '));
    expect(seen.get('cookie')).toBeNull();
    expect(seen.get('x-trace')).toBe('keep');
  });

  test('pinned transport maps a response deadline to HTTP 504', async () => {
    const server = createServer((request) => { request.resume(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener');
      const registry = new FunnelRegistry();
      registry.registerMethod(methodWith({ url: `http://127.0.0.1:${address.port}/`, allowInternal: true, timeoutMs: 100 }));
      const receipt = await new FableFunnelEngine({ registry }).dispatch({ method: 'STOCK_CHECK', payload: {} });
      expect(receipt.results[0]?.statusCode).toBe(504);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('timeout clamp bounds caller-supplied timeouts', () => {
    expect(clampFunnelTimeoutMs(999_999_999)).toBe(30_000);
    expect(clampFunnelTimeoutMs(0)).toBe(100);
    expect(clampFunnelTimeoutMs(-5)).toBe(100);
    expect(clampFunnelTimeoutMs(2500)).toBe(2500);
    expect(clampFunnelTimeoutMs(Number.NaN)).toBe(5000);
  });
});

describe('#446 key validation', () => {
  test('validateKey accepts only exact configured keys and fails closed when unconfigured', () => {
    const registry = new FunnelRegistry({ apiKeys: [['sk', 'funnel', 'alpha'].join('-')] });
    expect(registry.validateKey(['sk', 'funnel', 'alpha'].join('-'))).toBe(true);
    expect(registry.validateKey(['sk', 'funnel', 'alphaX'].join('-'))).toBe(false);
    expect(registry.validateKey(['sk', 'funnel', 'alph'].join('-'))).toBe(false);
    expect(registry.validateKey('')).toBe(false);
    expect(registry.validateKey(undefined)).toBe(false);
    const empty = new FunnelRegistry();
    // env may contribute a key in some environments; only assert fail-closed shape when size is 0
    if (!process.env.FUNNEL_API_KEY && !process.env.AGENT_CAPABILITY_TOKEN) {
      expect(empty.validateKey('anything')).toBe(false);
    }
  });
});

function setupApi(withDashboardToken = true, observeUrl?: (url: string) => void) {
  const memory = new MemoryStore({ dataDir: testDataDir('funnel-446') });
  const mockGemini = new GeminiClient({ apiKey: 'test-key' });
  mockGemini.generateContent = async () => ({ text: '{}' });
  const agent = new ModeratorAgent(mockGemini, memory);
  const mockClient = new WhatsAppSocketClient();
  mockClient.getState = () => ({ state: 'connected', updatedAt: Date.now() });
  mockClient.disconnect = async () => {};
  mockClient.start = async () => {};
  const registry = new FunnelRegistry({ apiKeys: [['sk', 'funnel', 'test'].join('-')] });
  registry.registerMethod({
    method: 'STOCK_CHECK',
    description: 'Check stock',
    mode: 'ALL_SETTLED',
    timeoutMs: 1000,
    targets: [{
      id: 'wh-main', name: 'Main WH', url: 'http://127.0.0.1:3000/api/mock/stock', enabled: true,
      allowInternal: true, authHeader: ['Bearer', 'target-secret'].join(' '), headers: { 'x-wh-key': 'hdr-secret' },
    }],
  });
  const engine = new FableFunnelEngine({
    registry,
    fetcher: async (input) => {
      observeUrl?.(input instanceof Request ? input.url : input.toString());
      return new Response(JSON.stringify({ available: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    lookupImpl: async () => ['127.0.0.1'],
  });
  const app = createApiServer({
    memoryStore: memory,
    whatsappClient: mockClient,
    moderatorAgent: agent,
    sse: new SSEBroadcaster(),
    funnelEngine: engine,
    ...(withDashboardToken ? { dashboardToken: 'owner-token-owner-token-1234' } : {}),
  });
  return { app, registry };
}

const KEY = ['sk', 'funnel', 'test'].join('-');

describe('#446 API surface', () => {
  test('GET /api/funnel/methods requires auth and leaks nothing unauthenticated', async () => {
    const { app } = setupApi();
    const res = await app.request('/api/funnel/methods');
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('x-wh-key');
  });

  test('GET /api/funnel/methods with the funnel key returns stripped targets', async () => {
    const { app } = setupApi();
    const res = await app.request('/api/funnel/methods', { headers: { 'X-API-Key': KEY } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('target-secret');
    expect(text).not.toContain('hdr-secret');
    const json: unknown = JSON.parse(text);
    if (typeof json !== 'object' || json === null || !('methods' in json) || !Array.isArray(json.methods)) {
      throw new TypeError('Expected a methods array');
    }
    const first: unknown = json.methods[0];
    if (typeof first !== 'object' || first === null || !('targets' in first) || !Array.isArray(first.targets)) {
      throw new TypeError('Expected a targets array');
    }
    const target: unknown = first.targets[0];
    if (typeof target !== 'object' || target === null || !('url' in target) || !('headerNames' in target)) {
      throw new TypeError('Expected url and headerNames on the target');
    }
    expect(target.url).toContain('127.0.0.1');
    expect(target.headerNames).toEqual(['x-wh-key']);
  });

  test('GET reads follow open-local mode (no dashboard token) like the rest of /api', async () => {
    const { app } = setupApi(false);
    expect((await app.request('/api/funnel/methods')).status).toBe(200);
    expect((await app.request('/api/funnel/stats')).status).toBe(200);
    // Mutations still require the key even in open-local mode.
    expect((await app.request('/api/funnel/methods/STOCK_CHECK', { method: 'DELETE' })).status).toBe(401);
  });

  test('GET /api/funnel/stats requires auth', async () => {
    const { app } = setupApi();
    expect((await app.request('/api/funnel/stats')).status).toBe(401);
    expect((await app.request('/api/funnel/stats', { headers: { 'X-API-Key': KEY } })).status).toBe(200);
  });

  test('POST /api/funnel/methods refuses unflagged internal targets, accepts flagged', async () => {
    const { app } = setupApi();
    const post = (body: unknown) => app.request('/api/funnel/methods', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY },
      body: JSON.stringify(body),
    });
    const unflagged = await post(methodWith({ url: 'http://10.0.0.9/x' }));
    expect(unflagged.status).toBe(400);
    const flagged = await post({ ...methodWith({ url: 'http://10.0.0.9/x', allowInternal: true }), method: 'FLAGGED' });
    expect(flagged.status).toBe(200);
  });

  test('DELETE /api/funnel/methods/:method unregisters with the key only', async () => {
    const { app } = setupApi();
    expect((await app.request('/api/funnel/methods/STOCK_CHECK', { method: 'DELETE' })).status).toBe(401);
    const res = await app.request('/api/funnel/methods/STOCK_CHECK', { method: 'DELETE', headers: { 'X-API-Key': KEY } });
    expect(res.status).toBe(200);
    const after = await app.request('/api/funnel/methods', { headers: { 'X-API-Key': KEY } });
    const json: unknown = JSON.parse(await after.text());
    if (typeof json !== 'object' || json === null || !('methods' in json) || !Array.isArray(json.methods)) {
      throw new TypeError('Expected a methods array');
    }
    const names = json.methods.map((m: unknown) =>
      typeof m === 'object' && m !== null && 'method' in m ? m.method : null);
    expect(names).not.toContain('STOCK_CHECK');
  });

  test('dispatch preserves own string-valued query keys and filters non-strings', async () => {
    const urls: string[] = [];
    const { app } = setupApi(true, (url) => urls.push(url));
    const queryParams = Object.fromEntries([['__proto__', 'value'], ['sku', 'A'], ['bad', 123]]);
    const response = await app.request('/api/funnel/dispatch', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY },
      body: JSON.stringify({ method: 'STOCK_CHECK', queryParams }),
    });
    expect(response.status).toBe(200);
    expect(urls).toHaveLength(1);
    const params = new URL(urls[0] ?? '').searchParams;
    expect(params.get('__proto__')).toBe('value');
    expect(params.get('sku')).toBe('A');
    expect(params.has('bad')).toBe(false);
  });

  test('stops reading oversized streaming registration and dispatch bodies', async () => {
    const { app } = setupApi();
    for (const path of ['/api/funnel/methods', '/api/funnel/dispatch']) {
      let produced = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (produced === 32) { controller.close(); return; }
          produced++;
          controller.enqueue(new Uint8Array(32 * 1024).fill(97));
        },
      });
      const response = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY }, body: stream });
      expect(response.status).toBe(413);
      expect(produced).toBeLessThan(32);
    }
  });

  test('POST /api/funnel/dispatch rejects oversized payloads with 413', async () => {
    const { app } = setupApi();
    const res = await app.request('/api/funnel/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY },
      body: JSON.stringify({ method: 'STOCK_CHECK', payload: { blob: 'x'.repeat(300 * 1024) } }),
    });
    expect(res.status).toBe(413);
  });
});
