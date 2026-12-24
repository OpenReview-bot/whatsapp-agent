import { isRecord } from '../../../domain/sqlite-values';
import { parseMediationBrief, type MediationBrief } from './mediation-brief';
import {
  validateTemplateOverrides,
  type ExecutiveLocale,
  type ExecutiveTemplateOverrides,
} from './message-templates';
import type { NotifyPolicy, ReplyRouting, ReplyRoutingReason } from './reply-triage';
import { isValidContractDueAt, MAX_CONTRACT_SNAPSHOT_CHARS } from './contract-policy';

/** Settings, follow-up, claim, contract, roster and conflict records of the CEO settings store, with their row readers. */

export type ExecutiveExecutionMode = 'approval' | 'direct';
/** Every state a follow-up thread can hold. One list, so the row mapper cannot drift from the type. */
export const FOLLOW_UP_THREAD_STATES = [
  'pending', 'replied', 'eta_committed', 'blocked', 'sick_snoozed', 'escalated',
  /** #305: the employee says it is done; the verifier has not accepted it yet. */
  'awaiting_verification',
  'completed',
] as const;

export type FollowUpThreadState = (typeof FOLLOW_UP_THREAD_STATES)[number];

export type TeamConflictStatus = 'open' | 'auto_resolved' | 'escalated_to_ceo' | 'resolved';

export interface CeoExecutiveSettings {
  ceoPhone: string | null;
  executionMode: ExecutiveExecutionMode;
  autoFollowUpEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  nudgeIntervalsMinutes: number[];
  digestTimes: string[];
  lastDigestSlot: string | null;
  /** #302: when the last digest actually went out, so the next one reports only what changed since. */
  lastDigestAt: number | null;
  /** IANA zone for quiet hours, working hours and digest times; null keeps the server's local clock. */
  timeZone: string | null;
  /** #268: language and dialect of nudges, escalations and the digest. */
  messageLocale: ExecutiveLocale;
  /** #268: owner rewrites of the nudges and the escalation notice. */
  messageTemplates: ExecutiveTemplateOverrides;
  /** #306: which employee replies reach the CEO right away. */
  notifyPolicy: NotifyPolicy;
  /** #295: minutes an employee waits on a colleague before the mediator steps in; 0 steps in at once. */
  mediationMinWaitMinutes: number;
  /**
   * #295: ask the colleague for their side before telling the CEO about the conflict. On by default;
   * turning it off restores the older behaviour of escalating straight away.
   */
  mediationAskPeer: boolean;
  /**
   * #305: hours a low-criticality completion claim may wait before it is accepted without review.
   * Null (the default, settled 2026-12-12) keeps auto-accept off: every "done" waits for the verifier.
   */
  claimAutoAcceptHours: number | null;
  /** #305: hours an unanswered claim waits before the verifier is reminded. */
  claimStaleRemindHours: number;
  /** #305: hours before the reminder escalates. */
  claimStaleEscalateHours: number;
  /** #305: hours before an unanswered claim parks back into follow-up. */
  claimStaleParkHours: number;
  updatedAt: number;
}

/** #305: the longest auto-accept wait an owner can set (30 days). */
export const MAX_CLAIM_AUTO_ACCEPT_HOURS = 30 * 24;
/** #305: the longest stale-claim threshold an owner can set (90 days). */
export const MAX_CLAIM_STALE_HOURS = 90 * 24;
export const isClaimAutoAcceptHours = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CLAIM_AUTO_ACCEPT_HOURS;
export const isClaimStaleHours = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CLAIM_STALE_HOURS;

/** #305: one completion claim's audit record; the thread keeps only the live reference. */
export interface CompletionClaimRecord {
  ref: string;
  threadId: string;
  chatId: string;
  taskKey: string;
  messageId: string;
  /** Privacy-filtered at record time: kinds only, links only under the owner's "all" policy. */
  evidence: { files: string[]; links: string[]; messagesSinceStart: number };
  contractRevision: number | null;
  criticality: 'low' | 'normal' | 'high';
  claimedAt: number;
  decision: 'pending' | 'approved' | 'rejected' | 'auto_accepted' | 'superseded' | 'expired_parked';
  verifiedBy: string | null;
  verifiedAt: number | null;
  reason: string | null;
  staleStage: 'none' | 'reminded' | 'escalated' | 'parked';
  staleStageAt: number | null;
  /** The earlier claim this one finishes, when a partial report withdrew it. */
  remainderOfRef: string | null;
}

/** #306: the stored outcome of one employee reply; it never holds the reply's text. */
export interface ReplyRoutingRecord {
  chatId: string;
  taskKey: string;
  messageId: string;
  routing: ReplyRouting;
  reason: ReplyRoutingReason;
  messagedCeo: boolean;
  /** The classifier's line for the CEO, already free of the employee's words; null for an absence. */
  summary: string | null;
  createdAt: number;
}

/** #295: the longest minimum wait an owner can set before the mediator steps in (a full day). */
export const MAX_MEDIATION_MIN_WAIT_MINUTES = 24 * 60;
export const isMinWait = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_MEDIATION_MIN_WAIT_MINUTES;

/** Routing records older than this are pruned as new ones arrive, except each task's newest. */
export const REPLY_ROUTING_RETENTION_MS = 30 * 24 * 60 * 60_000;

export function validNudgeInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 5 && value <= 10_080;
}

/** A valid per-task cadence overrides the owner's default first-check interval. */
export function firstIntervalMinutes(
  settings: { nudgeIntervalsMinutes: number[] },
  contract?: DelegationContract | null
): number {
  const fromContract = contract?.checkInEveryMinutes;
  if (validNudgeInterval(fromContract)) return fromContract;
  return settings.nudgeIntervalsMinutes[0] ?? 180;
}

/** The owner's explicit deliverable, evidence criteria and delegation limits. */
export interface DelegationContract {
  /** What is handed over, in the CEO's own terms ("final deck PDF in the shared folder"). */
  deliverable: string;
  /** 1-3 checkable lines that say when it is done. */
  doneWhen: string[];
  /** The owner's deadline, separate from the employee's own ETA. */
  dueAt: number | null;
  authority: 'report_only' | 'decide_within_scope' | 'needs_ceo_approval';
  scopeNotes: string | null;
  /** Per-task check-in cadence; null keeps the global nudge intervals. */
  checkInEveryMinutes: number | null;
  verifier: 'ceo' | { rosterMemberId: string } | 'none';
  criticality: 'low' | 'normal' | 'high';
  /** Bumped on every change; a reply is matched against the revision it answered. */
  revision: number;
}

/** #304 remainder: one audited contract write. The snapshot is the contract as stored. */
export interface ContractAuditEntry {
  id: number;
  threadId: string;
  chatId: string;
  taskKey: string;
  revision: number;
  previousRevision: number;
  actor: 'capture' | 'panel';
  changedFields: string[];
  contract: DelegationContract;
  createdAt: number;
}

/** #304 remainder: what a panel contract edit did. */
export type ContractEditResult =
  | { kind: 'updated'; thread: CeoFollowUpThread; revision: number; previousRevision: number; changedFields: string[] }
  | { kind: 'conflict'; currentRevision: number }
  | { kind: 'invalid'; error: string }
  | { kind: 'not_found' };

/** #304: what happened to a completion claim the CEO answered. */
export type CompletionSettlement =
  | { kind: 'settled'; thread: CeoFollowUpThread }
  | { kind: 'stale'; thread: CeoFollowUpThread; claimedRevision: number | null; currentRevision: number | null }
  | { kind: 'unmatched' };

/** #260 slice 3: ids of a Team Coordinator task in the main database, set by the owner. */
export interface ExecutiveTeamTaskLink {
  projectId: string;
  objectiveId: string;
  taskId: string;
  linkedAt: number;
}

export interface CeoFollowUpThread {
  id: string;
  chatId: string;
  /** #254: identifies the task currently assigned on this chat; changes when a new task replaces it. */
  taskKey: string;
  employeeName: string | null;
  taskSummary: string;
  ceoChatId: string;
  status: 'active' | 'completed';
  state: FollowUpThreadState;
  etaAt: number | null;
  nudgeCount: number;
  nextNudgeAt: number | null;
  snoozedUntil: number | null;
  blockerReason: string | null;
  waitingOnMemberId: string | null;
  lastEmployeeReplyAt: number | null;
  completionClaimRef?: string | null;
  /** #304: the contract revision the claim answered; null when the task carries no contract. */
  completionClaimRevision?: number | null;
  /** #303: when the private check-in after a missed commitment went out (or was drafted); cleared by any reply. */
  checkInSentAt: number | null;
  /** #303: agreed times that passed on the current task; a reply does not reset it. */
  missedCommitments: number;
  /** Consecutive nudge sends that failed since the last delivered one; never counts toward escalation. */
  deliveryFailureCount: number;
  /** Identifier-shaped summary of the last failed nudge send (no message content). */
  lastDeliveryError: string | null;
  /** #302: when the task was completed; null while it is active or when it was reopened. */
  completedAt: number | null;
  /** #302: when the CEO acknowledged the escalation, so the digest stops asking for a decision. */
  ceoAckAt: number | null;
  /** #304: the delegation contract, when the CEO stated one. Absent means today's free-text behaviour. */
  contract?: DelegationContract | null;
  /** #304 remainder: the contract revision the employee was last briefed on; behind the contract means one update briefing is owed. */
  contractBriefedRevision?: number | null;
  /** #307: the CEO priority this task serves; null when the task is untagged. */
  priorityId?: string | null;
  /** #260 slice 3: the Team Coordinator project task this follow-up serves; null when unlinked. */
  teamTask?: ExecutiveTeamTaskLink | null;
  createdAt: number;
  updatedAt: number;
}

export interface TeamRosterMember {
  id: string;
  name: string;
  role: string;
  phone: string;
  chatId: string;
  aliases: string[];
  workStartHour: number;
  workEndHour: number;
  active: boolean;
  /** Who this person is and what they own, in the owner's words; the assistant reads it when routing work. */
  context: string;
  updatedAt: number;
}

/** Longest roster context kept per member. */
export const MAX_ROSTER_CONTEXT = 2000;

/**
 * One prompt line for a roster member: name, role, phone, aliases and, cut to `maxContext`
 * characters, what the owner wrote about who they are and what they are responsible for.
 */
export function describeRosterMember(member: TeamRosterMember, maxContext = 400): string {
  const aliases = member.aliases.length ? ` [aliases: ${member.aliases.join(', ')}]` : '';
  const context = member.context.replace(/\s+/g, ' ').trim();
  const about = context ? ` — responsible for: ${context.length > maxContext ? `${context.slice(0, maxContext)}…` : context}` : '';
  return `- [id: ${member.id}] ${member.name} (${member.role}): ${member.phone}${aliases}${about}`;
}

/** #295: the colleague an employee waits on: their roster chat, or only the name the employee gave. */
export interface MediationPeer {
  chatId: string | null;
  name: string;
}

export interface MediationDecision {
  id: number;
  threadChatId: string;
  peerChatId: string | null;
  peerName: string;
  sourceMessageId: string;
  originMessageId: string;
  decision: 'intervene_now' | 'wait';
  reason: string;
  waitUntil: number | null;
  conflictId: string | null;
  clockStart: number;
  closedAt: number | null;
  createdAt: number;
}

export interface MediationDecisionRow {
  id: number;
  thread_chat_id: string;
  peer_chat_id: string | null;
  peer_name: string;
  source_message_id: string;
  origin_message_id: string;
  decision: MediationDecision['decision'];
  reason: string;
  wait_until: number | null;
  conflict_id: string | null;
  clock_start: number;
  closed_at: number | null;
  created_at: number;
}

export const mediationPeerKey = (peer: MediationPeer): string => peer.chatId ?? `name:${peer.name.trim().toLowerCase()}`;

export function mapMediationDecision(row: MediationDecisionRow): MediationDecision {
  return {
    id: row.id,
    threadChatId: row.thread_chat_id,
    peerChatId: row.peer_chat_id,
    peerName: row.peer_name,
    sourceMessageId: row.source_message_id,
    originMessageId: row.origin_message_id,
    decision: row.decision,
    reason: row.reason,
    waitUntil: row.wait_until,
    conflictId: row.conflict_id,
    clockStart: row.clock_start,
    closedAt: row.closed_at,
    createdAt: row.created_at,
  };
}

export interface TeamConflict {
  id: string;
  threadChatId: string;
  peerChatId: string | null;
  summary: string;
  status: TeamConflictStatus;
  options: Array<{ key: 'A' | 'B'; label: string }>;
  resolution: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * #304: the contract columns are nullable, and a row written before they existed has none of them.
 * Reading is total: a partial or unreadable contract is treated as absent rather than half-applied.
 */
export function readContract(row: Record<string, unknown>): DelegationContract | null {
  const deliverable = typeof row.contract_deliverable === 'string' ? row.contract_deliverable : '';
  if (!deliverable.trim()) return null;
  let doneWhen: string[] = [];
  if (typeof row.contract_done_when === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.contract_done_when);
      if (Array.isArray(parsed)) doneWhen = parsed.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).slice(0, 3);
    } catch {
      doneWhen = [];
    }
  }
  if (!doneWhen.length) return null;
  let verifier: DelegationContract['verifier'] = 'ceo';
  if (typeof row.contract_verifier === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.contract_verifier);
      if (parsed === 'ceo' || parsed === 'none') verifier = parsed;
      else if (isRecord(parsed) && typeof parsed.rosterMemberId === 'string') verifier = { rosterMemberId: parsed.rosterMemberId };
    } catch {
      verifier = 'ceo';
    }
  }
  const authority = row.contract_authority === 'report_only' || row.contract_authority === 'decide_within_scope'
    ? row.contract_authority
    : 'needs_ceo_approval';
  const criticality = row.contract_criticality === 'low' || row.contract_criticality === 'high' ? row.contract_criticality : 'normal';
  return {
    deliverable,
    doneWhen,
    dueAt: isValidContractDueAt(row.contract_due_at) ? row.contract_due_at : null,
    authority,
    scopeNotes: typeof row.contract_scope_notes === 'string' ? row.contract_scope_notes : null,
    checkInEveryMinutes: typeof row.contract_checkin_minutes === 'number' ? row.contract_checkin_minutes : null,
    verifier,
    criticality,
    revision: typeof row.contract_revision === 'number' ? row.contract_revision : 1,
  };
}

export function isPendingVerifier(value: unknown): value is DelegationContract['verifier'] {
  return value === 'ceo' || value === 'none' ||
    (isRecord(value) && typeof value.rosterMemberId === 'string' &&
      value.rosterMemberId.trim().length > 0 && value.rosterMemberId.length <= 200);
}

/** Non-null unreadable contracts must not start a default follow-up. */
export function readStoredContract(raw: string): DelegationContract | null {
  if (raw.length > MAX_CONTRACT_SNAPSHOT_CHARS) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isRecord(parsed)) return null;
  const { deliverable, doneWhen, dueAt, authority, scopeNotes, checkInEveryMinutes, verifier, criticality, revision } = parsed;
  if (typeof deliverable !== 'string' || !deliverable.trim() || deliverable.length > 300 ||
      !Array.isArray(doneWhen) || doneWhen.length < 1 || doneWhen.length > 3 ||
      !doneWhen.every((entry): entry is string => typeof entry === 'string' && !!entry.trim() && entry.length <= 200)) return null;
  if (authority !== 'report_only' && authority !== 'decide_within_scope' && authority !== 'needs_ceo_approval') return null;
  if (criticality !== 'low' && criticality !== 'normal' && criticality !== 'high') return null;
  if (!isPendingVerifier(verifier) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (dueAt !== null && !isValidContractDueAt(dueAt)) return null;
  if (scopeNotes !== null && (typeof scopeNotes !== 'string' || scopeNotes.length > 2_000)) return null;
  if (checkInEveryMinutes !== null && !validNudgeInterval(checkInEveryMinutes)) return null;
  return { deliverable, doneWhen, dueAt, authority, scopeNotes, checkInEveryMinutes, verifier, criticality, revision };
}

export function hasPersistedContract(row: Record<string, unknown>): boolean {
  return Object.entries(row).some(([key, value]) => key.startsWith('contract_') && value !== null);
}

export function readVerifiedContractRevision(row: Record<string, unknown>): number | null {
  try {
    if (typeof row.contract_done_when !== 'string' || typeof row.contract_verifier !== 'string') return null;
    return readStoredContract(JSON.stringify({
      deliverable: row.contract_deliverable,
      doneWhen: JSON.parse(row.contract_done_when),
      dueAt: row.contract_due_at,
      authority: row.contract_authority,
      scopeNotes: row.contract_scope_notes,
      checkInEveryMinutes: row.contract_checkin_minutes,
      verifier: JSON.parse(row.contract_verifier),
      criticality: row.contract_criticality,
      revision: row.contract_revision,
    }))?.revision ?? null;
  } catch {
    return null;
  }
}

/**
 * #295: a conflict written before the brief column existed has none, and a brief that no longer parses
 * is treated as absent rather than half-applied.
 */
export function readBrief(raw: unknown): MediationBrief | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return parseMediationBrief(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const DEFAULT_NUDGE_INTERVALS = [180, 360, 60];
export const DEFAULT_DIGEST_TIMES = ['10:00', '18:00'];

export function normalizePhoneDigits(input: string | null | undefined): string | null {
  if (!input || typeof input !== 'string') return null;
  const base = input.split('@')[0]?.split(':')[0] ?? '';
  let digits = base.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

export function sanitizeNudgeIntervals(input: unknown): number[] {
  if (!Array.isArray(input)) return [...DEFAULT_NUDGE_INTERVALS];
  const valid = input
    .map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : NaN))
    .filter(validNudgeInterval);
  return valid.length > 0 ? valid.slice(0, 5) : [...DEFAULT_NUDGE_INTERVALS];
}

export function sanitizeDigestTimes(input: unknown): string[] {
  if (!Array.isArray(input)) return [...DEFAULT_DIGEST_TIMES];
  const valid: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const match = item.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!match) continue;
    const rawHh = match[1];
    const rawMm = match[2];
    if (!rawHh || !rawMm) continue;
    const hh = rawHh.padStart(2, '0');
    const mm = rawMm;
    const formatted = `${hh}:${mm}`;
    if (!valid.includes(formatted)) valid.push(formatted);
  }
  return valid.length > 0 ? valid.slice(0, 6) : [...DEFAULT_DIGEST_TIMES];
}

/** Stored overrides are re-validated on read, so a hand-edited row cannot inject bad templates. */
export function parseStoredTemplates(raw: unknown): ExecutiveTemplateOverrides {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const checked = validateTemplateOverrides(JSON.parse(raw));
    return checked.ok ? checked.overrides : {};
  } catch {
    return {};
  }
}

export function parseJsonArrayRaw(raw: unknown): unknown[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseStringArray(raw: unknown, fallback: string[]): string[] {
  const arr = parseJsonArrayRaw(raw);
  if (!arr) return fallback;
  return arr.filter((item): item is string => typeof item === 'string');
}

export function parseDecisionOptions(raw: unknown): Array<{ key: 'A' | 'B'; label: string }> {
  const arr = parseJsonArrayRaw(raw);
  if (!arr) return [];
  const options: Array<{ key: 'A' | 'B'; label: string }> = [];
  for (const item of arr) {
    if (isRecord(item) && (item.key === 'A' || item.key === 'B') && typeof item.label === 'string') {
      options.push({ key: item.key, label: item.label });
    }
  }
  return options;
}

export function clampHour(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return rounded >= 0 && rounded <= 23 ? rounded : fallback;
}

export const REPLY_ROUTINGS: readonly ReplyRouting[] = ['ignore', 'digest', 'notify', 'decide'];
export const REPLY_ROUTING_REASONS: readonly ReplyRoutingReason[] = [
  'acknowledgement', 'completion_claim', 'absence', 'blocker', 'waiting_on_peer', 'new_time', 'progress_update', 'no_task_news', 'deadline_extension', 'asks_ceo', 'unreadable'
];

export function toReplyRoutingRecord(row: unknown): ReplyRoutingRecord | null {
  if (!isRecord(row) || typeof row.chat_id !== 'string' || typeof row.task_key !== 'string' || typeof row.message_id !== 'string') return null;
  const routing = REPLY_ROUTINGS.find((value) => value === row.routing);
  const reason = REPLY_ROUTING_REASONS.find((value) => value === row.reason);
  if (!routing || !reason || typeof row.created_at !== 'number') return null;
  return {
    chatId: row.chat_id,
    taskKey: row.task_key,
    messageId: row.message_id,
    routing,
    reason,
    messagedCeo: row.messaged_ceo === 1,
    summary: typeof row.summary === 'string' ? row.summary : null,
    createdAt: row.created_at,
  };
}
