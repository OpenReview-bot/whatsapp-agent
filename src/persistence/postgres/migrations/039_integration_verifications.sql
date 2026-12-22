-- Version 39. Sandbox verification runs of integration manifest drafts (#222),
-- each bound to the manifest digest it checked. Append-only. Mirrors the
-- SQLite integrations.manifest_drafts version 2 migration.
CREATE TABLE IF NOT EXISTS wa_agent.integration_draft_verifications (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed')),
  checks_json TEXT NOT NULL,
  run_by TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_integration_verifications_draft ON wa_agent.integration_draft_verifications (draft_id, finished_at DESC, id);
