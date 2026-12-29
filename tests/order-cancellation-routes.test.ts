import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { registerSalesCancellationRoutes } from '../src/sales/sales-cancellation-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';

const BRAND = 'default';
const CHAT = '201000000046@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}` };

async function json(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('expected a JSON object');
  return body;
}

describe('cancellation request routes (#944)', () => {
  it('lists requests to the owner only, with the refund the current order needs, and keeps the first decision', async () => {
    const orders = new SalesOrdersStore({ dbPath: ':memory:' });
    const requests = new OrderCancellationStore({ dbPath: ':memory:' });
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId: '1001', status: 'paid', totalCents: 15000, currency: 'EGP', items: [] });
    const { request } = requests.request({ brandId: BRAND, orderId: order.id, chatId: CHAT, refundNeeded: false });
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerSalesCancellationRoutes(app, { requests, orders });
    expect((await app.request(`/api/brands/${BRAND}/sales/cancellation-requests`)).status).toBe(403);

    const listed = await json(await app.request(`/api/brands/${BRAND}/sales/cancellation-requests?state=pending`, { headers: owner }));
    expect(listed.requests).toMatchObject([{ id: request.id, refundNeeded: true, order: { externalId: '1001', status: 'paid' } }]);
    const approved = await app.request(`/api/brands/${BRAND}/sales/cancellation-requests/${request.id}/approve`, { method: 'POST', headers: owner });
    expect(approved.status).toBe(200);
    expect(await json(approved)).toMatchObject({ request: { state: 'approved' }, next: expect.stringContaining('Cancel the order in the store') });
    expect((await app.request(`/api/brands/${BRAND}/sales/cancellation-requests/${request.id}/reject`, { method: 'POST', headers: owner })).status).toBe(409);
    expect((await app.request(`/api/brands/${BRAND}/sales/cancellation-requests/ocr_missing/approve`, { method: 'POST', headers: owner })).status).toBe(404);
    expect((await app.request(`/api/brands/${BRAND}/sales/cancellation-requests?state=done`, { headers: owner })).status).toBe(400);
    expect(orders.getOrder(BRAND, order.id)?.status).toBe('paid');
    orders.close(); requests.close();
  });
});
