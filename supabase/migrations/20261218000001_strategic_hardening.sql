-- Migration: Strategic Hardening (Contentless Safeguard Ledger & Secret Proposals)
-- Clean-room Wave 3 schema under wa_agent namespace.

CREATE SCHEMA IF NOT EXISTS wa_agent;

-- B-04: Contentless safeguard-model audit ledger for mutating external tool calls.
-- Stores metadata and findings only; NEVER stores prompt, argument, or output content.
CREATE TABLE IF NOT EXISTS wa_agent.tool_safeguard_audits (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  tool_name TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('agent', 'owner', 'system')),
  actor_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'unknown')),
  violation BOOLEAN,
  findings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_code TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_tool_safeguard_audits_workspace_created
  ON wa_agent.tool_safeguard_audits (workspace_id, created_at DESC);

-- A-03: Human-approved secret proposals; ciphertext is scrubbed on resolution/expiry.
CREATE TABLE IF NOT EXISTS wa_agent.secret_proposals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  proposed_key TEXT NOT NULL,
  target_scope TEXT NOT NULL CHECK (target_scope IN ('env', 'connector')),
  justification TEXT NOT NULL,
  value_ciphertext TEXT,
  value_fingerprint_sha256 TEXT NOT NULL,
  value_byte_length INTEGER NOT NULL CHECK (value_byte_length > 0 AND value_byte_length <= 65536),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn', 'expired')),
  proposed_by_type TEXT NOT NULL CHECK (proposed_by_type IN ('agent', 'owner', 'system')),
  proposed_by_id TEXT NOT NULL,
  decision_item_id TEXT,
  resolution_note TEXT,
  ciphertext_scrubbed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_wa_secret_proposals_workspace_status
  ON wa_agent.secret_proposals (workspace_id, status, expires_at);
