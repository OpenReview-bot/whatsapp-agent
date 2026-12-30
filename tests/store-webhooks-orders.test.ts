import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eraseContact, exportContact } from '../src/persistence/data-subject/data-subject';
import { dataFilePath } from '../src/persistence/sqlite/data-files';
import { Hono } from 'hono';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesAgent } from '../src/sales/sales-agent';
import {
  detectOrderStatusIntent,
  intakeStoreWebhook,
  orderStatusReply,
  processPendingStoreEvents,
  verifyStoreWebhookSignature,
} from '../src/sales/store-webhooks';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const SECRET = ['store', 'webhook', 'secret', '0123456789abcdef'].join('-');

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function makeStores() {
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const orders = new SalesOrdersStore({ dbPath: ':memory:' });
  orders.createStoreConnection('default', 'generic', SECRET);
  return { pipeline, orders };
}

function orderPayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'evt-1',
    type: 'order.paid',
    order: {
      id: 'ord-100',
      status: 'paid',
      total_cents: 250000,
      currency: 'EGP',
      customer: { phone: '+20 100 123 4567', name: 'Ahmed' },
      items: [{ sku: 'p1', name: 'حذاء رياضي', qty: 1, price_cents: 250000 }],
    },
    ...overrides,
  });
}

describe('store webhook intake (#464)', () => {
  test('HMAC verification accepts the right signature and rejects tampering', () => {
    const body = orderPayload();
    expect(verifyStoreWebhookSignature(SECRET, body, sign(body))).toBe(true);
    expect(verifyStoreWebhookSignature(SECRET, body, sign(body, 'wrong-secret-value-1234'))).toBe(false);
    expect(verifyStoreWebhookSignature(SECRET, `${body} `, sign(body))).toBe(false);
    expect(verifyStoreWebhookSignature(SECRET, body, null)).toBe(false);
    expect(verifyStoreWebhookSignature(SECRET, body, 'sha256=nothex')).toBe(false);
  });

  test('intake rejects a bad signature and an unknown connection without logging an order', async () => {
    const { orders, pipeline } = makeStores();
    const body = orderPayload();
    const bad = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body, 'nope-nope-nope-nope') });
    expect(bad.status).toBe(401);
    const unknown = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'no-such-store', rawBody: body, signature: sign(body) });
    expect(unknown.status).toBe(404);
    const drained = await processPendingStoreEvents({ orders, pipeline });
    expect(drained.processed).toBe(0);
    expect(orders.listOrders('default')).toHaveLength(0);
    orders.close(); pipeline.close();
  });

  test('a paid order stays in owner triage until its recipient is verified', async () => {
    const { orders, pipeline } = makeStores();
    const body = orderPayload();
    const intake = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    expect(intake.status).toBe(200);
    expect(intake.duplicate).toBe(false);

    const drained = await processPendingStoreEvents({ orders, pipeline });
    expect(drained.processed).toBe(1);

    const list = orders.listOrders('default');
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe('paid');
    expect(list[0]?.chatId).toBeUndefined();
    expect(list[0]?.parked).toBe(true);
    expect(list[0]?.parkedReason).toBe('needs_owner_confirmation');
    expect(list[0]?.totalCents).toBe(250000);

    const deal = pipeline.getDeal('default', '201001234567@s.whatsapp.net');
    expect(deal).toBeNull();
    orders.close(); pipeline.close();
  });

  test('webhook replay is idempotent: the same event id never creates a second order', async () => {
    const { orders, pipeline } = makeStores();
    const body = orderPayload();
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    const replay = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    expect(replay.status).toBe(200);
    expect(replay.duplicate).toBe(true);
    await processPendingStoreEvents({ orders, pipeline });
    expect(orders.listOrders('default')).toHaveLength(1);
    orders.close(); pipeline.close();
  });

  test('erasure removes parked orders and pending events, and subsequent copies stay suppressed', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'store-privacy-'));
    const dbPath = dataFilePath('salesPipeline', dataDir);
    const phone = '+201001234567';
    try {
      const orders = new SalesOrdersStore({ dbPath });
      const pipeline = new SalesPipelineStore({ dbPath });
      try {
        orders.createStoreConnection('default', 'generic', SECRET);
        const initial = orderPayload({ unrelated_checkout_notes: 'discard this provider metadata' });
        expect(intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: initial, signature: sign(initial) }).status).toBe(200);
        expect((await processPendingStoreEvents({ orders, pipeline })).processed).toBe(1);
        const pending = orderPayload({ id: 'pending-only-event', order: { id: 'pending-only', status: 'pending', phone } });
        expect(intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: pending, signature: sign(pending) }).status).toBe(200);
        const exported = JSON.stringify(exportContact({ dataDir, phone }));
        expect(exported).toContain('pending-only');
        expect(exported).toContain('ord-100');
        expect(exported).not.toContain('discard this provider metadata');
      } finally { pipeline.close(); orders.close(); }

      const result = eraseContact({ dataDir, phone });
      expect(result.removed['sales-pipeline.sqlite/sales_orders']).toBe(1);
      expect(result.removed['sales-pipeline.sqlite/store_webhook_events']).toBe(2);

      const restored = new SalesOrdersStore({ dbPath });
      try {
        const repeated = orderPayload({ id: 'provider-copy' });
        expect(intakeStoreWebhook({ orders: restored }, { brandId: 'default', provider: 'generic', rawBody: repeated, signature: sign(repeated) })).toMatchObject({ status: 200, duplicate: true });
        const pending = orderPayload({ id: 'pending-new-event', order: { id: 'pending-only', status: 'paid', phone } });
        expect(intakeStoreWebhook({ orders: restored }, { brandId: 'default', provider: 'generic', rawBody: pending, signature: sign(pending) })).toMatchObject({ status: 200, duplicate: true });
        expect(restored.listOrders('default')).toEqual([]);
        expect(restored.listPendingEvents()).toEqual([]);
      } finally { restored.close(); }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test('orders with an unknown phone are parked for triage and can be assigned', async () => {
    const { orders, pipeline } = makeStores();
    const body = orderPayload({ id: 'evt-2', order: { id: 'ord-200', status: 'paid', total_cents: 1000, currency: 'EGP', customer: { name: 'No Phone' }, items: [] } });
    intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) });
    await processPendingStoreEvents({ orders, pipeline });

    const parked = orders.listOrders('default', { parked: true });
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkedReason).toBe('unknown_phone');
    expect(orders.parkedOrderCount('default')).toBe(1);

    const parkedOrder = parked[0];
    if (!parkedOrder) throw new Error('expected a parked order');
    const assigned = orders.assignOrderToChat('default', parkedOrder.id, '+201009998888');
    expect(assigned?.parked).toBe(false);
    expect(assigned?.chatId).toBe('201009998888@s.whatsapp.net');
    orders.close(); pipeline.close();
  });

  test('store order and feed configuration routes require an owner', async () => {
    const { orders, pipeline } = makeStores();
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    const app = new Hono();
    const token = 'fixture-owner-token-order-access';
    registerDashboardAuth(app, token);
    registerSalesRoutes(app, { orders, pipeline, catalog });
    try {
      for (const path of ['/api/brands/default/sales/orders', '/api/brands/default/sales/catalog/feed/sources']) {
        expect((await app.request(path)).status).toBe(403);
        expect((await app.request(path, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      }
    } finally { catalog.close(); orders.close(); pipeline.close(); }
  });

  test('provider progress preserves the owner-verified recipient and the order terms', () => {
    const { orders, pipeline } = makeStores();
    const first = { provider: 'generic', externalId: 'ord-terms', status: 'pending' as const, totalCents: 3500, currency: 'EGP', phone: '+201001234567', items: [] };
    const { order } = orders.upsertOrder('default', first);
    orders.assignOrderToChat('default', order.id, '+201001234567');
    const paid = orders.upsertOrder('default', { ...first, status: 'paid', totalCents: 9100, phone: '+201002345678' }).order;
    expect(paid).toMatchObject({ chatId: '201001234567@s.whatsapp.net', status: 'paid', totalCents: 3500 });
    const finished = orders.upsertOrder('default', { ...first, status: 'refunded' }).order;
    expect(orders.upsertOrder('default', { ...first, status: 'shipped' }).order).toEqual(finished);
    orders.close(); pipeline.close();
  });

  test('nuvemshop adapter maps order/paid events with embedded order data', async () => {
    const { orders, pipeline } = makeStores();
    orders.createStoreConnection('default', 'nuvemshop', SECRET);
    const body = JSON.stringify({
      store_id: 42,
      event: 'order/paid',
      id: 777,
      order: {
        id: 777,
        payment_status: 'paid',
        total: '199.90',
        currency: 'EGP',
        contact_phone: '+201112223334',
        contact_name: 'Sara',
        products: [{ product_id: 5, name: 'Dress', quantity: 2, price: '99.95' }],
      },
    });
    const intake = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: sign(body) });
    expect(intake.status).toBe(200);
    await processPendingStoreEvents({ orders, pipeline });
    const list = orders.listOrders('default');
    expect(list).toHaveLength(1);
    expect(list[0]?.externalId).toBe('777');
    expect(list[0]?.totalCents).toBe(19990);
    expect(list[0]?.phone).toBe('+201112223334');
    expect(list[0]?.parked).toBe(true);
    expect(list[0]?.items[0]?.priceCents).toBe(9995);
    orders.close(); pipeline.close();
  });

  test('camelCase cents fields are read as minor units, not multiplied by 100', async () => {
    const { orders, pipeline } = makeStores();
    const body = JSON.stringify({
      event_id: 'evt-camel', type: 'order.paid',
      order: { id: 'ord-camel', status: 'paid', totalCents: 12_500, currency: 'EGP', items: [{ sku: 'p1', name: 'Cap', qty: 1, priceCents: 12_500 }] },
    });
    expect(intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'generic', rawBody: body, signature: sign(body) }).status).toBe(200);
    await processPendingStoreEvents({ orders, pipeline });
    const [order] = orders.listOrders('default');
    expect(order?.totalCents).toBe(12_500);
    expect(order?.items[0]?.priceCents).toBe(12_500);
    orders.close(); pipeline.close();
  });

  test('a webhook order keeps its customer-visible number through intake and drain (#1045)', async () => {
    const { orders, pipeline } = makeStores();
    orders.createStoreConnection('default', 'nuvemshop', SECRET);
    const body = JSON.stringify({
      event: 'order/paid',
      id: 5551234567890,
      order: { id: 5551234567890, number: 1001, payment_status: 'paid', total: '150.00', currency: 'EGP', products: [] },
    });
    const intake = intakeStoreWebhook({ orders }, { brandId: 'default', provider: 'nuvemshop', rawBody: body, signature: sign(body) });
    expect(intake.status).toBe(200);
    await processPendingStoreEvents({ orders, pipeline });
    const list = orders.listOrders('default');
    expect(list[0]?.externalId).toBe('5551234567890');
    expect(list[0]?.orderNumber).toBe('1001');
    orders.close(); pipeline.close();
  });
});

describe('order-status intelligence (#464)', () => {
  test('detects order-status intent in Arabic and English, not in price questions', () => {
    expect(detectOrderStatusIntent('فين الطلب بتاعي؟')).toBe(true);
    expect(detectOrderStatusIntent('الأوردر وصل ولا لسه؟')).toBe(true);
    expect(detectOrderStatusIntent('What is the status of my order?')).toBe(true);
    expect(detectOrderStatusIntent('بكام الحذاء ده؟')).toBe(false);
  });

  test('status reply wording is deterministic per status and dialect', () => {
    const { orders } = makeStores();
    const { order } = orders.upsertOrder('default', {
      provider: 'generic', externalId: 'o1', status: 'shipped', totalCents: 5000, currency: 'EGP', phone: '+201001234567', items: [],
    });
    const ar = orderStatusReply(order, 'ar-EG');
    expect(ar).toContain('o1');
    expect(ar).toContain('اتشحن');
    const en = orderStatusReply(order, 'en');
    expect(en.toLowerCase()).toContain('shipped');
    orders.close();
  });

  test('sales agent answers order status from sales_orders without calling the model', async () => {
    const { orders, pipeline } = makeStores();
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    const { order } = orders.upsertOrder('default', {
      provider: 'generic', externalId: 'ord-9', status: 'paid', totalCents: 10000, currency: 'EGP', phone: '+201001234567', items: [],
    });
    orders.assignOrderToChat('default', order.id, '+201001234567');
    let modelCalls = 0;
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({ generateContent: async () => { modelCalls += 1; return { text: '{}' }; } }),
      catalog, pipeline, orders,
    });
    const message: ChatMessage = {
      id: 'm1', chatId: '201001234567@s.whatsapp.net', sender: '201001234567@s.whatsapp.net',
      text: 'فين الطلب بتاعي؟', timestamp: Date.now(), isFromMe: false, type: 'text',
    };
    const result = await agent.handleTurn({ brandId: 'default', message, agentMode: 'autopilot' });
    expect(modelCalls).toBe(0);
    expect(result.decision.replyText).toContain('ord-9');
    expect(result.decision.action).toBe('reply');
    catalog.close(); orders.close(); pipeline.close();
  });

  test('recommendations carry the cover photo and voice presentation; out-of-stock items are not quoted', async () => {
    const { orders, pipeline } = makeStores();
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    catalog.upsertItem('default', {
      sku: 'shoe1', name: 'حذاء رياضي', category: 'shoes', priceCents: 100000, currency: 'EGP', stockCount: 3, benefits: ['خفيف'],
      imageUrls: ['https://cdn.example.com/shoe.jpg'], presentationText: 'ده حذاء رياضي خفيف ومريح للجري اليومي.',
    });
    catalog.upsertItem('default', {
      sku: 'shoe2', name: 'حذاء جلد', category: 'shoes', priceCents: 200000, currency: 'EGP', stockCount: 0, benefits: [],
    });
    let prompt = '';
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({
        generateContent: async (parts) => {
          prompt = JSON.stringify(parts);
          return { text: JSON.stringify({ replyText: 'الحذاء الرياضي بـ 1000 جنيه ومتاح دلوقتي.', nextStage: 'value_framing', recommendedSkus: ['shoe1'], appliedDiscountPct: 0, needsHumanApproval: false, followUpInHours: 0, nextBestAction: 'close' }) };
        },
      }),
      catalog, pipeline, orders,
    });
    const message: ChatMessage = {
      id: 'm2', chatId: '201001234567@s.whatsapp.net', sender: '201001234567@s.whatsapp.net',
      text: 'عايز حذاء رياضي، بكام؟', timestamp: Date.now(), isFromMe: false, type: 'text',
    };
    const result = await agent.handleTurn({ brandId: 'default', message, agentMode: 'autopilot' });
    expect(prompt).not.toContain('https://cdn.example.com/shoe.jpg');
    expect(prompt).not.toContain('ده حذاء رياضي خفيف ومريح للجري اليومي.');
    expect(result.mediaAttachments?.find((m) => m.kind === 'image')).toEqual({ kind: 'image', url: 'https://cdn.example.com/shoe.jpg', sku: 'shoe1' });
    expect(prompt).toContain('غير متاح'); // shoe2 marked unavailable in context
    expect(result.mediaAttachments?.some((m) => m.kind === 'image' && m.url === 'https://cdn.example.com/shoe.jpg')).toBe(true);
    expect(result.mediaAttachments?.some((m) => m.kind === 'voice_presentation')).toBe(true);
    expect(result.offer?.outOfStockSkus ?? []).not.toContain('shoe1');
    catalog.close(); orders.close(); pipeline.close();
  });

  test('a reply quoting a stale feed price is held for the owner', async () => {
    const { orders, pipeline } = makeStores();
    const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
    pipeline.saveConfig('default', { enabled: true });
    catalog.upsertItem('default', {
      sku: 'stale1', name: 'منتج قديم المزامنة', category: 'g', priceCents: 50000, currency: 'EGP', stockCount: 2, benefits: [],
      source: 'feed', syncedAt: Date.now() - 96 * 3_600_000,
    });
    const agent = new SalesAgent({
      model: llmProviderFromGeminiStub({
        generateContent: async () => ({ text: JSON.stringify({ replyText: 'السعر 500 جنيه.', nextStage: 'value_framing', recommendedSkus: ['stale1'], appliedDiscountPct: 0, needsHumanApproval: false, followUpInHours: 0, nextBestAction: 'close' }) }),
      }),
      catalog, pipeline, orders,
    });
    const message: ChatMessage = {
      id: 'm3', chatId: '201001234567@s.whatsapp.net', sender: '201001234567@s.whatsapp.net',
      text: 'بكام منتج قديم المزامنة؟', timestamp: Date.now(), isFromMe: false, type: 'text',
    };
    const result = await agent.handleTurn({ brandId: 'default', message, agentMode: 'autopilot' });
    expect(result.decision.action).toBe('draft'); // stale price is not claim evidence → held
    catalog.close(); orders.close(); pipeline.close();
  });
});
