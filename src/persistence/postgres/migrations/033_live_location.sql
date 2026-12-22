-- Version 33. Live location + structured card mirroring (#504): live
-- shares keep their sequenced session state on the anchor message, and
-- the Chatwoot mirror keeps its live-session ordering/rate state.
-- Mirrors SQLite memory.core migration 23 and chatwoot migration 4 so
-- a cutover keeps updating pins and mirror sessions intact.
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS live_location_json TEXT;
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_live_sessions (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  anchor_wa_message_id TEXT NOT NULL,
  last_sequence BIGINT NOT NULL,
  mirrored_latitude DOUBLE PRECISION NOT NULL,
  mirrored_longitude DOUBLE PRECISION NOT NULL,
  last_latitude DOUBLE PRECISION NOT NULL,
  last_longitude DOUBLE PRECISION NOT NULL,
  last_mirrored_at BIGINT NOT NULL,
  last_update_at BIGINT NOT NULL,
  started_at BIGINT NOT NULL,
  expires_at BIGINT,
  ended_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(brand_id, chat_id, sender_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_live_sessions_due ON wa_agent.chatwoot_live_sessions (brand_id, ended_at, expires_at);
