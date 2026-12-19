-- Version 9. Message edit/delete awareness (#495): the live row carries
-- the corrected text (or a tombstone); every superseded text is retained
-- in message_edits for audit and as-of reconstruction. Mirrors SQLite
-- memory.core migration 8 so a cutover keeps corrected history intact.
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS edited_at BIGINT;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS edit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wa_agent.messages ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
CREATE TABLE IF NOT EXISTS wa_agent.message_edits (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  previous_text TEXT NOT NULL,
  new_text TEXT,
  actor TEXT,
  edited_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_message_edits_message ON wa_agent.message_edits (brand_id, chat_id, message_id, edited_at);
