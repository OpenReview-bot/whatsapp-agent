import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import type { BusyInterval } from './slot-engine';

const MIN = 60_000;
const MAX_DATE = Date.UTC(9999, 0, 1);

export interface ReservationInput {
  id: string;
  brandId: string;
  providerId: string;
  serviceId: string;
  contactId: string;
  startMs: number;
  endMs: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  holdExpiresAtMs: number;
}

export type ReservationStatus = 'held' | 'confirmed' | 'cancelled' | 'expired' | 'attended' | 'no_show';
export type ReservationSyncState = 'none' | 'synced' | 'write_failed' | 'move_failed' | 'delete_failed';
/** Meet/Teams link state (#461): 'unavailable' = provider refused conferencing, booking stands. */
export type ReservationMeetingState = 'none' | 'created' | 'unavailable' | 'failed';

export interface AgendaReservation extends ReservationInput {
  status: ReservationStatus;
  /** External-calendar mirror state (#461); 'none' = no write-back attempted. */
  syncState: ReservationSyncState;
  externalEventId: string | null;
  syncAttempts: number;
  outcomeAtMs: number | null;
  meetingState: ReservationMeetingState;
  meetingUrl: string | null;
}

const SELECT = `id, brand_id AS brandId, provider_id AS providerId,
  service_id AS serviceId, contact_id AS contactId, start_ms AS startMs, end_ms AS endMs,
  before_min AS bufferBeforeMin, after_min AS bufferAfterMin, expires_ms AS holdExpiresAtMs, status,
  sync_state AS syncState, external_event_id AS externalEventId,
  sync_attempts AS syncAttempts, outcome_at_ms AS outcomeAtMs,
  meeting_state AS meetingState, meeting_url AS meetingUrl`;

function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE;
}
function validKey(value: string): boolean {
  return typeof value === 'string' && value.length <= 128 && value.trim() === value && value.length > 0;
}
function validBuffer(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 240;
}

/** This store reserves previously verified time; it never validates availability or authenticates a request. */
export class AgendaReservations {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.reservations', [{
      version: 1, name: 'scoped_holds', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_reservations (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
          before_min INTEGER NOT NULL CHECK(before_min BETWEEN 0 AND 240),
          after_min INTEGER NOT NULL CHECK(after_min BETWEEN 0 AND 240),
          blocked_start_ms INTEGER GENERATED ALWAYS AS (start_ms - before_min * 60000) STORED,
          blocked_end_ms INTEGER GENERATED ALWAYS AS (end_ms + after_min * 60000) STORED,
          expires_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('held', 'confirmed', 'cancelled', 'expired')),
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_reserved_time
          ON agenda_reservations(brand_id, provider_id, blocked_start_ms)
          WHERE status IN ('held', 'confirmed');
        CREATE INDEX IF NOT EXISTS idx_agenda_hold_expiry
          ON agenda_reservations(brand_id, expires_ms)
          WHERE status = 'held';
      `),
    }, {
      // #461: outcome statuses (attended/no_show) need a wider CHECK, and the
      // calendar mirror needs durable sync state; rebuild preserves v1 rows.
      version: 2, name: 'outcomes_and_calendar_sync', up: () => db.exec(`
        CREATE TABLE agenda_reservations_v2 (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          contact_id TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
          before_min INTEGER NOT NULL CHECK(before_min BETWEEN 0 AND 240),
          after_min INTEGER NOT NULL CHECK(after_min BETWEEN 0 AND 240),
          blocked_start_ms INTEGER GENERATED ALWAYS AS (start_ms - before_min * 60000) STORED,
          blocked_end_ms INTEGER GENERATED ALWAYS AS (end_ms + after_min * 60000) STORED,
          expires_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('held', 'confirmed', 'cancelled', 'expired', 'attended', 'no_show')),
          sync_state TEXT NOT NULL DEFAULT 'none'
            CHECK(sync_state IN ('none', 'synced', 'write_failed', 'move_failed', 'delete_failed')),
          external_event_id TEXT,
          sync_attempts INTEGER NOT NULL DEFAULT 0 CHECK(sync_attempts >= 0),
          outcome_at_ms INTEGER,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        INSERT INTO agenda_reservations_v2
          (brand_id,id,provider_id,service_id,contact_id,start_ms,end_ms,before_min,after_min,expires_ms,status)
          SELECT brand_id,id,provider_id,service_id,contact_id,start_ms,end_ms,before_min,after_min,expires_ms,status
          FROM agenda_reservations;
        DROP TABLE agenda_reservations;
        ALTER TABLE agenda_reservations_v2 RENAME TO agenda_reservations;
        CREATE INDEX idx_agenda_reserved_time
          ON agenda_reservations(brand_id, provider_id, blocked_start_ms)
          WHERE status IN ('held', 'confirmed');
        CREATE INDEX idx_agenda_hold_expiry
          ON agenda_reservations(brand_id, expires_ms)
          WHERE status = 'held';
        CREATE INDEX idx_agenda_sync_pending
          ON agenda_reservations(brand_id, sync_state)
          WHERE sync_state IN ('write_failed', 'move_failed', 'delete_failed');
      `),
    }, {
      // #461 remainder: Meet/Teams join-link lifecycle on the reservation.
      version: 3, name: 'meeting_links', up: () => db.exec(`
        ALTER TABLE agenda_reservations ADD COLUMN meeting_state TEXT NOT NULL DEFAULT 'none'
          CHECK(meeting_state IN ('none', 'created', 'unavailable', 'failed'));
        ALTER TABLE agenda_reservations ADD COLUMN meeting_url TEXT;
      `),
    }]);
  }

  private atomic<T>(fn: () => T): T {
    let result!: T;
    this.db.transaction(() => { result = fn(); }).immediate();
    return result;
  }

  get(brand: string, id: string): AgendaReservation | undefined {
    return this.db.query<AgendaReservation, [string, string]>(
      `SELECT ${SELECT} FROM agenda_reservations WHERE brand_id=? AND id=?`
    ).get(brand, id) ?? undefined;
  }

  listUpcoming(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    if (!validTime(fromMs) || !validTime(toMs) || toMs < fromMs) return [];
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db.query<AgendaReservation, [string, number, number, number]>(
      `SELECT ${SELECT} FROM agenda_reservations
       WHERE brand_id=? AND status='confirmed' AND start_ms>? AND start_ms<=?
       ORDER BY start_ms ASC LIMIT ?`
    ).all(brand, fromMs, toMs, bounded);
  }

  busy(brand: string, provider: string, now: number, from = 0, to = MAX_DATE, excludeId?: string): BusyInterval[] {
    if (!validTime(now)) throw new Error('Invalid agenda clock');
    return this.db.query<BusyInterval, [string, string, number, number, number, string | null, string | null]>(`
      SELECT provider_id AS providerId, blocked_start_ms AS startMs, blocked_end_ms AS endMs
      FROM agenda_reservations WHERE brand_id=? AND provider_id=?
        AND (status='confirmed' OR (status='held' AND expires_ms>?))
        AND blocked_end_ms > ? AND blocked_start_ms < ? AND (? IS NULL OR id <> ?)
      ORDER BY blocked_start_ms
    `).all(brand, provider, now, from, to, excludeId ?? null, excludeId ?? null);
  }

  private expire(brand: string, now: number): void {
    this.db.run("UPDATE agenda_reservations SET status='expired' WHERE brand_id=? AND status='held' AND expires_ms<=?", [brand, now]);
  }

  private conflicts(input: ReservationInput): boolean {
    const start = input.startMs - input.bufferBeforeMin * MIN;
    const end = input.endMs + input.bufferAfterMin * MIN;
    return this.db.query(`
      SELECT 1 FROM agenda_reservations WHERE brand_id=? AND provider_id=? AND id<>?
        AND status IN ('held', 'confirmed') AND blocked_start_ms < ? AND blocked_end_ms > ?
      LIMIT 1
    `).get(input.brandId, input.providerId, input.id, end, start) !== null;
  }

  reserve(input: ReservationInput, now: number): AgendaReservation | undefined {
    if (![input.id, input.brandId, input.providerId, input.serviceId, input.contactId].every(validKey) ||
        ![now, input.startMs, input.endMs, input.holdExpiresAtMs].every(validTime) ||
        !validBuffer(input.bufferBeforeMin) || !validBuffer(input.bufferAfterMin) ||
        input.startMs <= now || input.endMs <= input.startMs || input.endMs - input.startMs > 480 * MIN ||
        input.holdExpiresAtMs <= now || input.holdExpiresAtMs > input.startMs ||
        input.holdExpiresAtMs - now > 24 * 60 * MIN) return undefined;
    return this.atomic(() => {
      this.expire(input.brandId, now);
      if (this.get(input.brandId, input.id) || this.conflicts(input)) return undefined;
      this.db.run(`
        INSERT INTO agenda_reservations(brand_id,id,provider_id,service_id,contact_id,start_ms,end_ms,before_min,after_min,expires_ms,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,'held')
      `, [input.brandId, input.id, input.providerId, input.serviceId, input.contactId,
        input.startMs, input.endMs, input.bufferBeforeMin, input.bufferAfterMin, input.holdExpiresAtMs]);
      return this.get(input.brandId, input.id);
    });
  }

  confirm(brand: string, id: string, now: number): AgendaReservation | undefined {
    return this.transition(brand, id, now, 'confirmed');
  }

  cancel(brand: string, id: string, now: number): AgendaReservation | undefined {
    return this.transition(brand, id, now, 'cancelled');
  }

  private transition(brand: string, id: string, now: number, status: 'confirmed' | 'cancelled'): AgendaReservation | undefined {
    if (!validTime(now)) return undefined;
    return this.atomic(() => {
      this.expire(brand, now);
      const changed = this.db.run(`
        UPDATE agenda_reservations SET status=?,
          meeting_url=CASE WHEN ?='cancelled' THEN NULL ELSE meeting_url END,
          meeting_state=CASE WHEN ?='cancelled' THEN 'none' ELSE meeting_state END
        WHERE brand_id=? AND id=? AND start_ms>?
          AND (status='held' OR (?='cancelled' AND status='confirmed'))
      `, [status, status, status, brand, id, now, status]);
      return changed.changes === 1 ? this.get(brand, id) : undefined;
    });
  }

  /** Appointments overlapping a range for agenda surfaces; terminal rows excluded. */
  listRange(brand: string, fromMs: number, toMs: number, limit = 200): AgendaReservation[] {
    if (!validTime(fromMs) || !validTime(toMs) || toMs < fromMs) return [];
    const bounded = Math.min(Math.max(Math.round(limit), 1), 500);
    return this.db.query<AgendaReservation, [string, number, number, number]>(`
      SELECT ${SELECT} FROM agenda_reservations
      WHERE brand_id=? AND status IN ('held','confirmed','attended','no_show')
        AND end_ms>? AND start_ms<?
      ORDER BY start_ms ASC LIMIT ?
    `).all(brand, fromMs, toMs, bounded);
  }

  /** Live holds plus future confirmations for one contact (#461 public cap). */
  countActiveForContact(brand: string, contactId: string, now: number): number {
    if (!validTime(now)) return 0;
    const row = this.db.query<{ c: number }, [string, string, number, number]>(`
      SELECT COUNT(*) AS c FROM agenda_reservations
      WHERE brand_id=? AND contact_id=?
        AND ((status='held' AND expires_ms>?) OR (status='confirmed' AND start_ms>?))
    `).get(brand, contactId, now, now);
    return row?.c ?? 0;
  }

  /** Recent no-shows, newest first — the reactivation detector's input. */
  listNoShows(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    if (!validTime(fromMs) || !validTime(toMs) || toMs < fromMs) return [];
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db.query<AgendaReservation, [string, number, number, number]>(`
      SELECT ${SELECT} FROM agenda_reservations
      WHERE brand_id=? AND status='no_show' AND outcome_at_ms>? AND outcome_at_ms<=?
      ORDER BY outcome_at_ms DESC LIMIT ?
    `).all(brand, fromMs, toMs, bounded);
  }

  /** Confirmed appointments whose end has passed without an outcome. */
  listUnresolvedPast(brand: string, now: number, limit = 50): AgendaReservation[] {
    if (!validTime(now)) return [];
    const bounded = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db.query<AgendaReservation, [string, number, number]>(`
      SELECT ${SELECT} FROM agenda_reservations
      WHERE brand_id=? AND status='confirmed' AND end_ms<=?
      ORDER BY end_ms ASC LIMIT ?
    `).all(brand, now, bounded);
  }

  /** Rows whose calendar mirror still owes a write, oldest attempt first. */
  listSyncPending(brand: string, maxAttempts: number, limit = 10): AgendaReservation[] {
    const bounded = Math.min(Math.max(Math.round(limit), 1), 50);
    return this.db.query<AgendaReservation, [string, number, number]>(`
      SELECT ${SELECT} FROM agenda_reservations
      WHERE brand_id=? AND sync_state IN ('write_failed','move_failed','delete_failed')
        AND sync_attempts<?
      ORDER BY start_ms ASC LIMIT ?
    `).all(brand, maxAttempts, bounded);
  }

  /** Proactively expire every lapsed hold; returns the rows that changed. */
  expireAll(brand: string, now: number): AgendaReservation[] {
    if (!validTime(now)) return [];
    return this.atomic(() => {
      const lapsed = this.db.query<AgendaReservation, [string, number]>(`
        SELECT ${SELECT} FROM agenda_reservations
        WHERE brand_id=? AND status='held' AND expires_ms<=? ORDER BY expires_ms ASC
      `).all(brand, now);
      if (lapsed.length > 0) this.expire(brand, now);
      for (const row of lapsed) row.status = 'expired';
      return lapsed;
    });
  }

  /**
   * Extend a live hold's expiry (paid bookings awaiting confirmation must
   * not lapse). Only moves forward, never past the appointment start.
   */
  extendHold(brand: string, id: string, newExpiresMs: number, now: number): AgendaReservation | undefined {
    if (!validTime(now) || !validTime(newExpiresMs)) return undefined;
    const changed = this.db.run(`
      UPDATE agenda_reservations SET expires_ms=?
      WHERE brand_id=? AND id=? AND status='held' AND expires_ms>? AND expires_ms<?
        AND ?<=start_ms
    `, [newExpiresMs, brand, id, now, newExpiresMs, newExpiresMs]);
    return changed.changes === 1 ? this.get(brand, id) : undefined;
  }

  /** Record attendance exactly once: only a confirmed appointment can resolve. */
  recordOutcome(brand: string, id: string, outcome: 'attended' | 'no_show', now: number): AgendaReservation | undefined {
    if (!validTime(now)) return undefined;
    return this.atomic(() => {
      const changed = this.db.run(`
        UPDATE agenda_reservations SET status=?, outcome_at_ms=?
        WHERE brand_id=? AND id=? AND status='confirmed' AND start_ms<=?
      `, [outcome, now, brand, id, now]);
      return changed.changes === 1 ? this.get(brand, id) : undefined;
    });
  }

  setSync(brand: string, id: string, syncState: ReservationSyncState,
    externalEventId: string | null, countAttempt: boolean): AgendaReservation | undefined {
    const changed = this.db.run(`
      UPDATE agenda_reservations SET sync_state=?, external_event_id=?,
        sync_attempts=sync_attempts+?
      WHERE brand_id=? AND id=?
    `, [syncState, externalEventId, countAttempt ? 1 : 0, brand, id]);
    return changed.changes === 1 ? this.get(brand, id) : undefined;
  }

  /** Record the Meet/Teams outcome; a URL is stored only with state 'created'. */
  setMeeting(brand: string, id: string, meetingState: ReservationMeetingState,
    meetingUrl: string | null): AgendaReservation | undefined {
    const url = meetingState === 'created' ? meetingUrl : null;
    if (meetingState === 'created' && !url) return undefined;
    const changed = this.db.run(`
      UPDATE agenda_reservations SET meeting_state=?, meeting_url=? WHERE brand_id=? AND id=?
    `, [meetingState, url, brand, id]);
    return changed.changes === 1 ? this.get(brand, id) : undefined;
  }

  move(brand: string, id: string, startMs: number, now: number): AgendaReservation | undefined {
    if (!validTime(now) || !validTime(startMs) || startMs <= now) return undefined;
    return this.atomic(() => {
      this.expire(brand, now);
      const current = this.get(brand, id);
      if (!current || current.startMs <= now || (current.status !== 'held' && current.status !== 'confirmed') ||
          (current.status === 'held' && current.holdExpiresAtMs > startMs)) return undefined;
      const endMs = startMs + current.endMs - current.startMs;
      if (!validTime(endMs) || this.conflicts({ ...current, startMs, endMs })) return undefined;
      this.db.run('UPDATE agenda_reservations SET start_ms=?, end_ms=? WHERE brand_id=? AND id=?', [startMs, endMs, brand, id]);
      return this.get(brand, id);
    });
  }
}
