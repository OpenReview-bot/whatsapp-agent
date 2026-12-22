import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import type { BookingSlot } from '../domain/booking-lane';

/**
 * #461 remainder: in-chat booking offers. One live offer per chat; a tap
 * claims it with a single conditional UPDATE so two taps (or a tap racing a
 * text reply) can never both proceed to a hold. The store records offers
 * only — availability is re-verified by OwnerAgenda at claim time.
 */

export type BookingOfferState = 'offered' | 'held' | 'confirmed' | 'lapsed' | 'superseded' | 'cancelled';

export interface BookingOffer {
  id: string;
  brandId: string;
  chatId: string;
  serviceId: string;
  providerId: string;
  mode: 'book' | 'reschedule';
  appointmentId: string | null;
  claimedStartMs: number | null;
  slots: BookingSlot[];
  state: BookingOfferState;
  expiresMs: number;
  createdAtMs: number;
  updatedAtMs: number;
}

interface OfferRow {
  id: string; brand_id: string; chat_id: string; service_id: string; provider_id: string;
  mode: string; appointment_id: string | null; claimed_start_ms: number | null;
  slots_json: string; state: string; expires_ms: number; created_at_ms: number; updated_at_ms: number;
}

function parseSlots(json: string): BookingSlot[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    const slots: BookingSlot[] = [];
    for (const entry of value) {
      if (entry === null || typeof entry !== 'object') continue;
      const record: Record<string, unknown> = Object.fromEntries(Object.entries(entry));
      const startMs = record.startMs;
      const endMs = record.endMs;
      if (typeof startMs === 'number' && typeof endMs === 'number' &&
          Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && endMs > startMs) {
        slots.push({ startMs, endMs });
      }
    }
    return slots.slice(0, 10);
  } catch {
    return [];
  }
}

const OFFER_STATES: readonly BookingOfferState[] =
  ['offered', 'held', 'confirmed', 'lapsed', 'superseded', 'cancelled'];

function toOffer(row: OfferRow): BookingOffer {
  return {
    id: row.id, brandId: row.brand_id, chatId: row.chat_id,
    serviceId: row.service_id, providerId: row.provider_id,
    mode: row.mode === 'reschedule' ? 'reschedule' : 'book',
    appointmentId: row.appointment_id, claimedStartMs: row.claimed_start_ms,
    slots: parseSlots(row.slots_json),
    state: OFFER_STATES.find(state => state === row.state) ?? 'lapsed',
    expiresMs: row.expires_ms, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
  };
}

const SELECT = `id, brand_id, chat_id, service_id, provider_id, mode, appointment_id,
  claimed_start_ms, slots_json, state, expires_ms, created_at_ms, updated_at_ms`;

export class AgendaBookingOffers {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.booking_offers', [{
      version: 1, name: 'booking_offers', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_booking_offers (
          brand_id TEXT NOT NULL,
          id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('book', 'reschedule')),
          appointment_id TEXT,
          claimed_start_ms INTEGER,
          slots_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('offered', 'held', 'confirmed', 'lapsed', 'superseded', 'cancelled')),
          expires_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_booking_offers_chat
          ON agenda_booking_offers(brand_id, chat_id, state);
        CREATE INDEX IF NOT EXISTS idx_agenda_booking_offers_expiry
          ON agenda_booking_offers(brand_id, expires_ms)
          WHERE state IN ('offered', 'held');
      `),
    }]);
  }

  /** Creates an offer, superseding any live offer the chat already holds. */
  create(input: {
    id: string; brandId: string; chatId: string; serviceId: string; providerId: string;
    mode: 'book' | 'reschedule'; appointmentId?: string; slots: BookingSlot[]; expiresMs: number;
  }, nowMs: number): BookingOffer {
    let created: BookingOffer | undefined;
    this.db.transaction(() => {
      this.db.run(
        `UPDATE agenda_booking_offers SET state='superseded', updated_at_ms=?
         WHERE brand_id=? AND chat_id=? AND state IN ('offered', 'held')`,
        [nowMs, input.brandId, input.chatId]);
      this.db.run(
        `INSERT INTO agenda_booking_offers
           (brand_id, id, chat_id, service_id, provider_id, mode, appointment_id, claimed_start_ms,
            slots_json, state, expires_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'offered', ?, ?, ?)`,
        [input.brandId, input.id, input.chatId, input.serviceId, input.providerId, input.mode,
          input.appointmentId ?? null, JSON.stringify(input.slots.slice(0, 10)), input.expiresMs, nowMs, nowMs]);
      created = this.get(input.brandId, input.id);
    }).immediate();
    if (!created) throw new Error('Booking offer could not be created');
    return created;
  }

  get(brandId: string, id: string): BookingOffer | undefined {
    const row = this.db.query<OfferRow, [string, string]>(
      `SELECT ${SELECT} FROM agenda_booking_offers WHERE brand_id=? AND id=?`).get(brandId, id);
    return row ? toOffer(row) : undefined;
  }

  /** The chat's live offer (offered or held, unexpired), if any. */
  live(brandId: string, chatId: string, nowMs: number): BookingOffer | undefined {
    const row = this.db.query<OfferRow, [string, string, number]>(
      `SELECT ${SELECT} FROM agenda_booking_offers
       WHERE brand_id=? AND chat_id=? AND state IN ('offered', 'held') AND expires_ms > ?
       ORDER BY created_at_ms DESC LIMIT 1`).get(brandId, chatId, nowMs);
    return row ? toOffer(row) : undefined;
  }

  /**
   * Atomically claims an offered slot: exactly one caller wins the
   * offered -> held transition; everyone else reads stale.
   */
  claim(brandId: string, id: string, chatId: string, startMs: number, nowMs: number): BookingOffer | undefined {
    const result = this.db.run(
      `UPDATE agenda_booking_offers SET state='held', claimed_start_ms=?, updated_at_ms=?
       WHERE brand_id=? AND id=? AND chat_id=? AND state='offered' AND expires_ms > ?`,
      [startMs, nowMs, brandId, id, chatId, nowMs]);
    if (result.changes !== 1) return undefined;
    const offer = this.get(brandId, id);
    // The claimed start must be one the offer actually carried.
    if (!offer || !offer.slots.some(slot => slot.startMs === startMs)) {
      this.settle(brandId, id, 'lapsed', nowMs);
      return undefined;
    }
    return offer;
  }

  attachAppointment(brandId: string, id: string, appointmentId: string, holdExpiresMs: number, nowMs: number): void {
    this.db.run(
      `UPDATE agenda_booking_offers SET appointment_id=?, expires_ms=?, updated_at_ms=?
       WHERE brand_id=? AND id=? AND state='held'`,
      [appointmentId, holdExpiresMs, nowMs, brandId, id]);
  }

  /** Returns a claimed offer to 'offered' when the calendar could not verify. */
  revertToOffered(brandId: string, id: string, expiresMs: number, nowMs: number): void {
    this.db.run(
      `UPDATE agenda_booking_offers SET state='offered', claimed_start_ms=NULL, expires_ms=?, updated_at_ms=?
       WHERE brand_id=? AND id=? AND state='held'`,
      [expiresMs, nowMs, brandId, id]);
  }

  settle(brandId: string, id: string, state: 'confirmed' | 'lapsed' | 'cancelled', nowMs: number): boolean {
    const result = this.db.run(
      `UPDATE agenda_booking_offers SET state=?, updated_at_ms=?
       WHERE brand_id=? AND id=? AND state IN ('offered', 'held')`,
      [state, nowMs, brandId, id]);
    return result.changes === 1;
  }

  /** Lapses every live offer whose expiry passed; returns how many. */
  lapseExpired(brandId: string, nowMs: number): number {
    const result = this.db.run(
      `UPDATE agenda_booking_offers SET state='lapsed', updated_at_ms=?
       WHERE brand_id=? AND state IN ('offered', 'held') AND expires_ms <= ?`,
      [nowMs, brandId, nowMs]);
    return result.changes;
  }

  list(brandId: string, limit = 100): BookingOffer[] {
    return this.db.query<OfferRow, [string, number]>(
      `SELECT ${SELECT} FROM agenda_booking_offers WHERE brand_id=? ORDER BY created_at_ms DESC LIMIT ?`)
      .all(brandId, Math.max(1, Math.min(limit, 500))).map(toOffer);
  }

  counts(brandId: string, nowMs: number): { live: number; held: number } {
    const row = this.db.query<{ live: number; held: number }, [number, number, string]>(
      `SELECT
         SUM(CASE WHEN state='offered' AND expires_ms > ? THEN 1 ELSE 0 END) AS live,
         SUM(CASE WHEN state='held' AND expires_ms > ? THEN 1 ELSE 0 END) AS held
       FROM agenda_booking_offers WHERE brand_id=?`).get(nowMs, nowMs, brandId);
    return { live: row?.live ?? 0, held: row?.held ?? 0 };
  }
}
