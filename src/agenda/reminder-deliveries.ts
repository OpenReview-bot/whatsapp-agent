import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  parseReminderTransports, normalizeEmail, normalizePhone,
  type ReminderChannel, type ReminderDeliveryChannel, type ReminderLocale, type ReminderTransports,
} from './reminder-channels';

// #461 remainder: durable reminder delivery ledger. Every due reminder
// becomes a row with a deterministic id (FL-067) and an honest terminal
// state — sent, dead, suppressed, unconfigured, no_address,
// skipped_cancelled, or missed — so a reminder is never silently dropped
// and a restart can never double-send.
//
// #461 ledger unification: WhatsApp reminders are rows here too. This
// ledger owns scheduling and suppression state; the SendLedger owns send
// state. A WhatsApp row links to its SendLedger intent (sendIntentId +
// sendRevision, the deterministic source identity), and reconciliation
// maps the intent's state back: accepted/delivered/read → sent, uncertain
// → uncertain (never auto-resent), failed → the retry ladder. 'held'
// parks a row whose reminder a legacy proactive draft still owns.

export type ReminderDeliveryState =
  | 'pending' | 'sent' | 'failed' | 'dead' | 'suppressed'
  | 'unconfigured' | 'no_address' | 'skipped_cancelled' | 'missed'
  | 'uncertain' | 'held';

/** States no transition may leave: the reminder's fate is decided. */
export const TERMINAL_DELIVERY_STATES: ReadonlySet<ReminderDeliveryState> = new Set([
  'sent', 'dead', 'suppressed', 'unconfigured', 'no_address', 'skipped_cancelled', 'missed',
]);

export interface ReminderDelivery {
  id: string;
  reservationId: string;
  contactId: string;
  channel: ReminderDeliveryChannel;
  leadMinutes: number;
  startMs: number;
  /** Normalized destination (email or phone digits); null until first attempt resolves it. */
  address: string | null;
  state: ReminderDeliveryState;
  attempts: number;
  nextAttemptMs: number | null;
  /** Typed failure code (never provider prose, which can echo addresses). */
  lastError: string | null;
  /** Linked SendLedger intent (WhatsApp rows); the send-state source of truth. */
  sendIntentId: string | null;
  /** Deterministic source revision of the linked intent (attempt number). */
  sendRevision: number | null;
  /** 'reminder' rows dispatch on the tick; 'test' rows are owner test-sends. */
  kind: 'reminder' | 'test';
  /** WhatsApp route the last attempt took; null until first WhatsApp attempt. */
  sendRoute: 'text' | 'template' | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ReminderContact {
  contactId: string;
  email: string | null;
  smsPhone: string | null;
  locale: ReminderLocale | null;
}

export type SuppressionSource = 'owner' | 'sms_webhook' | 'email_unsubscribe';

export interface ReminderSuppression {
  channel: ReminderChannel;
  address: string;
  reason: string | null;
  /** Who recorded the opt-out: the owner, an inbound STOP, or an unsubscribe click. */
  source: SuppressionSource;
  createdAtMs: number;
  updatedAtMs: number;
}

export type OptoutEventAction = 'suppressed' | 'unsuppressed' | 'ignored';

/** One audited opt-out event: a state change, a reversal, or an ignored inbound. */
export interface ReminderOptoutEvent {
  id: string;
  channel: ReminderChannel;
  address: string;
  action: OptoutEventAction;
  source: SuppressionSource;
  /** Normalized keyword that matched (SMS), never the raw message body. */
  keyword: string | null;
  providerMessageId: string | null;
  createdAtMs: number;
}

/** Retry delays after failed attempts 1..3; attempt 4 is the last. */
export const REMINDER_RETRY_LADDER_MS: readonly number[] = [5 * 60_000, 30 * 60_000, 2 * 3_600_000];
export const REMINDER_MAX_ATTEMPTS = REMINDER_RETRY_LADDER_MS.length + 1;

const SELECT = `id, reservation_id AS reservationId, contact_id AS contactId, channel,
  lead_min AS leadMinutes, start_ms AS startMs, address, state, attempts,
  next_attempt_ms AS nextAttemptMs, last_error AS lastError,
  send_intent_id AS sendIntentId, send_revision AS sendRevision,
  kind, send_route AS sendRoute,
  created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs`;

export function reminderDeliveryId(reservationId: string, startMs: number, channel: ReminderDeliveryChannel, leadMinutes: number): string {
  return `rem:${reservationId}:${startMs}:${channel}:${leadMinutes}`;
}

export class ReminderStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.reminders', [{
      version: 1, name: 'reminder_channels', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_reminder_transports (
          brand_id TEXT NOT NULL PRIMARY KEY,
          config TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_reminder_contacts (
          brand_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          email TEXT,
          sms_phone TEXT,
          locale TEXT CHECK(locale IN ('ar', 'en')),
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, contact_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_reminder_suppressions (
          brand_id TEXT NOT NULL,
          channel TEXT NOT NULL CHECK(channel IN ('email', 'sms')),
          address TEXT NOT NULL,
          reason TEXT,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, channel, address)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_reminder_deliveries (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          reservation_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          channel TEXT NOT NULL CHECK(channel IN ('email', 'sms')),
          lead_min INTEGER NOT NULL CHECK(lead_min BETWEEN 5 AND 10080),
          start_ms INTEGER NOT NULL,
          address TEXT,
          state TEXT NOT NULL CHECK(state IN
            ('pending', 'sent', 'failed', 'dead', 'suppressed', 'unconfigured', 'no_address', 'skipped_cancelled', 'missed')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
          next_attempt_ms INTEGER,
          last_error TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_reminder_due
          ON agenda_reminder_deliveries(brand_id, state, next_attempt_ms)
          WHERE state IN ('pending', 'failed');
        CREATE INDEX IF NOT EXISTS idx_agenda_reminder_contact
          ON agenda_reminder_deliveries(brand_id, contact_id);
      `),
    }, {
      // #461 remainder: inbound opt-out ingestion. Suppressions record who
      // opted the address out, and every accepted inbound event (STOP,
      // START reversal, ignored chatter, owner action) is audited.
      version: 2, name: 'reminder_optout_ingestion', up: () => db.exec(`
        ALTER TABLE agenda_reminder_suppressions
          ADD COLUMN source TEXT NOT NULL DEFAULT 'owner'
          CHECK(source IN ('owner', 'sms_webhook', 'email_unsubscribe'));
        ALTER TABLE agenda_reminder_suppressions ADD COLUMN updated_at_ms INTEGER;
        CREATE TABLE IF NOT EXISTS agenda_reminder_optout_events (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          channel TEXT NOT NULL CHECK(channel IN ('email', 'sms')),
          address TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('suppressed', 'unsuppressed', 'ignored')),
          source TEXT NOT NULL CHECK(source IN ('owner', 'sms_webhook', 'email_unsubscribe')),
          keyword TEXT,
          provider_message_id TEXT,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_agenda_optout_provider_msg
          ON agenda_reminder_optout_events(brand_id, provider_message_id)
          WHERE provider_message_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_agenda_optout_recent
          ON agenda_reminder_optout_events(brand_id, created_at_ms);
      `),
    }, {
      // #461 ledger unification: WhatsApp deliveries join this ledger,
      // linked to SendLedger intents. The STRICT table's CHECKs widen via
      // a rebuild; existing email/SMS rows carry over with null links
      // (their sends never had intents), and upcoming WhatsApp rows are
      // backfilled by the tick, which settles legacy proactive sends
      // instead of re-sending them.
      version: 3, name: 'reminder_ledger_unification', up: () => db.exec(`
        CREATE TABLE agenda_reminder_deliveries_v3 (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          reservation_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          channel TEXT NOT NULL CHECK(channel IN ('email', 'sms', 'whatsapp')),
          lead_min INTEGER NOT NULL CHECK(lead_min BETWEEN 5 AND 10080),
          start_ms INTEGER NOT NULL,
          address TEXT,
          state TEXT NOT NULL CHECK(state IN
            ('pending', 'sent', 'failed', 'dead', 'suppressed', 'unconfigured', 'no_address', 'skipped_cancelled', 'missed', 'uncertain', 'held')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
          next_attempt_ms INTEGER,
          last_error TEXT,
          send_intent_id TEXT,
          send_revision INTEGER CHECK(send_revision IS NULL OR send_revision >= 1),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        INSERT INTO agenda_reminder_deliveries_v3
          (brand_id, id, reservation_id, contact_id, channel, lead_min, start_ms,
           address, state, attempts, next_attempt_ms, last_error, created_at_ms, updated_at_ms)
          SELECT brand_id, id, reservation_id, contact_id, channel, lead_min, start_ms,
           address, state, attempts, next_attempt_ms, last_error, created_at_ms, updated_at_ms
          FROM agenda_reminder_deliveries;
        DROP TABLE agenda_reminder_deliveries;
        ALTER TABLE agenda_reminder_deliveries_v3 RENAME TO agenda_reminder_deliveries;
        CREATE INDEX IF NOT EXISTS idx_agenda_reminder_due
          ON agenda_reminder_deliveries(brand_id, state, next_attempt_ms)
          WHERE state IN ('pending', 'failed');
        CREATE INDEX IF NOT EXISTS idx_agenda_reminder_contact
          ON agenda_reminder_deliveries(brand_id, contact_id);
        CREATE INDEX IF NOT EXISTS idx_agenda_reminder_send_intent
          ON agenda_reminder_deliveries(brand_id, send_intent_id)
          WHERE send_intent_id IS NOT NULL;
      `),
    }, {
      // #461 remainder: WhatsApp template fallback + owner test-send. Rows
      // gain a kind (reminder vs owner test-send — test rows never enter
      // reminder dispatch) and the WhatsApp route the last attempt took
      // (text vs template), so the deliveries view can name how a reminder
      // travelled and why a held one is waiting.
      version: 4, name: 'reminder_template_test_send', up: () => db.exec(`
        ALTER TABLE agenda_reminder_deliveries
          ADD COLUMN kind TEXT NOT NULL DEFAULT 'reminder'
          CHECK(kind IN ('reminder', 'test'));
        ALTER TABLE agenda_reminder_deliveries
          ADD COLUMN send_route TEXT CHECK(send_route IN ('text', 'template'));
      `),
    }]);
  }

  // --- transport config (env names only) -----------------------------------

  getTransports(brand: string): ReminderTransports {
    const empty: ReminderTransports = {
      smtp: null, smsWebhook: null, optout: null, whatsappTemplate: null, whatsappTestNumber: null,
    };
    const row = this.db.query<{ config: string }, [string]>(
      'SELECT config FROM agenda_reminder_transports WHERE brand_id=?').get(brand);
    if (!row) return empty;
    try {
      const parsed = parseReminderTransports(JSON.parse(row.config));
      // A corrupt stored config reads as unconfigured — the safe direction.
      return parsed.ok ? parsed.value : empty;
    } catch {
      return empty;
    }
  }

  setTransports(brand: string, transports: ReminderTransports, now: number): void {
    this.db.run(`
      INSERT INTO agenda_reminder_transports (brand_id, config, updated_at_ms) VALUES (?,?,?)
      ON CONFLICT(brand_id) DO UPDATE SET config=excluded.config, updated_at_ms=excluded.updated_at_ms
    `, [brand, JSON.stringify(transports), now]);
  }

  // --- per-contact channel addresses ----------------------------------------

  getContact(brand: string, contactId: string): ReminderContact | null {
    const row = this.db.query<{ email: string | null; smsPhone: string | null; locale: ReminderLocale | null }, [string, string]>(
      'SELECT email, sms_phone AS smsPhone, locale FROM agenda_reminder_contacts WHERE brand_id=? AND contact_id=?'
    ).get(brand, contactId);
    return row ? { contactId, email: row.email, smsPhone: row.smsPhone, locale: row.locale } : null;
  }

  /** Returns false when a supplied address does not normalize. */
  setContact(brand: string, contact: ReminderContact, now: number): boolean {
    const email = contact.email === null ? null : normalizeEmail(contact.email);
    if (contact.email !== null && email === null) return false;
    const smsPhone = contact.smsPhone === null ? null : normalizePhone(contact.smsPhone);
    if (contact.smsPhone !== null && smsPhone === null) return false;
    if (contact.locale !== null && contact.locale !== 'ar' && contact.locale !== 'en') return false;
    this.db.run(`
      INSERT INTO agenda_reminder_contacts (brand_id, contact_id, email, sms_phone, locale, updated_at_ms)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(brand_id, contact_id) DO UPDATE SET
        email=excluded.email, sms_phone=excluded.sms_phone, locale=excluded.locale,
        updated_at_ms=excluded.updated_at_ms
    `, [brand, contact.contactId, email, smsPhone, contact.locale, now]);
    return true;
  }

  // --- suppressions (email/SMS opt-outs) -------------------------------------

  normalizeAddress(channel: ReminderChannel, address: unknown): string | null {
    return channel === 'email' ? normalizeEmail(address) : normalizePhone(address);
  }

  suppress(
    brand: string, channel: ReminderChannel, address: unknown, reason: string | null, now: number,
    source: SuppressionSource = 'owner', keyword: string | null = null,
    providerMessageId: string | null = null,
  ): boolean {
    const normalized = this.normalizeAddress(channel, address);
    if (!normalized) return false;
    const boundedReason = reason === null ? null : reason.slice(0, 200);
    // Suppression and its audit event commit together (FL-079): the
    // owner must never see an opt-out with no trail, or a trail with
    // no opt-out behind it.
    this.db.transaction(() => {
      this.db.run(`
        INSERT INTO agenda_reminder_suppressions
          (brand_id, channel, address, reason, source, created_at_ms, updated_at_ms)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(brand_id, channel, address) DO UPDATE SET
          reason=excluded.reason, source=excluded.source, updated_at_ms=excluded.updated_at_ms
      `, [brand, channel, normalized, boundedReason, source, now, now]);
      this.insertOptoutEvent(brand, {
        channel, address: normalized, action: 'suppressed', source, keyword, providerMessageId,
      }, now);
    })();
    return true;
  }

  unsuppress(
    brand: string, channel: ReminderChannel, address: unknown,
    source: SuppressionSource = 'owner', keyword: string | null = null,
    providerMessageId: string | null = null, now?: number,
  ): boolean {
    const normalized = this.normalizeAddress(channel, address);
    if (!normalized) return false;
    const at = now ?? Date.now();
    let removed = false;
    this.db.transaction(() => {
      const changed = this.db.run(
        'DELETE FROM agenda_reminder_suppressions WHERE brand_id=? AND channel=? AND address=?',
        [brand, channel, normalized]);
      removed = changed.changes === 1;
      // A reversal is audited even when nothing was suppressed: the
      // inbound START happened, and the trail should say so.
      this.insertOptoutEvent(brand, {
        channel, address: normalized, action: 'unsuppressed', source, keyword, providerMessageId,
      }, at);
    })();
    return removed;
  }

  // --- opt-out audit events ---------------------------------------------------

  private insertOptoutEvent(brand: string, event: {
    channel: ReminderChannel; address: string; action: OptoutEventAction;
    source: SuppressionSource; keyword: string | null; providerMessageId: string | null;
  }, now: number): void {
    // A provider message id makes the event id deterministic, so a
    // webhook retry collides with the unique index instead of doubling.
    const id = event.providerMessageId ? `opt:${event.providerMessageId}` : `opt:${crypto.randomUUID()}`;
    this.db.run(`
      INSERT INTO agenda_reminder_optout_events
        (brand_id, id, channel, address, action, source, keyword, provider_message_id, created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)
    `, [brand, id, event.channel, event.address, event.action, event.source,
      event.keyword, event.providerMessageId, now]);
  }

  /** Record an accepted inbound that changed nothing (ordinary chatter). */
  recordIgnoredOptout(brand: string, channel: ReminderChannel, address: unknown,
    source: SuppressionSource, providerMessageId: string | null, now: number): boolean {
    const normalized = this.normalizeAddress(channel, address);
    if (!normalized) return false;
    this.insertOptoutEvent(brand, {
      channel, address: normalized, action: 'ignored', source, keyword: null, providerMessageId,
    }, now);
    return true;
  }

  optoutEventByProviderId(brand: string, providerMessageId: string): ReminderOptoutEvent | undefined {
    return this.db.query<ReminderOptoutEvent, [string, string]>(
      `SELECT id, channel, address, action, source, keyword,
         provider_message_id AS providerMessageId, created_at_ms AS createdAtMs
       FROM agenda_reminder_optout_events WHERE brand_id=? AND provider_message_id=?`
    ).get(brand, providerMessageId) ?? undefined;
  }

  listOptoutEvents(brand: string, limit = 100): ReminderOptoutEvent[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 500);
    return this.db.query<ReminderOptoutEvent, [string, number]>(
      `SELECT id, channel, address, action, source, keyword,
         provider_message_id AS providerMessageId, created_at_ms AS createdAtMs
       FROM agenda_reminder_optout_events WHERE brand_id=?
       ORDER BY created_at_ms ASC, rowid ASC LIMIT ?`
    ).all(brand, bounded);
  }

  isSuppressed(brand: string, channel: ReminderChannel, normalizedAddress: string): boolean {
    return this.db.query(
      'SELECT 1 FROM agenda_reminder_suppressions WHERE brand_id=? AND channel=? AND address=? LIMIT 1'
    ).get(brand, channel, normalizedAddress) !== null;
  }

  listSuppressions(brand: string): ReminderSuppression[] {
    return this.db.query<ReminderSuppression, [string]>(
      `SELECT channel, address, reason, source, created_at_ms AS createdAtMs,
         COALESCE(updated_at_ms, created_at_ms) AS updatedAtMs
       FROM agenda_reminder_suppressions WHERE brand_id=? ORDER BY channel, address`
    ).all(brand);
  }

  // --- delivery ledger --------------------------------------------------------

  /** Idempotent row creation: the deterministic id makes re-ticks no-ops. */
  ensureDelivery(brand: string, input: {
    reservationId: string; contactId: string; channel: ReminderDeliveryChannel;
    leadMinutes: number; startMs: number;
  }, now: number): ReminderDelivery {
    const id = reminderDeliveryId(input.reservationId, input.startMs, input.channel, input.leadMinutes);
    this.db.run(`
      INSERT OR IGNORE INTO agenda_reminder_deliveries
        (brand_id, id, reservation_id, contact_id, channel, lead_min, start_ms,
         address, state, attempts, next_attempt_ms, last_error, created_at_ms, updated_at_ms)
      VALUES (?,?,?,?,?,?,?,NULL,'pending',0,?,NULL,?,?)
    `, [brand, id, input.reservationId, input.contactId, input.channel,
      input.leadMinutes, input.startMs, now, now, now]);
    const row = this.getDelivery(brand, id);
    if (!row) throw new Error('Reminder delivery vanished after insert');
    return row;
  }

  getDelivery(brand: string, id: string): ReminderDelivery | undefined {
    return this.db.query<ReminderDelivery, [string, string]>(
      `SELECT ${SELECT} FROM agenda_reminder_deliveries WHERE brand_id=? AND id=?`
    ).get(brand, id) ?? undefined;
  }

  listDue(brand: string, now: number, limit = 20): ReminderDelivery[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 100);
    return this.db.query<ReminderDelivery, [string, number, number]>(
      `SELECT ${SELECT} FROM agenda_reminder_deliveries
       WHERE brand_id=? AND kind='reminder' AND state IN ('pending', 'failed')
         AND (next_attempt_ms IS NULL OR next_attempt_ms<=?)
       ORDER BY start_ms ASC, id ASC LIMIT ?`
    ).all(brand, now, bounded);
  }

  /**
   * Owner test-send row: deterministic per 5-minute bucket, so a
   * double-click replays the same ledger row (and its SendLedger intent)
   * instead of sending twice. Test rows reconcile like reminder rows but
   * never enter reminder dispatch.
   */
  ensureTestDelivery(brand: string, input: { ownerChatId: string; nowMs: number }): ReminderDelivery {
    const bucket = Math.floor(input.nowMs / 300_000);
    const id = `remtest:${input.ownerChatId.split('@')[0]}:${bucket}`;
    this.db.run(`
      INSERT OR IGNORE INTO agenda_reminder_deliveries
        (brand_id, id, reservation_id, contact_id, channel, lead_min, start_ms,
         address, state, attempts, next_attempt_ms, last_error, kind, created_at_ms, updated_at_ms)
      VALUES (?,?, 'test-send', ?, 'whatsapp', 5, ?, ?, 'pending', 0, ?, NULL, 'test', ?, ?)
    `, [brand, id, input.ownerChatId, input.nowMs, input.ownerChatId.split('@')[0] ?? null,
      input.nowMs, input.nowMs, input.nowMs]);
    const row = this.getDelivery(brand, id);
    if (!row) throw new Error('Reminder test delivery vanished after insert');
    return row;
  }

  /** Record which WhatsApp route an attempt took (text vs template). */
  setSendRoute(brand: string, id: string, route: 'text' | 'template', now: number): void {
    this.db.run(
      'UPDATE agenda_reminder_deliveries SET send_route=?, updated_at_ms=? WHERE brand_id=? AND id=?',
      [route, now, brand, id]);
  }

  /** Record one attempt outcome; terminal states never move again. */
  recordOutcome(brand: string, id: string, outcome: {
    state: ReminderDeliveryState;
    address: string | null;
    countAttempt: boolean;
    nextAttemptMs: number | null;
    lastError: string | null;
  }, now: number): ReminderDelivery | undefined {
    const changed = this.db.run(`
      UPDATE agenda_reminder_deliveries SET state=?, address=?,
        attempts=attempts+?, next_attempt_ms=?, last_error=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending', 'failed')
    `, [outcome.state, outcome.address, outcome.countAttempt ? 1 : 0,
      outcome.nextAttemptMs, outcome.lastError, now, brand, id]);
    return changed.changes === 1 ? this.getDelivery(brand, id) : undefined;
  }

  /** Link a WhatsApp row to its SendLedger intent (idempotent per revision). */
  linkSendIntent(brand: string, id: string, sendIntentId: string, sendRevision: number, now: number): ReminderDelivery | undefined {
    const changed = this.db.run(`
      UPDATE agenda_reminder_deliveries SET send_intent_id=?, send_revision=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending', 'failed', 'uncertain', 'held')
    `, [sendIntentId, sendRevision, now, brand, id]);
    return changed.changes === 1 ? this.getDelivery(brand, id) : undefined;
  }

  /**
   * WhatsApp rows whose send state needs reconciliation against the
   * SendLedger: linked intents in flight or uncertain, plus held rows
   * still owned by a legacy proactive draft.
   */
  listReconcilable(brand: string, limit = 50): ReminderDelivery[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db.query<ReminderDelivery, [string, number]>(
      `SELECT ${SELECT} FROM agenda_reminder_deliveries
       WHERE brand_id=? AND channel='whatsapp'
         AND state IN ('pending', 'failed', 'uncertain', 'held')
         AND (send_intent_id IS NOT NULL OR state='held')
       ORDER BY start_ms ASC, id ASC LIMIT ?`
    ).all(brand, bounded);
  }

  /**
   * Reconciliation transition: maps SendLedger/legacy truth onto a
   * non-terminal row. Terminal rows never move (a settled reminder is
   * never resurrected), and uncertain rows only leave via evidence.
   */
  reconcileOutcome(brand: string, id: string, outcome: {
    state: ReminderDeliveryState;
    countAttempt: boolean;
    nextAttemptMs: number | null;
    lastError: string | null;
  }, now: number): ReminderDelivery | undefined {
    const changed = this.db.run(`
      UPDATE agenda_reminder_deliveries SET state=?,
        attempts=attempts+?, next_attempt_ms=?, last_error=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending', 'failed', 'uncertain', 'held')
    `, [outcome.state, outcome.countAttempt ? 1 : 0,
      outcome.nextAttemptMs, outcome.lastError, now, brand, id]);
    return changed.changes === 1 ? this.getDelivery(brand, id) : undefined;
  }

  listDeliveries(brand: string, limit = 100): ReminderDelivery[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 500);
    return this.db.query<ReminderDelivery, [string, number]>(
      `SELECT ${SELECT} FROM agenda_reminder_deliveries WHERE brand_id=?
       ORDER BY created_at_ms ASC, id ASC LIMIT ?`
    ).all(brand, bounded);
  }

  countsByState(brand: string): Record<string, number> {
    const rows = this.db.query<{ state: string; c: number }, [string]>(
      'SELECT state, COUNT(*) AS c FROM agenda_reminder_deliveries WHERE brand_id=? GROUP BY state'
    ).all(brand);
    return Object.fromEntries(rows.map(row => [row.state, row.c]));
  }
}
