import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { CHAT_ORDER_PROVIDER, SalesOrdersStore } from '../src/sales/orders-store';
import { TransferClaimStore } from '../src/sales/transfer-claims';
import { registerTransferClaimRoutes } from '../src/sales/transfer-claim-routes';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerSensitiveReadAudit } from '../src/server/sensitive-read-audit';
import { AuditChain } from '../src/security/audit-chain';

const BRAND = 'default';
const CHAT = '201000011311@s.whatsapp.net';
const OWNER_TOKEN = ['owner', 'token', 'fixture', '1131', '0123456789'].join('-');
const owner = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
const closers: Array<{ close(): void }> = [];
afterEach(() => { for (const store of closers.splice(0)) store.close(); });

function server() {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const claims = new TransferClaimStore({ dbPath: ':memory:' });
  const chain = new AuditChain({ dbPath: ':memory:' });
  closers.push(orders, claims, chain);
  const app = new Hono();
  registerDashboardAuth(app, OWNER_TOKEN);
  registerSensitiveReadAudit(app, chain);
  registerTransferClaimRoutes(app, { claims, orders, audit: chain });
  const { order } = orders.upsertOrder(BRAND, { provider: CHAT_ORDER_PROVIDER, externalId: 'WA-1', orderNumber: 'WA-1', chatId: CHAT, status: 'pending', totalCents: 90_000, currency: 'EGP', items: [] });
  claims.submit({ brandId: BRAND, chatId: CHAT, orderId: order.id, reference: 'TRX778899' });
  return { app, orders, claims, chain, order };
}

const base = `/api/brands/${BRAND}/sales/transfer-claims`;
const post = (app: Hono, path: string, body?: unknown) => app.request(path, { method: 'POST', headers: owner, body: body === undefined ? undefined : JSON.stringify(body) });

describe('transfer claim routes (#1131)', () => {
  it('only the owner reaches them', async () => {
    const { app, order } = server();
    expect((await app.request(base)).status).toBeGreaterThanOrEqual(401);
    expect((await app.request(`${base}/${order.id}/verify`, { method: 'POST', body: '{}' })).status).toBeGreaterThanOrEqual(401);
  });

  it('lists waiting claims with their order, and audits the read', async () => {
    const { app, chain, order } = server();
    const res = await app.request(base, { headers: owner });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ claims: [{ orderId: order.id, reference: 'TRX778899', status: 'submitted', order: { number: 'WA-1', totalCents: 90_000, status: 'pending' } }] });
    expect(chain.list().map((row) => row.action)).toEqual(['transfer_claims.read']);
  });

  it('verifies only with the right amount and reference, audits it without the reference, and marks the order paid', async () => {
    const { app, chain, orders, order } = server();
    const wrong = await post(app, `${base}/${order.id}/verify`, { amountCents: 80_000, reference: 'TRX778899' });
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ code: 'amount_mismatch' });
    expect((await post(app, `${base}/${order.id}/verify`, { amountCents: '90000', reference: 'TRX778899' })).status).toBe(400);
    const ok = await post(app, `${base}/${order.id}/verify`, { amountCents: 90_000, reference: 'trx 778899' });
    expect(ok.status).toBe(200);
    expect(orders.getOrder(BRAND, order.id)?.status).toBe('paid');
    expect(chain.list().map((row) => row.action)).toEqual(['transfer_claim.verify']);
    expect(JSON.stringify(chain.list())).not.toContain('778899');
    expect((await post(app, `${base}/${order.id}/verify`, { amountCents: 90_000, reference: 'TRX778899' })).status).toBe(409);
  });

  it('rejects a claim, and answers 404 for an order with none', async () => {
    const { app, orders, order } = server();
    expect((await post(app, `${base}/${order.id}/reject`)).status).toBe(200);
    expect(orders.getOrder(BRAND, order.id)?.status).toBe('pending');
    expect((await post(app, `${base}/ord_missing/reject`)).status).toBe(404);
  });
});
