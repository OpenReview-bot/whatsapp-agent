import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, test } from 'bun:test';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { intakeStoreWebhook, processPendingStoreEvents } from '../src/sales/store-webhooks';

const SECRET = ['store', 'webhook', 'secret', '0123456789abcdef'].join('-');
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function makeOrders() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  orders.createStoreConnection('default', 'generic', SECRET);
  orders.createStoreConnection('default', 'nuvemshop', SECRET);
  return orders;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function jsonRecord(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isJsonRecord(body)) throw new Error('expected a JSON object body');
  return body;
}

function makeApp() {
  const app = new Hono();
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const orders = makeOrders();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerSalesRoutes(app, { catalog, pipeline, orders });
  return { app, catalog, orders, pipeline };
}

function orderBody(eventId: string, orderId: string, status = 'paid'): string {
  return JSON.stringify({
    id: eventId,
    type: `order.${status}`,
    order: {
      id: orderId,
      status,
      total_cents: 120000,
      currency: 'EGP',
      customer: { phone: '+20 100 123 4567', name: 'Ahmed' },
      items: [{ sku: 'p1', name: 'حذاء', qty: 1, price_cents: 120000 }],
    },
  });
}

describe('catalog sync run rejection evidence (#464 dashboard)', () => {
  test('a sync run persists bounded rejection reasons for the health panel', () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = catalog.createFeedSource('default', { name: 'Main feed', url: 'https://example.com/feed.json' });
    const rejections = Array.from({ length: 60 }, (_, i) => ({
      rowIndex: i,
      externalId: `ext-${i}`,
      reason: 'currency mismatch: expected EGP, got USD',
    }));
    const run = catalog.recordSyncRun({
      brandId: 'default',
      sourceId: source.id,
      startedAt: 1000,
      finishedAt: 2000,
      status: 'applied',
      dryRun: false,
      summary: { added: 1, changed: 0, retired: 0, unchanged: 0, rejected: 60, swingsHeld: 0 },
      heldSwings: [],
      rejections,
    });
    expect(run.rejections).toHaveLength(50);
    expect(run.rejections?.[0]).toEqual({ rowIndex: 0, externalId: 'ext-0', reason: 'currency mismatch: expected EGP, got USD' });
    const listed = catalog.listSyncRuns('default', source.id, 1);
    expect(listed[0]?.rejections).toHaveLength(50);
    const health = catalog.getSyncHealth('default', 3000);
    expect(health.sources[0]?.lastRun?.rejections?.[0]?.reason).toContain('currency mismatch');
  });

  test('runs recorded without rejections read back with an empty list', () => {
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const source = catalog.createFeedSource('default', { name: 'Feed' });
    const run = catalog.recordSyncRun({
      brandId: 'default', sourceId: source.id, startedAt: 1, finishedAt: 2,
      status: 'planned', dryRun: true,
      summary: { added: 0, changed: 0, retired: 0, unchanged: 0, rejected: 0, swingsHeld: 0 },
      heldSwings: [],
    });
    expect(run.rejections).toEqual([]);
  });
});

describe('store event observability (#464 dashboard)', () => {
  test('id-only Nuvemshop deliveries are recorded as ignored with the credentials reason', async () => {
    const orders = makeOrders();
    const body = JSON.stringify({ event: 'order/created', id: 987654 });
    const signature = createHmac('sha256', SECRET).update(body).digest('hex');
    const result = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature });
    expect(result.status).toBe(200);
    const events = orders.listStoreEvents('default', { provider: 'nuvemshop' });
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe('ignored');
    expect(events[0]?.error).toContain('store API credentials');
    expect(events[0]).not.toHaveProperty('payloadJson');
    expect(orders.listOrders('default')).toHaveLength(0);
    const summary = orders.storeEventSummary('default');
    expect(summary.idOnlyIgnored).toBe(1);
    expect(summary.byStatus.ignored).toBe(1);
  });

  test('event summaries are metadata-only, newest first, and count by status', async () => {
    const orders = makeOrders();
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const body = orderBody('evt-a', 'ord-1');
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    await processPendingStoreEvents({ orders, pipeline });
    const events = orders.listStoreEvents('default');
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe('processed');
    expect(events[0]?.eventType).toBe('order.paid');
    expect(events[0]).not.toHaveProperty('payloadJson');
    const summary = orders.storeEventSummary('default');
    expect(summary.byStatus.processed).toBe(1);
    expect(summary.byStatus.failed).toBe(0);
    expect(summary.lastEventAt).toBeGreaterThan(0);
  });

  test('a failed event can be retried back to pending exactly once per failure', async () => {
    const orders = makeOrders();
    const recorded = orders.recordWebhookEvent({
      brandId: 'default', provider: 'generic', eventId: 'evt-fail', eventType: 'order.paid',
      externalId: 'ord-9', payloadJson: JSON.stringify({ id: 'ord-9', status: 'paid' }),
    });
    expect(recorded.duplicate).toBe(false);
    const pending = orders.listPendingEvents(10);
    const eventId = pending[0]?.id ?? '';
    orders.markEventProcessed(eventId, 'failed', 'boom');
    expect(orders.retryStoreEvent('default', eventId)).toBe(true);
    expect(orders.listPendingEvents(10).map((e) => e.id)).toContain(eventId);
    expect(orders.retryStoreEvent('default', eventId)).toBe(false);
    expect(orders.retryStoreEvent('default', 'evt_missing')).toBe(false);
  });
});

describe('order timeline (#464 dashboard)', () => {
  test('timeline merges webhook events and order milestones chronologically', async () => {
    const orders = makeOrders();
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    const created = orderBody('evt-1', 'ord-77', 'pending');
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: created, signature: sign(created) });
    await processPendingStoreEvents({ orders, pipeline });
    const paid = orderBody('evt-2', 'ord-77', 'paid');
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: paid, signature: sign(paid) });
    await processPendingStoreEvents({ orders, pipeline });
    const order = orders.listOrders('default')[0];
    expect(order?.status).toBe('paid');
    const timeline = orders.orderTimeline('default', order?.id ?? '');
    expect(timeline?.order.id).toBe(order?.id ?? 'missing');
    const kinds = timeline?.entries.map((e) => e.kind) ?? [];
    expect(kinds).toContain('order_created');
    expect(kinds).toContain('payment_confirmed');
    expect(kinds.filter((k) => k === 'store_event')).toHaveLength(2);
    const times = timeline?.entries.map((e) => e.at) ?? [];
    expect(times.toSorted((a, b) => a - b)).toEqual(times);
    expect(orders.orderTimeline('default', 'ord_missing')).toBeNull();
  });
});

describe('catalog dashboard read routes (#464)', () => {

  test('store events, timeline and retry routes are owner-gated and functional', async () => {
    const { app, orders, pipeline } = makeApp();
    const body = orderBody('evt-r', 'ord-5');
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    await processPendingStoreEvents({ orders, pipeline });
    const order = orders.listOrders('default')[0];

    for (const path of [
      '/api/brands/default/sales/store/events',
      `/api/brands/default/sales/orders/${order?.id}/timeline`,
    ]) {
      expect((await app.request(path)).status).toBe(403);
      expect((await app.request(path, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } })).status).toBe(200);
    }

    const eventsRes = await app.request('/api/brands/default/sales/store/events', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const eventsBody = await jsonRecord(eventsRes);
    const eventsList = Array.isArray(eventsBody.events) ? eventsBody.events : [];
    expect(eventsList).toHaveLength(1);
    expect(eventsList[0]).not.toHaveProperty('payloadJson');
    const summary = isJsonRecord(eventsBody.summary) ? eventsBody.summary : {};
    const byStatus = isJsonRecord(summary.byStatus) ? summary.byStatus : {};
    expect(byStatus.processed).toBe(1);

    const missing = await app.request('/api/brands/default/sales/orders/ord_nope/timeline', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(missing.status).toBe(404);

    const recorded = orders.recordWebhookEvent({
      brandId: 'default', provider: 'generic', eventId: 'evt-retry', eventType: 'order.paid',
      externalId: 'ord-6', payloadJson: JSON.stringify({ id: 'ord-6', status: 'paid' }),
    });
    expect(recorded.duplicate).toBe(false);
    const failedId = orders.listPendingEvents(10)[0]?.id ?? '';
    orders.markEventProcessed(failedId, 'failed', 'boom');
    const retry = await app.request(`/api/brands/default/sales/store/events/${failedId}/retry`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(retry.status).toBe(200);
    const retryBody = await jsonRecord(retry);
    expect(retryBody.retried).toBe(true);
    const retryAgain = await app.request(`/api/brands/default/sales/store/events/${failedId}/retry`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(retryAgain.status).toBe(409);
  });

  test('catalog list honors a bounded limit for the photo panel', async () => {
    const { app, catalog } = makeApp();
    for (let i = 0; i < 3; i += 1) {
      catalog.upsertItem('default', {
        sku: `sku-${i}`, name: `Item ${i}`, category: 'general', priceCents: 100, currency: 'EGP', stockCount: 1, benefits: [],
      });
    }
    const limited = await app.request('/api/brands/default/sales/catalog?limit=2');
    const limitedBody = await jsonRecord(limited);
    expect(Array.isArray(limitedBody.items) ? limitedBody.items : []).toHaveLength(2);
    const clamped = await app.request('/api/brands/default/sales/catalog?limit=99999');
    const clampedBody = await jsonRecord(clamped);
    expect(Array.isArray(clampedBody.items) ? clampedBody.items : []).toHaveLength(3);
  });
});
