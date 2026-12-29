-- Version 50. WhatsApp Flows (#900): synced flow definitions, sync bookkeeping
-- and submission receipts. Mirrors SQLite memory.meta-flows migration 1 so an
-- offline import of a database that has used Flows no longer stops on them.
-- 46 to 49 are claimed by open PRs (#966, #978, #940, #968).
CREATE TABLE IF NOT EXISTS wa_agent.meta_flows (
  brand_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_status TEXT NOT NULL,
  categories_json TEXT NOT NULL,
  validation_errors_json TEXT NOT NULL,
  entry_screen TEXT,
  screens_json TEXT,
  structure_valid INTEGER NOT NULL,
  structure_errors_json TEXT NOT NULL,
  target_record TEXT,
  field_map_json TEXT,
  last_synced_at BIGINT NOT NULL,
  missing_since BIGINT,
  PRIMARY KEY (brand_id, flow_id)
);
CREATE TABLE IF NOT EXISTS wa_agent.meta_flow_sync_state (
  brand_id TEXT NOT NULL,
  id INTEGER NOT NULL CHECK (id = 1),
  last_sync_at BIGINT NOT NULL,
  last_sync_complete INTEGER NOT NULL,
  flow_count INTEGER NOT NULL,
  last_error TEXT,
  last_error_at BIGINT,
  PRIMARY KEY (brand_id, id)
);
CREATE TABLE IF NOT EXISTS wa_agent.meta_flow_submissions (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  native_message_id TEXT NOT NULL,
  flow_id TEXT,
  flow_token_hash TEXT,
  target_record TEXT,
  target_id TEXT,
  field_keys_json TEXT NOT NULL,
  field_count INTEGER NOT NULL,
  dropped_fields INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  received_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, native_message_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_meta_flow_submissions_chat
  ON wa_agent.meta_flow_submissions (brand_id, chat_id, received_at DESC);
