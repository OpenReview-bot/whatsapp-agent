import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  detectCashOnDelivery,
  normalizeCommercePayload,
  normalizePhoneToWhatsAppJid,
  verifyInboundWebhookHmac,
} from '../src/webhooks/normalizers';
import {
  buildActiveOrderContextNote,
  DEFAULT_EVENT_RULES,
  renderWebhookTemplate,
  selectTemplateForEvent,
} from '../src/webhooks/templates';

describe('inbound webhook phone normalizer', () => {
  test.each([
    ['055-123-4567', '966', '966551234567'],
    ['551234567', '966', '966551234567'],
    ['00966 50 987 6543', '966', '966509876543'],
    ['٠٥٥١٢٣٤٥٦٧', '966', '966551234567'],
    ['010 1234 5678', '20', '201012345678'],
    ['1012345678', '20', '201012345678'],
  ])('normalizes %s with country code %s to E.164 WhatsApp JID %s', (raw, cc, expected) => {
    expect(normalizePhoneToWhatsAppJid(raw, cc)).toEqual({
      ok: true,
      phoneE164: expected,
      chatId: `${expected}@s.whatsapp.net`,
    });
  });

  test.each([
    ['123', '966', 'invalid_phone_length'],
    ['abc-phone', '966', 'invalid_phone_characters'],
    ['', '966', 'missing_phone'],
    ['0551234567', '', 'missing_default_country_code'],
  ])('rejects invalid or unresolvable local number %s (%s)', (raw, cc, reason) => {
    expect(normalizePhoneToWhatsAppJid(raw, cc)).toEqual({ ok: false, reason });
  });
});

describe('commerce payload normalizers & COD detection', () => {
  test('normalizes Salla order and abandoned cart payloads', () => {
    const order = normalizeCommercePayload('salla', {
      event: 'order.created',
      data: {
        id: '901',
        reference_id: '1042',
        payment_method: 'cod',
        customer: { first_name: 'أحمد', last_name: 'العتيبي', mobile: '0551234567' },
        amounts: { total: { amount: 450, currency: 'SAR' } },
        items: [{ name: 'Cotton Hoodie', quantity: 2 }],
        shipping: { address: { city: 'Riyadh', street: 'Olaya' } },
      },
    });
    expect('error' in order).toBe(false);
    if (!('error' in order)) {
      expect(order.eventType).toBe('order.created');
      expect(order.externalId).toBe('901');
      expect(order.referenceNumber).toBe('1042');
      expect(order.isCashOnDelivery).toBe(true);
      expect(order.totalAmount).toBe(450);
      expect(order.currency).toBe('SAR');
      expect(order.itemsSummary).toBe('2x Cotton Hoodie');
      expect(order.shippingAddress).toBe('Olaya, Riyadh');
    }

    const cart = normalizeCommercePayload('salla', {
      event: 'abandoned.cart',
      data: {
        id: 'cart-7',
        customer: { name: 'Lama', mobile: '0500001111' },
        total: 120,
        checkout_url: 'https://store.example/c/7',
      },
    });
    expect('error' in cart).toBe(false);
    if (!('error' in cart)) {
      expect(cart.eventType).toBe('cart.abandoned');
      expect(cart.checkoutOrTrackingUrl).toBe('https://store.example/c/7');
    }
  });

  test('normalizes Zid, Shopify, WooCommerce, and Generic payloads', () => {
    const zid = normalizeCommercePayload('zid', {
      event: 'order.created',
      order: {
        id: 'z-1',
        code: 'Z-100',
        payment: { method: { name: 'الدفع عند الاستلام', code: 'cash' } },
        customer: { name: 'سارة', mobile: '0509876543' },
        order_total: 299,
        currency_code: 'SAR',
        products: [{ name: 'Abaya', quantity: 1 }],
      },
    });
    expect('error' in zid).toBe(false);
    if (!('error' in zid)) {
      expect(zid.isCashOnDelivery).toBe(true);
      expect(zid.referenceNumber).toBe('Z-100');
    }

    const shopify = normalizeCommercePayload(
      'shopify',
      {
        id: 55,
        name: '#55',
        currency: 'SAR',
        total_price: '320.00',
        payment_gateway_names: ['Cash on Delivery (COD)'],
        customer: { first_name: 'Omar', last_name: 'Ali', phone: '+966551112233' },
        line_items: [{ title: 'Shirt', quantity: 1, variant_title: 'M' }],
      },
      { 'x-shopify-topic': 'orders/fulfilled' },
    );
    expect('error' in shopify).toBe(false);
    if (!('error' in shopify)) {
      expect(shopify.eventType).toBe('order.shipped');
      expect(shopify.isCashOnDelivery).toBe(true);
      expect(shopify.itemsSummary).toBe('1x Shirt (M)');
    }

    const woo = normalizeCommercePayload('woocommerce', {
      id: 88,
      number: '88',
      status: 'completed',
      currency: 'EGP',
      total: '1250.00',
      payment_method: 'bacs',
      billing: { first_name: 'Karim', last_name: 'Adel', phone: '01012345678', city: 'Cairo' },
      line_items: [{ name: 'Shoes', quantity: 1 }],
    });
    expect('error' in woo).toBe(false);
    if (!('error' in woo)) {
      expect(woo.eventType).toBe('order.shipped');
      expect(woo.isCashOnDelivery).toBe(false);
    }

    const generic = normalizeCommercePayload('generic', {
      eventType: 'order.created',
      externalId: 'G-1',
      referenceNumber: '#G-1',
      customerName: 'Noura',
      customerPhone: '0551234567',
      totalAmount: 199,
      currency: 'SAR',
      paymentMethod: 'cash_on_delivery',
    });
    expect('error' in generic).toBe(false);
    if (!('error' in generic)) {
      expect(generic.isCashOnDelivery).toBe(true);
      expect(generic.externalId).toBe('G-1');
    }
  });

  test('verifies HMAC signatures in constant time and renders COD templates/context', () => {
    const raw = '{"hello":"world"}';
    const secret = 'test-hmac-secret-value';
    const shopifySig = createHmac('sha256', secret).update(raw, 'utf8').digest('base64');
    expect(verifyInboundWebhookHmac('shopify', secret, raw, { 'x-shopify-hmac-sha256': shopifySig })).toBe(true);
    expect(verifyInboundWebhookHmac('shopify', secret, raw, { 'x-shopify-hmac-sha256': 'invalid' })).toBe(false);

    const sallaSig = createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
    expect(verifyInboundWebhookHmac('salla', secret, raw, { 'x-salla-signature': `sha256=${sallaSig}` })).toBe(true);
    expect(detectCashOnDelivery('الدفع عند الاستلام')).toBe(true);

    const rule = DEFAULT_EVENT_RULES['order.created'];
    expect(rule).toBeDefined();
    if (!rule) return;
    const event = {
      eventType: 'order.created' as const,
      externalId: '1042',
      referenceNumber: '#1042',
      customerName: 'أحمد',
      customerPhone: '966551234567',
      totalAmount: 450,
      currency: 'SAR',
      isCashOnDelivery: true,
      itemsSummary: '2x Hoodie',
    };
    const rendered = renderWebhookTemplate(selectTemplateForEvent(rule, event, 'ar'), event);
    expect(rendered).toContain('#1042');
    expect(rendered).toContain('تأكيد');
    const contextNote = buildActiveOrderContextNote(event, rendered);
    expect(contextNote.startsWith('[SYSTEM EVENT CONTEXT]:')).toBe(true);
    expect(contextNote).toContain('COD (Cash on Delivery)');
  });
});
