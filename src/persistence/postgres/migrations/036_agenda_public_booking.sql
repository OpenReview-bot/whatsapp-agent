-- Version 36. Public booking (#461 remainder): owner-published booking pages,
-- public waitlist joins with their WhatsApp offer deliveries,
-- visitor booking records with signed manage-link token versions, and the
-- per-brand manage-token signing secret, so a cutover keeps issued manage
-- links valid. Mirrors the SQLite agenda.public_booking store.
CREATE TABLE IF NOT EXISTS wa_agent.agenda_public_pages (
  brand_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  service_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled BIGINT NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, slug)
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_public_bookings (
  brand_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  contact_id TEXT NOT NULL,
  token_version BIGINT NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  consent_at_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, appointment_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_public_bookings_contact ON wa_agent.agenda_public_bookings (brand_id, contact_id);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_public_secrets (
  brand_id TEXT NOT NULL,
  secret_hex TEXT NOT NULL,
  PRIMARY KEY (brand_id)
);
-- #461 remainder: public waitlist visitor records and WhatsApp offer
-- deliveries (cutover keeps queue positions and claim links valid).
CREATE TABLE IF NOT EXISTS wa_agent.agenda_public_waitlist (
  brand_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  contact_id TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('ar', 'en')),
  token_version BIGINT NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  consent_at_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_public_waitlist_contact ON wa_agent.agenda_public_waitlist (brand_id, contact_id);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_public_offer_deliveries (
  brand_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  claim_path TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'lapsed')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, entry_id, appointment_id)
);
