-- Version 8. Rule traces (#321): the per-turn record of which conditional
-- rules fired, keyed by the inbound message that produced the reply.
-- Mirrors SQLite memory.core migration 7 so a cutover keeps the traces the
-- dashboard renders beside sent replies.
CREATE TABLE IF NOT EXISTS wa_agent.rule_traces (
  brand_id TEXT NOT NULL,
  inbound_message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  trace_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, inbound_message_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_rule_traces_chat_time ON wa_agent.rule_traces (brand_id, chat_id, created_at DESC);
