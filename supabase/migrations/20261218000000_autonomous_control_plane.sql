-- Migration: Autonomous Control Plane (Run Brake, Budget Policies/Incidents, Decision Queues)
-- Clean-room Wave 2 schema under wa_agent namespace.

CREATE SCHEMA IF NOT EXISTS wa_agent;

-- B-01: Persistent 3-state autonomous run brake (per workspace)
CREATE TABLE IF NOT EXISTS wa_agent.autonomous_run_brakes (
  workspace_id TEXT PRIMARY KEY DEFAULT 'default',
  state TEXT NOT NULL DEFAULT 'closed' CHECK (state IN ('closed', 'open', 'half_open')),
  reason_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at TIMESTAMPTZ,
  next_probe_at TIMESTAMPTZ,
  probe_run_id TEXT,
  probe_successes INTEGER NOT NULL DEFAULT 0 CHECK (probe_successes >= 0),
  release_window_started_at TIMESTAMPTZ,
  release_window_starts INTEGER NOT NULL DEFAULT 0 CHECK (release_window_starts >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- B-02: Durable budget policies with reservations and fail-closed unpriced policy
CREATE TABLE IF NOT EXISTS wa_agent.budget_policies (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'account', 'channel')),
  scope_id TEXT NOT NULL,
  window_kind TEXT NOT NULL CHECK (window_kind IN ('daily', 'monthly')),
  limit_micro_usd BIGINT NOT NULL CHECK (limit_micro_usd >= 0),
  reserved_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro_usd >= 0),
  warn_percent INTEGER NOT NULL DEFAULT 80 CHECK (warn_percent >= 1 AND warn_percent <= 100),
  hard_stop_enabled BOOLEAN NOT NULL DEFAULT true,
  unpriced_policy TEXT NOT NULL DEFAULT 'block' CHECK (unpriced_policy IN ('warn', 'block')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, scope_type, scope_id, window_kind)
);

CREATE INDEX IF NOT EXISTS idx_wa_budget_policies_workspace_active
  ON wa_agent.budget_policies (workspace_id, is_active);

CREATE TABLE IF NOT EXISTS wa_agent.budget_incidents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  policy_id TEXT NOT NULL REFERENCES wa_agent.budget_policies(id) ON DELETE CASCADE,
  threshold_type TEXT NOT NULL CHECK (threshold_type IN ('warn', 'hard_stop', 'unpriced_model')),
  limit_micro_usd BIGINT NOT NULL,
  observed_micro_usd BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  decision_item_id TEXT,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_wa_budget_incidents_open
  ON wa_agent.budget_incidents (workspace_id, status, created_at DESC);

-- A-01: Unified owner decision queues (single 'default' workspace scope)
CREATE TABLE IF NOT EXISTS wa_agent.decision_queues (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  queue_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  retention_days INTEGER CHECK (retention_days IS NULL OR (retention_days >= 1 AND retention_days <= 3650)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, queue_key)
);

CREATE TABLE IF NOT EXISTS wa_agent.decision_queue_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  queue_id TEXT NOT NULL REFERENCES wa_agent.decision_queues(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('reply_draft', 'budget_incident', 'rule_compaction', 'identity_conflict', 'tool_approval', 'recovery_action')),
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected', 'snoozed', 'dismissed')),
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('agent', 'owner', 'system')),
  created_by_id TEXT,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (workspace_id, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_wa_decision_queue_items_open
  ON wa_agent.decision_queue_items (workspace_id, queue_id, status, created_at DESC);
