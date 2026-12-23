import type { Database } from 'bun:sqlite';
import {
  readChoice,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';
import {
  diffGroupMetadata,
  type GroupJoinRequestAction,
  type GroupJoinRequestEventAction,
  type GroupJoinRequestInfo,
  type GroupJoinRequestMethod,
  type GroupMetadataField,
  type GroupMetadataSnapshot,
  type GroupParticipantInfo,
  type GroupSelfRole,
} from '../transport/group-admin';
import { migrateGroupSchema } from './group-schema';
import {
  ADMIN_ACTIONS,
  AUDIT_KEEP,
  DECISION_CLAIM_TTL_MS,
  type GroupAdminAction,
  type GroupAdminAudit,
  type GroupJoinPolicyRecord,
  type GroupJoinRequestRecord,
  type GroupJoinRequestStatus,
  JOIN_REQUEST_KEEP_RESOLVED,
  JOIN_REQUEST_METHOD_VALUES,
  decodeGroupRecord,
  decodeJoinRequest,
  decodePolicy,
  decodeTargets,
  recordToSnapshot,
} from './group-records';
export {
  DECISION_CLAIM_TTL_MS,
  MAX_AUTO_APPROVE_DELAY_MS,
  MAX_AUTO_DECISIONS_PER_HOUR,
  MAX_POLICY_LIST_ENTRIES,
} from './group-records';
export type {
  GroupAdminAction,
  GroupAdminAudit,
  GroupJoinAutoApprove,
  GroupJoinPolicyRecord,
  GroupJoinRequestRecord,
  GroupJoinRequestStatus,
} from './group-records';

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

export class GroupStore {
  constructor(private readonly db: Database) {
    migrateGroupSchema(db);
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

  // #501 slice 3: join-request queue. The poll is authoritative: rows the
  // poll no longer lists resolve externally (decided elsewhere or withdrawn);
  // a resolved row that reappears starts a new generation so decisions
  // claimed against the old request can never land on the new one.

  reconcileJoinRequests(
    groupId: string,
    polled: readonly GroupJoinRequestInfo[],
    now: number,
  ): { requests: GroupJoinRequestRecord[]; newCount: number; resolvedCount: number } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const polledJids = new Set(polled.map((entry) => entry.jid));
      let newCount = 0;
      for (const entry of polled) {
        const existing = this.getJoinRequest(groupId, entry.jid);
        if (!existing) {
          this.db.prepare(`
            INSERT INTO group_join_requests (
              group_id, participant_jid, method, status, source, generation,
              requested_at, first_seen_at, last_seen_at
            ) VALUES (?, ?, ?, 'pending', 'poll', 1, ?, ?, ?)
          `).run(groupId, entry.jid, entry.method ?? null, entry.requestedAt, now, now);
          newCount++;
        } else if (existing.status === 'pending') {
          this.db.prepare(`
            UPDATE group_join_requests
            SET last_seen_at = ?, method = COALESCE(?, method)
            WHERE group_id = ? AND participant_jid = ?
          `).run(now, entry.method ?? null, groupId, entry.jid);
        } else {
          this.db.prepare(`
            UPDATE group_join_requests
            SET status = 'pending', source = 'poll', generation = generation + 1,
              method = ?, requested_at = ?, first_seen_at = ?, last_seen_at = ?,
              decided_at = NULL, decision_action = NULL, decided_by = NULL, last_error = NULL,
              claim_action = NULL, claim_generation = NULL, claimed_at = NULL
            WHERE group_id = ? AND participant_jid = ?
          `).run(entry.method ?? null, entry.requestedAt, now, now, groupId, entry.jid);
          newCount++;
        }
      }
      let resolvedCount = 0;
      const pending = this.db.prepare(
        "SELECT participant_jid FROM group_join_requests WHERE group_id = ? AND status = 'pending'",
      ).all(groupId);
      for (const row of pending) {
        const jid = readSqliteText(readSqliteRow(row), 'participant_jid');
        if (polledJids.has(jid)) continue;
        const updated = this.db.prepare(`
          UPDATE group_join_requests
          SET status = 'resolved_external', decided_at = ?,
            claim_action = NULL, claim_generation = NULL, claimed_at = NULL
          WHERE group_id = ? AND participant_jid = ? AND status = 'pending'
        `).run(now, groupId, jid);
        resolvedCount += updated.changes;
      }
      this.pruneResolvedJoinRequests(groupId);
      return { requests: this.listJoinRequests(groupId), newCount, resolvedCount };
    });
  }

  /** Fast path from the Baileys event; the next poll reconciles authoritatively. */
  ingestJoinRequestEvent(input: {
    groupId: string;
    participantJid: string;
    participantLid?: string;
    action: GroupJoinRequestEventAction;
    method?: GroupJoinRequestMethod;
    now: number;
  }): { request: GroupJoinRequestRecord; created: boolean } {
    return sqliteTransaction(this.db, 'immediate', () => {
      const existing = this.getJoinRequest(input.groupId, input.participantJid);
      if (input.action === 'created') {
        if (!existing) {
          this.db.prepare(`
            INSERT INTO group_join_requests (
              group_id, participant_jid, participant_lid, method, status, source, generation,
              requested_at, first_seen_at, last_seen_at
            ) VALUES (?, ?, ?, ?, 'pending', 'event', 1, ?, ?, ?)
          `).run(
            input.groupId, input.participantJid, input.participantLid ?? null,
            input.method ?? null, input.now, input.now, input.now,
          );
          return { request: this.requireJoinRequest(input.groupId, input.participantJid), created: true };
        }
        if (existing.status !== 'pending') {
          this.db.prepare(`
            UPDATE group_join_requests
            SET status = 'pending', source = 'event', generation = generation + 1,
              participant_lid = COALESCE(?, participant_lid), method = ?,
              requested_at = ?, first_seen_at = ?, last_seen_at = ?,
              decided_at = NULL, decision_action = NULL, decided_by = NULL, last_error = NULL,
              claim_action = NULL, claim_generation = NULL, claimed_at = NULL
            WHERE group_id = ? AND participant_jid = ?
          `).run(
            input.participantLid ?? null, input.method ?? null, input.now, input.now, input.now,
            input.groupId, input.participantJid,
          );
          return { request: this.requireJoinRequest(input.groupId, input.participantJid), created: true };
        }
        this.db.prepare(`
          UPDATE group_join_requests
          SET last_seen_at = ?, participant_lid = COALESCE(?, participant_lid),
            method = COALESCE(?, method)
          WHERE group_id = ? AND participant_jid = ?
        `).run(input.now, input.participantLid ?? null, input.method ?? null, input.groupId, input.participantJid);
        return { request: this.requireJoinRequest(input.groupId, input.participantJid), created: false };
      }
      const status: GroupJoinRequestStatus = input.action === 'revoked' ? 'revoked' : 'rejected';
      if (!existing) {
        this.db.prepare(`
          INSERT INTO group_join_requests (
            group_id, participant_jid, participant_lid, method, status, source, generation,
            requested_at, first_seen_at, last_seen_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, 'event', 1, ?, ?, ?, ?)
        `).run(
          input.groupId, input.participantJid, input.participantLid ?? null,
          input.method ?? null, status, input.now, input.now, input.now, input.now,
        );
        return { request: this.requireJoinRequest(input.groupId, input.participantJid), created: false };
      }
      if (existing.status === 'pending') {
        this.db.prepare(`
          UPDATE group_join_requests
          SET status = ?, decided_at = ?, last_seen_at = ?,
            claim_action = NULL, claim_generation = NULL, claimed_at = NULL
          WHERE group_id = ? AND participant_jid = ?
        `).run(status, input.now, input.now, input.groupId, input.participantJid);
      }
      return { request: this.requireJoinRequest(input.groupId, input.participantJid), created: false };
    });
  }

  getJoinRequest(groupId: string, jid: string): GroupJoinRequestRecord | undefined {
    const row = this.db.prepare(
      'SELECT * FROM group_join_requests WHERE group_id = ? AND participant_jid = ?',
    ).get(groupId, jid);
    return row === null ? undefined : decodeJoinRequest(row);
  }

  listJoinRequests(
    groupId: string,
    options: { includeResolved?: boolean; limit?: number } = {},
  ): GroupJoinRequestRecord[] {
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 200)));
    const rows = options.includeResolved
      ? this.db.prepare(
        'SELECT * FROM group_join_requests WHERE group_id = ? ORDER BY requested_at ASC, participant_jid ASC LIMIT ?',
      ).all(groupId, limit)
      : this.db.prepare(
        "SELECT * FROM group_join_requests WHERE group_id = ? AND status = 'pending' ORDER BY requested_at ASC, participant_jid ASC LIMIT ?",
      ).all(groupId, limit);
    return rows.map(decodeJoinRequest);
  }

  pendingJoinRequestCount(groupId: string): number {
    const row = readSqliteRow(this.db.prepare(
      "SELECT COUNT(*) AS c FROM group_join_requests WHERE group_id = ? AND status = 'pending'",
    ).get(groupId));
    return readSqliteNumber(row, 'c');
  }

  /**
   * Claims pending rows for one decision, bound to their current
   * generation. A row under a live claim (younger than the claim TTL) is
   * not claimable again — concurrent deciders refuse instead of deciding
   * twice. Returns the JIDs actually claimed.
   */
  claimJoinRequests(
    groupId: string,
    jids: readonly string[],
    action: GroupJoinRequestAction,
    now: number,
  ): string[] {
    return sqliteTransaction(this.db, 'immediate', () => {
      const claimed: string[] = [];
      for (const jid of jids) {
        const updated = this.db.prepare(`
          UPDATE group_join_requests
          SET claim_action = ?, claim_generation = generation, claimed_at = ?
          WHERE group_id = ? AND participant_jid = ? AND status = 'pending'
            AND (claimed_at IS NULL OR claimed_at <= ?)
        `).run(action, now, groupId, jid, now - DECISION_CLAIM_TTL_MS);
        if (updated.changes === 1) claimed.push(jid);
      }
      return claimed;
    });
  }

  /** Finalizes claimed rows the transport confirmed; the generation fence must still hold. */
  finalizeJoinRequestDecisions(
    groupId: string,
    jids: readonly string[],
    action: GroupJoinRequestAction,
    now: number,
    decidedBy: 'owner' | 'policy' = 'owner',
  ): string[] {
    const status: GroupJoinRequestStatus = action === 'approve' ? 'approved' : 'rejected';
    const finalized: string[] = [];
    for (const jid of jids) {
      const updated = this.db.prepare(`
        UPDATE group_join_requests
        SET status = ?, decided_at = ?, decision_action = ?, decided_by = ?, last_error = NULL,
          claim_action = NULL, claim_generation = NULL, claimed_at = NULL
        WHERE group_id = ? AND participant_jid = ? AND status = 'pending'
          AND claim_action = ? AND claim_generation = generation
      `).run(status, now, action, decidedBy, groupId, jid, action);
      if (updated.changes === 1) finalized.push(jid);
    }
    if (finalized.length > 0) this.pruneResolvedJoinRequests(groupId);
    return finalized;
  }

  /** Releases claims after a failed decision; the requests stay pending. */
  releaseJoinRequestClaims(groupId: string, jids: readonly string[], lastError?: string): void {
    for (const jid of jids) {
      this.db.prepare(`
        UPDATE group_join_requests
        SET claim_action = NULL, claim_generation = NULL, claimed_at = NULL,
          last_error = COALESCE(?, last_error)
        WHERE group_id = ? AND participant_jid = ? AND status = 'pending'
      `).run(lastError?.slice(0, 60) ?? null, groupId, jid);
    }
  }

  // #501 slice 4: the per-group auto-policy. Absence is the default policy:
  // disabled, no auto-approve, no denylist rejection — automation only ever
  // starts from an explicit owner save.

  getJoinPolicy(groupId: string): GroupJoinPolicyRecord {
    const row = this.db.prepare(
      'SELECT * FROM group_join_policies WHERE group_id = ?',
    ).get(groupId);
    if (row === null) {
      return {
        groupId,
        enabled: false,
        autoApprove: 'none',
        autoRejectDenylist: false,
        allowlist: [],
        denylist: [],
        approveMethods: [...JOIN_REQUEST_METHOD_VALUES],
        maxAutoDecisionsPerHour: 20,
        autoApproveDelayMs: 0,
        revision: 0,
        updatedAt: 0,
      };
    }
    return decodePolicy(groupId, row);
  }

  /** Stores one validated policy; the revision always advances. */
  saveJoinPolicy(policy: GroupJoinPolicyRecord, now: number, updatedBy: string): GroupJoinPolicyRecord {
    this.db.prepare(`
      INSERT INTO group_join_policies (
        group_id, enabled, auto_approve, auto_reject_denylist,
        approve_allowlist_json, reject_denylist_json, approve_methods_json,
        max_auto_decisions_per_hour, auto_approve_delay_ms, revision, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        enabled = excluded.enabled, auto_approve = excluded.auto_approve,
        auto_reject_denylist = excluded.auto_reject_denylist,
        approve_allowlist_json = excluded.approve_allowlist_json,
        reject_denylist_json = excluded.reject_denylist_json,
        approve_methods_json = excluded.approve_methods_json,
        max_auto_decisions_per_hour = excluded.max_auto_decisions_per_hour,
        auto_approve_delay_ms = excluded.auto_approve_delay_ms,
        revision = excluded.revision, updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `).run(
      policy.groupId, policy.enabled ? 1 : 0, policy.autoApprove,
      policy.autoRejectDenylist ? 1 : 0,
      JSON.stringify(policy.allowlist), JSON.stringify(policy.denylist),
      JSON.stringify(policy.approveMethods),
      policy.maxAutoDecisionsPerHour, policy.autoApproveDelayMs,
      policy.revision + 1, now, updatedBy,
    );
    return this.getJoinPolicy(policy.groupId);
  }

  /** Durable policy decisions inside the window — the hourly budget's evidence. */
  countAutoDecisions(groupId: string, sinceMs: number): number {
    const row = readSqliteRow(this.db.prepare(
      "SELECT COUNT(*) AS c FROM group_join_requests WHERE group_id = ? AND decided_by = 'policy' AND decided_at >= ?",
    ).get(groupId, sinceMs));
    return readSqliteNumber(row, 'c');
  }

  private pruneResolvedJoinRequests(groupId: string): void {
    this.db.prepare(`
      DELETE FROM group_join_requests
      WHERE group_id = ? AND status != 'pending' AND participant_jid NOT IN (
        SELECT participant_jid FROM group_join_requests
        WHERE group_id = ? AND status != 'pending'
        ORDER BY decided_at DESC, participant_jid DESC LIMIT ?
      )
    `).run(groupId, groupId, JOIN_REQUEST_KEEP_RESOLVED);
  }

  private requireJoinRequest(groupId: string, jid: string): GroupJoinRequestRecord {
    const record = this.getJoinRequest(groupId, jid);
    if (!record) throw new Error(`Group join request vanished: ${groupId}`);
    return record;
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
