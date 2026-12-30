/**
 * #1044: store order sync adapters for Shopify, WooCommerce and Salla.
 *
 * Each platform signs and shapes its order webhooks differently: Shopify and
 * WooCommerce sign the raw body with base64 HMAC-SHA256, Salla with hex; the
 * order total, status, phone and delivery id all live under platform fields.
 * These adapters stay off until `WA_STORE_PLATFORM_ADAPTERS=1`; with the flag
 * off the providers fall back to the generic adapter exactly as before.
 *
 * Zid is not here: its webhooks carry no signature, and this intake requires one.
 */
import { isRecord } from '../mcp/records';
import { parseFeedPriceToCents } from './catalog-feed';
import type { SalesOrderStatus } from './types';
import type { StoreOrderInput } from './orders-store';
import type { ParsedStoreEvent, StoreAdapter, StoreWebhookHeaders } from './store-webhooks';

export const STORE_PLATFORM_ADAPTERS_FLAG = 'WA_STORE_PLATFORM_ADAPTERS';

/** Platform providers the flag turns on, in the order the dashboard lists them. */
export const PLATFORM_STORE_PROVIDERS = ['shopify', 'woocommerce', 'salla'] as const;

export function storePlatformAdaptersEnabled(env: Record<string, string | undefined>): boolean {
  return env[STORE_PLATFORM_ADAPTERS_FLAG] === '1';
}

/** WooCommerce sends this unsigned form body once, when the owner saves the webhook. */
const WOOCOMMERCE_PING = /^webhook_id=\d{1,20}$/;

export function isWooCommercePing(rawBody: string): boolean {
  return WOOCOMMERCE_PING.test(rawBody.trim());
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function header(headers: StoreWebhookHeaders | undefined, name: string): string | undefined {
  const value = headers?.[name];
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function fullName(...parts: Array<string | undefined>): string | undefined {
  return parts.filter(Boolean).join(' ').trim() || undefined;
}

function positiveQty(raw: unknown): number {
  const qty = typeof raw === 'string' ? Number(raw) : raw;
  return typeof qty === 'number' && Number.isSafeInteger(qty) && qty > 0 ? qty : 1;
}

function lineItems(raw: unknown, price: (item: Record<string, unknown>) => unknown): StoreOrderInput['items'] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).slice(0, 100).map((item) => ({
    sku: text(item.sku ?? item.product_id ?? item.id),
    name: text(item.name ?? item.title) ?? 'item',
    qty: positiveQty(item.quantity),
    priceCents: parseFeedPriceToCents(price(item), 'price') ?? 0,
  }));
}

function ignore(eventId: string, eventType: string, reason: string): ParsedStoreEvent {
  return { eventId, eventType, kind: 'ignore', ignoreReason: reason };
}

// --- Shopify -----------------------------------------------------------------

function shopifyStatus(order: Record<string, unknown>): SalesOrderStatus {
  if (text(order.cancelled_at)) return 'cancelled';
  const financial = text(order.financial_status)?.toLowerCase();
  if (financial === 'refunded') return 'refunded';
  if (financial === 'voided') return 'cancelled';
  if (text(order.fulfillment_status)?.toLowerCase() === 'fulfilled') return 'shipped';
  if (financial === 'paid' || financial === 'partially_refunded' || financial === 'partially_paid') return 'paid';
  return 'pending';
}

const shopifyAdapter: StoreAdapter = {
  provider: 'shopify',
  signatureHeader: 'x-shopify-hmac-sha256',
  signatureEncoding: 'base64',
  parseEvent(order, headers) {
    const eventType = header(headers, 'x-shopify-topic') ?? 'orders/updated';
    const externalId = text(order.id);
    const delivery = header(headers, 'x-shopify-webhook-id');
    const eventId = `shopify:${delivery ?? `${eventType}:${externalId ?? 'unknown'}:${text(order.updated_at) ?? ''}`}`;
    if (!eventType.startsWith('orders/')) return ignore(eventId, eventType, 'Not an order topic');
    if (!externalId) return ignore(eventId, eventType, 'Order has no id');
    const customer = record(order.customer);
    const shipping = record(order.shipping_address);
    const billing = record(order.billing_address);
    const orderNumber = text(order.name)?.replace(/^#/, '') ?? text(order.order_number);
    return {
      eventId, eventType, kind: 'order',
      order: {
        provider: 'shopify', externalId,
        ...(orderNumber && orderNumber !== externalId ? { orderNumber } : {}),
        status: shopifyStatus(order),
        totalCents: parseFeedPriceToCents(order.total_price, 'total') ?? 0,
        currency: text(order.currency) ?? 'EGP',
        customerName: fullName(text(customer.first_name), text(customer.last_name)) ?? text(shipping.name) ?? text(billing.name),
        phone: text(customer.phone ?? order.phone ?? shipping.phone ?? billing.phone),
        items: lineItems(order.line_items, (item) => item.price),
      },
    };
  },
};

// --- WooCommerce -------------------------------------------------------------

const WOO_STATUS: Record<string, SalesOrderStatus> = {
  processing: 'paid', completed: 'shipped', cancelled: 'cancelled', refunded: 'refunded',
};

const wooCommerceAdapter: StoreAdapter = {
  provider: 'woocommerce',
  signatureHeader: 'x-wc-webhook-signature',
  signatureEncoding: 'base64',
  parseEvent(order, headers) {
    const eventType = header(headers, 'x-wc-webhook-topic') ?? 'order.updated';
    const externalId = text(order.id);
    const delivery = header(headers, 'x-wc-webhook-delivery-id');
    const eventId = `woocommerce:${delivery ?? `${eventType}:${externalId ?? 'unknown'}:${text(order.date_modified_gmt) ?? text(order.status) ?? ''}`}`;
    if (!eventType.startsWith('order.')) return ignore(eventId, eventType, 'Not an order topic');
    if (eventType === 'order.deleted') return ignore(eventId, eventType, 'Deleted orders are not synced');
    if (!externalId) return ignore(eventId, eventType, 'Order has no id');
    const billing = record(order.billing);
    const shipping = record(order.shipping);
    const orderNumber = text(order.number);
    return {
      eventId, eventType, kind: 'order',
      order: {
        provider: 'woocommerce', externalId,
        ...(orderNumber && orderNumber !== externalId ? { orderNumber } : {}),
        status: WOO_STATUS[text(order.status)?.toLowerCase() ?? ''] ?? 'pending',
        totalCents: parseFeedPriceToCents(order.total, 'total') ?? 0,
        currency: text(order.currency) ?? 'EGP',
        customerName: fullName(text(billing.first_name), text(billing.last_name)),
        phone: text(billing.phone ?? shipping.phone),
        items: lineItems(order.line_items, (item) => item.price),
      },
    };
  },
};

// --- Salla -------------------------------------------------------------------

const SALLA_STATUS: Record<string, SalesOrderStatus> = {
  completed: 'fulfilled', delivering: 'shipped', shipped: 'shipped', delivered: 'delivered',
  canceled: 'cancelled', cancelled: 'cancelled', refunded: 'refunded',
};

function sallaStatus(data: Record<string, unknown>): SalesOrderStatus {
  const slug = text(record(data.status).slug)?.toLowerCase() ?? '';
  // In progress means accepted; a cash-on-delivery order is still unpaid then.
  if (slug === 'in_progress') return text(data.payment_method)?.toLowerCase() === 'cod' ? 'pending' : 'paid';
  return SALLA_STATUS[slug] ?? 'pending';
}

function sallaPhone(customer: Record<string, unknown>): string | undefined {
  const mobile = text(customer.mobile);
  if (!mobile) return text(customer.phone);
  if (mobile.startsWith('+')) return mobile;
  const code = text(customer.mobile_code)?.replace(/^\+?/, '+');
  return code ? `${code}${mobile.replace(/^0+/, '')}` : mobile;
}

const sallaAdapter: StoreAdapter = {
  provider: 'salla',
  signatureHeader: 'x-salla-signature',
  parseEvent(payload) {
    const eventType = text(payload.event) ?? 'order.updated';
    const data = record(payload.data);
    const externalId = text(data.id);
    const slug = text(record(data.status).slug) ?? '';
    const eventId = `salla:${eventType}:${externalId ?? 'unknown'}:${slug}:${text(payload.created_at) ?? ''}`;
    if (!eventType.startsWith('order.')) return ignore(eventId, eventType, 'Not an order event');
    if (!externalId) return ignore(eventId, eventType, 'Order has no id');
    const customer = record(data.customer);
    const total = record(record(data.amounts).total);
    const orderNumber = text(data.reference_id);
    return {
      eventId, eventType, kind: 'order',
      order: {
        provider: 'salla', externalId,
        ...(orderNumber && orderNumber !== externalId ? { orderNumber } : {}),
        status: sallaStatus(data),
        totalCents: parseFeedPriceToCents(total.amount ?? data.total, 'total') ?? 0,
        currency: text(total.currency ?? data.currency) ?? 'SAR',
        customerName: fullName(text(customer.first_name), text(customer.last_name)) ?? text(customer.name),
        phone: sallaPhone(customer),
        items: lineItems(data.items, (item) => record(record(item.amounts).price_without_tax).amount ?? record(item.price).amount ?? item.price),
      },
    };
  },
};

export const PLATFORM_STORE_ADAPTERS: Readonly<Record<string, StoreAdapter>> = {
  shopify: shopifyAdapter,
  woocommerce: wooCommerceAdapter,
  salla: sallaAdapter,
};
