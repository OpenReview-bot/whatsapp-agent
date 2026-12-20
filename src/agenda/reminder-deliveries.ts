import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  parseReminderTransports, normalizeEmail, normalizePhone,
  type ReminderChannel, type ReminderLocale, type ReminderTransports,
} from './reminder-channels';

// #461 remainder: durable reminder delivery ledger. Every due email/SMS
// reminder becomes a row with a deterministic id (FL-067) and an honest
// terminal state — sent, dead, suppressed, unconfigured, no_address,
// skipped_cancelled, or missed — so a reminder is never silently dropped
// and a restart can never double-send.

export type ReminderDeliveryState =
  | 'pending' | 'sent' | 'failed' | 'dead' | 'suppressed'
  | 'unconfigured' | 'no_address' | 'skipped_cancelled' | 'missed';

export interface ReminderDelivery {
  id: string;
  reservationId: string;
  contactId: string;
  channel: ReminderChannel;
  leadMinutes: number;
  startMs: number;
  /** Normalized destination (email or phone digits); null until first attempt resolves it. */
  address: string | null;
  state: ReminderDeliveryState;
  attempts: number;
  nextAttemptMs: number | null;
  /** Typed failure code (never provider prose, which can echo addresses). */
  lastError: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ReminderContact {
  contactId: string;
  email: string | null;
  smsPhone: string | null;
  locale: ReminderLocale | null;
}

export interface ReminderSuppression {
  channel: ReminderChannel;
  address: string;
  reason: string | null;
  createdAtMs: number;
}

/** Retry delays after failed attempts 1..3; attempt 4 is the last. */
export const REMINDER_RETRY_LADDER_MS: readonly number[] = [5 * 60_000, 30 * 60_000, 2 * 3_600_000];
export const REMINDER_MAX_ATTEMPTS = REMINDER_RETRY_LADDER_MS.length + 1;

const SELECT = `id, reservation_id AS reservationId, contact_id AS contactId, channel,
  lead_min AS leadMinutes, start_ms AS startMs, address, state, attempts,
  next_attempt_ms AS nextAttemptMs, last_error AS lastError,
  created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs`;

export function reminderDeliveryId(reservationId: string, startMs: number, channel: ReminderChannel, leadMinutes: number): string {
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
    }]);
  }

  // --- transport config (env names only) -----------------------------------

  getTransports(brand: string): ReminderTransports {
    const row = this.db.query<{ config: string }, [string]>(
      'SELECT config FROM agenda_reminder_transports WHERE brand_id=?').get(brand);
    if (!row) return { smtp: null, smsWebhook: null };
    try {
      const parsed = parseReminderTransports(JSON.parse(row.config));
      // A corrupt stored config reads as unconfigured — the safe direction.
      return parsed.ok ? parsed.value : { smtp: null, smsWebhook: null };
    } catch {
      return { smtp: null, smsWebhook: null };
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

  suppress(brand: string, channel: ReminderChannel, address: unknown, reason: string | null, now: number): boolean {
    const normalized = this.normalizeAddress(channel, address);
    if (!normalized) return false;
    const boundedReason = reason === null ? null : reason.slice(0, 200);
    this.db.run(`
      INSERT INTO agenda_reminder_suppressions (brand_id, channel, address, reason, created_at_ms)
      VALUES (?,?,?,?,?) ON CONFLICT(brand_id, channel, address) DO UPDATE SET reason=excluded.reason
    `, [brand, channel, normalized, boundedReason, now]);
    return true;
  }

  unsuppress(brand: string, channel: ReminderChannel, address: unknown): boolean {
    const normalized = this.normalizeAddress(channel, address);
    if (!normalized) return false;
    const changed = this.db.run(
      'DELETE FROM agenda_reminder_suppressions WHERE brand_id=? AND channel=? AND address=?',
      [brand, channel, normalized]);
    return changed.changes === 1;
  }

  isSuppressed(brand: string, channel: ReminderChannel, normalizedAddress: string): boolean {
    return this.db.query(
      'SELECT 1 FROM agenda_reminder_suppressions WHERE brand_id=? AND channel=? AND address=? LIMIT 1'
    ).get(brand, channel, normalizedAddress) !== null;
  }

  listSuppressions(brand: string): ReminderSuppression[] {
    return this.db.query<ReminderSuppression, [string]>(
      `SELECT channel, address, reason, created_at_ms AS createdAtMs
       FROM agenda_reminder_suppressions WHERE brand_id=? ORDER BY channel, address`
    ).all(brand);
  }

  // --- delivery ledger --------------------------------------------------------

  /** Idempotent row creation: the deterministic id makes re-ticks no-ops. */
  ensureDelivery(brand: string, input: {
    reservationId: string; contactId: string; channel: ReminderChannel;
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
       WHERE brand_id=? AND state IN ('pending', 'failed')
         AND (next_attempt_ms IS NULL OR next_attempt_ms<=?)
       ORDER BY start_ms ASC, id ASC LIMIT ?`
    ).all(brand, now, bounded);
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
