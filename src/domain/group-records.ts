import {
  isRecord,
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
} from './sqlite-values';
import {
  type GroupJoinRequestAction,
  type GroupJoinRequestMethod,
  type GroupMetadataSnapshot,
  type GroupParticipantInfo,
  type GroupRole,
  type GroupSelfRole,
} from '../transport/group-admin';
import type { GroupRecord } from './group-store';

/** #270: group role lists, limits and row decoders for GroupStore, split out of group-store.ts. */

export const SELF_ROLES: readonly GroupSelfRole[] = ['superadmin', 'admin', 'member', 'not_participant'];
export const ROLES: readonly GroupRole[] = ['superadmin', 'admin', 'member'];
export const AUDIT_KEEP = 500;

export function decodeParticipants(json: string): GroupParticipantInfo[] {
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

export function decodeGroupRecord(row: unknown): GroupRecord {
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

export function recordToSnapshot(record: GroupRecord): GroupMetadataSnapshot {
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

export type GroupAdminAction =
  | 'create' | 'participants_add' | 'participants_remove' | 'participants_promote' | 'participants_demote'
  | 'subject' | 'description' | 'picture' | 'settings' | 'leave'
  | 'join_approve' | 'join_reject' | 'join_requests_refresh'
  | 'join_policy_update' | 'join_auto_approve' | 'join_auto_reject' | 'join_policy_eval';

export interface GroupAdminAudit {
  id: number;
  groupId: string;
  action: GroupAdminAction;
  outcome: string;
  targets: string[];
  detail: string;
  createdAt: number;
}

export const ADMIN_ACTIONS: readonly GroupAdminAction[] = [
  'create', 'participants_add', 'participants_remove', 'participants_promote', 'participants_demote',
  'subject', 'description', 'picture', 'settings', 'leave',
  'join_approve', 'join_reject', 'join_requests_refresh',
  'join_policy_update', 'join_auto_approve', 'join_auto_reject', 'join_policy_eval',
];

export type GroupJoinRequestStatus =
  | 'pending' | 'approved' | 'rejected' | 'revoked' | 'resolved_external';

export interface GroupJoinRequestRecord {
  groupId: string;
  jid: string;
  participantLid?: string;
  method?: GroupJoinRequestMethod;
  status: GroupJoinRequestStatus;
  source: 'poll' | 'event';
  generation: number;
  requestedAt: number;
  firstSeenAt: number;
  lastSeenAt: number;
  decidedAt?: number;
  decisionAction?: GroupJoinRequestAction;
  /** #501 slice 4: who decided — the owner manually, or an auto-policy. */
  decidedBy?: 'owner' | 'policy';
  lastError?: string;
  claimAction?: GroupJoinRequestAction;
  claimedAt?: number;
}

export const DECISION_CLAIM_TTL_MS = 2 * 60 * 1000;
export const JOIN_REQUEST_KEEP_RESOLVED = 500;

export const JOIN_REQUEST_STATUSES: readonly GroupJoinRequestStatus[] = [
  'pending', 'approved', 'rejected', 'revoked', 'resolved_external',
];
export const JOIN_REQUEST_METHOD_VALUES: readonly GroupJoinRequestMethod[] = [
  'invite_link', 'linked_group_join', 'non_admin_add',
];

export function joinRequestMethodValue(value: string | null): GroupJoinRequestMethod | undefined {
  return JOIN_REQUEST_METHOD_VALUES.find((candidate) => candidate === value);
}

export function decodeJoinRequest(row: unknown): GroupJoinRequestRecord {
  const record = readSqliteRow(row);
  const participantLid = readNullableSqliteText(record, 'participant_lid');
  const method = joinRequestMethodValue(readNullableSqliteText(record, 'method'));
  const decidedAt = readNullableSqliteNumber(record, 'decided_at');
  const decisionAction = readNullableSqliteText(record, 'decision_action');
  const decidedBy = readNullableSqliteText(record, 'decided_by');
  const lastError = readNullableSqliteText(record, 'last_error');
  const claimAction = readNullableSqliteText(record, 'claim_action');
  const claimedAt = readNullableSqliteNumber(record, 'claimed_at');
  return {
    groupId: readSqliteText(record, 'group_id'),
    jid: readSqliteText(record, 'participant_jid'),
    ...(participantLid !== null ? { participantLid } : {}),
    ...(method !== undefined ? { method } : {}),
    status: readChoice(record.status, JOIN_REQUEST_STATUSES, 'group join request status'),
    source: readChoice(record.source, ['poll', 'event'], 'group join request source'),
    generation: readSqliteNumber(record, 'generation'),
    requestedAt: readSqliteNumber(record, 'requested_at'),
    firstSeenAt: readSqliteNumber(record, 'first_seen_at'),
    lastSeenAt: readSqliteNumber(record, 'last_seen_at'),
    ...(decidedAt !== null ? { decidedAt } : {}),
    ...(decisionAction === 'approve' || decisionAction === 'reject' ? { decisionAction } : {}),
    ...(decidedBy === 'owner' || decidedBy === 'policy' ? { decidedBy } : {}),
    ...(lastError !== null ? { lastError } : {}),
    ...(claimAction === 'approve' || claimAction === 'reject' ? { claimAction } : {}),
    ...(claimedAt !== null ? { claimedAt } : {}),
  };
}

export type GroupJoinAutoApprove = 'none' | 'allowlist' | 'all';

export interface GroupJoinPolicyRecord {
  groupId: string;
  enabled: boolean;
  autoApprove: GroupJoinAutoApprove;
  autoRejectDenylist: boolean;
  allowlist: string[];
  denylist: string[];
  approveMethods: GroupJoinRequestMethod[];
  maxAutoDecisionsPerHour: number;
  autoApproveDelayMs: number;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
}

export const MAX_POLICY_LIST_ENTRIES = 200;
export const MAX_AUTO_DECISIONS_PER_HOUR = 120;
export const MAX_AUTO_APPROVE_DELAY_MS = 24 * 60 * 60 * 1000;

export const AUTO_APPROVE_MODES: readonly GroupJoinAutoApprove[] = ['none', 'allowlist', 'all'];

export function decodePolicy(groupId: string, row: unknown): GroupJoinPolicyRecord {
  const record = readSqliteRow(row);
  const updatedBy = readNullableSqliteText(record, 'updated_by');
  return {
    groupId,
    enabled: readSqliteNumber(record, 'enabled') === 1,
    autoApprove: readChoice(record.auto_approve, AUTO_APPROVE_MODES, 'join auto-approve mode'),
    autoRejectDenylist: readSqliteNumber(record, 'auto_reject_denylist') === 1,
    allowlist: decodeTargets(readSqliteText(record, 'approve_allowlist_json')),
    denylist: decodeTargets(readSqliteText(record, 'reject_denylist_json')),
    approveMethods: decodeTargets(readSqliteText(record, 'approve_methods_json'))
      .filter((entry): entry is GroupJoinRequestMethod =>
        JOIN_REQUEST_METHOD_VALUES.some((candidate) => candidate === entry)),
    maxAutoDecisionsPerHour: readSqliteNumber(record, 'max_auto_decisions_per_hour'),
    autoApproveDelayMs: readSqliteNumber(record, 'auto_approve_delay_ms'),
    revision: readSqliteNumber(record, 'revision'),
    updatedAt: readSqliteNumber(record, 'updated_at'),
    ...(updatedBy !== null ? { updatedBy } : {}),
  };
}

export function decodeTargets(json: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}
