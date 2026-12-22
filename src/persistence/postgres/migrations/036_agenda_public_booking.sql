-- Version 36. Public booking (#461 remainder): owner-published booking pages,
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
