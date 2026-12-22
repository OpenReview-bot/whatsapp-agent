-- Migration: Flywheel human-gated apply (#458 slice 2)
-- Owner-approved lessons on live surfaces (prompt version, workbook rule,
-- brand-knowledge entry) with an audit trail. Proposals gain the 'applied'
-- state; double-apply is refused in the service and by proposal state.

CREATE SCHEMA IF NOT EXISTS wa_agent;

ALTER TABLE wa_agent.flywheel_proposals
  DROP CONSTRAINT IF EXISTS flywheel_proposals_state_check;
ALTER TABLE wa_agent.flywheel_proposals
  ADD CONSTRAINT flywheel_proposals_state_check
  CHECK (state IN ('proposed', 'reviewed', 'rejected', 'applied'));

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_lessons (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  proposal_id TEXT NOT NULL,
  failure_class TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('brand', 'agent')),
  target_surface TEXT NOT NULL CHECK (target_surface IN ('brand_memory', 'prompt', 'knowledge', 'router', 'tone')),
  mechanism TEXT NOT NULL CHECK (mechanism IN ('prompt_version', 'workbook_rule', 'knowledge_entry')),
  bullet TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'reverted', 'superseded')),
  applied_by TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  review_by TIMESTAMPTZ NOT NULL,
  prompt_version_id TEXT,
  previous_version_id TEXT,
  workbook_rule TEXT,
  knowledge_source_id TEXT,
  baseline_judged INTEGER NOT NULL DEFAULT 0 CHECK (baseline_judged >= 0),
  baseline_failures INTEGER NOT NULL DEFAULT 0 CHECK (baseline_failures >= 0),
  gate_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_turn_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  regression_suspected_at TIMESTAMPTZ,
  review_due_at TIMESTAMPTZ,
  reverted_at TIMESTAMPTZ,
  reverted_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_brand
  ON wa_agent.flywheel_lessons (brand_id, state, applied_at);

CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_proposal
  ON wa_agent.flywheel_lessons (proposal_id);

CREATE TABLE IF NOT EXISTS wa_agent.flywheel_lesson_audit (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL DEFAULT 'default',
  proposal_id TEXT NOT NULL,
  lesson_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('applied', 'reverted', 'superseded', 'gate_blocked', 'gate_overridden', 'regression_flagged', 'review_due', 'manual')),
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_flywheel_audit_proposal
  ON wa_agent.flywheel_lesson_audit (proposal_id, at);
