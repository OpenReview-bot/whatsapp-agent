import { describe, expect, test } from 'bun:test';
import { createBuiltinConnectorClient } from '../src/mcp/builtin-commerce-connectors';
import { commerceErrorMessage, createCommerceHttp, nextPageInfo, retryAfterMs } from '../src/mcp/commerce/http';
import { buildShopifyRuntime } from '../src/mcp/commerce/shopify';

// #1048: retries, plain errors and paging over a stubbed fetch. No store is called.
const TOKEN = ['shpat', 'test', '0123456789'].join('_');

function scripted(responses: Array<() => Response>) {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    calls.push(input instanceof Request ? input.url : input.toString());
    const next = responses.shift();
    if (!next) throw new Error('no scripted response left');
    return next();
  }) as typeof fetch;
  return { fetcher, calls };
}

const json = (body: unknown, init: ResponseInit = {}) => () => new Response(JSON.stringify(body), { status: 200, ...init });
const status = (code: number, headers: Record<string, string> = {}) => () => new Response('{"error":"customer +20100 detail"}', { status: code, headers });

function http(responses: Array<() => Response>, timeoutMs = 15_000) {
  const script = scripted(responses);
  const waits: number[] = [];
  const runtime = buildShopifyRuntime({ storeDomain: 'demo.myshopify.com', accessToken: TOKEN });
  const client = createCommerceHttp({ runtime, guardedFetch: script.fetcher, timeoutMs, sleep: async (ms) => { waits.push(ms); }, random: () => 0 });
  return { client, script, waits };
}

describe('commerce connector HTTP (#1048)', () => {
  test('a 429 is retried after the Retry-After the store asked for', async () => {
    const h = http([status(429, { 'retry-after': '2' }), json({ products: [] })]);
    expect(await h.client.get('/products.json')).toEqual({ products: [] });
    expect(h.waits).toEqual([2_000]);
    expect(h.script.calls).toHaveLength(2);
  });

  test('a 503 backs off and gives up after two retries with a plain error', async () => {
    const h = http([status(503), status(503), status(503)]);
    const error = await h.client.get('/orders.json').catch((err: unknown) => err);
    expect(String(error)).toContain('Shopify is having trouble right now (HTTP 503)');
    expect(h.waits).toEqual([500, 1_000]);
    expect(h.script.calls).toHaveLength(3);
  });

  test('a 401 is not retried and tells the owner to reconnect, without echoing the body', async () => {
    const h = http([status(401)]);
    const error = String(await h.client.get('/shop.json').catch((err: unknown) => err));
    expect(error).toContain('refused the access token');
    expect(error).not.toContain('+20100');
    expect(h.script.calls).toHaveLength(1);
  });

  test('a Retry-After longer than the cap is not waited on', async () => {
    const h = http([status(429, { 'retry-after': '120' })]);
    expect(String(await h.client.get('/products.json').catch((err: unknown) => err))).toContain('HTTP 429');
    expect(h.waits).toEqual([]);
  });

  test('a retry that would run past the tool timeout is skipped', async () => {
    const h = http([status(429, { 'retry-after': '3' })], 2_000);
    expect(String(await h.client.get('/products.json').catch((err: unknown) => err))).toContain('HTTP 429');
    expect(h.waits).toEqual([]);
  });

  test("Shopify's next-page cursor comes back as nextPageInfo", async () => {
    const link = '<https://demo.myshopify.com/admin/api/2026-07/orders.json?limit=10&page_info=eyJsYXN0X2lkIjo0fQ>; rel="next"';
    const h = http([json({ orders: [{ id: 1 }] }, { headers: { link } })]);
    expect(await h.client.get('/orders.json')).toEqual({ orders: [{ id: 1 }], nextPageInfo: 'eyJsYXN0X2lkIjo0fQ' });
  });

  test('header helpers read seconds, dates and previous-only links', () => {
    expect(retryAfterMs('5')).toBe(5_000);
    expect(retryAfterMs(new Date(Date.now() + 3_000).toUTCString())).toBeGreaterThan(1_000);
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(nextPageInfo('<https://x.myshopify.com/a?page_info=abc>; rel="previous"')).toBeUndefined();
    expect(commerceErrorMessage('salla', 404)).toBe('Salla has no record with that id (HTTP 404).');
  });

  test('a tool call surfaces the plain error as the tool result', async () => {
    const script = scripted([status(403)]);
    const client = createBuiltinConnectorClient(
      { name: 'shop', presetId: 'shopify', transport: 'builtin', connectorConfig: { storeDomain: 'demo.myshopify.com', accessToken: TOKEN } },
      script.fetcher,
    );
    const result = await client.callTool({ name: 'list_orders', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Reconnect the store');
  });

  test('list tools page: Salla sends page, Shopify sends only the cursor and the limit', async () => {
    const salla = scripted([json({ data: [] })]);
    await createBuiltinConnectorClient({ name: 's', presetId: 'salla', transport: 'builtin', connectorConfig: { accessToken: TOKEN } }, salla.fetcher)
      .callTool({ name: 'list_orders', arguments: { status: 'completed', page: 3 } });
    expect(new URL(salla.calls[0] ?? '').searchParams.get('page')).toBe('3');
    const shop = scripted([json({ orders: [] })]);
    await createBuiltinConnectorClient({ name: 'p', presetId: 'shopify', transport: 'builtin', connectorConfig: { storeDomain: 'demo.myshopify.com', accessToken: TOKEN } }, shop.fetcher)
      .callTool({ name: 'list_orders', arguments: { status: 'open', pageInfo: 'eyJsYXN0X2lkIjo0fQ', limit: 5 } });
    const params = new URL(shop.calls[0] ?? '').searchParams;
    expect([...params.keys()].toSorted()).toEqual(['limit', 'page_info']);
  });

  test('review follow-ups: the cursor leads the answer, a bad cursor is refused, Amazon search pages', async () => {
    const link = '<https://demo.myshopify.com/admin/api/2026-07/orders.json?page_info=abc123>; rel="next"';
    const h = http([json({ orders: [], nextPageInfo: 'stale' }, { headers: { link } })]);
    const text = JSON.stringify(await h.client.get('/orders.json'));
    expect(text.startsWith('{"nextPageInfo":"abc123"')).toBe(true);
    expect(text).not.toContain('stale');
    const shop = scripted([]);
    const bad = await createBuiltinConnectorClient({ name: 'p', presetId: 'shopify', transport: 'builtin', connectorConfig: { storeDomain: 'demo.myshopify.com', accessToken: TOKEN } }, shop.fetcher)
      .callTool({ name: 'list_orders', arguments: { pageInfo: 'not a cursor' } });
    expect(bad.isError).toBe(true);
    expect(shop.calls).toHaveLength(0);
    const amz = scripted([json({ items: [] })]);
    await createBuiltinConnectorClient({ name: 'a', presetId: 'amazon', transport: 'builtin', connectorConfig: { accessToken: TOKEN } }, amz.fetcher)
      .callTool({ name: 'search_catalog_items', arguments: { keywords: 'oud', pageToken: 'tok-2' } });
    expect(new URL(amz.calls[0] ?? '').searchParams.get('pageToken')).toBe('tok-2');
  });

  test('Shopify calls a supported Admin API version, and the owner can set another (#1049)', async () => {
    const shop = scripted([json({ orders: [] }), json({ orders: [] })]);
    const cfg = { storeDomain: 'demo.myshopify.com', accessToken: TOKEN };
    await createBuiltinConnectorClient({ name: 'p', presetId: 'shopify', transport: 'builtin', connectorConfig: cfg }, shop.fetcher).callTool({ name: 'list_orders', arguments: {} });
    await createBuiltinConnectorClient({ name: 'p', presetId: 'shopify', transport: 'builtin', connectorConfig: { ...cfg, apiVersion: '2026-10' } }, shop.fetcher).callTool({ name: 'list_orders', arguments: {} });
    expect(shop.calls[0]).toContain('/admin/api/2026-07/orders.json');
    expect(shop.calls[1]).toContain('/admin/api/2026-10/orders.json');
    expect(() => buildShopifyRuntime({ ...cfg, apiVersion: 'latest' })).toThrow('apiVersion');
  });
});
