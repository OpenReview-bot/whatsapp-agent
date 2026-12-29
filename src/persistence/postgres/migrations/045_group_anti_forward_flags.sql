-- Version 45. Group anti-forward owner-review flags (#961).
-- Mirrors SQLite memory.core migration 27. Metadata only: provenance, mode,
-- and signal classes; never message text. Deduped per (chat_id, message_id).
-- Renumber behind sibling lanes (043/044 in flight) if they land first.
CREATE TABLE IF NOT EXISTS wa_agent.group_anti_forward_flags (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  mode TEXT NOT NULL,
  reason TEXT NOT NULL,
  signals_json TEXT NOT NULL DEFAULT '[]',
  newsletter_jid TEXT,
  newsletter_name TEXT,
  server_message_id BIGINT,
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT,
  resolved_by TEXT,
  resolved_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_anti_forward_flags_status
  ON wa_agent.group_anti_forward_flags (status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_wa_group_anti_forward_flags_chat
  ON wa_agent.group_anti_forward_flags (chat_id, created_at DESC);
