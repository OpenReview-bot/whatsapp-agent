-- Version 41. Operator internal conversation notes (#905).
-- Mirrors SQLite memory.core migration 26. Strictly internal: never
-- injected into model prompts or sent to customers.
CREATE TABLE IF NOT EXISTS wa_agent.conversation_notes (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_conversation_notes_chat_time
  ON wa_agent.conversation_notes (chat_id, created_at DESC, id DESC);
