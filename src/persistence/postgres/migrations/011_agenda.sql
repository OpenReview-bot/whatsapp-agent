-- Version 11. Appointment agenda (#461): schedules, reservations with outcome
-- and calendar-sync state, per-provider calendar bindings (token env-var
-- names only, never values), and the consent-gated waitlist. Mirrors the
-- SQLite agenda.* migrations so a cutover keeps bookings, offers, and the
-- external-calendar mirror state.
CREATE TABLE IF NOT EXISTS wa_agent.agenda_owner_schedules (
  brand_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  config TEXT NOT NULL,
  PRIMARY KEY (brand_id, service_id, provider_id)
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reservations (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL CHECK (end_ms > start_ms),
  before_min BIGINT NOT NULL CHECK (before_min BETWEEN 0 AND 240),
  after_min BIGINT NOT NULL CHECK (after_min BETWEEN 0 AND 240),
  blocked_start_ms BIGINT GENERATED ALWAYS AS (start_ms - before_min * 60000) STORED,
  blocked_end_ms BIGINT GENERATED ALWAYS AS (end_ms + after_min * 60000) STORED,
  expires_ms BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held', 'confirmed', 'cancelled', 'expired', 'attended', 'no_show')),
  sync_state TEXT NOT NULL DEFAULT 'none' CHECK (sync_state IN ('none', 'synced', 'write_failed', 'move_failed', 'delete_failed')),
  external_event_id TEXT,
  sync_attempts BIGINT NOT NULL DEFAULT 0 CHECK (sync_attempts >= 0),
  outcome_at_ms BIGINT,
  meeting_state TEXT NOT NULL DEFAULT 'none' CHECK (meeting_state IN ('none', 'created', 'unavailable', 'failed')),
  meeting_url TEXT,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_reserved_time ON wa_agent.agenda_reservations (brand_id, provider_id, blocked_start_ms) WHERE status IN ('held', 'confirmed');
CREATE INDEX IF NOT EXISTS idx_wa_agenda_sync_pending ON wa_agent.agenda_reservations (brand_id, sync_state) WHERE sync_state IN ('write_failed', 'move_failed', 'delete_failed');
CREATE TABLE IF NOT EXISTS wa_agent.agenda_calendar_bindings (
  brand_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('google', 'microsoft')),
  calendar_id TEXT NOT NULL,
  token_env TEXT NOT NULL,
  write_enabled BIGINT NOT NULL DEFAULT 1 CHECK (write_enabled IN (0, 1)),
  meeting_enabled BIGINT NOT NULL DEFAULT 0 CHECK (meeting_enabled IN (0, 1)),
  refresh_token_env TEXT,
  client_id_env TEXT,
  client_secret_env TEXT,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, provider_id)
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_waitlist (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  earliest_ms BIGINT NOT NULL,
  latest_ms BIGINT NOT NULL CHECK (latest_ms > earliest_ms),
  urgency BIGINT NOT NULL DEFAULT 0 CHECK (urgency BETWEEN 0 AND 3),
  status TEXT NOT NULL CHECK (status IN ('waiting', 'offered', 'accepted', 'expired', 'left')),
  offer_appointment_id TEXT,
  offer_expires_ms BIGINT,
  offers_missed BIGINT NOT NULL DEFAULT 0 CHECK (offers_missed >= 0),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_waitlist_queue ON wa_agent.agenda_waitlist (brand_id, service_id, provider_id, status, urgency DESC, created_at_ms ASC);
-- #461 remainder: public booking pages, booker records, and the manage-token
-- signing secret (cutover keeps issued manage links valid).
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
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'held', 'failed', 'lapsed')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  route TEXT,
  hold_reason TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, entry_id, appointment_id)
);
-- #461 remainder: Meta template fallback — owner message settings and the
-- reminder/internal-offer outbound queue (held rows keep their reason).
CREATE TABLE IF NOT EXISTS wa_agent.agenda_message_settings (
  brand_id TEXT NOT NULL PRIMARY KEY,
  config TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_outbound (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'reminder')),
  appointment_id TEXT NOT NULL,
  entry_id TEXT,
  chat_id TEXT NOT NULL,
  due_ms BIGINT NOT NULL,
  expires_ms BIGINT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sent', 'held', 'failed', 'lapsed', 'superseded')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  route TEXT,
  hold_reason TEXT,
  consent_ref TEXT NOT NULL,
  opted_in_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_outbound_due ON wa_agent.agenda_outbound (brand_id, state, due_ms);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_outbound_chat ON wa_agent.agenda_outbound (brand_id, chat_id);
