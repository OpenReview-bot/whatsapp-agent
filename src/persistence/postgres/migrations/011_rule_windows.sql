-- Version 11. Continuous rule windows (#321): the open per-chat windows of
-- continuous conditional rules, so a rule matched before a restart still
-- governs the turns after it. Mirrors SQLite memory.core migration 11 so a
-- cutover keeps the windows the moderator matches against.
CREATE TABLE IF NOT EXISTS wa_agent.rule_windows (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  turns_remaining BIGINT NOT NULL,
  continuous_turns BIGINT NOT NULL,
  last_fired_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, chat_id, rule_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_rule_windows_chat ON wa_agent.rule_windows (brand_id, chat_id);
