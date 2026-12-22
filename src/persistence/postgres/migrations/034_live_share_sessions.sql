-- Version 34. Owner live-location shares (#504 remainder): share
-- sessions keep their sequence discipline, send bound, and expiry
-- state across a cutover, and mirror sessions gain the direction
-- that tells an owner share from a customer one.
-- Mirrors SQLite memory.core migration 24 and chatwoot migration 5.
CREATE TABLE IF NOT EXISTS wa_agent.live_share_sessions (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  anchor_message_id TEXT,
  state TEXT NOT NULL,
  caption TEXT,
  duration_seconds BIGINT NOT NULL,
  started_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  ended_at BIGINT,
  end_reason TEXT,
  last_sequence BIGINT NOT NULL,
  last_client_sequence BIGINT NOT NULL,
  last_latitude DOUBLE PRECISION NOT NULL,
  last_longitude DOUBLE PRECISION NOT NULL,
  last_sent_latitude DOUBLE PRECISION NOT NULL,
  last_sent_longitude DOUBLE PRECISION NOT NULL,
  last_sent_at BIGINT NOT NULL,
  last_update_at BIGINT NOT NULL,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_live_share_sessions_chat ON wa_agent.live_share_sessions (chat_id, state);
CREATE INDEX IF NOT EXISTS idx_wa_live_share_sessions_due ON wa_agent.live_share_sessions (state, expires_at);
ALTER TABLE wa_agent.chatwoot_live_sessions ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'incoming';
