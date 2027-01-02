import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { resetSallaLineagesForTests } from '../../src/mcp/commerce/salla-oauth';
import { commercialClaimGate } from '../../src/domain/commercial-claims';
import { effectivePriceCents, mapSallaProduct, stockCountOf, toMinorUnits, UNLIMITED_STOCK } from '../../src/salla/sync/catalog-mapping';
import { normalizeSallaPhone } from '../../src/salla/sync/phone';
import { CART_TEMPLATE } from '../../src/salla/sync/cart-recovery';
import { COD_CONFIRM_TAG, COD_TEMPLATE } from '../../src/salla/sync/order-sync';
import { installMerchant, makeSallaHarness, postWebhook, stamp, T0, type SallaHarness } from './harness';

const MINUTE = 60_000;

function product(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id, name: `منتج ${id}`, sku: `SKU-${id}`, status: 'sale', is_available: true, quantity: 5,
    price: { amount: 200, currency: 'SAR' }, main_image: `https://cdn.example.com/p${id}.jpg`, images: [],
    urls: { customer: `https://oud.example/p/${id}` }, ...overrides,
  };
}

function cartPayload(merchant: number, cartId: string, mobile: string, extra: Record<string, unknown> = {}) {
  return {
    event: 'abandoned.cart', merchant, created_at: stamp(),
    data: {
      id: cartId, checkout_url: `https://oud.example/cart/${cartId}`, total: { amount: 450, currency: 'SAR' },
      customer: { name: 'أحمد', mobile, mobile_code: '+966' }, items: [{ name: 'عطر عود ملكي' }, { name: 'بخور' }], ...extra,
    },
  };
}

function orderPayload(merchant: number, orderId: number, mobile: string, paymentMethod = 'mada') {
  return {
    event: 'order.created', merchant, created_at: stamp(),
    data: {
      id: orderId, reference_id: `R${orderId}`, payment_method: paymentMethod, status: { slug: 'under_review' },
      customer: { first_name: 'أحمد', mobile, mobile_code: '+966' }, amounts: { total: { amount: 450, currency: 'SAR' } },
      items: [{ name: 'عطر عود ملكي', quantity: 1 }],
    },
  };
}

let h: SallaHarness;

async function enableCarts(merchant: number) {
  await installMerchant(h, merchant);
  h.plane.store.commerce.saveSettings(String(merchant), { cartRecoveryEnabled: true }, h.clock.now);
}

function outbox(merchant: number) {
  return h.plane.store.commerce.queuedOutbox(String(merchant), 50);
}

async function enableCod(merchant: number) {
  await installMerchant(h, merchant);
  h.plane.store.commerce.saveSettings(String(merchant), { codConfirmationEnabled: true }, h.clock.now);
}
beforeEach(() => {
  resetSallaLineagesForTests();
  h = makeSallaHarness('salla-commerce');
});
afterEach(async () => {
  await h.plane.stop();
});

describe('price and stock guardrails (spec 03 §3.1, §8 case 1)', () => {
  it('maps a sale price with integer math and keeps real stock', () => {
    const item = mapSallaProduct(product(1, { sale_price: { amount: 149.95, currency: 'SAR' } }), { currency: 'SAR', now: T0 });
    expect(item).toMatchObject({ priceCents: 14_995, stockCount: 5, currency: 'SAR', externalId: '1', source: 'store' });
    expect(item?.presentationText).toContain('https://oud.example/p/1');
  });

  it('forces stock to 0 when the product is not on sale or not available, whatever the quantity', () => {
    expect(stockCountOf(product(2, { status: 'out', quantity: 50 }))).toBe(0);
    expect(stockCountOf(product(3, { is_available: false, quantity: 50 }))).toBe(0);
    expect(stockCountOf(product(4, { unlimited_quantity: true }))).toBe(UNLIMITED_STOCK);
    expect(stockCountOf(product(5, { quantity: null }))).toBe(0);
  });

  it('ignores an expired sale price and falls back to the taxed price, then the price', () => {
    const expired = product(6, { sale_price: { amount: 99 }, sale_end: '2026-12-01 00:00:00', taxed_price: { amount: 230 } });
    expect(effectivePriceCents(expired, T0)).toBe(23_000);
    expect(effectivePriceCents(product(7), T0)).toBe(20_000);
  });

  it('converts amounts without floating point drift', () => {
    expect(toMinorUnits('149.50')).toBe(14_950);
    expect(toMinorUnits(0.1 + 0.2)).toBe(30);
    expect(toMinorUnits({ amount: '19.995' })).toBe(2_000);
    expect(toMinorUnits('abc')).toBeUndefined();
  });

  it('falls back to a Salla SKU when the merchant left it empty and skips unreadable products', () => {
    expect(mapSallaProduct(product(8, { sku: '' }), { currency: 'SAR', now: T0 })?.sku).toBe('salla_prod_8');
    expect(mapSallaProduct({ id: 9, name: 'x' }, { currency: 'SAR', now: T0 })).toBeUndefined();
  });

  it('lets the Commercial Claim Gate pass the synced price and hold any other', async () => {
    h.routes.push((url) => (url.pathname.endsWith('/products')
      ? Response.json({ data: [product(10, { sale_price: { amount: 149.95 } })], pagination: { currentPage: 1, totalPages: 1 } })
      : undefined));
    await installMerchant(h, 111);
    const row = h.plane.tenants.catalogFor('111').getItemByExternalId('salla_111', '10');
    expect(row?.priceCents).toBe(14_995);
    const evidence = { amounts: [{ value: (row?.priceCents ?? 0) / 100, currency: 'SAR' }], percents: [], commitments: [] };
    expect(commercialClaimGate('سعر العطر 149.95 ريال', evidence).unverified).toEqual([]);
    expect(commercialClaimGate('سعر العطر 120 ريال', evidence).unverified.length).toBeGreaterThan(0);
  });
});

describe('sequential pagination and 429 backoff (spec 03 §2, §8 case 2)', () => {
  it('reads all 3 pages in order without skipping the one that was rate limited', async () => {
    let limited = false;
    h.routes.push((url) => {
      if (!url.pathname.endsWith('/products')) return undefined;
      const page = Number(url.searchParams.get('page'));
      expect(url.searchParams.get('per_page')).toBe('60');
      if (page === 2 && !limited) {
        limited = true;
        return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
      }
      return Response.json({ data: [product(100 + page)], pagination: { currentPage: page, totalPages: 3 } });
    });
    await installMerchant(h, 222);
    const pages = h.calls.filter((call) => call.url.includes('/products')).map((call) => new URL(call.url).searchParams.get('page'));
    expect(pages).toEqual(['1', '2', '2', '3']);
    expect(h.sleeps.some((ms) => ms >= 1_000 && ms < 1_250)).toBe(true);
    const catalog = h.plane.tenants.catalogFor('222');
    expect([101, 102, 103].map((id) => catalog.getItemByExternalId('salla_222', String(id))?.externalId)).toEqual(['101', '102', '103']);
    expect(h.plane.store.getTenant('222')?.catalogSyncState).toBe('ready');
  });

  it('keeps product webhooks in step and zeroes stock on delete', async () => {
    await installMerchant(h, 223);
    await postWebhook(h, { event: 'product.updated', merchant: 223, created_at: stamp(), data: product(300, { quantity: 7 }) });
    await h.plane.worker.runOnce();
    const catalog = h.plane.tenants.catalogFor('223');
    expect(catalog.getItemByExternalId('salla_223', '300')?.stockCount).toBe(7);
    await postWebhook(h, { event: 'product.deleted', merchant: 223, created_at: stamp(), data: { id: 300 } });
    await h.plane.worker.runOnce();
    expect(catalog.getItemByExternalId('salla_223', '300')?.stockCount).toBe(0);
  });
});

describe('phone normalization (spec 03 §5.1)', () => {
  it('turns Salla phone shapes into E.164', () => {
    expect(normalizeSallaPhone('0551234567')).toBe('+966551234567');
    expect(normalizeSallaPhone('551234567', '+966')).toBe('+966551234567');
    expect(normalizeSallaPhone('+966 55 123-4567')).toBe('+966551234567');
    expect(normalizeSallaPhone('٠٥٥١٢٣٤٥٦٧')).toBe('+966551234567');
    expect(normalizeSallaPhone('501234567', '+971')).toBe('+971501234567');
    expect(normalizeSallaPhone(966551234567)).toBe('+966551234567');
  });

  it('returns null for numbers that cannot be phones', () => {
    for (const bad of ['', '123', 'abc', '1'.repeat(16), null, undefined]) expect(normalizeSallaPhone(bad)).toBeNull();
  });
});

describe('cart recovery (spec 03 §5, §8 cases 3 and 4)', () => {


  it('sends nothing when the customer orders before the reminder is due, even with a local phone format', async () => {
    await enableCarts(333);
    await postWebhook(h, cartPayload(333, 'c1', '+966551234567'));
    await h.plane.worker.runOnce();
    h.clock.now += 10 * MINUTE;
    await postWebhook(h, orderPayload(333, 9001, '0551234567'));
    await h.plane.worker.runOnce();
    h.clock.now += 40 * MINUTE;
    await h.plane.tick();
    expect(outbox(333)).toEqual([]);
    expect(h.plane.store.commerce.cart('333:c1')?.status).toBe('cancelled');
  });

  it('queues one approved template when due and credits an order within 72 hours', async () => {
    await enableCarts(334);
    await postWebhook(h, cartPayload(334, 'c2', '0551112222'));
    await h.plane.worker.runOnce();
    h.clock.now += 45 * MINUTE;
    await h.plane.tick();
    await h.plane.tick();
    const queued = outbox(334);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ mutationId: 'salla_cart_334_c2', kind: 'template', templateName: CART_TEMPLATE, phone: '+966551112222' });
    expect(queued[0]?.params).toEqual(['أحمد', 'عطر عود ملكي (+1)', 'https://oud.example/cart/c2']);
    h.clock.now += 75 * MINUTE;
    await postWebhook(h, orderPayload(334, 9002, '0551112222'));
    await h.plane.worker.runOnce();
    expect(h.plane.store.commerce.cart('334:c2')).toMatchObject({ status: 'converted', recoveredOrderId: '9002' });
    expect(h.plane.store.commerce.recoveredCarts('334', T0)).toEqual({ count: 1, revenueCents: 45_000 });
  });

  it('updates the scheduled reminder when the cart changes instead of queueing another', async () => {
    await enableCarts(335);
    await postWebhook(h, cartPayload(335, 'c3', '0553334444'));
    await postWebhook(h, cartPayload(335, 'c4', '0553334444', { total: { amount: 600, currency: 'SAR' } }));
    await h.plane.worker.runOnce();
    expect(h.plane.store.commerce.cart('335:c3')?.totalCents).toBe(60_000);
    expect(h.plane.store.commerce.cart('335:c4')).toBeUndefined();
  });

  it('holds a second reminder to the same customer for 24 hours', async () => {
    await enableCarts(336);
    await postWebhook(h, cartPayload(336, 'c5', '0555556666'));
    await h.plane.worker.runOnce();
    h.clock.now += 45 * MINUTE;
    await h.plane.tick();
    await postWebhook(h, cartPayload(336, 'c6', '0555556666'));
    await h.plane.worker.runOnce();
    expect(h.plane.store.commerce.cart('336:c6')?.status).toBe('suppressed');
    expect(outbox(336)).toHaveLength(1);
  });

  it('records why a cart is suppressed: feature off, opt-out, minimum value, inactive store', async () => {
    await installMerchant(h, 337);
    await postWebhook(h, cartPayload(337, 'c7', '0550000001'));
    h.plane.store.commerce.saveSettings('337', { cartRecoveryEnabled: true, cartMinTotalCents: 50_000 }, h.clock.now);
    await postWebhook(h, cartPayload(337, 'c8', '0550000002'));
    h.plane.store.commerce.optOut('337', '+966550000003', h.clock.now);
    await postWebhook(h, cartPayload(337, 'c9', '0550000003', { total: { amount: 900 } }));
    h.plane.store.setSubscription('337', 'expired', undefined, h.clock.now);
    await postWebhook(h, cartPayload(337, 'c10', '0550000004', { total: { amount: 900 } }));
    await h.plane.worker.runOnce();
    const reason = (id: string) => h.plane.store.commerce.cart(`337:${id}`)?.status;
    expect([reason('c7'), reason('c8'), reason('c9'), reason('c10')]).toEqual(['suppressed', 'suppressed', 'suppressed', 'suppressed']);
  });
});

describe('COD confirmation (spec 03 §6, §8 case 5)', () => {

  it('queues exactly one confirmation template for a COD order, even when Salla sends it twice', async () => {
    await enableCod(444);
    const payload = orderPayload(444, 7001, '0557778888', 'cod');
    await postWebhook(h, payload);
    await postWebhook(h, payload);
    await h.plane.worker.runOnce();
    const queued = h.plane.store.commerce.queuedOutbox('444', 10);
    expect(queued.map((message) => message.mutationId)).toEqual(['salla_cod_444_7001']);
    expect(queued[0]).toMatchObject({ templateName: COD_TEMPLATE, params: ['متجر العود', 'R7001', '450.00 SAR'] });
    expect(h.plane.tenants.ordersFor('444').getOrderByExternalId('salla_444', 'salla', '7001')?.status).toBe('pending');
  });

  it('records a tap once and tags the Salla order once, however many taps arrive', async () => {
    await enableCod(445);
    await postWebhook(h, orderPayload(445, 7002, '0559990000', 'cod'));
    await h.plane.worker.runOnce();
    const first = h.plane.orders.handleCodReply('445', '+966559990000', { payload: 'cod_confirm:7002' });
    const second = h.plane.orders.handleCodReply('445', '+966559990000', { payload: 'cod_confirm:7002' });
    const third = h.plane.orders.handleCodReply('445', '+966559990000', { text: 'تأكيد الطلب' });
    expect(first).toEqual({ outcome: 'recorded', decision: 'confirmed', orderId: '7002' });
    expect(second.outcome).toBe('repeat');
    expect(third.outcome).toBe('repeat');
    await h.plane.tick();
    await h.plane.tick();
    const tagCalls = h.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/orders/7002/tags'));
    expect(tagCalls).toHaveLength(1);
    expect(JSON.parse(tagCalls[0]?.body ?? '{}')).toEqual({ tag_name: COD_CONFIRM_TAG });
    expect(h.plane.store.commerce.cod('445:7002')?.state).toBe('confirmed');
  });

  it('keeps a failed tag owed and retries it on the next pass', async () => {
    await enableCod(446);
    await postWebhook(h, orderPayload(446, 7003, '0551230000', 'cod'));
    await h.plane.worker.runOnce();
    h.plane.orders.handleCodReply('446', '+966551230000', { text: 'إلغاء الطلب' });
    let fail = true;
    h.routes.push((url) => (url.pathname.endsWith('/orders/7003/tags') && fail ? new Response('down', { status: 503 }) : undefined));
    expect(await h.plane.orders.flushTags()).toBe(0);
    fail = false;
    h.routes.length = 0;
    h.routes.push((url) => (url.pathname.endsWith('/orders/7003/tags') ? Response.json({ success: true }) : undefined));
    expect(await h.plane.orders.flushTags()).toBe(1);
    expect(h.plane.store.commerce.cod('446:7003')?.state).toBe('cancelled_by_customer');
  });

  it('refuses a tap from another phone and tells nobody else about the order', async () => {
    await enableCod(447);
    await postWebhook(h, orderPayload(447, 7004, '0554440000', 'cod'));
    await h.plane.worker.runOnce();
    expect(h.plane.orders.handleCodReply('447', '+966550001111', { payload: 'cod_confirm:7004' }).outcome).toBe('no_match');
    expect(h.plane.orders.ordersForPhone('447', '+966550001111')).toEqual([]);
    expect(h.plane.orders.ordersForPhone('447', '+966554440000').map((order) => order.referenceId)).toEqual(['R7004']);
  });

  it('sends no COD prompt while the merchant has it off', async () => {
    await installMerchant(h, 448);
    await postWebhook(h, orderPayload(448, 7005, '0556660000', 'cod'));
    await h.plane.worker.runOnce();
    expect(h.plane.store.commerce.queuedOutbox('448', 10)).toEqual([]);
  });
});
