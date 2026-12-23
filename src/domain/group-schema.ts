import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS group_metadata (
    group_id TEXT PRIMARY KEY,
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
    invite_updated_at INTEGER,
    fetched_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_metadata_updated ON group_metadata(updated_at DESC);
  CREATE TABLE IF NOT EXISTS group_invite_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL,
    target_chat_id TEXT,
    intent_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_invite_audit_group ON group_invite_audit(group_id, id DESC);
`;

// #501 slice 2: every participant/settings mutation is audited, and
// destructive actions wait on a short-lived owner confirmation. Approvals
// store only the token hash plus the payload digest the token was minted
// for, so a leaked database row cannot confirm anything.
const TABLE_SQL_V2 = `
  CREATE TABLE IF NOT EXISTS group_admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL,
    targets_json TEXT NOT NULL DEFAULT '[]',
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_admin_audit_group ON group_admin_audit(group_id, id DESC);
  CREATE TABLE IF NOT EXISTS group_action_approvals (
    token_hash TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_group_action_approvals_group ON group_action_approvals(group_id, expires_at);
`;

// #501 slice 3: the durable join-request queue. One row per (group,
// requester). The generation fences decisions: it increments whenever a
// resolved request reappears as pending, and a decision claim binds to the
// generation it claimed, so a stale claim can never decide a newer request.
// Claims are short-lived (DECISION_CLAIM_TTL_MS) — a crashed decider's claim
// expires instead of wedging the row forever.
const TABLE_SQL_V3 = `
  CREATE TABLE IF NOT EXISTS group_join_requests (
    group_id TEXT NOT NULL,
    participant_jid TEXT NOT NULL,
    participant_lid TEXT,
    method TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    source TEXT NOT NULL DEFAULT 'poll',
    generation INTEGER NOT NULL DEFAULT 1,
    requested_at INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    decided_at INTEGER,
    decision_action TEXT,
    last_error TEXT,
    claim_action TEXT,
    claim_generation INTEGER,
    claimed_at INTEGER,
    PRIMARY KEY (group_id, participant_jid)
  );
  CREATE INDEX IF NOT EXISTS idx_group_join_requests_group ON group_join_requests(group_id, status, requested_at);
`;

// #501 slice 4: owner-configured join-request auto-policies. One row per
// group; absence means the default policy (disabled). The revision bumps on
// every save and rides the audit detail of every auto decision, so a
// decision can always be traced to the exact policy that produced it.
// group_join_requests gains decided_by so the hourly auto-decision budget
// counts durable policy decisions, never audit rows that may prune.
const TABLE_SQL_V4 = `
  CREATE TABLE IF NOT EXISTS group_join_policies (
    group_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    auto_approve TEXT NOT NULL DEFAULT 'none',
    auto_reject_denylist INTEGER NOT NULL DEFAULT 0,
    approve_allowlist_json TEXT NOT NULL DEFAULT '[]',
    reject_denylist_json TEXT NOT NULL DEFAULT '[]',
    approve_methods_json TEXT NOT NULL DEFAULT '[]',
    max_auto_decisions_per_hour INTEGER NOT NULL DEFAULT 20,
    auto_approve_delay_ms INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT
  );
  ALTER TABLE group_join_requests ADD COLUMN decided_by TEXT;
`;

/** #270: the groups.admin migrations (metadata, invite and admin audit, join requests, join
 * policies), split out of group-store.ts. */
export function migrateGroupSchema(db: Database): void {
  runMigrations(db, 'groups.admin', [
    { version: 1, name: 'baseline', up: () => { db.exec(TABLE_SQL); } },
    { version: 2, name: 'admin-actions', up: () => { db.exec(TABLE_SQL_V2); } },
    { version: 3, name: 'join-requests', up: () => { db.exec(TABLE_SQL_V3); } },
    { version: 4, name: 'join-auto-policies', up: () => { db.exec(TABLE_SQL_V4); } },
  ]);
}
