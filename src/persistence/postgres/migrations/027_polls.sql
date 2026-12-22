-- Version 27. Native polls (#497): poll definitions with their decryption
-- secret and the per-voter selections the tally aggregates. Mirrors SQLite
-- memory.polls migration 1 so a cutover keeps live polls votable and their
-- tallies intact. Drafts gain the poll payload column (memory.core v21).
CREATE TABLE IF NOT EXISTS wa_agent.polls (
  brand_id TEXT NOT NULL,
  poll_message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  creator_jid TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  selectable_count INTEGER NOT NULL,
  message_secret_b64 TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  source TEXT NOT NULL,
  intent_id TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  closed_at BIGINT,
  undecryptable_votes INTEGER NOT NULL DEFAULT 0,
  invalid_votes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (brand_id, poll_message_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_polls_chat_time ON wa_agent.polls (brand_id, chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_polls_expiry ON wa_agent.polls (brand_id, state, expires_at);
CREATE TABLE IF NOT EXISTS wa_agent.poll_votes (
  brand_id TEXT NOT NULL,
  poll_message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  voter_jid TEXT NOT NULL,
  voter_name TEXT,
  selected_json TEXT NOT NULL,
  voted_at_ms BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, poll_message_id, voter_jid)
);
CREATE INDEX IF NOT EXISTS idx_wa_poll_votes_chat ON wa_agent.poll_votes (brand_id, chat_id, poll_message_id);
ALTER TABLE wa_agent.drafts ADD COLUMN IF NOT EXISTS poll_json TEXT;
