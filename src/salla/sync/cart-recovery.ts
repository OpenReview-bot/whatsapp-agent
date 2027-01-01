/**
 * Abandoned cart recovery (docs/salla/03 §5).
 *
 * `abandoned.cart` schedules one reminder per customer after the merchant's delay (45 minutes by
 * default), or records why it will not send: recovery off, the store not active, the customer
 * opted out, the cart under the merchant's minimum, a reminder already sent to this customer in
 * the last 24 hours, or a phone that cannot be read. A customer who changes the cart again updates
 * the scheduled reminder instead of queueing another. `order.created` cancels a scheduled reminder
 * before it goes, and turns a reminder sent in the last 72 hours into a recovered sale.
 *
 * A due reminder moves to `sent` and its approved template is queued in the outbox in one
 * transaction, keyed `salla_cart_<merchant>_<cart>`, so a crash or a second worker never sends it
 * twice. The merchant's account sends it from the outbox through Meta Cloud.
 */
import { isRecord } from '../../mcp/records';
import type { SallaControlStore } from '../db/repository';
import { tenantRuntimeGate } from '../webhooks/handlers/lifecycle';
import { planAllows } from '../billing/plans';
import { toMinorUnits } from './catalog-mapping';
import { normalizeSallaPhone } from './phone';

export const CART_TEMPLATE = 'salla_cart_recovery_ar';
export const TEMPLATE_LANGUAGE = 'ar';
/** Meta refuses an empty template parameter, so a cart with no customer name greets with this. */
export const FALLBACK_CUSTOMER_NAME = 'عميلنا العزيز';
export const CART_COOLDOWN_MS = 24 * 3_600_000;
export const CART_ATTRIBUTION_MS = 72 * 3_600_000;

export type CartIngestOutcome =
  | { outcome: 'scheduled' | 'updated'; id: string }
  | { outcome: 'suppressed'; reason: string; id?: string }
  | { outcome: 'invalid'; reason: string };

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');

function itemsSummary(items: unknown): string {
  const list = Array.isArray(items) ? items.filter(isRecord) : [];
  const first = list[0];
  const name = first ? text(first.name ?? first.product_name) : '';
  if (!name) return list.length > 0 ? `${list.length} items` : 'items';
  return list.length > 1 ? `${name.slice(0, 80)} (+${list.length - 1})` : name.slice(0, 80);
}

function httpsUrl(raw: unknown): string | undefined {
  const value = text(raw);
  try {
    return new URL(value).protocol === 'https:' ? value.slice(0, 1000) : undefined;
  } catch {
    return undefined;
  }
}

export class SallaCartRecovery {
  constructor(private readonly deps: { store: SallaControlStore; now: () => number }) {}

  ingest(merchantId: string, data: Record<string, unknown>): CartIngestOutcome {
    const now = this.deps.now();
    const { store } = this.deps;
    const commerce = store.commerce;
    const customer = isRecord(data.customer) ? data.customer : {};
    const cartId = text(data.id);
    const checkoutUrl = httpsUrl(data.checkout_url ?? data.url);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(cartId) || !checkoutUrl) return { outcome: 'invalid', reason: 'missing_cart_fields' };
    const phone = normalizeSallaPhone(customer.mobile, customer.mobile_code);
    if (!phone) return { outcome: 'suppressed', reason: 'invalid_phone' };
    const total = isRecord(data.total) ? data.total : isRecord(data.amounts) && isRecord(data.amounts.total) ? data.amounts.total : data.total;
    const tenant = store.getTenant(merchantId);
    const row = {
      id: `${merchantId}:${cartId}`, merchantId, cartId, phone,
      customerName: text(customer.name ?? customer.first_name).slice(0, 80) || null,
      checkoutUrl, totalCents: toMinorUnits(total) ?? 0,
      currency: (isRecord(total) ? text(total.currency) : '') || tenant?.currency || 'SAR',
      itemsSummary: itemsSummary(data.items),
    };
    const settings = commerce.settings(merchantId);
    const reason = !settings.cartRecoveryEnabled ? 'feature_off'
      : !tenantRuntimeGate(tenant).outboundAllowed ? 'tenant_inactive'
        : !tenant || !planAllows(tenant, 'cartRecovery') ? 'plan_excludes'
        : commerce.isOptedOut(merchantId, phone) ? 'opted_out'
          : row.totalCents < settings.cartMinTotalCents ? 'below_min'
            : commerce.sentSince(merchantId, phone, now - CART_COOLDOWN_MS) ? 'cooldown' : undefined;
    if (reason) {
      commerce.insertCart({ ...row, status: 'suppressed', reason, sendAfterMs: now }, now);
      return { outcome: 'suppressed', reason, id: row.id };
    }
    const scheduled = commerce.scheduledCartForPhone(merchantId, phone);
    if (scheduled) {
      commerce.refreshScheduledCart(scheduled.id, row, now);
      return { outcome: 'updated', id: scheduled.id };
    }
    const inserted = commerce.insertCart({ ...row, status: 'scheduled', sendAfterMs: now + settings.cartDelayMinutes * 60_000 }, now);
    return inserted ? { outcome: 'scheduled', id: row.id } : { outcome: 'suppressed', reason: 'duplicate_cart', id: row.id };
  }

  /** Queues every due reminder whose store may still send; returns how many were queued. */
  dispatchDue(limit = 50): number {
    const { store } = this.deps;
    const now = this.deps.now();
    let queued = 0;
    for (const cart of store.commerce.dueCarts(now, limit)) {
      const tenant = store.getTenant(cart.merchantId);
      if (!tenantRuntimeGate(tenant).outboundAllowed) {
        store.commerce.transitionCart(cart.id, 'suppressed', 'tenant_inactive', now);
        continue;
      }
      // A downgrade after the cart was scheduled stops the reminder too.
      if (!tenant || !planAllows(tenant, 'cartRecovery')) {
        store.commerce.transitionCart(cart.id, 'suppressed', 'plan_excludes', now);
        continue;
      }
      const mutationId = `salla_cart_${cart.merchantId}_${cart.cartId}`;
      const sent = store.transaction(() => {
        if (!store.commerce.transitionCart(cart.id, 'sent', null, now, mutationId)) return false;
        store.commerce.enqueue({
          mutationId, merchantId: cart.merchantId, phone: cart.phone, kind: 'template',
          templateName: CART_TEMPLATE, languageCode: TEMPLATE_LANGUAGE,
          params: [cart.customerName?.trim() || FALLBACK_CUSTOMER_NAME, cart.itemsSummary, cart.checkoutUrl],
          consentRef: `salla:cart:${cart.merchantId}:${cart.cartId}`, workflowId: 'salla_cart_recovery',
        }, now);
        return true;
      });
      if (sent) queued += 1;
    }
    return queued;
  }

  /** `order.created` for this customer: cancels what has not gone, credits what went recently. */
  onOrderCreated(merchantId: string, phone: string, orderId: string): { cancelled: number; converted: number } {
    const now = this.deps.now();
    const { commerce } = this.deps.store;
    return this.deps.store.transaction(() => ({
      cancelled: commerce.cancelScheduledForPhone(merchantId, phone, now),
      converted: commerce.convertSentForPhone(merchantId, phone, orderId, now - CART_ATTRIBUTION_MS, now),
    }));
  }
}
