import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../mcp/records';
import type {
  NormalizedCommerceEvent,
  NormalizedEventType,
  WebhookSourceType,
} from './inbound-webhook-types';

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const COD_KEYWORDS = [
  'cod',
  'cash_on_delivery',
  'cash on delivery',
  'cash-on-delivery',
  'الدفع عند الاستلام',
  'دفع عند الاستلام',
  'عند الاستلام',
  'كاش',
];

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function asAmount(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (isRecord(value)) return asAmount(value.amount ?? value.value);
  return undefined;
}

function toAsciiDigits(input: string): string {
  let out = '';
  for (const ch of input) {
    const idx = ARABIC_INDIC_DIGITS.indexOf(ch);
    out += idx >= 0 ? String(idx) : ch;
  }
  return out;
}

export type PhoneNormalizeResult =
  | { ok: true; phoneE164: string; chatId: string }
  | { ok: false; reason: string };

export function normalizePhoneToWhatsAppJid(
  rawPhone: string,
  defaultCountryCode?: string,
): PhoneNormalizeResult {
  if (typeof rawPhone !== 'string' || !rawPhone.trim()) {
    return { ok: false, reason: 'missing_phone' };
  }
  const ascii = toAsciiDigits(rawPhone.trim());
  let digits = ascii.replace(/[\s\-()+.]/g, '');
  if (!/^\d+$/.test(digits)) {
    return { ok: false, reason: 'invalid_phone_characters' };
  }
  if (digits.startsWith('00')) digits = digits.slice(2);

  const cc = (
    defaultCountryCode ??
    process.env.DEFAULT_WEBHOOK_COUNTRY_CODE ??
    process.env.WHATSAPP_DEFAULT_CALLING_CODE ??
    ''
  ).replace(/\D/g, '');
  if (cc === '966') {
    if (digits.length === 10 && digits.startsWith('05')) digits = `966${digits.slice(1)}`;
    else if (digits.length === 9 && digits.startsWith('5')) digits = `966${digits}`;
  } else if (cc === '20') {
    if (digits.length === 11 && digits.startsWith('01')) digits = `20${digits.slice(1)}`;
    else if (digits.length === 10 && digits.startsWith('1')) digits = `20${digits}`;
  } else if (cc && digits.startsWith('0') && digits.length <= 12) {
    digits = `${cc}${digits.slice(1)}`;
  } else if (!cc && digits.startsWith('0')) {
    return { ok: false, reason: 'missing_default_country_code' };
  }

  if (digits.length < 7 || digits.length > 15) {
    return { ok: false, reason: 'invalid_phone_length' };
  }
  return { ok: true, phoneE164: digits, chatId: `${digits}@s.whatsapp.net` };
}

export function detectCashOnDelivery(
  paymentMethod?: string,
  raw?: Record<string, unknown>,
): boolean {
  if (raw && (raw.is_cod === true || raw.isCashOnDelivery === true)) return true;
  if (!paymentMethod) return false;
  const lowered = paymentMethod.trim().toLowerCase();
  return COD_KEYWORDS.some((keyword) => lowered.includes(keyword));
}

function constantTimeStringMatch(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function verifyInboundWebhookHmac(
  sourceType: WebhookSourceType,
  secret: string,
  rawBody: string,
  headers?: Record<string, string | undefined>,
): boolean {
  if (!secret.trim()) return false;
  if (sourceType === 'shopify') {
    const provided = getHeader(headers, 'x-shopify-hmac-sha256');
    if (!provided) return false;
    const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
    return constantTimeStringMatch(expected, provided);
  }
  if (sourceType === 'woocommerce') {
    const provided = getHeader(headers, 'x-wc-webhook-signature');
    if (!provided) return false;
    const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
    return constantTimeStringMatch(expected, provided);
  }
  const providedRaw =
    getHeader(headers, 'x-salla-signature') ??
    getHeader(headers, 'x-zid-signature') ??
    getHeader(headers, 'x-webhook-signature') ??
    getHeader(headers, 'x-hub-signature-256');
  if (!providedRaw) return false;
  const providedHex = providedRaw.toLowerCase().replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return constantTimeStringMatch(expectedHex, providedHex);
}

function formatItemsList(items: unknown): string | undefined {
  if (!Array.isArray(items)) return undefined;
  const parts: string[] = [];
  for (const entry of items.slice(0, 10)) {
    if (!isRecord(entry)) continue;
    const qty = asText(entry.quantity ?? entry.qty ?? entry.count) ?? '1';
    const name = asText(entry.name ?? entry.title ?? entry.product_name) ?? 'Item';
    const variant = asText(entry.variant_title ?? entry.variant);
    parts.push(`${qty}x ${name}${variant ? ` (${variant})` : ''}`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function formatAddress(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (!isRecord(raw)) return undefined;
  const parts = [asText(raw.street ?? raw.address1), asText(raw.city), asText(raw.country)]
    .filter((item): item is string => Boolean(item));
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function joinName(first?: string, last?: string, fallback?: string): string | undefined {
  const combined = [first, last].filter(Boolean).join(' ').trim();
  return combined || fallback || undefined;
}

function mapEventType(raw?: string): NormalizedEventType {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return 'order.created';
  if (value.includes('abandoned') || value.includes('checkout')) return 'cart.abandoned';
  if (value.includes('shipped') || value.includes('fulfilled') || value.includes('dispatched')) return 'order.shipped';
  if (value.includes('order.created') || value.includes('orders/create')) return 'order.created';
  if (value.includes('order.updated') || value.includes('orders/updated')) return 'order.updated';
  return 'custom';
}

export function normalizeGenericEvent(
  payload: Record<string, unknown>,
): NormalizedCommerceEvent | { error: string } {
  const externalId = asText(payload.externalId ?? payload.order_id ?? payload.orderId ?? payload.id);
  const customerPhone = asText(payload.customerPhone ?? payload.phone ?? payload.mobile);
  if (!externalId) return { error: 'Missing externalId / order_id' };
  if (!customerPhone) return { error: 'Missing customerPhone / phone' };
  const paymentMethod = asText(payload.paymentMethod ?? payload.payment_method);
  const event: NormalizedCommerceEvent = {
    eventType: mapEventType(asText(payload.eventType ?? payload.event ?? payload.type)),
    externalId,
    customerPhone,
    isCashOnDelivery: detectCashOnDelivery(paymentMethod, payload),
  };
  const referenceNumber = asText(payload.referenceNumber ?? payload.orderNumber ?? payload.reference_id);
  if (referenceNumber) event.referenceNumber = referenceNumber;
  const customerName = asText(payload.customerName ?? payload.customer_name ?? payload.name);
  if (customerName) event.customerName = customerName;
  const currency = asText(payload.currency);
  if (currency) event.currency = currency;
  const totalAmount = asAmount(payload.totalAmount ?? payload.total ?? payload.amount);
  if (totalAmount !== undefined) event.totalAmount = totalAmount;
  if (paymentMethod) event.paymentMethod = paymentMethod;
  const itemsSummary = asText(payload.itemsSummary) ?? formatItemsList(payload.items ?? payload.line_items);
  if (itemsSummary) event.itemsSummary = itemsSummary;
  const url = asText(payload.checkoutOrTrackingUrl ?? payload.tracking_url ?? payload.checkout_url);
  if (url) event.checkoutOrTrackingUrl = url;
  const address = formatAddress(payload.shippingAddress ?? payload.shipping_address);
  if (address) event.shippingAddress = address;
  return event;
}

export function normalizeSallaEvent(
  payload: Record<string, unknown>,
): NormalizedCommerceEvent | { error: string } {
  const data = isRecord(payload.data) ? payload.data : payload;
  const customer = isRecord(data.customer) ? data.customer : {};
  const amounts = isRecord(data.amounts) ? data.amounts : {};
  const totalObj = isRecord(amounts.total) ? amounts.total : undefined;
  const urls = isRecord(data.urls) ? data.urls : {};
  const shipping = isRecord(data.shipping) ? data.shipping : {};

  const externalId = asText(data.id ?? data.cart_id ?? data.reference_id);
  const customerPhone = asText(customer.mobile ?? customer.phone ?? data.mobile ?? data.phone);
  if (!externalId) return { error: 'Missing Salla order/cart id' };
  if (!customerPhone) return { error: 'Missing Salla customer phone' };

  const paymentMethod = asText(data.payment_method);
  const rawEvent = asText(payload.event);
  const eventType = rawEvent === 'abandoned.cart' ? 'cart.abandoned' : mapEventType(rawEvent);
  const event: NormalizedCommerceEvent = {
    eventType,
    externalId,
    customerPhone,
    referenceNumber: asText(data.reference_id) ?? `#${externalId}`,
    isCashOnDelivery: detectCashOnDelivery(paymentMethod, data),
  };
  const name = joinName(asText(customer.first_name), asText(customer.last_name), asText(customer.name));
  if (name) event.customerName = name;
  const totalAmount = asAmount(totalObj?.amount ?? data.total);
  if (totalAmount !== undefined) event.totalAmount = totalAmount;
  const currency = asText(totalObj?.currency ?? data.currency) ?? 'SAR';
  event.currency = currency;
  if (paymentMethod) event.paymentMethod = paymentMethod;
  const items = formatItemsList(data.items ?? data.products);
  if (items) event.itemsSummary = items;
  const url = asText(data.checkout_url ?? urls.tracking ?? urls.customer);
  if (url) event.checkoutOrTrackingUrl = url;
  const address = formatAddress(shipping.address ?? data.shipping_address);
  if (address) event.shippingAddress = address;
  return event;
}

export function normalizeZidEvent(
  payload: Record<string, unknown>,
): NormalizedCommerceEvent | { error: string } {
  const order = isRecord(payload.order) ? payload.order : payload;
  const customer = isRecord(order.customer) ? order.customer : {};
  const payment = isRecord(order.payment) ? order.payment : {};
  const paymentMethodObj = isRecord(payment.method) ? payment.method : {};
  const shipping = isRecord(order.shipping) ? order.shipping : {};

  const externalId = asText(order.id ?? order.code ?? order.cart_id);
  const customerPhone = asText(customer.mobile ?? customer.phone ?? order.mobile ?? order.phone);
  if (!externalId) return { error: 'Missing Zid order/cart id' };
  if (!customerPhone) return { error: 'Missing Zid customer phone' };

  const paymentMethod = asText(paymentMethodObj.code ?? paymentMethodObj.name ?? order.payment_method);
  const event: NormalizedCommerceEvent = {
    eventType: mapEventType(asText(payload.event ?? order.status)),
    externalId,
    customerPhone,
    referenceNumber: asText(order.code) ?? `#${externalId}`,
    isCashOnDelivery: detectCashOnDelivery(
      [paymentMethod, asText(paymentMethodObj.name)].filter(Boolean).join(' '),
      order,
    ),
  };
  const name = asText(customer.name) ?? joinName(asText(customer.first_name), asText(customer.last_name));
  if (name) event.customerName = name;
  const totalAmount = asAmount(order.order_total ?? order.total);
  if (totalAmount !== undefined) event.totalAmount = totalAmount;
  const currency = asText(order.currency_code ?? order.currency) ?? 'SAR';
  event.currency = currency;
  if (paymentMethod) event.paymentMethod = paymentMethod;
  const items = formatItemsList(order.products ?? order.items);
  if (items) event.itemsSummary = items;
  const url = asText(order.checkout_url ?? order.tracking_url ?? shipping.tracking_url);
  if (url) event.checkoutOrTrackingUrl = url;
  const address = formatAddress(shipping.address ?? order.shipping_address);
  if (address) event.shippingAddress = address;
  return event;
}

export function normalizeShopifyEvent(
  payload: Record<string, unknown>,
  topicHeader?: string,
): NormalizedCommerceEvent | { error: string } {
  const customer = isRecord(payload.customer) ? payload.customer : {};
  const shippingAddr = isRecord(payload.shipping_address) ? payload.shipping_address : {};
  const billingAddr = isRecord(payload.billing_address) ? payload.billing_address : {};
  const externalId = asText(payload.id ?? payload.token);
  const customerPhone = asText(
    customer.phone ?? shippingAddr.phone ?? billingAddr.phone ?? payload.phone,
  );
  if (!externalId) return { error: 'Missing Shopify order/checkout id' };
  if (!customerPhone) return { error: 'Missing Shopify customer phone' };

  const gateways = Array.isArray(payload.payment_gateway_names)
    ? payload.payment_gateway_names.filter((g): g is string => typeof g === 'string').join(', ')
    : asText(payload.gateway);
  const event: NormalizedCommerceEvent = {
    eventType: mapEventType(topicHeader ?? asText(payload.topic ?? payload.event)),
    externalId,
    customerPhone,
    referenceNumber: asText(payload.name) ?? (asText(payload.order_number) ? `#${asText(payload.order_number)}` : `#${externalId}`),
    isCashOnDelivery: detectCashOnDelivery(gateways, payload),
  };
  const name = joinName(
    asText(customer.first_name ?? shippingAddr.first_name),
    asText(customer.last_name ?? shippingAddr.last_name),
    asText(shippingAddr.name),
  );
  if (name) event.customerName = name;
  const totalAmount = asAmount(payload.total_price ?? payload.subtotal_price);
  if (totalAmount !== undefined) event.totalAmount = totalAmount;
  const currency = asText(payload.currency);
  if (currency) event.currency = currency;
  if (gateways) event.paymentMethod = gateways;
  const items = formatItemsList(payload.line_items);
  if (items) event.itemsSummary = items;
  const url = asText(payload.abandoned_checkout_url ?? payload.order_status_url);
  if (url) event.checkoutOrTrackingUrl = url;
  const address = formatAddress(shippingAddr);
  if (address) event.shippingAddress = address;
  return event;
}

export function normalizeWooCommerceEvent(
  payload: Record<string, unknown>,
  topicHeader?: string,
): NormalizedCommerceEvent | { error: string } {
  const billing = isRecord(payload.billing) ? payload.billing : {};
  const shipping = isRecord(payload.shipping) ? payload.shipping : {};
  const externalId = asText(payload.id ?? payload.order_id);
  const customerPhone = asText(billing.phone ?? shipping.phone ?? payload.phone);
  if (!externalId) return { error: 'Missing WooCommerce order id' };
  if (!customerPhone) return { error: 'Missing WooCommerce billing phone' };

  const status = asText(payload.status)?.toLowerCase();
  const topic = topicHeader ?? asText(payload.topic ?? payload.event);
  const inferredEvent =
    status === 'shipped' || status === 'completed'
      ? 'order.shipped'
      : mapEventType(topic);
  const paymentMethod = asText(payload.payment_method ?? payload.payment_method_title);
  const event: NormalizedCommerceEvent = {
    eventType: inferredEvent,
    externalId,
    customerPhone,
    referenceNumber: asText(payload.number) ? `#${String(payload.number)}` : `#${externalId}`,
    isCashOnDelivery: detectCashOnDelivery(
      [paymentMethod, asText(payload.payment_method_title)].filter(Boolean).join(' '),
      payload,
    ),
  };
  const name = joinName(asText(billing.first_name), asText(billing.last_name));
  if (name) event.customerName = name;
  const totalAmount = asAmount(payload.total);
  if (totalAmount !== undefined) event.totalAmount = totalAmount;
  const currency = asText(payload.currency);
  if (currency) event.currency = currency;
  if (paymentMethod) event.paymentMethod = paymentMethod;
  const items = formatItemsList(payload.line_items);
  if (items) event.itemsSummary = items;
  const url = asText(payload.checkout_payment_url ?? payload.tracking_url);
  if (url) event.checkoutOrTrackingUrl = url;
  const address = formatAddress(Object.keys(shipping).length > 0 ? shipping : billing);
  if (address) event.shippingAddress = address;
  return event;
}

export function normalizeCommercePayload(
  sourceType: WebhookSourceType,
  payload: Record<string, unknown>,
  headers?: Record<string, string | undefined>,
): NormalizedCommerceEvent | { error: string } {
  switch (sourceType) {
    case 'salla':
      return normalizeSallaEvent(payload);
    case 'zid':
      return normalizeZidEvent(payload);
    case 'shopify':
      return normalizeShopifyEvent(payload, getHeader(headers, 'x-shopify-topic'));
    case 'woocommerce':
      return normalizeWooCommerceEvent(payload, getHeader(headers, 'x-wc-webhook-topic'));
    default:
      return normalizeGenericEvent(payload);
  }
}
