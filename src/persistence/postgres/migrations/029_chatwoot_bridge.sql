-- Version 29. Chatwoot bridge (#504): bridge settings, chat and message
-- identity mappings, the mirror outbox, and the inbound webhook archive.
-- Mirrors SQLite chatwoot migration 1 so a cutover keeps mirror state,
-- pending deliveries, and reply-back dedupe intact.
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_settings (
  brand_id TEXT PRIMARY KEY,
  enabled BIGINT NOT NULL DEFAULT 0,
  base_url TEXT NOT NULL DEFAULT '',
  account_id BIGINT NOT NULL DEFAULT 0,
  inbox_id BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_bridge_state (
  brand_id TEXT PRIMARY KEY,
  paused_reason TEXT,
  paused_at BIGINT,
  last_error TEXT,
  last_sync_at BIGINT,
  bot_sender_id BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_mappings (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  contact_id BIGINT,
  conversation_id BIGINT,
  last_status TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_mappings_conversation ON wa_agent.chatwoot_mappings (brand_id, conversation_id);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_message_map (
  brand_id TEXT NOT NULL,
  wa_message_id TEXT NOT NULL,
  chatwoot_message_id BIGINT NOT NULL,
  chat_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, wa_message_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_chatwoot_message_map_cw ON wa_agent.chatwoot_message_map (brand_id, chatwoot_message_id);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_outbox (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  event TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempt_count BIGINT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT,
  claim_token TEXT,
  claim_until BIGINT,
  last_error TEXT,
  enqueued_at BIGINT NOT NULL,
  delivered_at BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_chatwoot_outbox_key ON wa_agent.chatwoot_outbox (brand_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_outbox_due ON wa_agent.chatwoot_outbox (brand_id, state, next_attempt_at);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_inbound (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  event TEXT,
  conversation_id BIGINT,
  chatwoot_message_id BIGINT,
  state TEXT NOT NULL DEFAULT 'received',
  detail TEXT,
  body_json TEXT,
  received_at BIGINT NOT NULL,
  processed_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_chatwoot_inbound_delivery ON wa_agent.chatwoot_inbound (brand_id, delivery_key);
