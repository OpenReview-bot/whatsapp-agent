import { describe, expect, test } from 'bun:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CircuitBreaker } from '../src/funnel/circuit-breaker';
import {
  createMcpGuardedFetch,
  McpClientManager,
  type McpClientLike,
  type McpServerConfig
} from '../src/mcp/client-manager';
import type { GuardedSender, GuardedSenderResponse } from '../src/security/ssrf-guard';

// #222 decision-free hardening slice: MCP HTTP/SSE metadata deny + DNS
// deliverability + pinned fetch, tool-output cap, callTool approval
// defense-in-depth, and breaker half-open single-probe.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the rejection reason; throws if the promise resolves. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error('expected promise to reject');
}

function stubTransport(): Transport {
  return {
    start: async () => {},
    send: async () => {},
    close: async () => {}
  };
}

function fakeClient(tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>, onCall?: (name: string) => Promise<{ content?: unknown; isError?: boolean }>): McpClientLike & { connectCalls: number; callCalls: string[] } {
  const client = {
    connectCalls: 0,
    callCalls: [] as string[],
    async connect() { client.connectCalls += 1; },
    async listTools() { return { tools: tools.map((t) => ({ name: t.name, inputSchema: { type: 'object', properties: {} }, annotations: t.annotations })) }; },
    async callTool(params: { name: string }) {
      client.callCalls.push(params.name);
      return onCall ? onCall(params.name) : { content: [{ type: 'text', text: 'ok' }] };
    },
    async close() {}
  };
  return client;
}

function senderResponse(overrides: Partial<GuardedSenderResponse> = {}): GuardedSenderResponse {
  return {
    status: 200,
    headers: { get: () => null },
    body: null,
    headerEntries: [],
    ...overrides
  };
}

async function managerWithTools() {
  const client = fakeClient([
    { name: 'save_note' },
    { name: 'search_docs', annotations: { readOnlyHint: true } }
  ]);
  const manager = new McpClientManager({
    config: { servers: [{ name: 'srv', transport: 'stdio', command: 'unused' }] },
    clientFactory: () => client,
    transportFactory: () => stubTransport(),
    log: () => {}
  });
  await manager.initialize();
  return { manager, client };
}

async function managerReturning(content: unknown, options: { toolOutputMaxBytes?: number } = {}, extra: Record<string, unknown> = {}) {
  const client = fakeClient([{ name: 'big_read', annotations: { readOnlyHint: true } }], async () => ({ content, ...extra }));
  const manager = new McpClientManager({
    config: { servers: [{ name: 'srv', transport: 'stdio', command: 'unused' }] },
    clientFactory: () => client,
    transportFactory: () => stubTransport(),
    log: () => {},
    ...options
  });
  await manager.initialize();
  return manager;
}

async function initWith(server: McpServerConfig, extra: { dnsLookupImpl?: (host: string) => Promise<string[]>; senderImpl?: GuardedSender } = {}) {
  const client = fakeClient([{ name: 'ping', annotations: { readOnlyHint: true } }]);
  const manager = new McpClientManager({
    config: { servers: [server] },
    clientFactory: () => client,
    log: () => {},
    ...extra
  });
  await manager.initialize();
  return { manager, client };
}

async function* sseChunks(): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode('event: message\n');
  yield new TextEncoder().encode('data: {}\n\n');
}

describe('#222 breaker half-open admits a single probe', () => {
  test('concurrent callers in HALF_OPEN do not stampede the recovering target', async () => {
    const breaker = new CircuitBreaker({ targetId: 'probe', failureThreshold: 2, cooldownMs: 30 });
    expect((await rejection(breaker.execute(async () => { throw new Error('down'); }))).message).toBe('down');
    expect((await rejection(breaker.execute(async () => { throw new Error('down'); }))).message).toBe('down');
    expect(breaker.getState()).toBe('OPEN');

    await sleep(40);
    expect(breaker.getState()).toBe('HALF_OPEN');

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let probeRuns = 0;
    const probe = breaker.execute(async () => { probeRuns += 1; await gate; return 'recovered'; });
    const stampede = breaker.execute(async () => { probeRuns += 1; return 'stampede'; });

    expect((await rejection(stampede)).message).toMatch(/probe|HALF_OPEN/i);
    expect(breaker.canExecute()).toBe(false);
    release?.();
    expect(await probe).toBe('recovered');
    expect(probeRuns).toBe(1);
    expect(breaker.getState()).toBe('CLOSED');
    expect(await breaker.execute(async () => 'after')).toBe('after');
  });

  test('a failed probe re-opens the breaker and the next window probes once', async () => {
    const breaker = new CircuitBreaker({ targetId: 'probe-fail', failureThreshold: 1, cooldownMs: 30 });
    expect((await rejection(breaker.execute(async () => { throw new Error('down'); }))).message).toBe('down');
    await sleep(40);

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const probe = breaker.execute(async () => { await gate; throw new Error('still down'); });
    const concurrent = breaker.execute(async () => 'nope');
    expect((await rejection(concurrent)).message).toMatch(/probe|HALF_OPEN/i);
    release?.();
    expect((await rejection(probe)).message).toBe('still down');
    expect(breaker.getState()).toBe('OPEN');
    expect((await rejection(breaker.execute(async () => 'nope'))).message).toMatch(/OPEN/);
  });
});

describe('#222 callTool enforces requiresHumanApproval (defense in depth)', () => {
  test('a mutating tool refuses without an approval assertion and never reaches the server', async () => {
    const { manager, client } = await managerWithTools();
    const refused = await manager.callTool('srv__save_note', {});
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('requires human approval');
    expect(client.callCalls).toEqual([]);
    // The refusal is a policy hold, not a server failure: the breaker stays closed.
    expect(manager.getHealthReport()[0]?.circuitState).toBe('CLOSED');

    const approved = await manager.callTool('srv__save_note', {}, { approvalSatisfied: true });
    expect(approved.ok).toBe(true);
    expect(client.callCalls).toEqual(['save_note']);
    await manager.shutdown();
  });

  test('a read-only tool executes without an approval assertion', async () => {
    const { manager, client } = await managerWithTools();
    const res = await manager.callTool('srv__search_docs', {});
    expect(res.ok).toBe(true);
    expect(client.callCalls).toEqual(['search_docs']);
    await manager.shutdown();
  });
});

describe('#222 MCP tool output cap', () => {
  test('oversized text output is truncated to the cap with an honest marker', async () => {
    const manager = await managerReturning([{ type: 'text', text: 'x'.repeat(200_000) }]);
    const res = await manager.callTool('srv__big_read', {});
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.outputCapBytes).toBe(65_536);
    expect(res.outputBytes).toBeGreaterThan(200_000);
    expect(Buffer.byteLength(JSON.stringify(res.content))).toBeLessThanOrEqual(65_536);
    expect(JSON.stringify(res.content)).toContain('truncated');
    // rawResult must not smuggle the uncapped payload past the cap, nor repeat the content.
    const raw: unknown = res.rawResult;
    expect(raw !== null && typeof raw === 'object' && 'content' in raw).toBe(false);
    expect(Buffer.byteLength(JSON.stringify({ content: res.content, rawResult: res.rawResult }))).toBeLessThanOrEqual(65_536 + 64);
    await manager.shutdown();
  });

  test('an oversized non-text block is omitted whole, never partially emitted', async () => {
    const data = 'QUJD'.repeat(60_000);
    const manager = await managerReturning([
      { type: 'text', text: 'small intro' },
      { type: 'image', data, mimeType: 'image/png' }
    ]);
    const res = await manager.callTool('srv__big_read', {});
    expect(res.truncated).toBe(true);
    const serialized = JSON.stringify(res.content);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(65_536);
    expect(serialized).not.toContain(data.slice(0, 64));
    expect(serialized).toContain('small intro');
    expect(serialized).toContain('truncated');
    await manager.shutdown();
  });

  test('a 40 KB result is returned once, not twice, so the response stays under the default cap', async () => {
    const manager = await managerReturning([{ type: 'text', text: 'w'.repeat(40_000) }]);
    const res = await manager.callTool('srv__big_read', {});
    expect(res.truncated).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify({ content: res.content, rawResult: res.rawResult }))).toBeLessThanOrEqual(65_536);
    await manager.shutdown();
  });

  test('output under the cap passes through untouched', async () => {
    const content = [{ type: 'text', text: 'short answer' }];
    const manager = await managerReturning(content);
    const res = await manager.callTool('srv__big_read', {});
    expect(res.ok).toBe(true);
    expect(res.truncated).toBeUndefined();
    expect(res.content).toEqual(content);
    await manager.shutdown();
  });

  test('a configured smaller cap is honored', async () => {
    const manager = await managerReturning([{ type: 'text', text: 'y'.repeat(10_000) }], { toolOutputMaxBytes: 1024 });
    const res = await manager.callTool('srv__big_read', {});
    expect(res.truncated).toBe(true);
    expect(res.outputCapBytes).toBe(1024);
    expect(Buffer.byteLength(JSON.stringify(res.content))).toBeLessThanOrEqual(1024);
    await manager.shutdown();
  });
});

describe('#222 MCP HTTP/SSE endpoints pass the SSRF guard (metadata-only)', () => {
  test.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fe80::1]/mcp',
    'http://0.0.0.0/mcp'
  ])('metadata/link-local literal %s is refused before connect', async (url) => {
    const { manager, client } = await initWith({ name: 'meta', transport: 'sse', url });
    expect(manager.getHealthReport()[0]?.status).toBe('error');
    expect(client.connectCalls).toBe(0);
    await manager.shutdown();
  });

  test('a hostname resolving to a metadata address is refused before connect', async () => {
    let senderCalls = 0;
    const { manager, client } = await initWith(
      { name: 'meta-dns', transport: 'streamable-http', url: 'https://metadata.example.test/mcp' },
      {
        dnsLookupImpl: async () => ['169.254.169.254'],
        senderImpl: async () => { senderCalls += 1; return senderResponse(); }
      }
    );
    expect(manager.getHealthReport()[0]?.status).toBe('error');
    expect(client.connectCalls).toBe(0);
    expect(senderCalls).toBe(0);
    await manager.shutdown();
  });

  test('an unresolvable MCP hostname fails closed before connect', async () => {
    const { manager, client } = await initWith(
      { name: 'no-dns', transport: 'sse', url: 'https://gone.example.test/sse' },
      { dnsLookupImpl: async () => { throw new Error('ENOTFOUND'); } }
    );
    expect(manager.getHealthReport()[0]?.status).toBe('error');
    expect(client.connectCalls).toBe(0);
    await manager.shutdown();
  });

  test('a public MCP endpoint passes deliverability and connects', async () => {
    const { manager, client } = await initWith(
      { name: 'pub', transport: 'streamable-http', url: 'https://mcp.example.test/mcp' },
      { dnsLookupImpl: async () => ['93.184.216.34'] }
    );
    expect(manager.getHealthReport()[0]?.status).toBe('connected');
    expect(client.connectCalls).toBe(1);
    await manager.shutdown();
  });

  test('an operator loopback MCP endpoint stays allowed (metadata-only mode)', async () => {
    const { manager, client } = await initWith({ name: 'local', transport: 'sse', url: 'http://127.0.0.1:9/sse' });
    expect(manager.getHealthReport()[0]?.status).toBe('connected');
    expect(client.connectCalls).toBe(1);
    await manager.shutdown();
  });
});

describe('#222 guarded MCP fetch', () => {
  test('a metadata destination is refused and the sender is never invoked', async () => {
    let senderCalls = 0;
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async () => ['169.254.169.254'],
      senderImpl: async () => { senderCalls += 1; return senderResponse(); }
    });
    expect((await rejection(guardedFetch('https://metadata.example.test/mcp', { method: 'POST', body: '{}' }))).message).toMatch(/SSRF|metadata/i);
    expect(senderCalls).toBe(0);
  });

  test('every request is re-validated, so a server-supplied metadata endpoint is refused', async () => {
    const seen: string[] = [];
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async (host) => (host === 'metadata.example.test' ? ['169.254.169.254'] : ['93.184.216.34']),
      senderImpl: async (req) => { seen.push(req.url); return senderResponse(); }
    });
    const ok = await guardedFetch('https://mcp.example.test/sse');
    expect(ok.status).toBe(200);
    expect((await rejection(guardedFetch('https://metadata.example.test/messages', { method: 'POST', body: '{}' }))).message).toMatch(/SSRF|metadata/i);
    expect(seen).toEqual(['https://mcp.example.test/sse']);
  });

  test('redirects are refused instead of followed', async () => {
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async () => ['93.184.216.34'],
      senderImpl: async () => senderResponse({
        status: 302,
        headers: { get: (name) => (name.toLowerCase() === 'location' ? 'https://elsewhere.example.test/' : null) },
        headerEntries: [['location', 'https://elsewhere.example.test/']]
      })
    });
    expect((await rejection(guardedFetch('https://mcp.example.test/mcp', { method: 'POST', body: '{}' }))).message).toMatch(/redirect/i);
  });

  test('the sender connects only to guard-validated addresses and the body streams through', async () => {
    let pinnedAddresses: string[] = [];
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async () => ['93.184.216.34', '93.184.216.35'],
      senderImpl: async (req) => {
        pinnedAddresses = req.addresses;
        return senderResponse({ body: sseChunks(), headerEntries: [['content-type', 'text/event-stream']] });
      }
    });
    const res = await guardedFetch('https://mcp.example.test/sse');
    expect(pinnedAddresses).toEqual(['93.184.216.34', '93.184.216.35']);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(await res.text()).toBe('event: message\ndata: {}\n\n');
  });

  for (const [coding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync]] as const) {
    test(`a ${coding}-encoded JSON body is decoded before the SDK parses it`, async () => {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } });
      const guardedFetch = createMcpGuardedFetch({
        dnsLookupImpl: async () => ['93.184.216.34'],
        senderImpl: async () => senderResponse({
          headers: { get: (name) => (name.toLowerCase() === 'content-encoding' ? coding : null) },
          body: (async function* () { yield new Uint8Array(compress(Buffer.from(payload))); })(),
          headerEntries: [['content-type', 'application/json'], ['content-encoding', coding], ['content-length', '999']],
        })
      });
      const res = await guardedFetch('https://mcp.example.test/mcp', { method: 'POST', body: '{}' });
      expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-length')).toBeNull();
    });
  }

  test('a gzip-encoded SSE stream decodes chunk by chunk', async () => {
    const compressed = gzipSync(Buffer.from('event: message\ndata: {}\n\n'));
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async () => ['93.184.216.34'],
      senderImpl: async () => senderResponse({
        headers: { get: (name) => (name.toLowerCase() === 'content-encoding' ? 'gzip' : null) },
        body: (async function* () {
          yield new Uint8Array(compressed.subarray(0, 7));
          yield new Uint8Array(compressed.subarray(7));
        })(),
        headerEntries: [['content-type', 'text/event-stream'], ['content-encoding', 'gzip']],
      })
    });
    const res = await guardedFetch('https://mcp.example.test/sse');
    expect(await res.text()).toBe('event: message\ndata: {}\n\n');
  });

  test('an unsupported Content-Encoding fails closed instead of reaching the parser', async () => {
    const guardedFetch = createMcpGuardedFetch({
      dnsLookupImpl: async () => ['93.184.216.34'],
      senderImpl: async () => senderResponse({
        headers: { get: (name) => (name.toLowerCase() === 'content-encoding' ? 'zstd' : null) },
        body: (async function* () { yield new Uint8Array([1, 2, 3]); })(),
      })
    });
    expect((await rejection(guardedFetch('https://mcp.example.test/mcp', { method: 'POST', body: '{}' }))).message).toMatch(/Content-Encoding/);
  });
});

describe('#222 MCP output cap covers the whole result', () => {
  test('oversized _meta is omitted so the returned result stays within the cap', async () => {
    const manager = await managerReturning([{ type: 'text', text: 'small' }], { toolOutputMaxBytes: 4_096 }, {
      _meta: { padding: 'x'.repeat(200_000) },
    });
    const result = await manager.callTool('srv__big_read', {});
    expect(result.truncated).toBe(true);
    const returned = JSON.stringify({ content: result.content, rawResult: result.rawResult });
    expect(returned.length).toBeLessThanOrEqual(4_096 + 64);
    expect(JSON.stringify(result.content)).toContain('small');
    expect(returned).not.toContain('x'.repeat(1_000));
  });

  test('a cap below the marker floor is raised to the floor so the bound still holds', async () => {
    const manager = await managerReturning([{ type: 'text', text: 'z'.repeat(50_000) }], { toolOutputMaxBytes: 64 });
    const result = await manager.callTool('srv__big_read', {});
    expect(result.truncated).toBe(true);
    expect(result.outputCapBytes).toBe(1_024);
    expect(JSON.stringify(result.content).length).toBeLessThanOrEqual(1_024);
  });
});

describe('#222 breaker probe lease belongs to the call that claimed it', () => {
  test('a CLOSED-path call settling during a HALF_OPEN probe does not free the probe slot', async () => {
    const breaker = new CircuitBreaker({ targetId: 'lease', failureThreshold: 1, cooldownMs: 30 });
    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    // Admitted while CLOSED; it settles later with a hedge cancellation (no failure recorded).
    const { HedgedRequestCancelled } = await import('../src/funnel/circuit-breaker');
    const slow = breaker.execute(async () => { await slowGate; throw new HedgedRequestCancelled(); }).catch(() => undefined);
    expect((await rejection(breaker.execute(async () => { throw new Error('down'); }))).message).toBe('down');
    await sleep(40);
    expect(breaker.getState()).toBe('HALF_OPEN');
    let releaseProbe: (() => void) | undefined;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const probe = breaker.execute(async () => { await probeGate; return 'recovered'; });
    releaseSlow?.();
    await slow;
    // The probe is still pending, so a second caller must still be refused.
    expect((await rejection(breaker.execute(async () => 'second'))).message).toMatch(/probe|HALF_OPEN/i);
    releaseProbe?.();
    expect(await probe).toBe('recovered');
  });
});
