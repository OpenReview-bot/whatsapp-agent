-- Version 10. Chatwoot bridge depth (#504): sync settings, per-mapping
-- sync state, inbound media staging, and the sync audit trail. Mirrors
-- SQLite chatwoot migration 2 so a cutover keeps sync state intact.
-- Staged media bytes are transient hand-off buffers; they import so an
-- in-flight mirror survives the cutover, then expire on the same TTL.
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS default_agent_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS agent_map_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS media_mirror BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS labels_sync BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS assignment_sync BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_settings ADD COLUMN IF NOT EXISTS status_sync BIGINT NOT NULL DEFAULT 1;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS labels_json TEXT;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS labels_origin TEXT;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS assignee_local TEXT;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS assignee_origin TEXT;
ALTER TABLE wa_agent.chatwoot_mappings ADD COLUMN IF NOT EXISTS status_origin TEXT;
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_media_stage (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  wa_message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  byte_size BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_chatwoot_media_stage_message ON wa_agent.chatwoot_media_stage (brand_id, wa_message_id);
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_media_stage_chat ON wa_agent.chatwoot_media_stage (brand_id, chat_id);
CREATE TABLE IF NOT EXISTS wa_agent.chatwoot_sync_audit (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_chatwoot_sync_audit_recent ON wa_agent.chatwoot_sync_audit (brand_id, created_at DESC);
