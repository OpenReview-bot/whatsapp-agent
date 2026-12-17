import { describe, expect, it } from 'bun:test';
import { FableFunnelEngine } from '../../src/funnel/engine';
import { FunnelRegistry } from '../../src/funnel/registry';
import type { FunnelMethodConfig } from '../../src/funnel/types';

const mockMultiWhFetcher: typeof fetch = async (input) => {
  const url = (input instanceof Request ? input.url : input.toString());
  if (url.includes('wh1')) {
    return new Response(JSON.stringify({ stock: 15 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('wh2')) {
    return new Response(JSON.stringify({ stock: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('Not Found', { status: 404 });
};

const mockHedgedFetcher: typeof fetch = async (input, init) => {
  const url = (input instanceof Request ? input.url : input.toString());
  if (url.includes('slow')) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (init?.signal?.aborted) throw new Error('Aborted');
    return new Response(JSON.stringify({ text: 'slow response' }), { status: 200 });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  return new Response(JSON.stringify({ text: 'fast winner' }), { status: 200 });
};

const mockQuorumFetcher: typeof fetch = async (input) => {
  const url = (input instanceof Request ? input.url : input.toString());
  if (url.includes('node1')) {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  return new Response('Error', { status: 500 });
};

describe('FableFunnelEngine (Scatter-Gather & Hedged Race)', () => {
  it('executes ALL_SETTLED scatter-gather across multiple targets in parallel', async () => {
    const registry = new FunnelRegistry();
    const config: FunnelMethodConfig = {
      method: 'MULTI_WH_CHECK',
      description: 'Check stock in 3 warehouses',
      mode: 'ALL_SETTLED',
      timeoutMs: 1000,
      targets: [
        { id: 'wh-1', name: 'Warehouse 1', url: 'http://wh1.internal/stock', allowInternal: true, enabled: true },
        { id: 'wh-2', name: 'Warehouse 2', url: 'http://wh2.internal/stock', allowInternal: true, enabled: true },
        { id: 'wh-3', name: 'Warehouse 3', url: 'http://wh3.internal/stock', allowInternal: true, enabled: true }
      ]
    };
    registry.registerMethod(config);

    const engine = new FableFunnelEngine({ registry, fetcher: mockMultiWhFetcher, lookupImpl: async () => ['127.0.0.1'] });

    const receipt = await engine.dispatch({
      method: 'MULTI_WH_CHECK',
      payload: { sku: 'SKU-42' }
    });

    expect(receipt.method).toBe('MULTI_WH_CHECK');
    expect(receipt.mode).toBe('ALL_SETTLED');
    expect(receipt.results.length).toBe(3);
    expect(receipt.successfulCount).toBe(2);
    expect(receipt.failedCount).toBe(1);
    expect(receipt.success).toBe(true);

    const r1 = receipt.results.find((r) => r.targetId === 'wh-1');
    expect(r1?.statusCode).toBe(200);
    expect(r1?.data).toEqual(expect.objectContaining({ stock: 15 }));
  });

  it('executes FIRST_SUCCESS hedged race and aborts slower targets', async () => {
    const registry = new FunnelRegistry();
    const config: FunnelMethodConfig = {
      method: 'LLM_HEDGED_PROMPT',
      description: 'Race Gemini primary vs backup',
      mode: 'FIRST_SUCCESS',
      timeoutMs: 2000,
      targets: [
        { id: 'model-slow', name: 'Slow LLM', url: 'http://slow.internal/v1', allowInternal: true, enabled: true },
        { id: 'model-fast', name: 'Fast LLM', url: 'http://fast.internal/v1', allowInternal: true, enabled: true }
      ]
    };
    registry.registerMethod(config);

    const engine = new FableFunnelEngine({ registry, fetcher: mockHedgedFetcher, lookupImpl: async () => ['127.0.0.1'] });

    const receipt = await engine.dispatch({
      method: 'LLM_HEDGED_PROMPT',
      payload: { prompt: 'Translate this' }
    });

    expect(receipt.success).toBe(true);
    expect(receipt.winningTargetId).toBe('model-fast');
    const winner = receipt.results.find((result) => result.targetId === 'model-fast');
    expect(winner?.data).toEqual(expect.objectContaining({ text: 'fast winner' }));
  });

  it('trips circuit breaker and fast-fails target after repeated errors', async () => {
    const registry = new FunnelRegistry();
    registry.registerMethod({
      method: 'UNSTABLE_API',
      description: 'Api that fails repeatedly',
      mode: 'ALL_SETTLED',
      timeoutMs: 500,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 5000,
      targets: [
        { id: 'unstable-1', name: 'Broken Target', url: 'http://broken.internal', allowInternal: true, enabled: true }
      ]
    });

    let callCount = 0;
    const mockFetcher: typeof fetch = async () => {
      callCount++;
      throw new Error('Connection refused');
    };

    const engine = new FableFunnelEngine({ registry, fetcher: mockFetcher, lookupImpl: async () => ['127.0.0.1'] });

    // Call 1 -> Fail
    await engine.dispatch({ method: 'UNSTABLE_API' });
    // Call 2 -> Fail -> Trips breaker
    await engine.dispatch({ method: 'UNSTABLE_API' });

    expect(callCount).toBe(2);

    // Call 3 -> Should fast-fail via Circuit Breaker without calling fetcher!
    const receipt3 = await engine.dispatch({ method: 'UNSTABLE_API' });
    expect(receipt3.results[0]?.statusCode).toBe(503);
    expect(receipt3.results[0]?.error).toContain('Circuit breaker OPEN');
    expect(callCount).toBe(2); // Verify fetcher was NOT called again
  });

  it('enforces QUORUM execution mode', async () => {
    const registry = new FunnelRegistry();
    registry.registerMethod({
      method: 'CONSENSUS_VOTE',
      description: 'Requires 2 of 3 votes',
      mode: 'QUORUM',
      quorumCount: 2,
      timeoutMs: 500,
      targets: [
        { id: 'node-1', name: 'Node 1', url: 'http://node1.internal', allowInternal: true, enabled: true },
        { id: 'node-2', name: 'Node 2', url: 'http://node2.internal', allowInternal: true, enabled: true },
        { id: 'node-3', name: 'Node 3', url: 'http://node3.internal', allowInternal: true, enabled: true }
      ]
    });

    const engine = new FableFunnelEngine({ registry, fetcher: mockQuorumFetcher, lookupImpl: async () => ['127.0.0.1'] });

    const receipt = await engine.dispatch({ method: 'CONSENSUS_VOTE' });
    expect(receipt.successfulCount).toBe(1);
    expect(receipt.failedCount).toBe(2);
    expect(receipt.success).toBe(false); // Quorum failed
  });
});

it('preserves the upstream HTTP status and shares the receipt trace ID with each target', async () => {
  const registry = new FunnelRegistry({ initialMethods: [{
    method: 'TRACE_CHECK', description: 'Trace check', mode: 'ALL_SETTLED', timeoutMs: 1000,
    targets: [
      { id: 'ok', name: 'OK', url: 'https://ok.example.test', enabled: true },
      { id: 'missing', name: 'Missing', url: 'https://missing.example.test', enabled: true }
    ]
  }] });
  const traces: Array<string | null> = [];
  const fetcher: typeof fetch = async (input, init) => {
    traces.push(new Headers(init?.headers).get('X-Funnel-Trace-Id'));
    return new Response('response', { status: (input instanceof Request ? input.url : input.toString()).includes('missing') ? 404 : 200 });
  };
  const receipt = await new FableFunnelEngine({ registry, fetcher, lookupImpl: async () => ['93.184.216.34'] }).dispatch({ method: 'TRACE_CHECK' });
  expect(receipt.results.find(r => r.targetId === 'missing')?.statusCode).toBe(404);
  expect(traces).toEqual([receipt.traceId, receipt.traceId]);
});

const cancellationFetcher: typeof fetch = async (input, init) => {
  if ((input instanceof Request ? input.url : input.toString()).includes('slow')) {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  }
  return Response.json({ winner: true });
};

it('does not trip a healthy slower target when another hedged target wins', async () => {
  const registry = new FunnelRegistry({ initialMethods: [{
    method: 'HEDGE', description: 'Race', mode: 'FIRST_SUCCESS', timeoutMs: 1000,
    circuitBreakerThreshold: 1,
    targets: [
      { id: 'slow', name: 'Slow', url: 'https://slow.example.test', enabled: true },
      { id: 'fast', name: 'Fast', url: 'https://fast.example.test', enabled: true }
    ]
  }] });
  const engine = new FableFunnelEngine({ registry, fetcher: cancellationFetcher, lookupImpl: async () => ['93.184.216.34'] });
  const receipt = await engine.dispatch({ method: 'HEDGE' });
  expect(receipt.winningTargetId).toBe('fast');
  expect(receipt.results.find(r => r.targetId === 'slow')).toMatchObject({ cancelled: true, success: false, error: 'Cancelled after another target succeeded' });
  expect(engine.getCircuitBreakerStats().find(cb => cb.targetId === 'slow')).toMatchObject({ state: 'CLOSED', totalFailures: 0 });
});

it('still counts a real hedged dispatch timeout as a target failure', async () => {
  const registry = new FunnelRegistry({ initialMethods: [{
    method: 'TIMEOUT', description: 'Deadline', mode: 'FIRST_SUCCESS', timeoutMs: 20,
    circuitBreakerThreshold: 1,
    targets: [{ id: 'slow', name: 'Slow', url: 'https://slow.example.test', enabled: true }]
  }] });
  const engine = new FableFunnelEngine({ registry, fetcher: cancellationFetcher, lookupImpl: async () => ['93.184.216.34'] });
  const receipt = await engine.dispatch({ method: 'TIMEOUT' });
  expect(receipt.success).toBe(false);
  expect(receipt.results[0]?.statusCode).toBe(504);
  expect(receipt.results[0]?.cancelled).toBeUndefined();
  expect(engine.getCircuitBreakerStats()[0]).toMatchObject({ state: 'OPEN', totalFailures: 1 });
});
