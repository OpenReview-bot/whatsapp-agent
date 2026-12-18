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

export interface AgendaReservation extends ReservationInput {
  status: 'held' | 'confirmed' | 'cancelled' | 'expired';
}

const SELECT = `id, brand_id AS brandId, provider_id AS providerId,
  service_id AS serviceId, contact_id AS contactId, start_ms AS startMs, end_ms AS endMs,
  before_min AS bufferBeforeMin, after_min AS bufferAfterMin, expires_ms AS holdExpiresAtMs, status`;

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
        UPDATE agenda_reservations SET status=? WHERE brand_id=? AND id=? AND start_ms>?
          AND (status='held' OR (?='cancelled' AND status='confirmed'))
      `, [status, brand, id, now, status]);
      return changed.changes === 1 ? this.get(brand, id) : undefined;
    });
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
