import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { registerOwnerAttributionReport } from '../src/attribution/owner-report';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { intakeStoreWebhook, processPendingStoreEvents } from '../src/sales/store-webhooks';

const brand = 'primary-fixture';
const other = 'separate-fixture';
const secret = ['fixture', 'recorded', 'payments', 'only'].join('-');
const jid = '201000000001@s.whatsapp.net';
const emptyCampaigns = () => ({ campaigns: [], unattributed: { conversations: 0, wonConversations: 0 }, zeroQualifiedCampaigns: [] });

function add(orders: SalesOrdersStore, input: {
  brandId?: string; orderId: string; eventId: string; type?: string;
  order?: Record<string, unknown>; skipSignature?: boolean;
}) {
  const body = JSON.stringify({
    type: input.type ?? 'order.payment_captured',
    event_id: input.eventId,
    order: {
      id: input.orderId, status: 'paid', total_cents: 10_00, currency: 'EGP',
      paid_at_ms: Date.now() - 15_000,
      ...input.order,
    },
  });
  const signature = input.skipSignature ? '' : createHmac('sha256', secret).update(body).digest('hex');
  return intakeStoreWebhook({ orders }, { brandId: input.brandId ?? brand, provider: 'generic', rawBody: body, signature });
}

test('preview counts only signed explicit receipts, never shipping, guessed currency, later states or other brands', async () => {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  try {
    orders.createStoreConnection(brand, 'generic', secret);
    orders.createStoreConnection(other, 'generic', secret);
    expect(add(orders, { orderId: '1', eventId: 'capture-1' }).duplicate).toBe(false);
    expect(add(orders, { orderId: '1', eventId: 'capture-1' }).duplicate).toBe(true);
    expect(add(orders, { orderId: '2', eventId: 'shipment-2', type: 'order.shipped', order: { status: 'shipped' } }).status).toBe(200);
    expect(add(orders, { orderId: '3', eventId: 'unknown-3', order: { currency: undefined } }).status).toBe(200);
    expect(add(orders, { orderId: '4', eventId: 'future-4', order: { paid_at_ms: Date.now() + 3_600_000 } }).status).toBe(200);
    expect(add(orders, { orderId: '5', eventId: 'unsigned-5', skipSignature: true }).status).toBe(401);
    expect(add(orders, { brandId: other, orderId: '1', eventId: 'capture-1', order: { total_cents: 90_00 } }).status).toBe(200);
    expect(orders.paymentEvidencePreview(brand).confirmedOrders).toBe(0);
    await processPendingStoreEvents({ orders, pipeline });
    const paid = orders.getOrderByExternalId(brand, 'generic', '1');
    if (!paid) throw new Error('Expected paid order');
    orders.assignOrderToChat(brand, paid.id, jid);
    const preview = orders.paymentEvidencePreview(brand);
    expect(preview).toEqual({
      confirmedOrders: 1, unlinkedOrders: 0, conflictingOrders: 0,
      totalMinorByCurrency: { EGP: 10_00 }, truncated: false,
    });
    expect(JSON.stringify(preview)).not.toContain(jid);
    expect(orders.paymentEvidencePreview(other)).toMatchObject({ confirmedOrders: 0, unlinkedOrders: 1, totalMinorByCurrency: {} });
    add(orders, { orderId: '1', eventId: 'refund-1', type: 'order.refunded', order: { status: 'refunded' } });
    await processPendingStoreEvents({ orders, pipeline });
    expect(orders.paymentEvidencePreview(brand).confirmedOrders).toBe(0);
  } finally {
    orders.close();
    pipeline.close();
  }
});

test('conflicting explicit settlements for one order are withheld instead of added twice', async () => {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  try {
    orders.createStoreConnection(brand, 'generic', secret);
    const paidAt = Date.now() - 60_000;
    add(orders, { orderId: 'split', eventId: 'settlement-a', order: { paid_at_ms: paidAt } });
    add(orders, { orderId: 'split', eventId: 'settlement-b', order: { paid_at_ms: paidAt, total_cents: 11_00 } });
    await processPendingStoreEvents({ orders, pipeline });
    const paid = orders.getOrderByExternalId(brand, 'generic', 'split');
    if (!paid) throw new Error('Expected paid order');
    orders.assignOrderToChat(brand, paid.id, jid);
    expect(orders.paymentEvidencePreview(brand)).toMatchObject({
      confirmedOrders: 0, unlinkedOrders: 0, conflictingOrders: 1, totalMinorByCurrency: {},
    });
  } finally {
    orders.close();
    pipeline.close();
  }
});

test('payment evidence is no-store, owner-and-brand-bound, and distinguishes preview from exporting', async () => {
  const app = new Hono();
  let reads = 0;
  registerOwnerAttributionReport(app, {
    brandId: brand, read: emptyCampaigns,
    readPaymentPreview: () => {
      reads += 1;
      return { confirmedOrders: 1, unlinkedOrders: 0, conflictingOrders: 0, totalMinorByCurrency: { EGP: 100 }, truncated: false };
    },
  }, (c) => c.req.header('X-Test-Scope') === 'owner');
  const path = `/api/sales/attribution/${brand}/payment-evidence`;
  const headers = { 'X-Test-Scope': 'owner' };
  expect((await app.request(path)).status).toBe(403);
  expect((await app.request(`/api/sales/attribution/${other}/payment-evidence`, { headers })).status).toBe(404);
  expect(reads).toBe(0);
  const response = await app.request(path, { headers });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ mode: 'preview_only', valueBasis: 'bounded_signed_store_payment_receipts', confirmedOrders: 1 });
  expect(reads).toBe(1);
});
