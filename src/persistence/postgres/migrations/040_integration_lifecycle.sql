-- Version 40. Approval, activation and revocation of exact integration
-- revisions (#223): the revision states, the tools published by the active
-- revision, and the append-only audit. Mirrors the SQLite
-- integrations.lifecycle migration. The runtime only inserts audit rows.
CREATE TABLE IF NOT EXISTS wa_agent.integration_revisions (
  draft_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN ('approved', 'active', 'inactive', 'revoked')),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  risk_digest TEXT NOT NULL CHECK (length(risk_digest) = 64),
  approved_by TEXT NOT NULL,
  approved_at BIGINT NOT NULL,
  activated_at BIGINT,
  revoked_at BIGINT,
  revoke_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_integration_revisions_active ON wa_agent.integration_revisions (scope_id, integration_id) WHERE state = 'active';
CREATE TABLE IF NOT EXISTS wa_agent.integration_published_tools (
  scope_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('read', 'write', 'destructive')),
  draft_id TEXT NOT NULL,
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  PRIMARY KEY (scope_id, integration_id, tool_name)
);
CREATE TABLE IF NOT EXISTS wa_agent.integration_audit (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approved', 'activated', 'deactivated', 'revoked', 'rolled_back')),
  actor TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  detail TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_integration_audit_integration ON wa_agent.integration_audit (scope_id, integration_id, at, id);
