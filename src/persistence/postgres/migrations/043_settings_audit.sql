-- #903: unified append-only audit diff for settings and operator resources.
CREATE TABLE IF NOT EXISTS wa_agent.settings_audit_log (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  actor TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete', 'sync')),
  diffs_json TEXT NOT NULL,
  summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_settings_audit_created
  ON wa_agent.settings_audit_log (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_wa_settings_audit_resource
  ON wa_agent.settings_audit_log (resource_type, resource_id, created_at DESC, id DESC);
