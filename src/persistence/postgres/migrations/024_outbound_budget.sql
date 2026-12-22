-- Version 24. Outbound budget (#257): per-number initiated-send counters,
-- ban-risk signals, reply evidence, pause state and refusal records.
-- Mirrors SQLite memory.outbound_budget migration 1 so a cutover keeps the
-- rolling windows, warm-up age and pause state intact.
CREATE TABLE IF NOT EXISTS wa_agent.outbound_accounts (
  brand_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  first_seen_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, account_key)
);
CREATE TABLE IF NOT EXISTS wa_agent.outbound_events (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  send_class TEXT NOT NULL,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id),
  UNIQUE (brand_id, account_key, intent_key)
);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_events_window ON wa_agent.outbound_events (brand_id, account_key, send_class, recorded_at);
CREATE TABLE IF NOT EXISTS wa_agent.outbound_signals (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  chat_id TEXT,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_signals_window ON wa_agent.outbound_signals (brand_id, account_key, kind, recorded_at);
CREATE TABLE IF NOT EXISTS wa_agent.outbound_inbound_replies (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_replies_chat ON wa_agent.outbound_inbound_replies (brand_id, chat_id, recorded_at);
CREATE TABLE IF NOT EXISTS wa_agent.outbound_pause (
  brand_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  paused_at BIGINT NOT NULL,
  paused_by TEXT NOT NULL,
  PRIMARY KEY (brand_id, account_key)
);
CREATE TABLE IF NOT EXISTS wa_agent.outbound_refusals (
  brand_id TEXT NOT NULL,
  id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  window_name TEXT,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_outbound_refusals_account ON wa_agent.outbound_refusals (brand_id, account_key, recorded_at);
