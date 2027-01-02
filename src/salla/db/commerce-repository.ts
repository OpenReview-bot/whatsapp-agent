/**
 * Control-plane rows for the revenue loops (docs/salla/03 §4): abandoned carts, COD confirmations,
 * each merchant's automation settings and opt-outs, and the outbox of messages waiting for the
 * merchant's account to send them.
 *
 * Every state change that decides whether a customer gets a message is a guarded UPDATE (`WHERE
 * status = ...`), so two workers, a duplicate webhook or a repeated button tap can move a row only
 * once. Outbox rows are keyed by a deterministic mutation id (FL-067), so a retry never queues the
 * same message twice.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { SallaCartStatus, SallaCodState } from './schema';

export interface SallaAutomationSettings {
  cartRecoveryEnabled: boolean;
  cartDelayMinutes: number;
  cartMinTotalCents: number;
  codConfirmationEnabled: boolean;
}

export const DEFAULT_AUTOMATION_SETTINGS: SallaAutomationSettings = {
  cartRecoveryEnabled: false, cartDelayMinutes: 45, cartMinTotalCents: 0, codConfirmationEnabled: false,
};

export interface SallaCartRow {
  id: string;
  merchantId: string;
  cartId: string;
  phone: string;
  customerName: string | null;
  checkoutUrl: string;
  totalCents: number;
  currency: string;
  itemsSummary: string;
  status: SallaCartStatus;
  sendAfterMs: number;
  recoveredOrderId: string | null;
  createdAtMs: number;
}

export interface SallaCodRow {
  id: string;
  merchantId: string;
  orderId: string;
  referenceId: string;
  phone: string;
  totalCents: number;
  currency: string;
  state: SallaCodState;
}

export interface SallaOutboxMessage {
  mutationId: string;
  merchantId: string;
  phone: string;
  kind: 'template' | 'text';
  templateName?: string;
  languageCode?: string;
  params?: string[];
  text?: string;
  consentRef: string;
  workflowId: string;
}

interface CartDbRow {
  id: string; merchant_id: string; cart_id: string; customer_phone_e164: string; customer_name: string | null; checkout_url: string;
  total_cents: number; currency: string; items_summary: string; status: SallaCartStatus; send_after_ms: number;
  recovered_order_id: string | null; created_at_ms: number;
}

interface CodDbRow {
  id: string; merchant_id: string; order_id: string; reference_id: string; customer_phone_e164: string;
  total_cents: number; currency: string; state: SallaCodState;
}

const cartOf = (row: CartDbRow): SallaCartRow => ({
  id: row.id, merchantId: row.merchant_id, cartId: row.cart_id, phone: row.customer_phone_e164, customerName: row.customer_name,
  checkoutUrl: row.checkout_url, totalCents: row.total_cents, currency: row.currency, itemsSummary: row.items_summary,
  status: row.status, sendAfterMs: row.send_after_ms, recoveredOrderId: row.recovered_order_id, createdAtMs: row.created_at_ms,
});

const codOf = (row: CodDbRow): SallaCodRow => ({
  id: row.id, merchantId: row.merchant_id, orderId: row.order_id, referenceId: row.reference_id, phone: row.customer_phone_e164,
  totalCents: row.total_cents, currency: row.currency, state: row.state,
});

export class SallaCommerceStore {
  constructor(private readonly db: Database) {}

  settings(merchantId: string): SallaAutomationSettings {
    const row = this.db.query<{ a: number; b: number; c: number; d: number }, [string]>(`SELECT cart_recovery_enabled AS a, cart_delay_minutes AS b,
      cart_min_total_cents AS c, cod_confirmation_enabled AS d FROM salla_automation_settings WHERE merchant_id = ?`).get(merchantId);
    if (!row) return { ...DEFAULT_AUTOMATION_SETTINGS };
    return { cartRecoveryEnabled: row.a === 1, cartDelayMinutes: row.b, cartMinTotalCents: row.c, codConfirmationEnabled: row.d === 1 };
  }

  saveSettings(merchantId: string, change: Partial<SallaAutomationSettings>, now: number): SallaAutomationSettings {
    const next = { ...this.settings(merchantId), ...change };
    if (!Number.isInteger(next.cartDelayMinutes) || next.cartDelayMinutes < 5 || next.cartDelayMinutes > 1440) throw new Error('Cart delay must be 5 to 1440 minutes');
    if (!Number.isSafeInteger(next.cartMinTotalCents) || next.cartMinTotalCents < 0) throw new Error('Minimum cart total must be a non-negative integer');
    this.db.query(`INSERT INTO salla_automation_settings (merchant_id, cart_recovery_enabled, cart_delay_minutes, cart_min_total_cents, cod_confirmation_enabled, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(merchant_id) DO UPDATE SET cart_recovery_enabled = excluded.cart_recovery_enabled,
      cart_delay_minutes = excluded.cart_delay_minutes, cart_min_total_cents = excluded.cart_min_total_cents,
      cod_confirmation_enabled = excluded.cod_confirmation_enabled, updated_at_ms = excluded.updated_at_ms`)
      .run(merchantId, next.cartRecoveryEnabled ? 1 : 0, next.cartDelayMinutes, next.cartMinTotalCents, next.codConfirmationEnabled ? 1 : 0, now);
    return next;
  }

  optOut(merchantId: string, phone: string, now: number): void {
    this.db.query('INSERT OR IGNORE INTO salla_contact_optouts (merchant_id, customer_phone_e164, created_at_ms) VALUES (?, ?, ?)').run(merchantId, phone, now);
  }

  isOptedOut(merchantId: string, phone: string): boolean {
    return this.db.query('SELECT 1 FROM salla_contact_optouts WHERE merchant_id = ? AND customer_phone_e164 = ?').get(merchantId, phone) !== null;
  }

  cart(id: string): SallaCartRow | undefined {
    const row = this.db.query<CartDbRow, [string]>('SELECT * FROM salla_abandoned_carts WHERE id = ?').get(id);
    return row ? cartOf(row) : undefined;
  }

  scheduledCartForPhone(merchantId: string, phone: string): SallaCartRow | undefined {
    const row = this.db.query<CartDbRow, [string, string]>(`SELECT * FROM salla_abandoned_carts
      WHERE merchant_id = ? AND customer_phone_e164 = ? AND status = 'scheduled' ORDER BY created_at_ms DESC LIMIT 1`).get(merchantId, phone);
    return row ? cartOf(row) : undefined;
  }

  /** True when a reminder went to this customer after `since`. */
  sentSince(merchantId: string, phone: string, since: number): boolean {
    return this.db.query(`SELECT 1 FROM salla_abandoned_carts WHERE merchant_id = ? AND customer_phone_e164 = ?
      AND status IN ('sent', 'converted') AND sent_at_ms >= ? LIMIT 1`).get(merchantId, phone, since) !== null;
  }

  insertCart(row: Omit<SallaCartRow, 'recoveredOrderId' | 'createdAtMs'> & { reason?: string }, now: number): boolean {
    return this.db.query(`INSERT INTO salla_abandoned_carts (id, merchant_id, cart_id, customer_phone_e164, customer_name, checkout_url,
      total_cents, currency, items_summary, status, status_reason, send_after_ms, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(row.id, row.merchantId, row.cartId, row.phone, row.customerName, row.checkoutUrl, row.totalCents, row.currency,
        row.itemsSummary, row.status, row.reason ?? null, row.sendAfterMs, now, now).changes === 1;
  }

  /** Refreshes a scheduled reminder with the cart's latest contents; the send time stays. */
  refreshScheduledCart(id: string, change: Pick<SallaCartRow, 'checkoutUrl' | 'totalCents' | 'currency' | 'itemsSummary' | 'customerName'>, now: number): boolean {
    return this.db.query(`UPDATE salla_abandoned_carts SET checkout_url = ?, total_cents = ?, currency = ?, items_summary = ?,
      customer_name = COALESCE(?, customer_name), updated_at_ms = ? WHERE id = ? AND status = 'scheduled'`)
      .run(change.checkoutUrl, change.totalCents, change.currency, change.itemsSummary, change.customerName, now, id).changes === 1;
  }

  dueCarts(now: number, limit: number): SallaCartRow[] {
    return this.db.query<CartDbRow, [number, number]>(`SELECT * FROM salla_abandoned_carts WHERE status = 'scheduled' AND send_after_ms <= ?
      ORDER BY send_after_ms ASC LIMIT ?`).all(now, limit).map(cartOf);
  }

  /** Moves a scheduled reminder on; false when something else moved it first. */
  transitionCart(id: string, to: SallaCartStatus, reason: string | null, now: number, intentId?: string): boolean {
    return this.db.query(`UPDATE salla_abandoned_carts SET status = ?, status_reason = ?, fable_send_intent_id = COALESCE(?, fable_send_intent_id),
      sent_at_ms = CASE WHEN ? = 'sent' THEN ? ELSE sent_at_ms END, updated_at_ms = ? WHERE id = ? AND status = 'scheduled'`)
      .run(to, reason, intentId ?? null, to, now, now, id).changes === 1;
  }

  cancelScheduledForPhone(merchantId: string, phone: string, now: number): number {
    return this.db.query(`UPDATE salla_abandoned_carts SET status = 'cancelled', status_reason = 'order_created', updated_at_ms = ?
      WHERE merchant_id = ? AND customer_phone_e164 = ? AND status = 'scheduled'`).run(now, merchantId, phone).changes;
  }

  convertSentForPhone(merchantId: string, phone: string, orderId: string, sentSince: number, now: number): number {
    return this.db.query(`UPDATE salla_abandoned_carts SET status = 'converted', recovered_order_id = ?, updated_at_ms = ?
      WHERE merchant_id = ? AND customer_phone_e164 = ? AND status = 'sent' AND sent_at_ms >= ?`).run(orderId, now, merchantId, phone, sentSince).changes;
  }

  /** Stops every reminder and prompt still waiting for a merchant, as an uninstall requires. Returns the rows stopped. */
  cancelPendingForMerchant(merchantId: string, now: number): number {
    return sqliteTransaction(this.db, 'immediate', () => {
      const carts = this.db.query(`UPDATE salla_abandoned_carts SET status = 'cancelled', status_reason = 'uninstalled', updated_at_ms = ?
        WHERE merchant_id = ? AND status = 'scheduled'`).run(now, merchantId).changes;
      const cods = this.db.query(`UPDATE salla_cod_confirmations SET state = 'expired', decided_at_ms = ?
        WHERE merchant_id = ? AND state IN ('pending_send', 'awaiting_reply')`).run(now, merchantId).changes;
      const outbox = this.db.query("UPDATE salla_outbox SET status = 'failed', updated_at_ms = ? WHERE merchant_id = ? AND status = 'queued'")
        .run(now, merchantId).changes;
      return carts + cods + outbox;
    });
  }

  recoveredCarts(merchantId: string, since: number): { count: number; revenueCents: number } {
    const row = this.db.query<{ n: number; total: number | null }, [string, number]>(`SELECT COUNT(*) AS n, SUM(total_cents) AS total
      FROM salla_abandoned_carts WHERE merchant_id = ? AND status = 'converted' AND updated_at_ms >= ?`).get(merchantId, since);
    return { count: row?.n ?? 0, revenueCents: row?.total ?? 0 };
  }

  insertCod(row: Omit<SallaCodRow, 'state'>, now: number): boolean {
    return this.db.query(`INSERT INTO salla_cod_confirmations (id, merchant_id, order_id, reference_id, customer_phone_e164, total_cents, currency, state, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_send', ?) ON CONFLICT(id) DO NOTHING`)
      .run(row.id, row.merchantId, row.orderId, row.referenceId, row.phone, row.totalCents, row.currency, now).changes === 1;
  }

  markCodPrompted(id: string, intentId: string): boolean {
    return this.db.query(`UPDATE salla_cod_confirmations SET state = 'awaiting_reply', prompt_intent_id = ? WHERE id = ? AND state = 'pending_send'`)
      .run(intentId, id).changes === 1;
  }

  cod(id: string): SallaCodRow | undefined {
    const row = this.db.query<CodDbRow, [string]>('SELECT * FROM salla_cod_confirmations WHERE id = ?').get(id);
    return row ? codOf(row) : undefined;
  }

  codsForPhone(merchantId: string, phone: string, state?: SallaCodState): SallaCodRow[] {
    const rows = state
      ? this.db.query<CodDbRow, [string, string, string]>('SELECT * FROM salla_cod_confirmations WHERE merchant_id = ? AND customer_phone_e164 = ? AND state = ? ORDER BY created_at_ms DESC')
        .all(merchantId, phone, state)
      : this.db.query<CodDbRow, [string, string]>('SELECT * FROM salla_cod_confirmations WHERE merchant_id = ? AND customer_phone_e164 = ? ORDER BY created_at_ms DESC LIMIT 20')
        .all(merchantId, phone);
    return rows.map(codOf);
  }

  /** Records the customer's answer once; the Salla order tag is then owed. */
  decideCod(id: string, state: 'confirmed' | 'cancelled_by_customer', now: number): boolean {
    return this.db.query(`UPDATE salla_cod_confirmations SET state = ?, decided_at_ms = ?, tag_status = 'pending'
      WHERE id = ? AND state = 'awaiting_reply'`).run(state, now, id).changes === 1;
  }

  pendingTags(limit: number): SallaCodRow[] {
    return this.db.query<CodDbRow, [number]>("SELECT * FROM salla_cod_confirmations WHERE tag_status = 'pending' ORDER BY decided_at_ms ASC LIMIT ?")
      .all(limit).map(codOf);
  }

  markTagDone(id: string): void {
    this.db.query("UPDATE salla_cod_confirmations SET tag_status = 'done' WHERE id = ? AND tag_status = 'pending'").run(id);
  }

  codCounts(merchantId: string, since: number): { confirmed: number; cancelled: number } {
    const row = this.db.query<{ c: number | null; x: number | null }, [string, number]>(`SELECT
      SUM(CASE WHEN state = 'confirmed' THEN 1 ELSE 0 END) AS c, SUM(CASE WHEN state = 'cancelled_by_customer' THEN 1 ELSE 0 END) AS x
      FROM salla_cod_confirmations WHERE merchant_id = ? AND created_at_ms >= ?`).get(merchantId, since);
    return { confirmed: row?.c ?? 0, cancelled: row?.x ?? 0 };
  }

  enqueue(message: SallaOutboxMessage, now: number): boolean {
    return this.db.query(`INSERT INTO salla_outbox (mutation_id, merchant_id, customer_phone_e164, kind, template_name, language_code, params_json, text,
      consent_ref, workflow_id, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT(mutation_id) DO NOTHING`)
      .run(message.mutationId, message.merchantId, message.phone, message.kind, message.templateName ?? null, message.languageCode ?? null,
        JSON.stringify(message.params ?? []), message.text ?? null, message.consentRef, message.workflowId, now, now).changes === 1;
  }

  queuedOutbox(merchantId: string, limit: number): SallaOutboxMessage[] {
    const rows = this.db.query<{ mutation_id: string; customer_phone_e164: string; kind: 'template' | 'text'; template_name: string | null;
      language_code: string | null; params_json: string; text: string | null; consent_ref: string; workflow_id: string }, [string, number]>(
      "SELECT * FROM salla_outbox WHERE merchant_id = ? AND status = 'queued' ORDER BY created_at_ms ASC LIMIT ?").all(merchantId, limit);
    return rows.map((row) => {
      const parsed: unknown = JSON.parse(row.params_json);
      return {
        mutationId: row.mutation_id, merchantId, phone: row.customer_phone_e164, kind: row.kind,
        templateName: row.template_name ?? undefined, languageCode: row.language_code ?? undefined,
        params: Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [],
        text: row.text ?? undefined, consentRef: row.consent_ref, workflowId: row.workflow_id,
      };
    });
  }

  markOutbox(mutationId: string, status: 'handed_off' | 'failed', now: number): void {
    this.db.query("UPDATE salla_outbox SET status = ?, updated_at_ms = ? WHERE mutation_id = ? AND status = 'queued'").run(status, now, mutationId);
  }
}
