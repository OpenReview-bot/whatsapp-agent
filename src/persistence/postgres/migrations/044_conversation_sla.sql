-- Version 41. Conversation SLA escalation ladder (#899): owner-configured
-- SLA targets, per-chat ladder state, and notification deduplication ledger.
-- Mirrors SQLite memory.core migration 26.
CREATE TABLE IF NOT EXISTS wa_agent.conversation_sla_settings (
  brand_id TEXT NOT NULL,
  id INTEGER NOT NULL CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  pickup_target_minutes INTEGER NOT NULL DEFAULT 15,
  first_response_target_minutes INTEGER NOT NULL DEFAULT 30,
  resolution_target_minutes INTEGER NOT NULL DEFAULT 240,
  escalation_target_minutes INTEGER NOT NULL DEFAULT 60,
  escalation_step_minutes INTEGER NOT NULL DEFAULT 60,
  expiry_target_minutes INTEGER NOT NULL DEFAULT 1440,
  max_escalations INTEGER NOT NULL DEFAULT 3,
  max_notifications_per_cycle INTEGER NOT NULL DEFAULT 5,
  time_zone TEXT,
  working_start_hour INTEGER,
  working_end_hour INTEGER,
  auto_resume_autopilot INTEGER NOT NULL DEFAULT 0,
  auto_resume_kill_switch INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (brand_id, id)
);

CREATE TABLE IF NOT EXISTS wa_agent.conversation_sla_state (
  brand_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  source_reason TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  anchor_message_at BIGINT,
  anchor_message_id TEXT,
  last_human_reply_at BIGINT,
  pickup_due_at BIGINT,
  first_response_due_at BIGINT,
  resolution_due_at BIGINT,
  escalation_due_at BIGINT,
  expiry_due_at BIGINT,
  picked_up_at BIGINT,
  first_responded_at BIGINT,
  resolved_at BIGINT,
  stage TEXT NOT NULL DEFAULT 'ok',
  breaches_json TEXT NOT NULL DEFAULT '[]',
  escalation_count INTEGER NOT NULL DEFAULT 0,
  last_escalated_at BIGINT,
  last_notified_at BIGINT,
  auto_resumed_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_conversation_sla_stage ON wa_agent.conversation_sla_state (brand_id, stage, updated_at DESC);

CREATE TABLE IF NOT EXISTS wa_agent.conversation_sla_notifications (
  brand_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  rung TEXT NOT NULL,
  recipient_kind TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_wa_conversation_sla_notif_cycle ON wa_agent.conversation_sla_notifications (brand_id, chat_id, cycle_id);
