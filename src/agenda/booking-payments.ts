import type { Database } from 'bun:sqlite';
import { isRecord } from '../domain/sqlite-values';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  checkOutboundUrl, guardedFetch, readBodyCapped,
  type DnsLookup, type GuardedSender,
} from '../security/ssrf-guard';
import { signWebhookPayload, classifyWebhookFailure } from '../crm/webhook-dispatcher';

// #461 remainder (named in #676's exclusions: "Payments/deposits: no
// payment surface exists for bookings today"). The owner-configured
// payment slot for bookings:
//
// - Off by default. A service charges only when its schedule carries
//   payment terms AND the brand payment slot is configured; a booking
//   with no terms behaves exactly as before.
// - Hosted checkout links only. This repo never sees card data: the
//   slot asks the owner's generic HTTPS checkout provider to mint a
//   hosted link (signed X-WA create call through the SSRF guard) and
//   the provider confirms by signed webhook.
// - Credentials by env-var NAME only (the calendar-binding pattern);
//   values resolve at call time and never persist.
// - Confirmation is fail-closed: HMAC + 5-minute freshness (the shared
//   X-WA scheme), event-id replay protection, and an exact
//   amount/currency match against the payment row before any booking
//   confirms. Refunds are honest-manual: the slot records
//   refund_pending until the owner completes the refund at the
//   provider and marks it done — it never claims a provider refund it
//   did not make.

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const MAX_AMOUNT_MINOR = 99_999_999;
const CHECKOUT_RESPONSE_CAP = 16_384;
const CHECKOUT_TIMEOUT_MS = 5_000;
export const PAYMENT_MAX_CHECKOUT_ATTEMPTS = 5;

export type DepositPolicy =
  | { kind: 'amount'; amountMinor: number; balanceDueHoursBefore?: number }
  | { kind: 'percent'; percent: number; balanceDueHoursBefore?: number };

export interface ServicePaymentTerms {
  /** Price in minor units (cents); validated at schedule save. */
  amountMinor: number;
  /** ISO 4217 code with 2 fraction digits, so minor units are exact. */
  currency: string;
  /**
   * Optional deposit split (#461 remainder): the booking confirms on a
   * verified deposit and the balance is collected afterwards. Null (the
   * shipped default) keeps full-amount payment.
   */
  deposit: DepositPolicy | null;
}

const MAX_BALANCE_DUE_HOURS_BEFORE = 720;

function parseDepositPolicy(value: unknown, amountMinor: number): DepositPolicy | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || !Object.keys(value).every(key =>
    ['kind', 'amountMinor', 'percent', 'balanceDueHoursBefore'].includes(key))) return undefined;
  const due = value.balanceDueHoursBefore;
  if (due !== undefined && (typeof due !== 'number' || !Number.isSafeInteger(due) ||
      due < 0 || due > MAX_BALANCE_DUE_HOURS_BEFORE)) return undefined;
  const withDue = <T extends DepositPolicy>(policy: T): T =>
    due === undefined ? policy : { ...policy, balanceDueHoursBefore: due };
  if (value.kind === 'amount') {
    if (value.percent !== undefined || typeof value.amountMinor !== 'number' ||
        !Number.isSafeInteger(value.amountMinor) || value.amountMinor < 1 ||
        value.amountMinor >= amountMinor) return undefined;
    return withDue({ kind: 'amount', amountMinor: value.amountMinor });
  }
  if (value.kind === 'percent') {
    if (value.amountMinor !== undefined || typeof value.percent !== 'number' ||
        !Number.isSafeInteger(value.percent) || value.percent < 1 || value.percent > 99) return undefined;
    const policy = withDue({ kind: 'percent', percent: value.percent });
    // A percent that floors to zero minor units (or to the whole price)
    // is not a deposit split; refuse it at save, never at checkout.
    const minor = Math.floor(amountMinor * value.percent / 100);
    if (minor < 1 || minor >= amountMinor) return undefined;
    return policy;
  }
  return undefined;
}

/** Deposit in minor units for these terms; null when no split is set. */
export function depositMinorFor(terms: ServicePaymentTerms): number | null {
  if (!terms.deposit) return null;
  return terms.deposit.kind === 'amount'
    ? terms.deposit.amountMinor
    : Math.floor(terms.amountMinor * terms.deposit.percent / 100);
}

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** A currency this slot can price exactly: ISO 4217 with 2 fraction digits. */
export function isBookableCurrency(value: unknown): value is string {
  // XXX (no currency) and XTS (testing) are ISO codes but not money.
  return typeof value === 'string' && value !== 'XXX' && value !== 'XTS' && CURRENCIES.has(value) &&
    new Intl.NumberFormat('en', { style: 'currency', currency: value })
      .resolvedOptions().maximumFractionDigits === 2;
}

export type TermsParse = { ok: true; value: ServicePaymentTerms | null } | { ok: false };

/**
 * Per-service payment terms on the schedule. Absent/null = no charge
 * (the shipped default). Any malformed shape refuses whole, so a typo
 * can never silently price a service at the wrong amount.
 */
export function parseServicePaymentTerms(value: unknown): TermsParse {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isRecord(value) || !Object.keys(value).every(key => ['amountMinor', 'currency', 'deposit'].includes(key))) {
    return { ok: false };
  }
  const { amountMinor, currency } = value;
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) ||
      amountMinor < 1 || amountMinor > MAX_AMOUNT_MINOR) return { ok: false };
  if (!isBookableCurrency(currency)) return { ok: false };
  const deposit = parseDepositPolicy(value.deposit, amountMinor);
  if (deposit === undefined) return { ok: false };
  return { ok: true, value: { amountMinor, currency, deposit } };
}

export interface BookingPaymentConfig {
  /** Env name holding the provider's HTTPS create-checkout endpoint URL. */
  checkoutEndpointEnv: string;
  /** Env name holding the secret that signs create-checkout calls. */
  apiSecretEnv: string;
  /** Env name holding the secret that verifies confirmation webhooks. */
  webhookSecretEnv: string;
}

export type PaymentConfigParse =
  | { ok: true; value: BookingPaymentConfig | null }
  | { ok: false; reason: string };

function envName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && ENV_NAME.test(value) ? value : undefined;
}

/** Brand payment slot config: env-var names only, all three or nothing. */
export function parseBookingPaymentConfig(value: unknown): PaymentConfigParse {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isRecord(value) || !Object.keys(value).every(key =>
    ['checkoutEndpointEnv', 'apiSecretEnv', 'webhookSecretEnv'].includes(key))) {
    return { ok: false, reason: 'invalid_payment_config' };
  }
  const checkoutEndpointEnv = envName(value.checkoutEndpointEnv);
  const apiSecretEnv = envName(value.apiSecretEnv);
  const webhookSecretEnv = envName(value.webhookSecretEnv);
  if (!checkoutEndpointEnv || !apiSecretEnv || !webhookSecretEnv) {
    return { ok: false, reason: 'invalid_payment_config' };
  }
  return { ok: true, value: { checkoutEndpointEnv, apiSecretEnv, webhookSecretEnv } };
}

export interface ResolvedPaymentSlot {
  checkoutEndpoint: string;
  apiSecret: string;
  webhookSecret: string;
}

/**
 * Resolve the slot against the env. Returns null when any named value
 * is missing/empty or the endpoint fails the literal SSRF check —
 * unconfigured fails closed, never into an unsigned or unsafe call.
 */
export function resolvePaymentSlot(
  config: BookingPaymentConfig | null,
  env: Record<string, string | undefined>,
): ResolvedPaymentSlot | null {
  if (!config) return null;
  const checkoutEndpoint = env[config.checkoutEndpointEnv]?.trim();
  const apiSecret = env[config.apiSecretEnv]?.trim();
  const webhookSecret = env[config.webhookSecretEnv]?.trim();
  if (!checkoutEndpoint || !apiSecret || !webhookSecret) return null;
  // Strict even under test envs: a payment endpoint is never private.
  if (!checkOutboundUrl(checkoutEndpoint, { allowPrivate: false }).ok) return null;
  return { checkoutEndpoint, apiSecret, webhookSecret };
}

/** The webhook secret alone, for inbound verification readiness. */
export function resolveWebhookSecret(
  config: BookingPaymentConfig | null,
  env: Record<string, string | undefined>,
): string | null {
  if (!config) return null;
  const secret = env[config.webhookSecretEnv]?.trim();
  return secret ? secret : null;
}

export type BookingPaymentState =
  | 'pending' | 'paid' | 'paid_manual' | 'failed'
  | 'expired' | 'voided' | 'refund_pending' | 'refunded'
  | 'deposit_paid' | 'balance_pending' | 'balance_overdue' | 'partially_refunded';

/** States in which the full price is settled. */
export const PAID_PAYMENT_STATES: ReadonlySet<BookingPaymentState> = new Set(['paid', 'paid_manual']);

/**
 * States in which the booking may confirm: fully paid, or deposit-paid
 * with the balance still outstanding (#461 remainder). An overdue
 * balance never un-confirms a booking — no owner auto-cancel policy
 * exists in this slot, so it never invents one.
 */
export const CONFIRM_ELIGIBLE_PAYMENT_STATES: ReadonlySet<BookingPaymentState> = new Set([
  'paid', 'paid_manual', 'deposit_paid', 'balance_pending', 'balance_overdue',
]);

/** States carrying a verified deposit with the balance still outstanding. */
export const BALANCE_OUTSTANDING_STATES: ReadonlySet<BookingPaymentState> = new Set([
  'deposit_paid', 'balance_pending', 'balance_overdue',
]);

export interface BookingPayment {
  id: string;
  reservationId: string;
  contactId: string;
  serviceId: string;
  providerId: string;
  amountMinor: number;
  currency: string;
  state: BookingPaymentState;
  /** Hosted checkout link from the provider; null until one is minted. */
  checkoutUrl: string | null;
  providerRef: string | null;
  attempts: number;
  /** Typed failure code (never provider prose). */
  lastError: string | null;
  paidAtMs: number | null;
  /** Deposit split frozen at hold time; null = full-amount payment. */
  depositMinor: number | null;
  /** Balance still owed after the deposit (0 without a split). */
  balanceMinor: number;
  depositPaidAtMs: number | null;
  /** Hosted balance link; null until minted after the deposit verifies. */
  balanceCheckoutUrl: string | null;
  balanceProviderRef: string | null;
  balanceAttempts: number;
  balanceLastError: string | null;
  /** When the balance falls due (appointment start minus the owner lead). */
  balanceDueAtMs: number | null;
  /** Minor units the owner has completed refunding so far. */
  refundedMinor: number;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Minor units verified as received (deposit only, or the full price). */
export function paidMinorFor(payment: BookingPayment): number {
  // paidAtMs is set only when the full price settled (webhook or manual
  // balance mark); a deposit alone sets depositPaidAtMs instead.
  if (payment.paidAtMs !== null) return payment.amountMinor;
  if (payment.depositPaidAtMs !== null) return payment.depositMinor ?? 0;
  return 0;
}

/** Minor units still owed back to the customer after completed refunds. */
export function refundDueMinorFor(payment: BookingPayment): number {
  if (payment.state !== 'refund_pending' && payment.state !== 'partially_refunded') return 0;
  return Math.max(0, paidMinorFor(payment) - payment.refundedMinor);
}

export type PaymentLeg = 'full' | 'deposit' | 'balance';

/** The leg a success webhook must match exactly right now; null = none outstanding. */
export function expectedLegFor(payment: BookingPayment): { leg: PaymentLeg; amountMinor: number } | null {
  if (payment.state === 'pending' || payment.state === 'failed') {
    return payment.depositMinor !== null
      ? { leg: 'deposit', amountMinor: payment.depositMinor }
      : { leg: 'full', amountMinor: payment.amountMinor };
  }
  if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
    return { leg: 'balance', amountMinor: payment.balanceMinor };
  }
  return null;
}

export type PaymentWebhookOutcome =
  | 'confirmed' | 'paid_unconfirmed' | 'already_paid' | 'payment_failed' | 'replayed'
  | 'deposit_confirmed' | 'deposit_unconfirmed' | 'balance_paid'
  | 'invalid_signature' | 'malformed_payload' | 'amount_mismatch'
  | 'unknown_booking' | 'booking_expired' | 'unconfigured';

export interface PaymentWebhookEvent {
  eventId: string;
  type: 'booking.payment_succeeded' | 'booking.payment_failed';
  bookingRef: string;
  providerRef: string | null;
  amountMinor: number | null;
  currency: string | null;
}

/** Parse a verified webhook body into the generic contract; null refuses. */
export function parsePaymentWebhook(body: string): PaymentWebhookEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.event_id !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,120}$/.test(parsed.event_id) || !isRecord(parsed.data)) return null;
  const data = parsed.data;
  if (typeof data.booking_ref !== 'string' || data.booking_ref.length > 128) return null;
  const providerRef = typeof data.provider_ref === 'string' && data.provider_ref.length <= 128
    ? data.provider_ref : null;
  if (parsed.type === 'booking.payment_failed') {
    return { eventId: parsed.event_id, type: parsed.type, bookingRef: data.booking_ref, providerRef, amountMinor: null, currency: null };
  }
  if (parsed.type !== 'booking.payment_succeeded') return null;
  if (typeof data.amount_minor !== 'number' || !Number.isSafeInteger(data.amount_minor) ||
      data.amount_minor < 1 || !isBookableCurrency(data.currency)) return null;
  return {
    eventId: parsed.event_id, type: parsed.type, bookingRef: data.booking_ref,
    providerRef, amountMinor: data.amount_minor, currency: data.currency,
  };
}

export interface CheckoutCreateResult {
  ok: boolean;
  checkoutUrl: string | null;
  providerRef: string | null;
  code: string;
}

export interface CheckoutCreateOptions {
  senderImpl?: GuardedSender;
  lookupImpl?: DnsLookup;
  nowMs?: number;
}

/**
 * Ask the provider to mint a hosted checkout link for one booking. The
 * create call is X-WA-signed and SSRF-guarded; the returned link must
 * itself be a public HTTPS URL before it is stored or surfaced. The
 * body carries booking facts only — never card data, never contact
 * PII beyond the opaque booking reference.
 */
export async function createCheckoutLink(
  slot: ResolvedPaymentSlot,
  input: {
    reservationId: string; serviceId: string; amountMinor: number;
    currency: string; startMs: number; expiresAtMs: number;
    /** Which leg this link collects; providers may ignore it. */
    leg?: PaymentLeg;
  },
  options: CheckoutCreateOptions = {},
): Promise<CheckoutCreateResult> {
  const timestamp = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const body = JSON.stringify({
    event: 'booking.checkout.create', timestamp,
    data: {
      booking_ref: input.reservationId, service_id: input.serviceId,
      amount_minor: input.amountMinor, currency: input.currency,
      leg: input.leg ?? 'full',
      start_ms: input.startMs, expires_at_ms: input.expiresAtMs,
    },
  });
  const result = await guardedFetch(slot.checkoutEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-WA-Event': 'booking.checkout.create',
      'X-WA-Timestamp': String(timestamp),
      'X-WA-Signature-256': signWebhookPayload(slot.apiSecret, timestamp, body),
    },
    body,
  }, {
    surface: 'agenda-booking-payment',
    allowPrivate: false,
    senderImpl: options.senderImpl,
    lookupImpl: options.lookupImpl,
    redirectPolicy: 'webhook',
    maxRedirects: 3,
    timeoutMs: CHECKOUT_TIMEOUT_MS,
  }).catch(() => null);
  if (!result) return { ok: false, checkoutUrl: null, providerRef: null, code: 'connection' };
  if (!result.ok) {
    return {
      ok: false, checkoutUrl: null, providerRef: null,
      code: result.reason === 'dns_resolution_failed' ? 'dns_failed' : 'ssrf_blocked',
    };
  }
  if (result.status < 200 || result.status >= 300) {
    return {
      ok: false, checkoutUrl: null, providerRef: null,
      code: classifyWebhookFailure(result.status) === 'permanent' ? `http_${result.status}_permanent` : `http_${result.status}`,
    };
  }
  let raw: string;
  try {
    raw = (await readBodyCapped(result.body, CHECKOUT_RESPONSE_CAP)).toString('utf8');
  } catch {
    return { ok: false, checkoutUrl: null, providerRef: null, code: 'response_too_large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, checkoutUrl: null, providerRef: null, code: 'response_malformed' };
  }
  if (!isRecord(parsed) || typeof parsed.checkout_url !== 'string') {
    return { ok: false, checkoutUrl: null, providerRef: null, code: 'response_malformed' };
  }
  // The link a customer will open must be a public HTTPS URL; anything
  // else (http, private, credentialed) is refused, never surfaced.
  const link = checkOutboundUrl(parsed.checkout_url, { allowPrivate: false });
  if (!link.ok) return { ok: false, checkoutUrl: null, providerRef: null, code: 'checkout_url_refused' };
  const providerRef = typeof parsed.provider_ref === 'string' && parsed.provider_ref.length <= 128
    ? parsed.provider_ref : null;
  return { ok: true, checkoutUrl: link.url, providerRef, code: 'created' };
}

const SELECT = `id, reservation_id AS reservationId, contact_id AS contactId,
  service_id AS serviceId, provider_id AS providerId, amount_minor AS amountMinor,
  currency, state, checkout_url AS checkoutUrl, provider_ref AS providerRef,
  attempts, last_error AS lastError, paid_at_ms AS paidAtMs,
  deposit_minor AS depositMinor, balance_minor AS balanceMinor,
  deposit_paid_at_ms AS depositPaidAtMs, balance_checkout_url AS balanceCheckoutUrl,
  balance_provider_ref AS balanceProviderRef, balance_attempts AS balanceAttempts,
  balance_last_error AS balanceLastError, balance_due_at_ms AS balanceDueAtMs,
  refunded_minor AS refundedMinor,
  created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs`;

/**
 * Durable payment ledger for bookings. One row per reservation; the
 * state machine is forward-only per transition guard, webhook events
 * are recorded by event id so a replay can never double-confirm, and
 * amounts are frozen at hold time from the service terms.
 */
export class BookingPaymentStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.payments', [{
      version: 1, name: 'booking_payments', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_payment_config (
          brand_id TEXT NOT NULL PRIMARY KEY,
          config TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_payments (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          reservation_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          amount_minor INTEGER NOT NULL CHECK(amount_minor >= 1),
          currency TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','paid','paid_manual','failed','expired','voided','refund_pending','refunded')),
          checkout_url TEXT,
          provider_ref TEXT,
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
          last_error TEXT,
          paid_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id),
          UNIQUE (brand_id, reservation_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_payments_state
          ON agenda_payments(brand_id, state)
          WHERE state IN ('pending','failed','refund_pending');
        CREATE TABLE IF NOT EXISTS agenda_payment_events (
          brand_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          reservation_id TEXT,
          outcome TEXT NOT NULL,
          received_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, event_id)
        ) STRICT;
      `),
    }, {
      // Deposit split (#461 remainder): rebuild with the widened state
      // CHECK and the deposit/balance/refund columns. Existing rows are
      // full-amount payments: deposit_minor stays NULL, balance 0.
      version: 2, name: 'booking_payment_deposits', up: () => db.exec(`
        CREATE TABLE agenda_payments_v2 (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          reservation_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          amount_minor INTEGER NOT NULL CHECK(amount_minor >= 1),
          currency TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','paid','paid_manual','failed','expired','voided','refund_pending','refunded','deposit_paid','balance_pending','balance_overdue','partially_refunded')),
          checkout_url TEXT,
          provider_ref TEXT,
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
          last_error TEXT,
          paid_at_ms INTEGER,
          deposit_minor INTEGER CHECK(deposit_minor IS NULL OR deposit_minor >= 1),
          balance_minor INTEGER NOT NULL DEFAULT 0 CHECK(balance_minor >= 0),
          deposit_paid_at_ms INTEGER,
          balance_checkout_url TEXT,
          balance_provider_ref TEXT,
          balance_attempts INTEGER NOT NULL DEFAULT 0 CHECK(balance_attempts >= 0),
          balance_last_error TEXT,
          balance_due_at_ms INTEGER,
          refunded_minor INTEGER NOT NULL DEFAULT 0 CHECK(refunded_minor >= 0),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id),
          UNIQUE (brand_id, reservation_id)
        ) STRICT;
        INSERT INTO agenda_payments_v2(brand_id,id,reservation_id,contact_id,service_id,provider_id,
          amount_minor,currency,state,checkout_url,provider_ref,attempts,last_error,paid_at_ms,
          created_at_ms,updated_at_ms)
        SELECT brand_id,id,reservation_id,contact_id,service_id,provider_id,
          amount_minor,currency,state,checkout_url,provider_ref,attempts,last_error,paid_at_ms,
          created_at_ms,updated_at_ms FROM agenda_payments;
        DROP TABLE agenda_payments;
        ALTER TABLE agenda_payments_v2 RENAME TO agenda_payments;
        CREATE INDEX IF NOT EXISTS idx_agenda_payments_state
          ON agenda_payments(brand_id, state)
          WHERE state IN ('pending','failed','refund_pending','deposit_paid','balance_pending','balance_overdue','partially_refunded');
      `),
    }]);
  }

  getConfig(brand: string): BookingPaymentConfig | null {
    const row = this.db.query<{ config: string }, [string]>(
      'SELECT config FROM agenda_payment_config WHERE brand_id=?').get(brand);
    if (!row) return null;
    try {
      const parsed = parseBookingPaymentConfig(JSON.parse(row.config));
      return parsed.ok ? parsed.value : null;
    } catch {
      return null;
    }
  }

  setConfig(brand: string, config: BookingPaymentConfig | null, now: number): void {
    if (config === null) {
      this.db.run('DELETE FROM agenda_payment_config WHERE brand_id=?', [brand]);
      return;
    }
    this.db.run(`
      INSERT INTO agenda_payment_config (brand_id, config, updated_at_ms) VALUES (?,?,?)
      ON CONFLICT(brand_id) DO UPDATE SET config=excluded.config, updated_at_ms=excluded.updated_at_ms
    `, [brand, JSON.stringify(config), now]);
  }

  get(brand: string, reservationId: string): BookingPayment | undefined {
    return this.db.query<BookingPayment, [string, string]>(
      `SELECT ${SELECT} FROM agenda_payments WHERE brand_id=? AND reservation_id=?`
    ).get(brand, reservationId) ?? undefined;
  }

  list(brand: string, limit = 100): BookingPayment[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 500);
    return this.db.query<BookingPayment, [string, number]>(
      `SELECT ${SELECT} FROM agenda_payments WHERE brand_id=? ORDER BY created_at_ms DESC LIMIT ?`
    ).all(brand, bounded);
  }

  /** Create the pending row for a fresh hold; a second create replays the row. */
  create(brand: string, input: {
    id: string; reservationId: string; contactId: string; serviceId: string;
    providerId: string; terms: ServicePaymentTerms; startMs: number;
  }, now: number): BookingPayment {
    const depositMinor = depositMinorFor(input.terms);
    const balanceMinor = depositMinor === null ? 0 : input.terms.amountMinor - depositMinor;
    const dueHours = input.terms.deposit?.balanceDueHoursBefore ?? 0;
    const balanceDueAtMs = depositMinor === null ? null : input.startMs - dueHours * 3_600_000;
    this.db.run(`
      INSERT INTO agenda_payments(brand_id,id,reservation_id,contact_id,service_id,provider_id,
        amount_minor,currency,state,deposit_minor,balance_minor,balance_due_at_ms,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)
      ON CONFLICT(brand_id, reservation_id) DO NOTHING
    `, [brand, input.id, input.reservationId, input.contactId, input.serviceId, input.providerId,
      input.terms.amountMinor, input.terms.currency, depositMinor, balanceMinor, balanceDueAtMs, now, now]);
    const row = this.get(brand, input.reservationId);
    if (!row) throw new Error('payment row missing after create');
    return row;
  }

  /** Record a checkout-create attempt outcome; attempts only ever grow. */
  recordCheckout(brand: string, reservationId: string, result: CheckoutCreateResult, now: number): BookingPayment | undefined {
    const changed = this.db.run(`
      UPDATE agenda_payments SET attempts=attempts+1, updated_at_ms=?,
        checkout_url=CASE WHEN ? THEN ? ELSE checkout_url END,
        provider_ref=CASE WHEN ? THEN ? ELSE provider_ref END,
        last_error=CASE WHEN ? THEN NULL ELSE ? END,
        state=CASE WHEN state='failed' AND ? THEN 'pending' ELSE state END
      WHERE brand_id=? AND reservation_id=? AND state IN ('pending','failed')
    `, [now, result.ok ? 1 : 0, result.checkoutUrl, result.ok ? 1 : 0, result.providerRef,
      result.ok ? 1 : 0, result.code, result.ok ? 1 : 0, brand, reservationId]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  /** Note a create that never reached the provider (unconfigured/blocked slot). */
  recordUnconfigured(brand: string, reservationId: string, now: number,
    code: 'payment_unconfigured' | 'ssrf_blocked' = 'payment_unconfigured'): BookingPayment | undefined {
    this.db.run(`
      UPDATE agenda_payments SET last_error=?, updated_at_ms=?
      WHERE brand_id=? AND reservation_id=? AND state IN ('pending','failed') AND checkout_url IS NULL
    `, [code, now, brand, reservationId]);
    return this.get(brand, reservationId);
  }

  private transition(brand: string, reservationId: string, from: BookingPaymentState[],
    to: BookingPaymentState, now: number, paidAt: boolean): BookingPayment | undefined {
    const marks = from.map(() => '?').join(',');
    const changed = this.db.run(`
      UPDATE agenda_payments SET state=?, updated_at_ms=?,
        paid_at_ms=CASE WHEN ? THEN ? ELSE paid_at_ms END
      WHERE brand_id=? AND reservation_id=? AND state IN (${marks})
    `, [to, now, paidAt ? 1 : 0, now, brand, reservationId, ...from]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  markPaid(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId, ['pending', 'failed'], 'paid', now, true);
  }

  markPaidManual(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId, ['pending', 'failed'], 'paid_manual', now, true);
  }

  markFailed(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId, ['pending'], 'failed', now, false);
  }

  markExpired(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId, ['pending', 'failed'], 'expired', now, false);
  }

  markVoided(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId, ['pending', 'failed'], 'voided', now, false);
  }

  markRefundPending(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId,
      ['paid', 'paid_manual', 'deposit_paid', 'balance_pending', 'balance_overdue'],
      'refund_pending', now, false);
  }

  /**
   * Complete a refund of `amountMinor` (default: everything still due).
   * A partial completion lands in partially_refunded with the remainder
   * still due; over-refunding the verified paid amount is refused.
   */
  markRefunded(brand: string, reservationId: string, now: number,
    amountMinor?: number): BookingPayment | undefined {
    const payment = this.get(brand, reservationId);
    if (!payment || (payment.state !== 'refund_pending' && payment.state !== 'partially_refunded')) {
      return undefined;
    }
    const due = refundDueMinorFor(payment);
    const amount = amountMinor ?? due;
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > due) return undefined;
    const refundedMinor = payment.refundedMinor + amount;
    const to: BookingPaymentState = refundedMinor >= paidMinorFor(payment)
      ? 'refunded' : 'partially_refunded';
    const changed = this.db.run(`
      UPDATE agenda_payments SET state=?, refunded_minor=?, updated_at_ms=?
      WHERE brand_id=? AND reservation_id=? AND state IN ('refund_pending','partially_refunded')
    `, [to, refundedMinor, now, brand, reservationId]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  // --- deposit legs (#461 remainder) ----------------------------------------

  /** Verified deposit (webhook): pending/failed → deposit_paid. */
  markDepositPaid(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    const changed = this.db.run(`
      UPDATE agenda_payments SET state='deposit_paid', deposit_paid_at_ms=?, updated_at_ms=?
      WHERE brand_id=? AND reservation_id=? AND state IN ('pending','failed') AND deposit_minor IS NOT NULL
    `, [now, now, brand, reservationId]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  /** Owner-marked deposit (cash/transfer): same state, owner-attested. */
  markDepositPaidManual(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.markDepositPaid(brand, reservationId, now);
  }

  /** Record a balance checkout-create outcome; success → balance_pending. */
  recordBalanceCheckout(brand: string, reservationId: string,
    result: CheckoutCreateResult, now: number): BookingPayment | undefined {
    const changed = this.db.run(`
      UPDATE agenda_payments SET balance_attempts=balance_attempts+1, updated_at_ms=?,
        balance_checkout_url=CASE WHEN ? THEN ? ELSE balance_checkout_url END,
        balance_provider_ref=CASE WHEN ? THEN ? ELSE balance_provider_ref END,
        balance_last_error=CASE WHEN ? THEN NULL ELSE ? END,
        state=CASE WHEN ? AND state='deposit_paid' THEN 'balance_pending' ELSE state END
      WHERE brand_id=? AND reservation_id=? AND state IN ('deposit_paid','balance_pending','balance_overdue')
    `, [now, result.ok ? 1 : 0, result.checkoutUrl, result.ok ? 1 : 0, result.providerRef,
      result.ok ? 1 : 0, result.code, result.ok ? 1 : 0, brand, reservationId]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  /** Note a balance create that never reached the provider. */
  recordBalanceUnconfigured(brand: string, reservationId: string, now: number,
    code: 'payment_unconfigured' | 'ssrf_blocked' = 'payment_unconfigured'): BookingPayment | undefined {
    this.db.run(`
      UPDATE agenda_payments SET balance_last_error=?, updated_at_ms=?
      WHERE brand_id=? AND reservation_id=? AND state IN ('deposit_paid','balance_pending','balance_overdue')
        AND balance_checkout_url IS NULL
    `, [code, now, brand, reservationId]);
    return this.get(brand, reservationId);
  }

  /** Verified balance (webhook): settles the full price. */
  markBalancePaid(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId,
      ['deposit_paid', 'balance_pending', 'balance_overdue'], 'paid', now, true);
  }

  /** Owner-marked balance (cash/transfer): settles as paid_manual. */
  markBalancePaidManual(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId,
      ['deposit_paid', 'balance_pending', 'balance_overdue'], 'paid_manual', now, true);
  }

  /** A failed balance attempt clears the link so a retry mints a fresh one. */
  markBalanceFailed(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    const changed = this.db.run(`
      UPDATE agenda_payments SET balance_checkout_url=NULL, balance_last_error='payment_failed',
        state=CASE WHEN state='deposit_paid' THEN 'balance_pending' ELSE state END,
        updated_at_ms=?
      WHERE brand_id=? AND reservation_id=? AND state IN ('deposit_paid','balance_pending','balance_overdue')
    `, [now, brand, reservationId]);
    return changed.changes === 1 ? this.get(brand, reservationId) : undefined;
  }

  /** Balance due time passed unpaid; the booking itself is untouched. */
  markBalanceOverdue(brand: string, reservationId: string, now: number): BookingPayment | undefined {
    return this.transition(brand, reservationId,
      ['deposit_paid', 'balance_pending'], 'balance_overdue', now, false);
  }

  /**
   * Record a webhook event id exactly once. Returns false when the id
   * was already seen (replay), so the caller changes nothing twice.
   */
  recordEvent(brand: string, eventId: string, reservationId: string | null,
    outcome: string, now: number): boolean {
    const changed = this.db.run(`
      INSERT INTO agenda_payment_events(brand_id,event_id,reservation_id,outcome,received_at_ms)
      VALUES (?,?,?,?,?) ON CONFLICT(brand_id, event_id) DO NOTHING
    `, [brand, eventId, reservationId, outcome, now]);
    return changed.changes === 1;
  }

  eventSeen(brand: string, eventId: string): boolean {
    return this.db.query('SELECT 1 FROM agenda_payment_events WHERE brand_id=? AND event_id=?')
      .get(brand, eventId) !== null;
  }

  counts(brand: string): Record<BookingPaymentState, number> {
    const out: Record<BookingPaymentState, number> = {
      pending: 0, paid: 0, paid_manual: 0, failed: 0,
      expired: 0, voided: 0, refund_pending: 0, refunded: 0,
      deposit_paid: 0, balance_pending: 0, balance_overdue: 0, partially_refunded: 0,
    };
    const rows = this.db.query<{ state: BookingPaymentState; c: number }, [string]>(
      'SELECT state, COUNT(*) AS c FROM agenda_payments WHERE brand_id=? GROUP BY state').all(brand);
    for (const row of rows) out[row.state] = row.c;
    return out;
  }
}
