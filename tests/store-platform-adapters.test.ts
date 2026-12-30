import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { getStoreAdapter, intakeStoreWebhook, processPendingStoreEvents, supportedStoreProviders, verifyStoreWebhookSignature } from '../src/sales/store-webhooks';

// #1044: recorded order webhook shapes, trimmed to the fields the adapters read. No live store is called.
const SECRET = ['platform', 'webhook', 'secret', 'fedcba9876543210'].join('-');
const ON = { WA_STORE_PLATFORM_ADAPTERS: '1' };
const OFF = {};

const hmac = (body: string, encoding: 'hex' | 'base64') => createHmac('sha256', SECRET).update(body).digest(encoding);

const SHOPIFY_ORDER = {
  id: 5_902_381_154_321, name: '#1042', order_number: 1042, updated_at: '2026-12-29T10:15:00+02:00',
  financial_status: 'paid', fulfillment_status: null, cancelled_at: null,
  total_price: '1249.50', currency: 'EGP', phone: null,
  customer: { first_name: 'Mona', last_name: 'Adel', phone: null },
  shipping_address: { name: 'Mona Adel', phone: '+201005556677' },
  line_items: [{ sku: 'DR-12', title: 'Linen dress', name: 'Linen dress - M', quantity: 2, price: '624.75' }],
};

const WOO_ORDER = {
  id: 8812, number: '8812', status: 'processing', date_modified_gmt: '2026-12-29T08:00:00',
  total: '450.00', currency: 'EGP',
  billing: { first_name: 'Karim', last_name: 'Samir', phone: '01112223344' },
  shipping: { phone: '' },
  line_items: [{ sku: 'MUG-1', name: 'Mug', quantity: 3, price: 150 }],
};

const SALLA_EVENT = {
  event: 'order.status.updated', merchant: 1_234_567, created_at: '2026-12-29 12:00:00',
  data: {
    id: 99_120_431, reference_id: 210045, payment_method: 'cod',
    status: { id: 1, name: 'قيد التنفيذ', slug: 'in_progress' },
    amounts: { total: { amount: 310.5, currency: 'SAR' } },
    customer: { first_name: 'Noura', last_name: 'Ali', mobile: '501234567', mobile_code: '+966' },
    items: [{ sku: 'OUD-50', name: 'Oud 50ml', quantity: 1, amounts: { price_without_tax: { amount: 270 } } }],
  },
};

function stores(provider: string) {
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  orders.createStoreConnection('default', provider, SECRET);
  return { orders, pipeline, close: () => { orders.close(); pipeline.close(); } };
}

describe('store platform adapters (#1044)', () => {
  test('base64 signatures verify for Shopify and WooCommerce and reject tampering', () => {
    const body = JSON.stringify(SHOPIFY_ORDER);
    expect(verifyStoreWebhookSignature(SECRET, body, hmac(body, 'base64'), 'base64')).toBe(true);
    expect(verifyStoreWebhookSignature(SECRET, `${body} `, hmac(body, 'base64'), 'base64')).toBe(false);
    expect(verifyStoreWebhookSignature(SECRET, body, hmac(body, 'hex'), 'base64')).toBe(false);
    expect(verifyStoreWebhookSignature(SECRET, body, hmac(body, 'base64'))).toBe(false);
  });

  test('with the flag off, nothing changes: Shopify falls back to the generic adapter', () => {
    expect(getStoreAdapter('shopify', OFF).provider).toBe('generic');
    expect(supportedStoreProviders(OFF)).not.toContain('shopify');
    expect(supportedStoreProviders(ON)).toEqual(expect.arrayContaining(['shopify', 'woocommerce', 'salla']));
  });

  test('a signed Shopify order is saved with its total, number, phone and paid status', async () => {
    const s = stores('shopify');
    const body = JSON.stringify(SHOPIFY_ORDER);
    const headers = { 'x-shopify-topic': 'orders/paid', 'x-shopify-webhook-id': 'b54557e4-bdd9-4b37-8a5f-bf7d70bcd043' };
    const intake = intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'shopify', rawBody: body, signature: hmac(body, 'base64'), headers, env: ON });
    expect(intake).toMatchObject({ status: 200, eventId: 'shopify:b54557e4-bdd9-4b37-8a5f-bf7d70bcd043' });
    const again = intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'shopify', rawBody: body, signature: hmac(body, 'base64'), headers, env: ON });
    expect(again.duplicate).toBe(true);
    await processPendingStoreEvents({ orders: s.orders, pipeline: s.pipeline });
    const [order] = s.orders.listOrders('default');
    expect(order).toMatchObject({ externalId: '5902381154321', status: 'paid', totalCents: 124_950, currency: 'EGP', phone: '+201005556677' });
    expect(order?.items[0]).toMatchObject({ sku: 'DR-12', qty: 2, priceCents: 62_475 });
    expect(s.orders.listOrders('default')).toHaveLength(1);
    s.close();
  });

  test('Shopify status reads cancellation, refunds and fulfilment, and skips non-order topics', () => {
    const adapter = getStoreAdapter('shopify', ON);
    const status = (patch: Record<string, unknown>) => {
      const parsed = adapter.parseEvent({ ...SHOPIFY_ORDER, ...patch }, { 'x-shopify-topic': 'orders/updated' });
      return parsed.order?.status;
    };
    expect(status({ cancelled_at: '2026-12-29T11:00:00Z' })).toBe('cancelled');
    expect(status({ financial_status: 'refunded' })).toBe('refunded');
    expect(status({ fulfillment_status: 'fulfilled' })).toBe('shipped');
    expect(status({ financial_status: 'pending' })).toBe('pending');
    expect(adapter.parseEvent(SHOPIFY_ORDER, { 'x-shopify-topic': 'products/update' }).kind).toBe('ignore');
  });

  test('a signed WooCommerce order maps processing to paid and reads the billing phone', async () => {
    const s = stores('woocommerce');
    const body = JSON.stringify(WOO_ORDER);
    const headers = { 'x-wc-webhook-topic': 'order.updated', 'x-wc-webhook-delivery-id': 'f1a2b3' };
    const intake = intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'woocommerce', rawBody: body, signature: hmac(body, 'base64'), headers, env: ON });
    expect(intake.status).toBe(200);
    await processPendingStoreEvents({ orders: s.orders, pipeline: s.pipeline });
    const [order] = s.orders.listOrders('default');
    expect(order).toMatchObject({ externalId: '8812', status: 'paid', totalCents: 45_000 });
    expect(order?.phone).toContain('1112223344');
    s.close();
  });

  test('the WooCommerce setup ping gets a 200 and stores nothing; a deleted order is skipped', () => {
    const s = stores('woocommerce');
    const ping = intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'woocommerce', rawBody: 'webhook_id=17', env: ON });
    expect(ping).toEqual({ status: 200, ping: true });
    expect(s.orders.listStoreEvents('default')).toHaveLength(0);
    expect(getStoreAdapter('woocommerce', ON).parseEvent({ id: 8812 }, { 'x-wc-webhook-topic': 'order.deleted' }).kind).toBe('ignore');
    s.close();
  });

  test('an unsigned WooCommerce body that is not the ping is still refused', () => {
    const s = stores('woocommerce');
    const body = JSON.stringify(WOO_ORDER);
    expect(intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'woocommerce', rawBody: body, env: ON }).status).toBe(401);
    s.close();
  });

  test('a signed Salla order joins the country code, and a COD order in progress stays unpaid', async () => {
    const s = stores('salla');
    const body = JSON.stringify(SALLA_EVENT);
    const intake = intakeStoreWebhook({ orders: s.orders }, { brandId: 'default', provider: 'salla', rawBody: body, signature: hmac(body, 'hex'), env: ON });
    expect(intake.status).toBe(200);
    await processPendingStoreEvents({ orders: s.orders, pipeline: s.pipeline });
    const [order] = s.orders.listOrders('default');
    expect(order).toMatchObject({ externalId: '99120431', status: 'pending', totalCents: 31_050, currency: 'SAR', phone: '+966501234567' });
    expect(order?.items[0]).toMatchObject({ sku: 'OUD-50', priceCents: 27_000 });
    const paidCard = getStoreAdapter('salla', ON).parseEvent({ ...SALLA_EVENT, data: { ...SALLA_EVENT.data, payment_method: 'credit_card' } });
    expect(paidCard.order?.status).toBe('paid');
    s.close();
  });
});
