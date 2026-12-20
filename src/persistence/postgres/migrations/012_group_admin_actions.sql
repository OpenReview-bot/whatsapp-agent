-- Version 11. Group admin actions (#501 slice 2): the participant/settings
-- mutation audit trail and the short-lived destructive-action confirmations.
-- Mirrors SQLite groups.admin migration 2 so a cutover keeps the audit and
-- any pending owner confirmation. Approvals store token hashes only.
CREATE TABLE IF NOT EXISTS wa_agent.group_admin_audit (
  brand_id TEXT NOT NULL,
  id BIGINT NOT NULL,
  group_id TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  targets_json TEXT NOT NULL DEFAULT '[]',
  detail TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_admin_audit_group ON wa_agent.group_admin_audit (brand_id, group_id, id DESC);
CREATE TABLE IF NOT EXISTS wa_agent.group_action_approvals (
  brand_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  group_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT,
  PRIMARY KEY (brand_id, token_hash)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_action_approvals_group ON wa_agent.group_action_approvals (brand_id, group_id, expires_at);
