import { describe, expect, test } from 'bun:test';
import { FableFunnelEngine } from '../../src/funnel/engine';
import { FunnelRegistry } from '../../src/funnel/registry';
import type { FunnelMethodConfig } from '../../src/funnel/types';

function methodWith(url: string, allowInternal = false): FunnelMethodConfig {
  return {
    method: 'STOCK_CHECK',
    description: 'stock',
    mode: 'ALL_SETTLED',
    timeoutMs: 1000,
    targets: [{ id: 't1', name: 'Target 1', url, allowInternal, enabled: true }],
  };
}

describe('funnel SSRF guard (#412 max pass)', () => {
  test('metadata literal targets are rejected at registration and blocked at dispatch', async () => {
    const registry = new FunnelRegistry();
    expect(() => registry.registerMethod(methodWith('http://169.254.169.254/latest/meta-data', true))).toThrow(/metadata/i);

    // Defense in depth: even if a target reaches dispatch (e.g. a
    // registry populated before this guard existed), the dispatch-time
    // check blocks it and the fetcher never runs.
    let fetchCalls = 0;
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
      lookupImpl: async () => ['169.254.169.254'],
    });
    registry.registerMethod(methodWith('http://metadata.internal/latest/meta-data', true));
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(fetchCalls).toBe(0);
    expect(receipt.results[0]?.success).toBe(false);
    expect(receipt.results[0]?.error).toContain('SSRF');
    expect(receipt.results[0]?.statusCode).toBe(403);
  });

  test('targets resolving to metadata addresses are blocked', async () => {
    let fetchCalls = 0;
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith('http://wh1.internal/stock', true));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
      lookupImpl: async () => ['169.254.169.254'],
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(fetchCalls).toBe(0);
    expect(receipt.results[0]?.success).toBe(false);
  });

  test('flagged internal loopback/private targets still work (funnel purpose), redirects handled manually', async () => {
    let capturedRedirect: string | undefined;
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith('http://127.0.0.1:3000/api/brand/stock', true));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async (_url, init) => {
        capturedRedirect = init?.redirect;
        return new Response(JSON.stringify({ stock: 3 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
      lookupImpl: async () => ['127.0.0.1'],
    });
    const receipt = await engine.dispatch({ method: 'STOCK_CHECK', payload: {} });
    expect(receipt.results[0]?.success).toBe(true);
    expect(capturedRedirect).toBe('manual');
  });

  test('registration rejects credentialed, non-http(s) and metadata targets', () => {
    const registry = new FunnelRegistry();
    for (const url of [
      'http://user:pass@wh1.internal/stock',
      'ftp://wh1.internal/stock',
      'file:///etc/passwd',
      'http://[fe80::1]/stock',
      'not-a-url',
    ]) {
      expect(() => registry.registerMethod(methodWith(url))).toThrow();
    }
    expect(() => registry.registerMethod(methodWith('http://wh1.internal/stock', true))).not.toThrow();
  });

  test('dispatch cannot spoof the Host header to another virtual host', async () => {
    let seenHeaders = new Headers();
    const registry = new FunnelRegistry();
    registry.registerMethod(methodWith('http://wh1.internal/stock', true));
    const engine = new FableFunnelEngine({
      registry,
      fetcher: async (_url, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response('{}', { status: 200 });
      },
      lookupImpl: async () => ['10.0.0.5'],
    });
    await engine.dispatch({
      method: 'STOCK_CHECK',
      payload: {},
      headers: { Host: '169.254.169.254', 'Content-Length': '999', 'X-Trace': 'keep-me' },
    });
    expect(seenHeaders.get('host')).toBeNull();
    expect(seenHeaders.get('content-length')).toBeNull();
    expect(seenHeaders.get('x-trace')).toBe('keep-me');
  });
});
