-- Version 15. Draft outcomes (#297): the append-only record of autopilot draft
-- decisions and their owner/customer outcomes. Mirrors SQLite memory.core
-- migration 12 so a cutover keeps the labels the gate calibration reads.
-- Drafts gain the intent and gate verdict that produced them.
ALTER TABLE wa_agent.drafts ADD COLUMN IF NOT EXISTS intent TEXT;
ALTER TABLE wa_agent.drafts ADD COLUMN IF NOT EXISTS gate_json TEXT;

CREATE TABLE IF NOT EXISTS wa_agent.draft_outcomes (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  decision_key TEXT NOT NULL,
  draft_id TEXT,
  chat_id TEXT NOT NULL,
  inbound_message_id TEXT,
  kind TEXT NOT NULL,
  intent TEXT,
  model_confidence DOUBLE PRECISION,
  gate_action TEXT,
  gate_reason TEXT,
  matched_rule_id TEXT,
  min_confidence DOUBLE PRECISION,
  agent_mode TEXT,
  features_json TEXT,
  outcome TEXT,
  edit_ratio DOUBLE PRECISION,
  send_intent_id TEXT,
  native_message_id TEXT,
  reply_latency_ms BIGINT,
  source TEXT,
  decided_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_wa_draft_outcomes_decision ON wa_agent.draft_outcomes (brand_id, decision_key, kind);
CREATE INDEX IF NOT EXISTS idx_wa_draft_outcomes_intent ON wa_agent.draft_outcomes (brand_id, intent, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_draft_outcomes_chat ON wa_agent.draft_outcomes (brand_id, chat_id, decided_at DESC);
