-- Version 38. Imported integration manifest drafts (#221 slice 2): each
-- import of an integration id is the next revision, and the previous current
-- draft is marked superseded. Mirrors the SQLite integrations.manifest_drafts
-- migration so a cutover keeps the drafts and their risk reviews.
CREATE TABLE IF NOT EXISTS wa_agent.integration_manifest_drafts (
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN ('current', 'superseded')),
  manifest_json TEXT NOT NULL,
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
  risk_json TEXT NOT NULL,
  blocked INTEGER NOT NULL CHECK (blocked IN (0, 1)),
  imported_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  superseded_at BIGINT,
  UNIQUE (integration_id, revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_integration_drafts_current ON wa_agent.integration_manifest_drafts (integration_id) WHERE state = 'current';
CREATE INDEX IF NOT EXISTS idx_wa_integration_drafts_created ON wa_agent.integration_manifest_drafts (created_at DESC, id);
