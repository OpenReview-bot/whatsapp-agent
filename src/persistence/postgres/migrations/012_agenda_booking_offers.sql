-- Version 12. In-chat booking offers (#461 moderator booking lane): the
-- verified slot offers the moderator sends as interactive choices, their
-- atomic claim state, and the appointment each settled offer produced.
-- Mirrors the SQLite agenda.booking_offers migration so a cutover keeps
-- live offers and their holds.
CREATE TABLE IF NOT EXISTS wa_agent.agenda_booking_offers (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('book', 'reschedule')),
  appointment_id TEXT,
  claimed_start_ms BIGINT,
  slots_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('offered', 'held', 'confirmed', 'lapsed', 'superseded', 'cancelled')),
  expires_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_booking_offers_chat ON wa_agent.agenda_booking_offers (brand_id, chat_id, state);
CREATE INDEX IF NOT EXISTS idx_wa_agenda_booking_offers_expiry ON wa_agent.agenda_booking_offers (brand_id, expires_ms) WHERE state IN ('offered', 'held');
