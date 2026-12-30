import { estimatedDelivery, type DeliveryEstimateWindow } from './delivery-estimate';
/**
 * #464: signed store webhook intake. The shape follows the DeskcommCRM
 * store integration: verify the raw-body HMAC first, log the event
 * idempotently, acknowledge fast, and let a worker turn events into orders.
 * A generic adapter covers any store that posts a full order payload;
 * Nuvemshop/Tiendanube gets a concrete adapter for its event names and
 * order shape. Nuvemshop's id-only deliveries (no embedded order) are
 * fetched from the store API when the owner saved store API credentials
 * (#464); otherwise they are logged as ignored with the credentials reason.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { normalizePhoneToChatId } from '../crm/csv';
import { isRecord } from '../mcp/records';
import { describeError, logEvent } from '../observability/safe-log';
import { ErasedStoreOrderError, ID_ONLY_IGNORE_REASON, type SalesOrdersStore, type StoreOrderInput } from './orders-store';
import type { SalesPipelineStore } from './pipeline-store';
import { parseFeedPriceToCents } from './catalog-feed';
import { capturedPaymentTime } from './payment-evidence';
import type { SalesDialect, SalesOrder, SalesOrderStatus } from './types';
import { FETCHABLE_STORE_PROVIDERS, STORE_CREDENTIAL_KEY_ENV, StoreCredentialError, fetchStoreOrder, openStoreToken } from './store-credentials';
import { PLATFORM_STORE_ADAPTERS, PLATFORM_STORE_PROVIDERS, isWooCommercePing, storePlatformAdaptersEnabled } from './store-platform-adapters';

export const MAX_STORE_WEBHOOK_BYTES = 256 * 1024;

/** #1050: waits before trying a store API fetch again; after the last one the event fails. */
export const STORE_EVENT_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;

/** A store API failure that can pass on its own: the store was down, slow or rate limiting. */
function isPassingStoreFailure(error: unknown): error is StoreCredentialError {
  return error instanceof StoreCredentialError && (error.code === 'store_api_unavailable' || error.code === 'store_api_rate_limited');
}

export type StoreSignatureEncoding = 'hex' | 'base64';

/**
 * Constant-time HMAC-SHA256 verification over the raw body. Hex accepts
 * `sha256=<hex>` (GitHub/generic style) or a bare hex digest (Nuvemshop,
 * Salla); base64 is what Shopify and WooCommerce send (#1044). Digests are
 * compared as fixed-length hashes so a malformed signature cannot leak
 * length through timing.
 */
export function verifyStoreWebhookSignature(
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
  encoding: StoreSignatureEncoding = 'hex'
): boolean {
  if (!secret || typeof signature !== 'string' || !signature.trim()) return false;
  const provided = encoding === 'hex'
    ? signature.trim().toLowerCase().replace(/^sha256=/, '')
    : signature.trim();
  const shape = encoding === 'hex' ? /^[0-9a-f]{64}$/ : /^[A-Za-z0-9+/]{43}=$/;
  if (!shape.test(provided)) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest(encoding);
  return timingSafeEqual(
    createHash('sha256').update(expected).digest(),
    createHash('sha256').update(provided).digest()
  );
}

/** Lower-cased request headers, for adapters that read the topic or delivery id from them. */
export type StoreWebhookHeaders = Readonly<Record<string, string | undefined>>;

export type StoreEventKind = 'order' | 'ignore';

export interface ParsedStoreEvent {
  eventId: string;
  eventType: string;
  kind: StoreEventKind;
  order?: StoreOrderInput;
  ignoreReason?: string;
  /** Resource id for ignored deliveries that still name an order (id-only feeds). */
  externalId?: string;
}

export interface StoreAdapter {
  provider: string;
  /** Header carrying the HMAC signature for this provider. */
  signatureHeader: string;
  /** How the provider encodes the digest; hex when unset. */
  signatureEncoding?: StoreSignatureEncoding;
  parseEvent(payload: Record<string, unknown>, headers?: StoreWebhookHeaders): ParsedStoreEvent;
}

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function mapOrderStatus(raw: string | undefined): SalesOrderStatus {
  const text = (raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['paid', 'payment_approved', 'approved', 'completed', 'complete'].includes(text)) return 'paid';
  if (['fulfilled', 'prepared', 'ready'].includes(text)) return 'fulfilled';
  if (['shipped', 'in_transit', 'dispatched'].includes(text)) return 'shipped';
  if (['delivered', 'received'].includes(text)) return 'delivered';
  if (['cancelled', 'canceled', 'voided'].includes(text)) return 'cancelled';
  if (['refunded', 'refund'].includes(text)) return 'refunded';
  return 'pending';
}

function parseOrderItems(raw: unknown): StoreOrderInput['items'] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).slice(0, 100).map((entry) => {
    const qtyRaw = entry.qty ?? entry.quantity ?? entry.count;
    const priceRaw = entry.price_cents ?? entry.priceCents ?? entry.price ?? entry.unit_price;
    // parseFeedPriceToCents reads only a snake_case `_cents` key as minor units, so camelCase maps to it.
    const priceKey = entry.price_cents !== undefined || entry.priceCents !== undefined ? 'price_cents' : 'price';
    return {
      sku: asText(entry.sku ?? entry.product_id ?? entry.id),
      name: asText(entry.name ?? entry.title) ?? 'item',
      qty: typeof qtyRaw === 'number' && Number.isSafeInteger(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1,
      priceCents: parseFeedPriceToCents(priceRaw, priceKey) ?? 0,
    };
  });
}

function parseGenericOrder(order: Record<string, unknown>, provider: string, eventType: string): StoreOrderInput | undefined {
  const externalId = asText(order.id ?? order.order_id ?? order.external_id);
  if (!externalId) return undefined;
  const customer = isRecord(order.customer) ? order.customer : {};
  const totalRaw = order.total_cents ?? order.totalCents ?? order.total ?? order.amount;
  const totalKey = order.total_cents !== undefined || order.totalCents !== undefined ? 'total_cents' : 'total';
  const statusHint = asText(order.status ?? order.payment_status) ?? eventType.split(/[./]/).pop();
  // #943: Shopify's order_number/name and Nuvemshop's number are what the customer sees.
  const orderNumber = asText(order.order_number ?? order.number ?? order.name)?.replace(/^#/, '');
  return {
    provider,
    externalId,
    ...(orderNumber && orderNumber !== externalId ? { orderNumber } : {}),
    status: mapOrderStatus(statusHint),
    totalCents: parseFeedPriceToCents(totalRaw, totalKey) ?? 0,
    currency: asText(order.currency) ?? 'EGP',
    customerName: asText(customer.name ?? order.customer_name ?? order.contact_name),
    phone: asText(customer.phone ?? order.phone ?? order.contact_phone),
    items: parseOrderItems(order.items ?? order.products ?? order.line_items),
  };
}

const genericAdapter: StoreAdapter = {
  provider: 'generic',
  signatureHeader: 'x-store-signature',
  parseEvent(payload) {
    const eventType = asText(payload.type ?? payload.event ?? payload.event_type) ?? 'order.updated';
    const orderRaw = isRecord(payload.order) ? payload.order : payload;
    const order = parseGenericOrder(orderRaw, 'generic', eventType);
    const eventId = asText(payload.event_id ?? payload.eventId ?? (orderRaw === payload ? undefined : payload.id))
      ?? (order ? `${eventType}:${order.externalId}:${order.status}` : `evt:${eventType}`);
    if (!order) return { eventId, eventType, kind: 'ignore', ignoreReason: 'payload carries no order' };
    return { eventId, eventType, kind: 'order', order };
  },
};

const nuvemshopAdapter: StoreAdapter = {
  provider: 'nuvemshop',
  signatureHeader: 'x-linkedstore-hmac-sha256',
  parseEvent(payload) {
    const eventType = asText(payload.event) ?? 'order/updated';
    const resourceId = asText(payload.id);
    const eventId = `nuvemshop:${eventType}:${resourceId ?? 'unknown'}`;
    const orderRaw = isRecord(payload.order) ? payload.order : undefined;
    if (!orderRaw) {
      // Nuvemshop's default delivery is id-only; the order body needs a
      // store API fetch with credentials this connection does not hold.
      return { eventId, eventType, kind: 'ignore', ignoreReason: ID_ONLY_IGNORE_REASON, externalId: resourceId };
    }
    const statusHint = eventType.split('/').pop();
    const order = parseGenericOrder(
      { ...orderRaw, id: orderRaw.id ?? resourceId, status: asText(orderRaw.payment_status) ?? statusHint },
      'nuvemshop',
      eventType
    );
    if (!order) return { eventId, eventType, kind: 'ignore', ignoreReason: 'embedded order has no id' };
    if (statusHint === 'fulfilled') order.status = 'fulfilled';
    if (statusHint === 'cancelled') order.status = 'cancelled';
    return { eventId, eventType, kind: 'order', order };
  },
};

const ADAPTERS: Record<string, StoreAdapter> = {
  generic: genericAdapter,
  nuvemshop: nuvemshopAdapter,
  tiendanube: { ...nuvemshopAdapter, provider: 'tiendanube' },
};

export function getStoreAdapter(provider: string, env: Record<string, string | undefined> = process.env): StoreAdapter {
  const slug = provider.trim().toLowerCase();
  const platform = storePlatformAdaptersEnabled(env) ? PLATFORM_STORE_ADAPTERS[slug] : undefined;
  return platform ?? ADAPTERS[slug] ?? genericAdapter;
}

/** Providers with a dedicated adapter, for the dashboard's provider list. */
export function supportedStoreProviders(env: Record<string, string | undefined> = process.env): string[] {
  return [...Object.keys(ADAPTERS), ...(storePlatformAdaptersEnabled(env) ? PLATFORM_STORE_PROVIDERS : [])];
}

export interface StoreWebhookIntakeResult {
  status: 200 | 400 | 401 | 404 | 413;
  duplicate?: boolean;
  /** WooCommerce's setup ping, answered without storing anything. */
  ping?: boolean;
  eventId?: string;
  error?: string;
}

/**
 * Verifies and logs one store webhook delivery (the fast-ack half). Order
 * processing happens in processPendingStoreEvents so a slow pipeline write
 * never holds the store's delivery open.
 */
export function intakeStoreWebhook(
  deps: { orders: SalesOrdersStore },
  input: { brandId: string; provider: string; rawBody: string; signature?: string | null; headers?: StoreWebhookHeaders; env?: Record<string, string | undefined> }
): StoreWebhookIntakeResult {
  const provider = input.provider.trim().toLowerCase();
  if (Buffer.byteLength(input.rawBody, 'utf8') > MAX_STORE_WEBHOOK_BYTES) {
    return { status: 413, error: 'Webhook body too large' };
  }
  const secret = deps.orders.getStoreConnectionSecret(input.brandId, provider);
  if (!secret) return { status: 404, error: 'Store connection not found' };
  const adapter = getStoreAdapter(provider, input.env);
  if (adapter.provider === 'woocommerce' && isWooCommercePing(input.rawBody)) return { status: 200, ping: true };
  if (!verifyStoreWebhookSignature(secret, input.rawBody, input.signature, adapter.signatureEncoding)) {
    logEvent('warn', 'store_webhook_signature_rejected', { provider });
    return { status: 401, error: 'Invalid signature' };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(input.rawBody);
  } catch {
    return { status: 400, error: 'Webhook body is not valid JSON' };
  }
  if (!isRecord(payload)) return { status: 400, error: 'Webhook payload must be a JSON object' };

  const parsed = adapter.parseEvent(payload, input.headers);
  if (parsed.kind !== 'order' || !parsed.order) {
    // #464: with store API credentials saved, an id-only delivery stays
    // pending and the drain fetches the order body from the store API.
    if (parsed.externalId && parsed.ignoreReason === ID_ONLY_IGNORE_REASON && FETCHABLE_STORE_PROVIDERS.has(provider) &&
      deps.orders.getStoreApiCredentials(input.brandId, provider)) {
      const { duplicate } = deps.orders.recordWebhookEvent({
        brandId: input.brandId,
        provider,
        eventId: parsed.eventId,
        eventType: parsed.eventType,
        externalId: parsed.externalId,
        payloadJson: JSON.stringify({ id: parsed.externalId, fetch: true }),
      });
      return { status: 200, duplicate, eventId: parsed.eventId };
    }
    // An ignored delivery that names an order (id-only feeds) is logged so
    // the dashboard can show the credentials gap instead of a silent 200.
    if (parsed.externalId) {
      const { duplicate, id } = deps.orders.recordWebhookEvent({
        brandId: input.brandId,
        provider,
        eventId: parsed.eventId,
        eventType: parsed.eventType,
        externalId: parsed.externalId,
        payloadJson: JSON.stringify({ id: parsed.externalId, ignored: parsed.ignoreReason ?? 'ignored' }),
      });
      if (id) deps.orders.markEventProcessed(id, 'ignored', parsed.ignoreReason);
      return { status: 200, duplicate, eventId: parsed.eventId };
    }
    return { status: 200 };
  }
  const { order } = parsed;
  const paymentAt = capturedPaymentTime(provider, payload, Date.now());
  const staged = stagedOrderPayload(order, paymentAt);
  const { duplicate } = deps.orders.recordWebhookEvent({
    brandId: input.brandId,
    provider,
    eventId: parsed.eventId,
    eventType: parsed.eventType,
    externalId: order.externalId,
    payloadJson: JSON.stringify(staged),
    phone: staged.contact_phone,
  });
  return { status: 200, duplicate, eventId: parsed.eventId };
}

/** Keep only fields the drain needs, not the provider's raw customer payload. */
function stagedOrderPayload(order: StoreOrderInput, paymentAt?: number) {
  const matched = order.phone ? normalizePhoneToChatId(order.phone) : null;
  return {
    id: order.externalId, ...(order.orderNumber ? { order_number: order.orderNumber } : {}),
    status: order.status, total_cents: order.totalCents,
    currency: order.currency, contact_name: order.customerName,
    contact_phone: matched?.phone ?? order.phone, items: order.items,
    ...(paymentAt !== undefined ? { capturedPaymentAtMs: paymentAt } : {}),
  };
}

/** #464: opens the saved credentials and fetches one order; wired by the host with the sealing key. */
export type StoreOrderFetcher = (brandId: string, provider: string, orderId: string) => Promise<Record<string, unknown>>;

export function createStoreOrderFetcher(deps: {
  orders: Pick<SalesOrdersStore, 'getStoreApiCredentials'>;
  key: Buffer | undefined;
  fetcher?: typeof fetch;
}): StoreOrderFetcher {
  return async (brandId, provider, orderId) => {
    if (!deps.key) throw new StoreCredentialError('credential_store_unavailable', `${STORE_CREDENTIAL_KEY_ENV} is not configured`);
    const saved = deps.orders.getStoreApiCredentials(brandId, provider);
    if (!saved) throw new StoreCredentialError('invalid_credentials', 'Store API credentials are not saved');
    return fetchStoreOrder({ provider, storeId: saved.storeId, accessToken: openStoreToken(deps.key, saved.sealedToken), orderId, fetcher: deps.fetcher });
  };
}

/**
 * Drains pending store events into orders. A paid (or later) order with a
 * verified recipient can close a deal already at closing — the store becomes
 * part of the conversation instead of a parallel universe.
 */
export async function processPendingStoreEvents(
  deps: { orders: SalesOrdersStore; pipeline: SalesPipelineStore; fetchOrder?: StoreOrderFetcher; now?: () => number },
  limit = 50
): Promise<{ processed: number; ignored: number; failed: number; deferred: number }> {
  let processed = 0;
  let ignored = 0;
  let failed = 0;
  let deferred = 0;
  const now = deps.now ?? Date.now;
  for (const event of deps.orders.listPendingEvents(limit, now())) {
    try {
      let payload: unknown = JSON.parse(event.payloadJson);
      if (!isRecord(payload)) throw new Error('stored payload is not an object');
      if (payload.fetch === true) {
        // #464: an id-only delivery waiting for its body from the store API.
        if (!deps.fetchOrder) {
          deps.orders.markEventProcessed(event.id, 'ignored', ID_ONLY_IGNORE_REASON);
          ignored += 1;
          continue;
        }
        const orderId = asText(payload.id);
        if (!orderId) throw new Error('staged fetch has no order id');
        const fetched = await deps.fetchOrder(event.brandId, event.provider, orderId);
        const parsed = getStoreAdapter(event.provider).parseEvent({ event: event.eventType, id: orderId, order: fetched });
        if (parsed.kind !== 'order' || !parsed.order) {
          deps.orders.markEventProcessed(event.id, 'ignored', parsed.ignoreReason ?? 'Fetched order could not be read');
          ignored += 1;
          continue;
        }
        payload = stagedOrderPayload(parsed.order);
        if (!isRecord(payload)) throw new Error('staged payload is not an object');
      }
      const toStore = parseGenericOrder(payload, event.provider, event.eventType);
      if (!toStore) {
        deps.orders.markEventProcessed(event.id, 'ignored', 'No order found in staged event');
        ignored += 1;
        continue;
      }
      const { order, previousStatus } = deps.orders.upsertOrder(event.brandId, toStore);
      const paid = ['paid', 'fulfilled', 'shipped', 'delivered'].includes(order.status);
      if (order.chatId && paid && previousStatus === 'pending') {
        const existing = deps.pipeline.getDeal(event.brandId, order.chatId);
        if (existing?.stage === 'closing') {
          deps.pipeline.confirmWon(event.brandId, order.chatId, 'store_payment_confirmed', 'store_webhook');
        }
      }
      deps.orders.markEventProcessed(event.id, 'processed');
      processed += 1;
    } catch (error) {
      if (error instanceof ErasedStoreOrderError) {
        deps.orders.markEventProcessed(event.id, 'ignored');
        ignored += 1;
        continue;
      }
      const delay = STORE_EVENT_RETRY_DELAYS_MS[event.attempts];
      if (isPassingStoreFailure(error) && delay !== undefined) {
        deps.orders.deferEvent(event.id, `${error.code}: ${error.message}`, now() + delay);
        deferred += 1;
        continue;
      }
      deps.orders.markEventProcessed(event.id, 'failed', error instanceof StoreCredentialError ? `${error.code}: ${error.message}` : describeError(error));
      failed += 1;
    }
  }
  return { processed, ignored, failed, deferred };
}

// --- Order-status intelligence ----------------------------------------------

const ORDER_STATUS_PATTERNS: RegExp[] = [
  /فين\s+(الطلب|الأوردر|الاوردر|الشحنة|طلب)/,
  /(الطلب|الأوردر|الاوردر)\s+(وصل|اتشحن|هيوصل|فين|حالته|اخباره|أخباره)/,
  /حالة\s+(الطلب|الأوردر|الاوردر|الشحنة)/,
  /تتبع\s+(الطلب|الشحنة|الأوردر)/,
  /امتى\s+(هيوصل|يوصل|الطلب|الشحنة)/,
  /\b(order|shipment|delivery)\s+(status|tracking)\b/i,
  /\bwhere\s+is\s+my\s+(order|package|shipment)\b/i,
  /\btrack(ing)?\s+(my\s+)?(order|package|shipment)\b/i,
  /\bstatus\s+of\s+my\s+order\b/i,
];

// #943: an order number a customer writes in a status question: "#1001", "order 1001", "طلب 1001".
const NAMED_ORDER_NUMBER = /(?:#|\b(?:order|no\.?|number)\s*#?|(?:طلب|الطلب|أوردر|اوردر|الأوردر|الاوردر|رقم)\s*#?)\s*([A-Za-z0-9][A-Za-z0-9._-]{2,63})/iu;

/** The order number named in a status question, without its # sign; undefined when none is named. */
export function namedOrderNumber(text: string): string | undefined {
  const match = NAMED_ORDER_NUMBER.exec(text);
  const value = match?.[1];
  return value && /\d/.test(value) ? value : undefined;
}

/** True when the customer is asking where their store order stands. */
export function detectOrderStatusIntent(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return ORDER_STATUS_PATTERNS.some((pattern) => pattern.test(normalized));
}

const STATUS_WORDING: Record<SalesOrderStatus, { ar: string; en: string }> = {
  pending: { ar: 'لسه بنجهّزه ومستني تأكيد الدفع', en: 'being prepared and awaiting payment confirmation' },
  paid: { ar: 'تم تأكيد الدفع وبنجهّزه للشحن', en: 'paid and being prepared for shipping' },
  fulfilled: { ar: 'اتجهّز وخلاص هيطلع للشحن', en: 'prepared and about to ship' },
  shipped: { ar: 'في الطريق إليك دلوقتي (اتشحن)', en: 'shipped and on its way to you' },
  delivered: { ar: 'تم التوصيل بنجاح', en: 'delivered successfully' },
  cancelled: { ar: 'اتلغى', en: 'cancelled' },
  refunded: { ar: 'تم استرجاع مبلغه', en: 'refunded' },
};

/** Deterministic order-status answer, straight from sales_orders — never from the model. */
const estimateDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * The status reply, with the owner's delivery estimate only when one applies (#943): a window the
 * owner set and an order still on its way. Without it the reply names no date.
 */
export function orderStatusReply(order: SalesOrder, dialect: SalesDialect, window?: DeliveryEstimateWindow | null): string {
  const wording = STATUS_WORDING[order.status];
  const estimate = estimatedDelivery(order, window);
  const range = estimate ? { from: estimateDay(estimate.earliest), to: estimateDay(estimate.latest) } : undefined;
  if (dialect === 'en') {
    const when = range ? ` It should arrive between ${range.from} and ${range.to} (an estimate).` : '';
    return `Your order ${order.orderNumber ?? order.externalId} is ${wording.en}. Total: ${(order.totalCents / 100).toFixed(2)} ${order.currency}.${when} Anything else I can help with?`;
  }
  const when = range ? ` المتوقع يوصلك ما بين ${range.from} و ${range.to} (ده تقدير).` : '';
  return `طلبك رقم ${order.orderNumber ?? order.externalId} ${wording.ar}. الإجمالي: ${(order.totalCents / 100).toFixed(2)} ${order.currency}.${when} تحب أساعدك في حاجة تانية؟`;
}
