/**
 * Salla orders and cash-on-delivery confirmation (docs/salla/03 §6 and §7).
 *
 * `order.created` / `order.updated` / `order.status.updated` / `order.cancelled` land in the
 * merchant's order store through the existing Salla order adapter, so the order timeline and
 * "وين طلبي؟" answers read real store state. A new order cancels or credits the customer's cart
 * reminder. A COD order, when the merchant turned COD confirmation on and the store may send,
 * gets one confirmation template queued (`salla_cod_<merchant>_<order>`).
 *
 * The customer's answer (a quick-reply payload `cod_confirm:<id>` / `cod_cancel:<id>`, or the
 * button text when exactly one order awaits an answer) is recorded once; the Salla order tag
 * (`POST /orders/{id}/tags`, checked against Salla's reference) is then owed and retried until it
 * lands, so a repeated tap never tags twice. A cancel only tags the order for the merchant to
 * review; nothing is cancelled in Salla automatically. None of this needs a model call, so it keeps
 * working when the tenant's AI budget is spent.
 */
import { isRecord } from '../../mcp/records';
import { logEvent } from '../../observability/safe-log';
import { PLATFORM_STORE_ADAPTERS } from '../../sales/store-platform-adapters';
import type { SallaControlStore } from '../db/repository';
import type { SallaTenantStores } from '../tenant-stores';
import { tenantRuntimeGate } from '../webhooks/handlers/lifecycle';
import { planAllows } from '../billing/plans';
import type { SallaApiClient } from './api-client';
import { toMinorUnits } from './catalog-mapping';
import type { SallaCartRecovery } from './cart-recovery';
import { TEMPLATE_LANGUAGE } from './cart-recovery';
import { normalizeSallaPhone } from './phone';

export const COD_TEMPLATE = 'salla_cod_confirm_ar';
export const COD_CONFIRM_TAG = 'مؤكد واتساب';
export const COD_CANCEL_TAG = 'طلب إلغاء واتساب';
const CONFIRM_TEXTS = new Set(['تأكيد الطلب', 'تاكيد الطلب', 'confirm order']);
const CANCEL_TEXTS = new Set(['إلغاء الطلب', 'الغاء الطلب', 'cancel order']);

export type CodDecision = 'confirmed' | 'cancelled_by_customer';
export type CodReplyOutcome = { outcome: 'recorded'; decision: CodDecision; orderId: string } | { outcome: 'repeat' | 'no_match' | 'ambiguous' };

export interface OrderSyncDeps {
  store: SallaControlStore;
  tenants: SallaTenantStores;
  api: SallaApiClient;
  carts: SallaCartRecovery;
  now: () => number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');

function isCod(data: Record<string, unknown>): boolean {
  const method = text(data.payment_method).toLowerCase();
  return method === 'cod' || method === 'cash_on_delivery';
}

function formatTotal(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency}`;
}

export class SallaOrderSync {
  constructor(private readonly deps: OrderSyncDeps) {}

  /** Records any order event in the merchant's order store; returns the order's phone when known. */
  recordOrder(merchantId: string, event: string, data: Record<string, unknown>, createdAt = ''): string | null {
    const tenant = this.deps.store.getTenant(merchantId);
    if (!tenant) return null;
    const parsed = PLATFORM_STORE_ADAPTERS.salla?.parseEvent({ event, data, created_at: createdAt }, {});
    if (parsed?.kind === 'order' && parsed.order) this.deps.tenants.ordersFor(merchantId).upsertOrder(tenant.fableBrandId, parsed.order);
    const customer = isRecord(data.customer) ? data.customer : {};
    return normalizeSallaPhone(customer.mobile, customer.mobile_code);
  }

  /** `order.created`: store the order, settle cart reminders, and ask COD customers to confirm. */
  handleOrderCreated(merchantId: string, data: Record<string, unknown>, createdAt = ''): { codQueued: boolean } {
    const phone = this.recordOrder(merchantId, 'order.created', data, createdAt);
    const orderId = text(data.id);
    if (!phone || !/^\d{1,20}$/.test(orderId)) return { codQueued: false };
    this.deps.carts.onOrderCreated(merchantId, phone, orderId);
    const { store } = this.deps;
    const tenant = store.getTenant(merchantId);
    if (!isCod(data) || !store.commerce.settings(merchantId).codConfirmationEnabled || !tenantRuntimeGate(tenant).outboundAllowed ||
        !tenant || !planAllows(tenant, 'codConfirmation')) {
      return { codQueued: false };
    }
    const amounts = isRecord(data.amounts) ? data.amounts : {};
    const total = isRecord(amounts.total) ? amounts.total : data.total;
    const row = {
      id: `${merchantId}:${orderId}`, merchantId, orderId, referenceId: text(data.reference_id) || orderId, phone,
      totalCents: toMinorUnits(total) ?? 0, currency: (isRecord(total) ? text(total.currency) : '') || tenant?.currency || 'SAR',
    };
    const now = this.deps.now();
    const mutationId = `salla_cod_${merchantId}_${orderId}`;
    const queued = store.transaction(() => {
      if (!store.commerce.insertCod(row, now)) return false;
      store.commerce.enqueue({
        mutationId, merchantId, phone, kind: 'template', templateName: COD_TEMPLATE, languageCode: TEMPLATE_LANGUAGE,
        params: [tenant?.storeName ?? '', row.referenceId, formatTotal(row.totalCents, row.currency)],
        consentRef: `salla:order:${merchantId}:${orderId}`, workflowId: 'salla_cod_confirmation',
      }, now);
      return store.commerce.markCodPrompted(row.id, mutationId);
    });
    return { codQueued: queued };
  }

  /** The customer's answer to a COD prompt, from a button payload or the button's text. */
  handleCodReply(merchantId: string, phone: string, reply: { payload?: string; text?: string }): CodReplyOutcome {
    const { commerce } = this.deps.store;
    const payload = reply.payload?.trim() ?? '';
    const match = /^cod_(confirm|cancel):(\d{1,20})$/.exec(payload);
    let decision: CodDecision | undefined;
    let id: string | undefined;
    if (match) {
      decision = match[1] === 'confirm' ? 'confirmed' : 'cancelled_by_customer';
      id = `${merchantId}:${match[2]}`;
      const row = commerce.cod(id);
      if (!row || row.phone !== phone) return { outcome: 'no_match' };
      if (row.state !== 'awaiting_reply') return { outcome: 'repeat' };
    } else {
      const said = (reply.text ?? '').replace(/[^\p{L}\s]/gu, '').trim().toLowerCase();
      decision = CONFIRM_TEXTS.has(said) ? 'confirmed' : CANCEL_TEXTS.has(said) ? 'cancelled_by_customer' : undefined;
      if (!decision) return { outcome: 'no_match' };
      const waiting = commerce.codsForPhone(merchantId, phone, 'awaiting_reply');
      if (waiting.length === 0) return { outcome: 'repeat' };
      if (waiting.length > 1) return { outcome: 'ambiguous' };
      id = waiting[0]?.id;
    }
    if (!id || !commerce.decideCod(id, decision, this.deps.now())) return { outcome: 'repeat' };
    return { outcome: 'recorded', decision, orderId: id.split(':')[1] ?? '' };
  }

  /** Tags every answered COD order in Salla once; a failure stays pending for the next pass. */
  async flushTags(limit = 20): Promise<number> {
    let tagged = 0;
    for (const row of this.deps.store.commerce.pendingTags(limit)) {
      const tag = row.state === 'confirmed' ? COD_CONFIRM_TAG : COD_CANCEL_TAG;
      try {
        await this.deps.api.request(row.merchantId, `/orders/${row.orderId}/tags`, { method: 'POST', body: { tag_name: tag } });
      } catch (error) {
        // One store failing (down, rate limited, needs a reconnect) does not hold up the others.
        logEvent('warn', 'salla_cod_tag_failed', { reason: error instanceof Error ? error.name : 'unknown' });
        continue;
      }
      this.deps.store.commerce.markTagDone(row.id);
      tagged += 1;
    }
    return tagged;
  }

  /** What the customer may be told about their own orders: matched by their verified phone only. */
  ordersForPhone(merchantId: string, phone: string): Array<{ referenceId: string; state: string; totalCents: number; currency: string }> {
    return this.deps.store.commerce.codsForPhone(merchantId, phone)
      .map((row) => ({ referenceId: row.referenceId, state: row.state, totalCents: row.totalCents, currency: row.currency }));
  }
}
