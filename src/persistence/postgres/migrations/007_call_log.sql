-- Version 7. Call log (#500): inbound WhatsApp calls with their lifecycle,
-- auto-reject outcome, and fallback-text outcome. Mirrors SQLite calls.log
-- migration 1 so a cutover keeps the call history and fallback cooldowns.
CREATE TABLE IF NOT EXISTS wa_agent.call_log (
  brand_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  caller_jid TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'inbound',
  is_video INTEGER NOT NULL DEFAULT 0,
  is_group INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  offered_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  accepted_at BIGINT,
  ended_at BIGINT,
  reject_outcome TEXT NOT NULL DEFAULT 'not_attempted',
  reject_error TEXT,
  fallback_outcome TEXT NOT NULL DEFAULT 'pending',
  fallback_reason TEXT,
  fallback_intent_id TEXT,
  fallback_at BIGINT,
  PRIMARY KEY (brand_id, call_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_call_log_chat_time ON wa_agent.call_log (brand_id, chat_id, offered_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_call_log_status_time ON wa_agent.call_log (brand_id, status, offered_at DESC);
