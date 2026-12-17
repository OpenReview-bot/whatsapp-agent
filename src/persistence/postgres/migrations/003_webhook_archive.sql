-- Version 3. Durable raw inbound archive (issue #450): provider bodies are
-- persisted before processing, accepted before the ACK, and replayed with
-- a classified retry ladder until processed or dead-lettered. Mirrors the
-- SQLite webhook_archive table; brand-scoped like every wa_agent table.
CREATE TABLE IF NOT EXISTS wa_agent.webhook_archive (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  received_at BIGINT NOT NULL,
  signature_valid SMALLINT,
  status TEXT NOT NULL DEFAULT 'received',
  attempts INTEGER NOT NULL DEFAULT 0,
  replay_count INTEGER NOT NULL DEFAULT 0,
  dropped_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  reason_code TEXT,
  raw_body TEXT NOT NULL,
  truncated SMALLINT NOT NULL DEFAULT 0,
  headers_json TEXT NOT NULL DEFAULT '{}',
  historical SMALLINT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  processed_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_wa_webhook_archive_due ON wa_agent.webhook_archive (brand_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_wa_webhook_archive_received ON wa_agent.webhook_archive (brand_id, received_at);
CREATE TABLE IF NOT EXISTS wa_agent.webhook_archive_contacts (
  brand_id TEXT NOT NULL,
  archive_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  PRIMARY KEY (brand_id, archive_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_webhook_archive_contacts_chat ON wa_agent.webhook_archive_contacts (brand_id, chat_id);
