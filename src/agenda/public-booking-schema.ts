import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';

/**
 * Schema for the public booking page, its waitlist and offer deliveries (#461).
 */
export function migratePublicBookingSchema(db: Database): void {
  runMigrations(db, 'agenda.public_booking', [{
    version: 1, name: 'public_pages_and_bookings', up: () => db.exec(`
      CREATE TABLE IF NOT EXISTS agenda_public_pages (
        brand_id TEXT NOT NULL, slug TEXT NOT NULL,
        service_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (brand_id, slug)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agenda_public_bookings (
        brand_id TEXT NOT NULL, appointment_id TEXT NOT NULL,
        slug TEXT NOT NULL, name TEXT NOT NULL,
        phone TEXT, email TEXT, contact_id TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 1 CHECK(token_version >= 1),
        consent_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (brand_id, appointment_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_agenda_public_bookings_contact
        ON agenda_public_bookings(brand_id, contact_id);
      CREATE TABLE IF NOT EXISTS agenda_public_secrets (
        brand_id TEXT NOT NULL PRIMARY KEY, secret_hex TEXT NOT NULL
      ) STRICT;
    `),
  }, {
    // #461 remainder: public waitlist joins. The queue row itself lives in
    // agenda_waitlist (shared urgency/FIFO/lapse rules); this table carries
    // the visitor identity and consent evidence, and offer deliveries track
    // the WhatsApp claim-link sends with bounded tick retries.
    version: 2, name: 'public_waitlist', up: () => db.exec(`
      CREATE TABLE IF NOT EXISTS agenda_public_waitlist (
        brand_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        slug TEXT NOT NULL, name TEXT NOT NULL,
        phone TEXT, email TEXT, contact_id TEXT NOT NULL,
        locale TEXT NOT NULL DEFAULT 'en' CHECK(locale IN ('ar','en')),
        token_version INTEGER NOT NULL DEFAULT 1 CHECK(token_version >= 1),
        consent_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (brand_id, entry_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_agenda_public_waitlist_contact
        ON agenda_public_waitlist(brand_id, contact_id);
      CREATE TABLE IF NOT EXISTS agenda_public_offer_deliveries (
        brand_id TEXT NOT NULL, entry_id TEXT NOT NULL, appointment_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, claim_path TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sent','failed','lapsed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (brand_id, entry_id, appointment_id)
      ) STRICT;
    `),
  }, {
    // #461 remainder: Meta template fallback. A delivery that cannot send
    // yet (closed 24h window without a usable approved template, or an
    // unbound recipient identity) holds with a named reason instead of
    // burning its bounded retries; the route records text vs template.
    version: 3, name: 'offer_delivery_holds', up: () => db.exec(`
      CREATE TABLE agenda_public_offer_deliveries_v3 (
        brand_id TEXT NOT NULL, entry_id TEXT NOT NULL, appointment_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, claim_path TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK(state IN ('pending','sent','held','failed','lapsed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        route TEXT, hold_reason TEXT,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (brand_id, entry_id, appointment_id)
      ) STRICT;
      INSERT INTO agenda_public_offer_deliveries_v3
        (brand_id,entry_id,appointment_id,chat_id,claim_path,state,attempts,created_at_ms,updated_at_ms)
        SELECT brand_id,entry_id,appointment_id,chat_id,claim_path,state,attempts,created_at_ms,updated_at_ms
        FROM agenda_public_offer_deliveries;
      DROP TABLE agenda_public_offer_deliveries;
      ALTER TABLE agenda_public_offer_deliveries_v3 RENAME TO agenda_public_offer_deliveries;
    `),
  }]);
}


