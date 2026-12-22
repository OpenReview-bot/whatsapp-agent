import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';

/**
 * Consent-gated appointment waitlist (#461, DeskcommCRM pattern). Joining
 * requires an explicit consent literal — the store refuses anything else, so
 * no surface can enroll a contact silently. Promotion order is urgency
 * first, then FIFO. An offer is an ordinary time-boxed hold; a lapsed offer
 * returns the entry to waiting once (offers_missed) and expires it on the
 * second lapse, so one unreachable contact cannot block the queue forever.
 */

export type WaitlistStatus = 'waiting' | 'offered' | 'accepted' | 'expired' | 'left';

export interface WaitlistEntry {
  id: string;
  brandId: string;
  serviceId: string;
  providerId: string;
  contactId: string;
  earliestMs: number;
  latestMs: number;
  urgency: number;
  status: WaitlistStatus;
  offerAppointmentId: string | null;
  offerExpiresAtMs: number | null;
  offersMissed: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WaitlistJoinInput {
  id: string;
  brandId: string;
  serviceId: string;
  providerId: string;
  contactId: string;
  earliestMs: number;
  latestMs: number;
  urgency: number;
  consent: unknown;
}

const SELECT = `id, brand_id AS brandId, service_id AS serviceId, provider_id AS providerId,
  contact_id AS contactId, earliest_ms AS earliestMs, latest_ms AS latestMs, urgency, status,
  offer_appointment_id AS offerAppointmentId, offer_expires_ms AS offerExpiresAtMs,
  offers_missed AS offersMissed, created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs`;

const MAX_WINDOW_MS = 62 * 86_400_000;
const MAX_MISSED_OFFERS = 2;

function validKey(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}

export class AgendaWaitlist {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.waitlist', [{
      version: 1, name: 'waitlist', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_waitlist (
          brand_id TEXT NOT NULL, id TEXT NOT NULL,
          service_id TEXT NOT NULL, provider_id TEXT NOT NULL, contact_id TEXT NOT NULL,
          earliest_ms INTEGER NOT NULL, latest_ms INTEGER NOT NULL CHECK(latest_ms > earliest_ms),
          urgency INTEGER NOT NULL DEFAULT 0 CHECK(urgency BETWEEN 0 AND 3),
          status TEXT NOT NULL CHECK(status IN ('waiting','offered','accepted','expired','left')),
          offer_appointment_id TEXT, offer_expires_ms INTEGER,
          offers_missed INTEGER NOT NULL DEFAULT 0 CHECK(offers_missed >= 0),
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_waitlist_queue
          ON agenda_waitlist(brand_id, service_id, provider_id, status, urgency DESC, created_at_ms ASC);
        CREATE INDEX IF NOT EXISTS idx_agenda_waitlist_contact
          ON agenda_waitlist(brand_id, contact_id) WHERE status IN ('waiting','offered');
      `),
    }]);
  }

  join(input: WaitlistJoinInput, now: number): WaitlistEntry | undefined {
    if (input.consent !== true) return undefined;
    if (![input.id, input.brandId, input.serviceId, input.providerId, input.contactId].every(validKey) ||
        !Number.isSafeInteger(input.earliestMs) || !Number.isSafeInteger(input.latestMs) ||
        input.latestMs <= input.earliestMs || input.latestMs - input.earliestMs > MAX_WINDOW_MS ||
        input.latestMs <= now || !Number.isSafeInteger(input.urgency) ||
        input.urgency < 0 || input.urgency > 3) return undefined;
    let result: WaitlistEntry | undefined;
    this.db.transaction(() => {
      const active = this.db.query<WaitlistEntry, [string, string, string, string]>(`
        SELECT ${SELECT} FROM agenda_waitlist
        WHERE brand_id=? AND service_id=? AND provider_id=? AND contact_id=?
          AND status IN ('waiting','offered')
        ORDER BY created_at_ms ASC LIMIT 1
      `).get(input.brandId, input.serviceId, input.providerId, input.contactId);
      if (active) {
        result = active;
        return;
      }
      this.db.run(`
        INSERT INTO agenda_waitlist (brand_id,id,service_id,provider_id,contact_id,earliest_ms,latest_ms,
          urgency,status,created_at_ms,updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?, 'waiting', ?, ?)
      `, [input.brandId, input.id, input.serviceId, input.providerId, input.contactId,
        input.earliestMs, input.latestMs, input.urgency, now, now]);
      result = this.get(input.brandId, input.id);
    }).immediate();
    return result;
  }

  get(brand: string, id: string): WaitlistEntry | undefined {
    return this.db.query<WaitlistEntry, [string, string]>(
      `SELECT ${SELECT} FROM agenda_waitlist WHERE brand_id=? AND id=?`
    ).get(brand, id) ?? undefined;
  }

  list(brand: string, filter: { serviceId?: string; providerId?: string } = {}): WaitlistEntry[] {
    // rowid breaks same-millisecond ties so FIFO order is deterministic
    // even when two joins land inside one clock tick.
    return this.db.query<WaitlistEntry, [string, string | null, string | null, string | null, string | null]>(`
      SELECT ${SELECT} FROM agenda_waitlist
      WHERE brand_id=? AND status IN ('waiting','offered')
        AND (? IS NULL OR service_id=?) AND (? IS NULL OR provider_id=?)
      ORDER BY urgency DESC, created_at_ms ASC, rowid ASC LIMIT 200
    `).all(brand, filter.serviceId ?? null, filter.serviceId ?? null,
      filter.providerId ?? null, filter.providerId ?? null);
  }

  leave(brand: string, id: string, now: number): boolean {
    return this.db.run(`
      UPDATE agenda_waitlist SET status='left', offer_appointment_id=NULL, offer_expires_ms=NULL, updated_at_ms=?
      WHERE brand_id=? AND id=? AND status IN ('waiting','offered')
    `, [now, brand, id]).changes === 1;
  }

  markOffered(brand: string, id: string, appointmentId: string, offerExpiresAtMs: number, now: number): boolean {
    return this.db.run(`
      UPDATE agenda_waitlist SET status='offered', offer_appointment_id=?, offer_expires_ms=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND status='waiting'
    `, [appointmentId, offerExpiresAtMs, now, brand, id]).changes === 1;
  }

  /** Owner reprioritization: urgency is never self-declared by waiters. */
  setUrgency(brand: string, id: string, urgency: number, now: number): boolean {
    if (!Number.isSafeInteger(urgency) || urgency < 0 || urgency > 3) return false;
    return this.db.run(`
      UPDATE agenda_waitlist SET urgency=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND status='waiting'
    `, [urgency, now, brand, id]).changes === 1;
  }

  /**
   * Expire waiting entries whose window has fully passed, so the queue the
   * owner sees never carries entries that can no longer be offered.
   */
  expireStaleWaiting(brand: string, now: number): WaitlistEntry[] {
    const stale = this.db.query<WaitlistEntry, [string, number]>(`
      SELECT ${SELECT} FROM agenda_waitlist
      WHERE brand_id=? AND status='waiting' AND latest_ms<=?
      ORDER BY latest_ms ASC
    `).all(brand, now);
    const changed: WaitlistEntry[] = [];
    for (const entry of stale) {
      const updated = this.db.run(`
        UPDATE agenda_waitlist SET status='expired', updated_at_ms=?
        WHERE brand_id=? AND id=? AND status='waiting'
      `, [now, brand, entry.id]);
      if (updated.changes === 1) {
        const row = this.get(brand, entry.id);
        if (row) changed.push(row);
      }
    }
    return changed;
  }

  markAccepted(brand: string, appointmentId: string, now: number): boolean {
    return this.db.run(`
      UPDATE agenda_waitlist SET status='accepted', updated_at_ms=?
      WHERE brand_id=? AND offer_appointment_id=? AND status='offered'
    `, [now, brand, appointmentId]).changes === 1;
  }

  /**
   * Settle lapsed offers: the offer hold expired or was cancelled. Returns
   * entries whose state changed so the caller can promote the next in line.
   */
  settleLapsedOffers(brand: string, now: number): WaitlistEntry[] {
    const lapsed = this.db.query<WaitlistEntry, [string, number]>(`
      SELECT ${SELECT} FROM agenda_waitlist
      WHERE brand_id=? AND status='offered' AND offer_expires_ms<=?
      ORDER BY offer_expires_ms ASC
    `).all(brand, now);
    const changed: WaitlistEntry[] = [];
    for (const entry of lapsed) {
      const missed = entry.offersMissed + 1;
      const status = missed >= MAX_MISSED_OFFERS ? 'expired' : 'waiting';
      const updated = this.db.run(`
        UPDATE agenda_waitlist SET status=?, offers_missed=?, offer_appointment_id=NULL,
          offer_expires_ms=NULL, updated_at_ms=?
        WHERE brand_id=? AND id=? AND status='offered'
      `, [status, missed, now, brand, entry.id]);
      if (updated.changes === 1) {
        const row = this.get(brand, entry.id);
        if (row) changed.push(row);
      }
    }
    return changed;
  }
}
