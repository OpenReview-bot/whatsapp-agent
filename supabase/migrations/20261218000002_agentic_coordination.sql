-- Migration: Agentic & Multi-Agent Coordination Primitives
-- Clean-room schema under wa_agent namespace.

CREATE SCHEMA IF NOT EXISTS wa_agent;

-- 1. Coalesced agent wakeup requests
CREATE TABLE IF NOT EXISTS wa_agent.agent_wakeup_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  agent_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  source TEXT NOT NULL,
  reason TEXT,
  idempotency_key TEXT,
  coalesced_count INTEGER NOT NULL DEFAULT 1 CHECK (coalesced_count >= 1),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'finished', 'failed')),
  run_id TEXT,
  error_text TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_wa_wakeup_requests_open
  ON wa_agent.agent_wakeup_requests (workspace_id, agent_id, scope_key, status);

-- 2. Cascading task/workflow tree holds
CREATE TABLE IF NOT EXISTS wa_agent.task_tree_holds (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  root_task_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('pause_children', 'owner_gate', 'dependency_wait')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  reason TEXT,
  release_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('agent', 'owner', 'system')),
  created_by_id TEXT,
  released_at TIMESTAMPTZ,
  released_by_id TEXT,
  release_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_task_tree_holds_active
  ON wa_agent.task_tree_holds (workspace_id, root_task_id, status);

-- 3. Immutable SHA-256 completion contracts & work assessments
CREATE TABLE IF NOT EXISTS wa_agent.completion_contracts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  canonical_sha256 TEXT NOT NULL,
  criteria_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, task_id, revision),
  UNIQUE (workspace_id, task_id, canonical_sha256)
);

CREATE TABLE IF NOT EXISTS wa_agent.work_assessments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  task_id TEXT NOT NULL,
  contract_id TEXT NOT NULL REFERENCES wa_agent.completion_contracts(id) ON DELETE CASCADE,
  prior_status_version INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed', 'needs_review')),
  missing_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Structured agent-to-agent / agent-to-owner interactions
CREATE TABLE IF NOT EXISTS wa_agent.structured_interactions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL CHECK (kind IN ('question', 'approval', 'handoff')),
  from_agent_id TEXT NOT NULL,
  to_actor_type TEXT NOT NULL CHECK (to_actor_type IN ('agent', 'owner')),
  to_actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'approved', 'rejected', 'expired')),
  response_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (workspace_id, idempotency_key)
);
