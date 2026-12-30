import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import {
  fetchStoreOrder, openStoreToken, resolveStoreCredentialKey, sealStoreToken, StoreCredentialError, validateStoreCredentialInput,
} from '../src/sales/store-credentials';
import { createStoreOrderFetcher, intakeStoreWebhook, processPendingStoreEvents, STORE_EVENT_RETRY_DELAYS_MS } from '../src/sales/store-webhooks';

// #464 decision A: per-brand Nuvemshop/Tiendanube API credentials, sealed
// write-only beside the webhook secret, used to fetch id-only deliveries.

const SECRET = ['store', 'webhook', 'secret', '0123456789abcdef'].join('-');
const KEY = Buffer.alloc(32, 7);
const TOKEN = ['tok', 'nuvem', 'shop', 'abcdef0123456789'].join('-');

function signed(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

function stores() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  orders.createStoreConnection('default', 'nuvemshop', SECRET);
  return { orders, pipeline: new SalesPipelineStore({ dbPath: ':memory:' }) };
}

function fakeStoreApi(status = 200, body: unknown = {
  id: 987654, payment_status: 'paid', total: '1500.00', currency: 'BRL',
  customer: { name: 'Ana', phone: '+55 11 99999-0000' }, products: [{ name: 'Tenis', quantity: 1, price: '1500.00' }],
}) {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetcher };
}

describe('#464 sealing', () => {
  test('a sealed token opens only with the same key and never stores plaintext', () => {
    const sealed = sealStoreToken(KEY, TOKEN);
    expect(sealed).not.toContain(TOKEN);
    expect(openStoreToken(KEY, sealed)).toBe(TOKEN);
    expect(() => openStoreToken(Buffer.alloc(32, 9), sealed)).toThrow(StoreCredentialError);
  });

  test('the key reads as 64 hex chars or base64 of 32 bytes, nothing else', () => {
    expect(resolveStoreCredentialKey({ WA_STORE_CREDENTIAL_KEY: KEY.toString('hex') })?.equals(KEY)).toBe(true);
    expect(resolveStoreCredentialKey({ WA_STORE_CREDENTIAL_KEY: KEY.toString('base64') })?.equals(KEY)).toBe(true);
    expect(resolveStoreCredentialKey({ WA_STORE_CREDENTIAL_KEY: 'short' })).toBeUndefined();
    expect(resolveStoreCredentialKey({})).toBeUndefined();
  });

  test('input validation never echoes the token', () => {
    expect(validateStoreCredentialInput({ storeId: 123, accessToken: TOKEN })).toEqual({ storeId: '123', accessToken: TOKEN });
    for (const bad of [{ storeId: 'abc', accessToken: TOKEN }, { storeId: '1', accessToken: 'short' }, null]) {
      let message = '';
      try { validateStoreCredentialInput(bad); } catch (error) { message = error instanceof Error ? error.message : ''; }
      expect(message).not.toBe('');
      expect(message).not.toContain(TOKEN);
    }
  });
});

describe('#464 store API fetch', () => {
  test('calls only the provider host with the Authentication header', async () => {
    const api = fakeStoreApi();
    await fetchStoreOrder({ provider: 'nuvemshop', storeId: '42', accessToken: TOKEN, orderId: '987654', fetcher: api.fetcher });
    expect(api.calls[0]?.url).toBe('https://api.nuvemshop.com.br/v1/42/orders/987654');
    expect(api.calls[0]?.headers.get('authentication')).toBe(`bearer ${TOKEN}`);
    expect(api.calls[0]?.headers.get('authorization')).toBeNull();
  });

  test('statuses map to typed errors', async () => {
    const codes: string[] = [];
    for (const status of [401, 404, 503]) {
      try {
        await fetchStoreOrder({ provider: 'tiendanube', storeId: '42', accessToken: TOKEN, orderId: '1', fetcher: fakeStoreApi(status).fetcher });
      } catch (error) {
        codes.push(error instanceof StoreCredentialError ? error.code : 'other');
      }
    }
    expect(codes).toEqual(['store_api_auth_failed', 'store_order_not_found', 'store_api_unavailable']);
  });
});

describe('#464 id-only deliveries', () => {
  test('without credentials they stay ignored with the credentials reason', () => {
    const { orders } = stores();
    const body = JSON.stringify({ event: 'order/paid', id: 987654 });
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: signed(body) });
    expect(orders.listStoreEvents('default')[0]?.status).toBe('ignored');
  });

  test('with credentials the drain fetches the order and records it', async () => {
    const { orders, pipeline } = stores();
    orders.setStoreApiCredentials('default', 'nuvemshop', '42', sealStoreToken(KEY, TOKEN));
    const body = JSON.stringify({ event: 'order/paid', id: 987654 });
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: signed(body) });
    expect(orders.listStoreEvents('default')[0]?.status).toBe('pending');
    const api = fakeStoreApi();
    const result = await processPendingStoreEvents({ orders, pipeline, fetchOrder: createStoreOrderFetcher({ orders, key: KEY, fetcher: api.fetcher }) });
    expect(result).toEqual({ processed: 1, ignored: 0, failed: 0, deferred: 0 });
    expect(orders.getOrderByExternalId('default', 'nuvemshop', '987654')?.status).toBe('paid');
    expect(api.calls).toHaveLength(1);
  });

  test('refused credentials fail the event with a typed, token-free reason the owner can retry', async () => {
    const { orders, pipeline } = stores();
    orders.setStoreApiCredentials('default', 'nuvemshop', '42', sealStoreToken(KEY, TOKEN));
    const body = JSON.stringify({ event: 'order/paid', id: 5 });
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: signed(body) });
    await processPendingStoreEvents({ orders, pipeline, fetchOrder: createStoreOrderFetcher({ orders, key: KEY, fetcher: fakeStoreApi(401).fetcher }) });
    const event = orders.listStoreEvents('default')[0];
    expect(event?.status).toBe('failed');
    expect(event?.error).toContain('store_api_auth_failed');
    expect(event?.error).not.toContain(TOKEN);
  });

  test('a store outage or rate limit waits and is tried again, then fails after the last wait (#1050)', async () => {
    const { orders, pipeline } = stores();
    orders.setStoreApiCredentials('default', 'nuvemshop', '42', sealStoreToken(KEY, TOKEN));
    const body = JSON.stringify({ event: 'order/paid', id: 6 });
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: signed(body) });
    let clock = 1_000_000;
    const drain = (status: number) => processPendingStoreEvents({
      orders, pipeline, now: () => clock, fetchOrder: createStoreOrderFetcher({ orders, key: KEY, fetcher: fakeStoreApi(status).fetcher }),
    });
    expect(await drain(429)).toMatchObject({ deferred: 1, failed: 0 });
    expect(orders.listStoreEvents('default')[0]?.status).toBe('pending');
    expect(await drain(503)).toMatchObject({ deferred: 0, failed: 0 });
    for (const wait of STORE_EVENT_RETRY_DELAYS_MS.slice(0, 2)) {
      clock += wait;
      expect(await drain(503)).toMatchObject({ deferred: 1 });
    }
    clock += STORE_EVENT_RETRY_DELAYS_MS[2];
    expect(await drain(503)).toMatchObject({ failed: 1 });
    const event = orders.listStoreEvents('default')[0];
    expect(event?.status).toBe('failed');
    expect(event?.error).toContain('store_api_unavailable');
    expect(orders.retryStoreEvent('default', event?.id ?? '')).toBe(true);
    expect(await drain(200)).toMatchObject({ processed: 1 });
  });
});

function app(key?: Buffer) {
  const { orders, pipeline } = stores();
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const server = new Hono();
  const token = ['owner', 'token', 'with', 'enough', 'entropy', '123456'].join('-');
  registerDashboardAuth(server, token);
  registerSalesRoutes(server, { orders, pipeline, catalog, ...(key ? { storeCredentialKey: key } : {}) });
  const call = (method: string, path: string, body?: unknown) => server.request(path, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { orders, call };
}

describe('#464 credential routes', () => {
  const path = '/api/brands/default/sales/store/connections/nuvemshop/api-credentials';

  test('saving needs the server key; responses carry only the configured flag', async () => {
    expect((await app().call('PUT', path, { storeId: '42', accessToken: TOKEN })).status).toBe(503);
    const { orders, call } = app(KEY);
    const saved = await call('PUT', path, { storeId: '42', accessToken: TOKEN });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse(text)).toMatchObject({ connection: { provider: 'nuvemshop', apiCredentialsConfigured: true } });
    expect(orders.getStoreApiCredentials('default', 'nuvemshop')?.sealedToken).not.toContain(TOKEN);
    const listed = await (await call('GET', '/api/brands/default/sales/store/connections')).text();
    expect(listed).not.toContain(TOKEN);
    expect(listed).not.toContain('sealed');
    const cleared = await call('DELETE', path);
    expect(await cleared.json()).toMatchObject({ connection: { apiCredentialsConfigured: false } });
  });

  test('bad input, unknown connections and providers without an API are refused', async () => {
    const { call } = app(KEY);
    expect((await call('PUT', path, { storeId: 'x', accessToken: TOKEN })).status).toBe(400);
    expect((await call('PUT', '/api/brands/default/sales/store/connections/tiendanube/api-credentials', { storeId: '42', accessToken: TOKEN })).status).toBe(404);
    expect((await call('PUT', '/api/brands/default/sales/store/connections/generic/api-credentials', { storeId: '42', accessToken: TOKEN })).status).toBe(400);
  });
});
