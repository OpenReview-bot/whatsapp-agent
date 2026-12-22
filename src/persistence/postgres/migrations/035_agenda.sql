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
  microsoft_tenant TEXT,
  person_filter TEXT,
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
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reminder_transports (
  brand_id TEXT NOT NULL PRIMARY KEY,
  config TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reminder_contacts (
  brand_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  email TEXT,
  sms_phone TEXT,
  locale TEXT CHECK (locale IN ('ar', 'en')),
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, contact_id)
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reminder_suppressions (
  brand_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  address TEXT NOT NULL,
  reason TEXT,
  source TEXT NOT NULL DEFAULT 'owner' CHECK (source IN ('owner', 'sms_webhook', 'email_unsubscribe')),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT,
  PRIMARY KEY (brand_id, channel, address)
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reminder_optout_events (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  address TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('suppressed', 'unsuppressed', 'ignored')),
  source TEXT NOT NULL CHECK (source IN ('owner', 'sms_webhook', 'email_unsubscribe')),
  keyword TEXT,
  provider_message_id TEXT,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_agenda_optout_provider_msg ON wa_agent.agenda_reminder_optout_events (brand_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wa_agenda_optout_recent ON wa_agent.agenda_reminder_optout_events (brand_id, created_at_ms);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_reminder_deliveries (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  lead_min BIGINT NOT NULL CHECK (lead_min BETWEEN 5 AND 10080),
  start_ms BIGINT NOT NULL,
  address TEXT,
  state TEXT NOT NULL CHECK (state IN
    ('pending', 'sent', 'failed', 'dead', 'suppressed', 'unconfigured', 'no_address', 'skipped_cancelled', 'missed', 'uncertain', 'held')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_ms BIGINT,
  last_error TEXT,
  -- #461 ledger unification: WhatsApp rows link to their SendLedger intent.
  send_intent_id TEXT,
  send_revision BIGINT CHECK (send_revision IS NULL OR send_revision >= 1),
  -- #461 remainder: owner test-send rows (kind='test') and the WhatsApp
  -- route the last attempt took (text vs template).
  kind TEXT NOT NULL DEFAULT 'reminder' CHECK (kind IN ('reminder', 'test')),
  send_route TEXT CHECK (send_route IN ('text', 'template')),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_reminder_due ON wa_agent.agenda_reminder_deliveries (brand_id, state, next_attempt_ms) WHERE state IN ('pending', 'failed');
CREATE INDEX IF NOT EXISTS idx_wa_agenda_reminder_send_intent ON wa_agent.agenda_reminder_deliveries (brand_id, send_intent_id) WHERE send_intent_id IS NOT NULL;
-- #461 remainder: booking payment slot. Config carries env-var names
-- only; payment rows freeze amount/currency at hold time and carry the
-- hosted checkout link (never card data); webhook events are the
-- replay-protection ledger.
CREATE TABLE IF NOT EXISTS wa_agent.agenda_payment_config (
  brand_id TEXT NOT NULL PRIMARY KEY,
  config TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.agenda_payments (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 1),
  currency TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','paid','paid_manual','failed','expired','voided','refund_pending','refunded','deposit_paid','balance_pending','balance_overdue','partially_refunded')),
  checkout_url TEXT,
  provider_ref TEXT,
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  paid_at_ms BIGINT,
  deposit_minor BIGINT CHECK (deposit_minor IS NULL OR deposit_minor >= 1),
  balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  deposit_paid_at_ms BIGINT,
  balance_checkout_url TEXT,
  balance_provider_ref TEXT,
  balance_attempts BIGINT NOT NULL DEFAULT 0 CHECK (balance_attempts >= 0),
  balance_last_error TEXT,
  balance_due_at_ms BIGINT,
  refunded_minor BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, reservation_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_payments_state ON wa_agent.agenda_payments (brand_id, state) WHERE state IN ('pending','failed','refund_pending','deposit_paid','balance_pending','balance_overdue','partially_refunded');
CREATE TABLE IF NOT EXISTS wa_agent.agenda_payment_events (
  brand_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  reservation_id TEXT,
  outcome TEXT NOT NULL,
  received_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, event_id)
);
