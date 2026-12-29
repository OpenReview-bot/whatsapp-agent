import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { ChatOrderCaptureStore } from '../src/sales/chat-order-capture-store';
import { registerChatOrderAddressRoute } from '../src/sales/chat-order-address-route';
import { CHAT_ORDER_PROVIDER, SalesOrdersStore } from '../src/sales/orders-store';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { SENSITIVE_READS, registerSensitiveReadAudit } from '../src/server/sensitive-read-audit';
import { AuditChain } from '../src/security/audit-chain';

const BRAND = 'default';
const CHAT = '201000000945@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}` };
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

describe('chat order delivery address route (#945)', () => {
  it('serves the address to the owner only, records the read, and answers 404 without one', async () => {
    const orders = new SalesOrdersStore({ dbPath: ':memory:' });
    const captures = new ChatOrderCaptureStore({ dbPath: ':memory:' });
    closers.push(orders, captures);
    const { order } = orders.upsertOrder(BRAND, { provider: CHAT_ORDER_PROVIDER, externalId: 'WA-1', chatId: CHAT, status: 'pending', totalCents: 9_000, currency: 'EGP', items: [] });
    const { order: storeOrder } = orders.upsertOrder(BRAND, { provider: 'shopify', externalId: '1001', status: 'pending', totalCents: 9_000, currency: 'EGP', items: [] });
    captures.saveAddress(BRAND, CHAT, order.id, 'Nasr City, building 12');
    const chain = new AuditChain({ dbPath: ':memory:' });
    closers.push(chain);
    const app = new Hono();
    registerDashboardAuth(app, OWNER_TOKEN);
    registerSensitiveReadAudit(app, chain);
    registerChatOrderAddressRoute(app, { orders, captures });
    const path = (id: string) => `/api/brands/${BRAND}/sales/orders/${id}/delivery-address`;

    expect((await app.request(path(order.id))).status).toBeGreaterThanOrEqual(401);
    const served = await app.request(path(order.id), { headers: owner });
    expect(served.status).toBe(200);
    expect(await served.json()).toEqual({ orderId: order.id, address: 'Nasr City, building 12' });
    expect(chain.list().map((row) => [row.kind, row.action, row.entity])).toEqual([['read', 'order.address.read', 'order']]);
    expect((await app.request(path(storeOrder.id), { headers: owner })).status).toBe(404);
    expect((await app.request(path('ord_missing'), { headers: owner })).status).toBe(404);
    expect(SENSITIVE_READS.some((read) => read.action === 'order.address.read')).toBe(true);
  });
});
