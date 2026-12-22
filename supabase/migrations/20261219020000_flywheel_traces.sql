-- Migration: Flywheel router accounting, stage/handoff producers, grounding
-- traces (#458 slice 3). Route records join verdicts on the inbound message
-- id; traces carry references and hashes only, never message text; router
-- proposals apply as tier-preference lessons.

CREATE SCHEMA IF NOT EXISTS wa_agent;

ALTER TABLE wa_agent.flywheel_verdicts
  ADD COLUMN IF NOT EXISTS inbound_message_id TEXT;

CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_inbound
  ON wa_agent.flywheel_verdicts (brand_id, inbound_message_id);

ALTER TABLE wa_agent.flywheel_lessons
  DROP CONSTRAINT IF EXISTS flywheel_lessons_mechanism_check;
ALTER TABLE wa_agent.flywheel_lessons
  ADD CONSTRAINT flywheel_lessons_mechanism_check
  CHECK (mechanism IN ('prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'));

ALTER TABLE wa_agent.flywheel_lessons
  ADD COLUMN IF NOT EXISTS router_preference_json JSONB;

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_route_records (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  inbound_message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('trivial', 'standard', 'complex')),
  role TEXT NOT NULL,
  selected_model TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('orchestrator', 'jev_external')),
  confidence DOUBLE PRECISION NOT NULL,
  router_latency_ms INTEGER NOT NULL,
  turn_latency_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('matched', 'no_match', 'failed')),
  preference_applied BOOLEAN NOT NULL DEFAULT FALSE,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (brand_id, inbound_message_id)
);

CREATE INDEX IF NOT EXISTS idx_flywheel_routes_brand
  ON wa_agent.flywheel_route_records (brand_id, decided_at);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_turn_events (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stage_transition', 'handoff_started')),
  from_stage TEXT,
  to_stage TEXT,
  source TEXT,
  inbound_message_id TEXT,
  reason TEXT,
  outcome TEXT CHECK (outcome IN ('human_replied', 'agent_resumed', 'abandoned')),
  resolved_at TIMESTAMPTZ,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_flywheel_events_brand
  ON wa_agent.flywheel_turn_events (brand_id, kind, at);

CREATE INDEX IF NOT EXISTS idx_flywheel_events_chat
  ON wa_agent.flywheel_turn_events (brand_id, chat_id, at);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_grounding_traces (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  chat_id TEXT NOT NULL,
  inbound_message_id TEXT NOT NULL,
  reply_message_id TEXT,
  consult_state TEXT NOT NULL CHECK (consult_state IN ('evidence', 'empty', 'unavailable', 'not_consulted')),
  consult_hits INTEGER NOT NULL DEFAULT 0,
  consult_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  knowledge_source_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  fact_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  lesson_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_version_id TEXT,
  reply_hash TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (brand_id, inbound_message_id)
);

CREATE INDEX IF NOT EXISTS idx_flywheel_traces_reply
  ON wa_agent.flywheel_grounding_traces (brand_id, reply_message_id);
