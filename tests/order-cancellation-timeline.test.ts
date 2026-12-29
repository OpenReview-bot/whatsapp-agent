import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { OrderCancellationStore, withCancellationEntries } from '../src/sales/order-cancellation-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import type { OrderTimeline, SalesOrder } from '../src/sales/types';

const BRAND = 'default';
const CHAT = '201000000944@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');

describe('cancellation requests in the order timeline (#944)', () => {
  it('adds the request and the decision in time order, and leaves an order with no request as it was', () => {
    const order: SalesOrder = { id: 'o1', brandId: BRAND, provider: 'shopify', externalId: '1001', status: 'pending', totalCents: 0, currency: 'EGP', items: [], parked: false, createdAt: 100, updatedAt: 400 };
    const timeline: OrderTimeline = { order, entries: [{ kind: 'order_created', at: 100 }, { kind: 'order_updated', at: 400 }] };
    const base = { id: 'r1', brandId: BRAND, orderId: 'o1', chatId: CHAT, refundNeeded: false, createdAt: 200 };
    expect(withCancellationEntries(timeline, null)).toBe(timeline);
    expect(withCancellationEntries(timeline, { ...base, state: 'pending' }).entries.map((entry) => entry.kind))
      .toEqual(['order_created', 'cancellation_requested', 'order_updated']);
    expect(withCancellationEntries(timeline, { ...base, state: 'rejected', resolvedAt: 500 }).entries.map((entry) => entry.kind))
      .toEqual(['order_created', 'cancellation_requested', 'order_updated', 'cancellation_rejected']);
  });

  it('serves the merged timeline from the owner route', async () => {
    const orders = new SalesOrdersStore({ dbPath: ':memory:' });
    const requests = new OrderCancellationStore({ dbPath: ':memory:' });
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId: '1001', status: 'pending', totalCents: 15000, currency: 'EGP', items: [] });
      const { request } = requests.request({ brandId: BRAND, orderId: order.id, chatId: CHAT, refundNeeded: false });
      requests.resolve({ brandId: BRAND, id: request.id, decision: 'approved', actor: 'owner' });
      const app = new Hono();
      registerDashboardAuth(app, OWNER_TOKEN);
      registerSalesRoutes(app, { catalog, pipeline, orders, cancellations: requests });
      const res = await app.request(`/api/brands/${BRAND}/sales/orders/${order.id}/timeline`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      const kinds = isRecord(body) && Array.isArray(body.entries) ? body.entries.map((entry) => (isRecord(entry) ? entry.kind : null)) : [];
      expect(kinds).toContain('cancellation_requested');
      expect(kinds).toContain('cancellation_approved');
    } finally {
      orders.close(); requests.close(); catalog.close(); pipeline.close();
    }
  });
});
