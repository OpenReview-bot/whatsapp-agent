-- Version 51. Owner-authored standing agreements per contact (#923).
-- Mirrors SQLite memory.core migration 29. Closing keeps the row.
CREATE TABLE IF NOT EXISTS wa_agent.contact_agreements (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  author_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at BIGINT NOT NULL,
  closed_at BIGINT,
  closed_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_contact_agreements_chat
  ON wa_agent.contact_agreements (chat_id, status, created_at DESC, id DESC);
