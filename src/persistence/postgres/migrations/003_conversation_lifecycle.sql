-- Version 3. Conversation lifecycle (#419): status, assignment, first-response
-- measurement on chats, plus the lifecycle audit trail. Mirrors SQLite
-- memory.core migration 3. Group policy rides along: it existed in SQLite
-- without a PostgreSQL column.
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS group_policy TEXT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS conversation_status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS assignee TEXT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS status_changed_at BIGINT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS resolved_at BIGINT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS reopened_at BIGINT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS reopen_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS lifecycle_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS first_inbound_at BIGINT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS first_response_at BIGINT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS first_response_kind TEXT;
ALTER TABLE wa_agent.chats ADD COLUMN IF NOT EXISTS first_human_response_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_wa_chats_conversation_status ON wa_agent.chats (brand_id, conversation_status, last_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_wa_chats_assignee ON wa_agent.chats (brand_id, assignee);

CREATE TABLE IF NOT EXISTS wa_agent.conversation_lifecycle_events (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  assignee TEXT,
  actor TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_lifecycle_events_chat ON wa_agent.conversation_lifecycle_events (brand_id, chat_id, created_at DESC);
