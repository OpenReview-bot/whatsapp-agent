import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  isRecord,
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';
import {
  diffGroupMetadata,
  type GroupMetadataField,
  type GroupMetadataSnapshot,
  type GroupParticipantInfo,
  type GroupRole,
  type GroupSelfRole,
} from '../transport/group-admin';

/**
 * #501 slice 1: the durable group record. One row per group JID holding the
 * last normalized metadata snapshot, the current invite code with its
 * generation, and an invite audit trail.
 *
 * The generation is the rotation fence: every code change (our revoke, or an
 * external rotation noticed on refresh) increments it, and invite sends key
 * their send-ledger intent on the generation — a send composed against a
 * revoked code can never be replayed as if it were current.
 */

export interface GroupRecord {
  groupId: string;
  subject: string;
  description?: string;
  ownerJid?: string;
  announce: boolean;
  restrict: boolean;
  memberAddMode: boolean;
  joinApprovalMode: boolean;
  ephemeralDuration?: number;
  participantCount: number;
  participants: GroupParticipantInfo[];
  selfRole: GroupSelfRole;
  inviteCode?: string;
  inviteGeneration: number;
  inviteUpdatedAt?: number;
  fetchedAt: number;
  updatedAt: number;
}

export type GroupInviteAction = 'get' | 'revoke' | 'send';

export interface GroupInviteAudit {
  id: number;
  groupId: string;
  action: GroupInviteAction;
  outcome: string;
  targetChatId?: string;
  intentId?: string;
  createdAt: number;
}

export interface GroupListFilter {
  limit?: number;
  offset?: number;
}

const SELF_ROLES: readonly GroupSelfRole[] = ['superadmin', 'admin', 'member', 'not_participant'];
const ROLES: readonly GroupRole[] = ['superadmin', 'admin', 'member'];
const AUDIT_KEEP = 500;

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

function decodeParticipants(json: string): GroupParticipantInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const participants: GroupParticipantInfo[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) continue;
    const record = entry;
    if (typeof record.jid !== 'string' || record.jid.length === 0) continue;
    const role = ROLES.find((candidate) => candidate === record.role);
    if (!role) continue;
    participants.push({ jid: record.jid, role });
  }
  return participants;
}

function decodeGroupRecord(row: unknown): GroupRecord {
  const record = readSqliteRow(row);
  const description = readNullableSqliteText(record, 'description');
  const ownerJid = readNullableSqliteText(record, 'owner_jid');
  const ephemeralDuration = readNullableSqliteNumber(record, 'ephemeral_duration');
  const inviteCode = readNullableSqliteText(record, 'invite_code');
  const inviteUpdatedAt = readNullableSqliteNumber(record, 'invite_updated_at');
  return {
    groupId: readSqliteText(record, 'group_id'),
    subject: readSqliteText(record, 'subject'),
    ...(description !== null ? { description } : {}),
    ...(ownerJid !== null ? { ownerJid } : {}),
    announce: readSqliteNumber(record, 'announce') === 1,
    restrict: readSqliteNumber(record, 'restrict') === 1,
    memberAddMode: readSqliteNumber(record, 'member_add_mode') === 1,
    joinApprovalMode: readSqliteNumber(record, 'join_approval_mode') === 1,
    ...(ephemeralDuration !== null ? { ephemeralDuration } : {}),
    participantCount: readSqliteNumber(record, 'participant_count'),
    participants: decodeParticipants(readSqliteText(record, 'participants_json')),
    selfRole: readChoice(record.self_role, SELF_ROLES, 'group self role'),
    ...(inviteCode !== null ? { inviteCode } : {}),
    inviteGeneration: readSqliteNumber(record, 'invite_generation'),
    ...(inviteUpdatedAt !== null ? { inviteUpdatedAt } : {}),
    fetchedAt: readSqliteNumber(record, 'fetched_at'),
    updatedAt: readSqliteNumber(record, 'updated_at'),
  };
}

function recordToSnapshot(record: GroupRecord): GroupMetadataSnapshot {
  return {
    groupId: record.groupId,
    subject: record.subject,
    ...(record.description !== undefined ? { description: record.description } : {}),
    ...(record.ownerJid !== undefined ? { ownerJid: record.ownerJid } : {}),
    announce: record.announce,
    restrict: record.restrict,
    memberAddMode: record.memberAddMode,
    joinApprovalMode: record.joinApprovalMode,
    ...(record.ephemeralDuration !== undefined ? { ephemeralDuration: record.ephemeralDuration } : {}),
    participantCount: record.participantCount,
    participants: record.participants,
    selfRole: record.selfRole,
    ...(record.inviteCode !== undefined ? { inviteCode: record.inviteCode } : {}),
    fetchedAt: record.fetchedAt,
  };
}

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

export type GroupAdminAction =
  | 'create' | 'participants_add' | 'participants_remove' | 'participants_promote' | 'participants_demote'
  | 'subject' | 'description' | 'picture' | 'settings' | 'leave';

export interface GroupAdminAudit {
  id: number;
  groupId: string;
  action: GroupAdminAction;
  outcome: string;
  targets: string[];
  detail: string;
  createdAt: number;
}

const ADMIN_ACTIONS: readonly GroupAdminAction[] = [
  'create', 'participants_add', 'participants_remove', 'participants_promote', 'participants_demote',
  'subject', 'description', 'picture', 'settings', 'leave',
];

function decodeTargets(json: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

export class GroupStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'groups.admin', [
      { version: 1, name: 'baseline', up: () => { db.exec(TABLE_SQL); } },
      { version: 2, name: 'admin-actions', up: () => { db.exec(TABLE_SQL_V2); } },
    ]);
  }

  /** Slice 2: one audit row per mutation attempt, whatever its outcome. */
  recordAdminAudit(input: {
    groupId: string;
    action: GroupAdminAction;
    outcome: string;
    targets?: readonly string[];
    detail?: string;
    createdAt: number;
  }): void {
    this.db.prepare(`
      INSERT INTO group_admin_audit (group_id, action, outcome, targets_json, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      input.groupId, input.action, input.outcome.slice(0, 120),
      JSON.stringify((input.targets ?? []).slice(0, 64)), (input.detail ?? '').slice(0, 240), input.createdAt,
    );
    this.db.prepare(`
      DELETE FROM group_admin_audit WHERE group_id = ? AND id NOT IN (
        SELECT id FROM group_admin_audit WHERE group_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(input.groupId, input.groupId, AUDIT_KEEP);
  }

  listAdminAudit(groupId: string, limit = 50): GroupAdminAudit[] {
    const bounded = Math.min(200, Math.max(1, Math.trunc(limit)));
    const rows = this.db.prepare(
      'SELECT * FROM group_admin_audit WHERE group_id = ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, bounded);
    return rows.map((row) => {
      const record = readSqliteRow(row);
      return {
        id: readSqliteNumber(record, 'id'),
        groupId: readSqliteText(record, 'group_id'),
        action: readChoice(record.action, ADMIN_ACTIONS, 'group admin action'),
        outcome: readSqliteText(record, 'outcome'),
        targets: decodeTargets(readSqliteText(record, 'targets_json')),
        detail: readSqliteText(record, 'detail'),
        createdAt: readSqliteNumber(record, 'created_at'),
      };
    });
  }

  /** Mints one pending confirmation; expired and consumed rows are pruned first. */
  createApproval(input: {
    tokenHash: string;
    groupId: string;
    action: string;
    payloadDigest: string;
    payloadJson: string;
    createdAt: number;
    expiresAt: number;
  }): void {
    sqliteTransaction(this.db, 'immediate', () => {
      this.db.prepare(
        'DELETE FROM group_action_approvals WHERE expires_at <= ? OR consumed_at IS NOT NULL',
      ).run(input.createdAt);
      this.db.prepare(`
        INSERT INTO group_action_approvals (token_hash, group_id, action, payload_digest, payload_json, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(input.tokenHash, input.groupId, input.action, input.payloadDigest, input.payloadJson.slice(0, 4096), input.createdAt, input.expiresAt);
    });
  }

  /**
   * Consumes a confirmation exactly once: the hash, group, action, and
   * payload digest must all match the minting request, inside its expiry.
   */
  consumeApproval(tokenHash: string, groupId: string, action: string, payloadDigest: string, now: number): boolean {
    this.db.prepare(
      'DELETE FROM group_action_approvals WHERE expires_at <= ? OR consumed_at IS NOT NULL',
    ).run(now);
    const updated = this.db.prepare(`
      UPDATE group_action_approvals SET consumed_at = ?
      WHERE token_hash = ? AND group_id = ? AND action = ? AND payload_digest = ?
        AND consumed_at IS NULL AND expires_at > ?
    `).run(now, tokenHash, groupId, action, payloadDigest, now);
    return updated.changes === 1;
  }

  /** After leaving, the durable record stops claiming participation. */
  markLeft(groupId: string, now: number): GroupRecord {
    const updated = this.db.prepare(`
      UPDATE group_metadata SET self_role = 'not_participant', updated_at = ? WHERE group_id = ?
    `).run(now, groupId);
    if (updated.changes === 0) throw new Error(`Group record vanished: ${groupId}`);
    return this.require(groupId);
  }

  /**
   * Folds one fresh snapshot into the durable record. A snapshot without an
   * invite code keeps the stored code (Baileys omits it for some roles); a
   * different code is an external rotation and bumps the generation.
   */
  upsertSnapshot(snapshot: GroupMetadataSnapshot): {
    record: GroupRecord;
    created: boolean;
    changedFields: GroupMetadataField[];
    inviteRotated: boolean;
  } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.get(snapshot.groupId);
      const merged: GroupMetadataSnapshot = {
        ...snapshot,
        ...(snapshot.inviteCode === undefined && existing?.inviteCode !== undefined
          ? { inviteCode: existing.inviteCode }
          : {}),
      };
      const changedFields = diffGroupMetadata(existing ? recordToSnapshot(existing) : undefined, merged);
      const inviteRotated = existing !== undefined
        && merged.inviteCode !== undefined
        && existing.inviteCode !== undefined
        && merged.inviteCode !== existing.inviteCode;
      const generation = existing === undefined
        ? (merged.inviteCode !== undefined ? 1 : 0)
        : existing.inviteGeneration + (inviteRotated || (existing.inviteCode === undefined && merged.inviteCode !== undefined) ? 1 : 0);
      const inviteUpdatedAt = inviteRotated || (existing !== undefined && existing.inviteCode === undefined && merged.inviteCode !== undefined)
        ? snapshot.fetchedAt
        : existing?.inviteUpdatedAt;
      this.db.prepare(`
        INSERT INTO group_metadata (
          group_id, subject, description, owner_jid, announce, restrict, member_add_mode,
          join_approval_mode, ephemeral_duration, participant_count, participants_json,
          self_role, invite_code, invite_generation, invite_updated_at, fetched_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET
          subject = excluded.subject, description = excluded.description, owner_jid = excluded.owner_jid,
          announce = excluded.announce, restrict = excluded.restrict,
          member_add_mode = excluded.member_add_mode, join_approval_mode = excluded.join_approval_mode,
          ephemeral_duration = excluded.ephemeral_duration, participant_count = excluded.participant_count,
          participants_json = excluded.participants_json, self_role = excluded.self_role,
          invite_code = excluded.invite_code, invite_generation = excluded.invite_generation,
          invite_updated_at = excluded.invite_updated_at, fetched_at = excluded.fetched_at,
          updated_at = excluded.updated_at
      `).run(
        merged.groupId, merged.subject, merged.description ?? null, merged.ownerJid ?? null,
        merged.announce ? 1 : 0, merged.restrict ? 1 : 0, merged.memberAddMode ? 1 : 0,
        merged.joinApprovalMode ? 1 : 0, merged.ephemeralDuration ?? null, merged.participantCount,
        JSON.stringify(merged.participants), merged.selfRole, merged.inviteCode ?? null,
        generation, inviteUpdatedAt ?? null, merged.fetchedAt, merged.fetchedAt,
      );
      return { record: this.require(snapshot.groupId), created: existing === undefined, changedFields, inviteRotated };
    });
  }

  /** Stores the code a revoke produced; the generation always advances. */
  setInviteCode(groupId: string, code: string, now: number): GroupRecord {
    const updated = this.db.prepare(`
      UPDATE group_metadata
      SET invite_code = ?, invite_generation = invite_generation + 1, invite_updated_at = ?, updated_at = ?
      WHERE group_id = ?
    `).run(code, now, now, groupId);
    if (updated.changes === 0) throw new Error(`Group record vanished: ${groupId}`);
    return this.require(groupId);
  }

  /** Stores a code learned from an invite fetch; a change is an external rotation. */
  noteInviteCode(groupId: string, code: string, now: number): { record: GroupRecord; rotated: boolean } {
    const existing = this.require(groupId);
    if (existing.inviteCode === code) return { record: existing, rotated: false };
    const rotated = existing.inviteCode !== undefined;
    this.db.prepare(`
      UPDATE group_metadata
      SET invite_code = ?, invite_generation = invite_generation + 1, invite_updated_at = ?, updated_at = ?
      WHERE group_id = ?
    `).run(code, now, now, groupId);
    return { record: this.require(groupId), rotated };
  }

  recordInviteAudit(input: {
    groupId: string;
    action: GroupInviteAction;
    outcome: string;
    targetChatId?: string;
    intentId?: string;
    createdAt: number;
  }): void {
    this.db.prepare(`
      INSERT INTO group_invite_audit (group_id, action, outcome, target_chat_id, intent_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      input.groupId, input.action, input.outcome.slice(0, 120),
      input.targetChatId ?? null, input.intentId ?? null, input.createdAt,
    );
    this.db.prepare(`
      DELETE FROM group_invite_audit WHERE group_id = ? AND id NOT IN (
        SELECT id FROM group_invite_audit WHERE group_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(input.groupId, input.groupId, AUDIT_KEEP);
  }

  listInviteAudit(groupId: string, limit = 50): GroupInviteAudit[] {
    const bounded = Math.min(200, Math.max(1, Math.trunc(limit)));
    const rows = this.db.prepare(
      'SELECT * FROM group_invite_audit WHERE group_id = ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, bounded);
    const audit: GroupInviteAudit[] = [];
    for (const row of rows) {
      const record = readSqliteRow(row);
      const targetChatId = readNullableSqliteText(record, 'target_chat_id');
      const intentId = readNullableSqliteText(record, 'intent_id');
      const entry: GroupInviteAudit = {
        id: readSqliteNumber(record, 'id'),
        groupId: readSqliteText(record, 'group_id'),
        action: readChoice(record.action, ['get', 'revoke', 'send'], 'group invite action'),
        outcome: readSqliteText(record, 'outcome'),
        createdAt: readSqliteNumber(record, 'created_at'),
      };
      if (targetChatId !== null) entry.targetChatId = targetChatId;
      if (intentId !== null) entry.intentId = intentId;
      audit.push(entry);
    }
    return audit;
  }

  get(groupId: string): GroupRecord | undefined {
    const row = this.db.prepare('SELECT * FROM group_metadata WHERE group_id = ?').get(groupId);
    return row === null ? undefined : decodeGroupRecord(row);
  }

  list(filter: GroupListFilter = {}): { groups: GroupRecord[]; total: number } {
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const totalRow = readSqliteRow(this.db.prepare('SELECT COUNT(*) AS c FROM group_metadata').get());
    const rows = this.db.prepare(
      'SELECT * FROM group_metadata ORDER BY updated_at DESC, group_id DESC LIMIT ? OFFSET ?',
    ).all(limit, offset);
    return { groups: rows.map(decodeGroupRecord), total: readSqliteNumber(totalRow, 'c') };
  }

  private require(groupId: string): GroupRecord {
    const record = this.get(groupId);
    if (!record) throw new Error(`Group record vanished: ${groupId}`);
    return record;
  }
}
