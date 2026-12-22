-- Migration: Live flywheel judge + proposals (#458 slice 1)
-- Durable verdicts deduped by (brand, turn, dimension); proposals deduped by
-- bullet hash; retrieval observations feed the Evolution gaps panel.
-- Slice 1 is read-only end to end: no apply path writes through these tables.

CREATE SCHEMA IF NOT EXISTS wa_agent;

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_verdicts (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  turn_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN ('memory_hygiene', 'grounding', 'tone', 'claim_safety')),
  verdict TEXT NOT NULL CHECK (verdict IN ('yes', 'no', 'unknown')),
  labels_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_excerpt TEXT NOT NULL,
  failure_class TEXT,
  judged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  model_calls INTEGER NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
  UNIQUE (brand_id, turn_id, dimension)
);

CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_brand
  ON wa_agent.flywheel_verdicts (brand_id, judged_at);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_proposals (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  failure_class TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('brand', 'agent')),
  target_surface TEXT NOT NULL CHECK (target_surface IN ('brand_memory', 'prompt', 'knowledge', 'router', 'tone')),
  target_ref TEXT,
  bullet TEXT NOT NULL,
  expected_effect TEXT NOT NULL,
  risk TEXT NOT NULL,
  evidence_turn_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  state TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'reviewed', 'rejected')),
  bullet_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  UNIQUE (brand_id, bullet_hash)
);

CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand
  ON wa_agent.flywheel_proposals (brand_id, state, created_at);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_retrieval_observations (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  best_candidate_score DOUBLE PRECISION NOT NULL,
  match_threshold DOUBLE PRECISION NOT NULL,
  evidence_count INTEGER NOT NULL CHECK (evidence_count >= 0),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_flywheel_obs_brand
  ON wa_agent.flywheel_retrieval_observations (brand_id, observed_at);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_judge_runs (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  judged INTEGER NOT NULL DEFAULT 0,
  model_calls INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  proposals_created INTEGER NOT NULL DEFAULT 0,
  budget_exhausted BOOLEAN NOT NULL DEFAULT FALSE
);
