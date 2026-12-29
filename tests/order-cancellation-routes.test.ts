import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { OrderCancellationStore } from '../src/sales/order-cancellation-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { registerSalesCancellationRoutes } from '../src/sales/sales-cancellation-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import type { AgentDraft } from '../src/domain/types';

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

  it('drafts the decision reply for the owner to send, once, in the brand dialect', async () => {
    const orders = new SalesOrdersStore({ dbPath: ':memory:' });
    const requests = new OrderCancellationStore({ dbPath: ':memory:' });
    const { order } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId: '1002', status: 'pending', totalCents: 9000, currency: 'EGP', items: [] });
    const { request } = requests.request({ brandId: BRAND, orderId: order.id, chatId: CHAT, refundNeeded: false });
    const drafts: AgentDraft[] = [];
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerSalesCancellationRoutes(app, { requests, orders, drafts: { saveDraft: (draft) => { drafts.push(draft); } }, dialect: () => 'en' });

    const first = await json(await app.request(`/api/brands/${BRAND}/sales/cancellation-requests/${request.id}/reject`, { method: 'POST', headers: owner }));
    expect(first.replyDrafted).toBe(true);
    expect(first.request).not.toHaveProperty('decidedNow');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ chatId: CHAT, status: 'pending', intent: 'sales_order_cancellation_decision' });
    expect(drafts[0]?.proposedReply).toContain("couldn't cancel order 1002");

    const repeat = await json(await app.request(`/api/brands/${BRAND}/sales/cancellation-requests/${request.id}/reject`, { method: 'POST', headers: owner }));
    expect(repeat.replyDrafted).toBe(false);
    expect(drafts).toHaveLength(1);
    orders.close(); requests.close();
  });
});
