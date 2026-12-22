-- Version 13. Group join-request auto-policies (#501 slice 4): the
-- owner-configured per-group policy (off by default) plus decided_by on the
-- queue so the hourly auto-decision budget counts durable policy decisions.
-- Mirrors SQLite groups.admin migration 4 so a cutover keeps the policy,
-- its revision, and who decided each request. Renumber on rebase if a
-- sibling migration lands first.
CREATE TABLE IF NOT EXISTS wa_agent.group_join_policies (
  brand_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  enabled BIGINT NOT NULL DEFAULT 0,
  auto_approve TEXT NOT NULL DEFAULT 'none',
  auto_reject_denylist BIGINT NOT NULL DEFAULT 0,
  approve_allowlist_json TEXT NOT NULL DEFAULT '[]',
  reject_denylist_json TEXT NOT NULL DEFAULT '[]',
  approve_methods_json TEXT NOT NULL DEFAULT '[]',
  max_auto_decisions_per_hour BIGINT NOT NULL DEFAULT 20,
  auto_approve_delay_ms BIGINT NOT NULL DEFAULT 0,
  revision BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  updated_by TEXT,
  PRIMARY KEY (brand_id, group_id)
);
ALTER TABLE wa_agent.group_join_requests ADD COLUMN IF NOT EXISTS decided_by TEXT;
