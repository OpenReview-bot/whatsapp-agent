-- Version 10. Group admin (#501 slice 1): durable group metadata snapshots,
-- the current invite code with its rotation generation, and the invite audit
-- trail. Mirrors SQLite groups.admin migration 1 so a cutover keeps group
-- snapshots and the invite generation fence.
CREATE TABLE IF NOT EXISTS wa_agent.group_metadata (
  brand_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  description TEXT,
  owner_jid TEXT,
  announce INTEGER NOT NULL DEFAULT 0,
  restrict INTEGER NOT NULL DEFAULT 0,
  member_add_mode INTEGER NOT NULL DEFAULT 0,
  join_approval_mode INTEGER NOT NULL DEFAULT 0,
  ephemeral_duration INTEGER,
  participant_count INTEGER NOT NULL DEFAULT 0,
  participants_json TEXT NOT NULL DEFAULT '[]',
  self_role TEXT NOT NULL DEFAULT 'not_participant',
  invite_code TEXT,
  invite_generation INTEGER NOT NULL DEFAULT 0,
  invite_updated_at BIGINT,
  fetched_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_metadata_updated ON wa_agent.group_metadata (brand_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS wa_agent.group_invite_audit (
  brand_id TEXT NOT NULL,
  id BIGINT NOT NULL,
  group_id TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  target_chat_id TEXT,
  intent_id TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (brand_id, id)
);
CREATE INDEX IF NOT EXISTS idx_wa_group_invite_audit_group ON wa_agent.group_invite_audit (brand_id, group_id, id DESC);
