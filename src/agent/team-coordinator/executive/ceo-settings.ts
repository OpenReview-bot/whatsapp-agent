import type { DraftOutcome } from '../../../domain/send-ledger';
import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, migrateOwnedDatabase } from '../../../persistence/sqlite/migrations';
import { ExecutivePreferenceStore, OWNER_PREFERENCES_SCHEMA } from './owner-preferences';
import { isValidTimeZone } from '../../../domain/zoned-time';
import { CEO_REMINDERS_SCHEMA, CeoReminderStore } from './ceo-reminders';
import { CEO_PRIORITIES_SCHEMA, CeoPriorityStore, type CeoPriority } from './ceo-priorities';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from '../../../domain/sqlite-values';
import { parseMediationBrief, type MediationBrief } from './mediation-brief';
import {
  DEFAULT_EXECUTIVE_LOCALE, EXECUTIVE_LOCALES, isExecutiveLocale, validateTemplateOverrides,
  type ExecutiveLocale, type ExecutiveTemplateOverrides
} from './message-templates';
import {
  DEFAULT_NOTIFY_POLICY, isNotifyPolicy, NOTIFY_POLICIES,
  type NotifyPolicy, type ReplyRouting, type ReplyRoutingReason
} from './reply-triage';
import { openDatabase } from '../../../persistence/sqlite/datastore';
import { dataFilePath } from '../../../persistence/sqlite/data-files';
import {
  applyContractPolicy, changedContractFields, isValidContractDueAt, MAX_CONTRACT_SNAPSHOT_CHARS, validateDelegationContract,
} from './contract-policy';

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
const isClaimAutoAcceptHours = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CLAIM_AUTO_ACCEPT_HOURS;
const isClaimStaleHours = (value: unknown): value is number =>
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
const isMinWait = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_MEDIATION_MIN_WAIT_MINUTES;

/**
 * #295: each "when" decision the mediator takes on a reported wait, and the owner's minimum wait.
 * A decision to step in names the conflict it opened. A wait is closed once the mediator steps in on
 * it or the employee reports anything else, and a colleague off the roster is known by the name given.
 */
const MEDIATION_TIMING_SCHEMA = `
  ALTER TABLE ceo_executive_settings ADD COLUMN mediation_min_wait_minutes INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS team_mediation_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_chat_id TEXT NOT NULL,
    peer_chat_id TEXT,
    peer_name TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    origin_message_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('intervene_now', 'wait')),
    reason TEXT NOT NULL,
    wait_until INTEGER,
    conflict_id TEXT REFERENCES team_conflicts(id),
    clock_start INTEGER NOT NULL,
    closed_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (thread_chat_id, source_message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_team_mediation_decisions_peer ON team_mediation_decisions(thread_chat_id, peer_key, id);
  CREATE INDEX IF NOT EXISTS idx_team_mediation_decisions_due ON team_mediation_decisions(wait_until) WHERE decision = 'wait' AND closed_at IS NULL;
`;

/** #306: the employee-reply routing log and the owner's notify policy. */
const REPLY_ROUTING_SCHEMA = `
  ALTER TABLE ceo_executive_settings ADD COLUMN notify_policy TEXT;
  CREATE TABLE IF NOT EXISTS ceo_reply_routing (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    message_id TEXT NOT NULL,
    routing TEXT NOT NULL CHECK (routing IN ('ignore', 'digest', 'notify', 'decide')),
    reason TEXT NOT NULL,
    messaged_ceo INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (chat_id, message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_ceo_reply_routing_task ON ceo_reply_routing(chat_id, task_key, id);
  CREATE INDEX IF NOT EXISTS idx_ceo_reply_routing_created ON ceo_reply_routing(created_at);
`;

/** Routing records older than this are pruned as new ones arrive, except each task's newest. */
const REPLY_ROUTING_RETENTION_MS = 30 * 24 * 60 * 60_000;

function validNudgeInterval(value: unknown): value is number {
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

interface MediationDecisionRow {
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

const mediationPeerKey = (peer: MediationPeer): string => peer.chatId ?? `name:${peer.name.trim().toLowerCase()}`;

function mapMediationDecision(row: MediationDecisionRow): MediationDecision {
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
function readContract(row: Record<string, unknown>): DelegationContract | null {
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

function isPendingVerifier(value: unknown): value is DelegationContract['verifier'] {
  return value === 'ceo' || value === 'none' ||
    (isRecord(value) && typeof value.rosterMemberId === 'string' &&
      value.rosterMemberId.trim().length > 0 && value.rosterMemberId.length <= 200);
}

/** Non-null unreadable contracts must not start a default follow-up. */
function readStoredContract(raw: string): DelegationContract | null {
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

function hasPersistedContract(row: Record<string, unknown>): boolean {
  return Object.entries(row).some(([key, value]) => key.startsWith('contract_') && value !== null);
}

function readVerifiedContractRevision(row: Record<string, unknown>): number | null {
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
function readBrief(raw: unknown): MediationBrief | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return parseMediationBrief(JSON.parse(raw));
  } catch {
    return null;
  }
}

const DEFAULT_NUDGE_INTERVALS = [180, 360, 60];
const DEFAULT_DIGEST_TIMES = ['10:00', '18:00'];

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
function parseStoredTemplates(raw: unknown): ExecutiveTemplateOverrides {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const checked = validateTemplateOverrides(JSON.parse(raw));
    return checked.ok ? checked.overrides : {};
  } catch {
    return {};
  }
}

function parseJsonArrayRaw(raw: unknown): unknown[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseStringArray(raw: unknown, fallback: string[]): string[] {
  const arr = parseJsonArrayRaw(raw);
  if (!arr) return fallback;
  return arr.filter((item): item is string => typeof item === 'string');
}

function parseDecisionOptions(raw: unknown): Array<{ key: 'A' | 'B'; label: string }> {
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

function clampHour(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return rounded >= 0 && rounded <= 23 ? rounded : fallback;
}

export class CeoExecutiveSettingsStore {
  private readonly db: Database;
  /** #308: the owner's preferences for messages to the team, in the same database. */
  /** Things the CEO asked to come back to; the assistant opens the conversation when they are due. */
  readonly reminders: CeoReminderStore;
  readonly preferences: ExecutivePreferenceStore;
  /** #307: the owner's priorities, which the digest ranks work by. */
  readonly priorities: CeoPriorityStore;

  constructor(dataDir: string) {
    const dbPath = dataFilePath('executive', dataDir);
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'executive', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
      { version: 2, name: 'reply_routing', up: (db) => db.exec(REPLY_ROUTING_SCHEMA) },
      { version: 3, name: 'mediation_timing', up: (db) => db.exec(MEDIATION_TIMING_SCHEMA) },
      { version: 4, name: 'owner_preferences', up: (db) => db.exec(OWNER_PREFERENCES_SCHEMA) },
      { version: 5, name: 'stable_task_identity', up: (db) => this.migrateToStableTaskIdentity(db) },
      { version: 6, name: 'ceo_reminders', up: (db) => db.exec(CEO_REMINDERS_SCHEMA) },
      { version: 7, name: 'roster_context', up: (db) => this.addRosterContext(db) },
      { version: 8, name: 'digest_window', up: (db) => this.addDigestWindowColumns(db) },
      // #289 landed after the digest window, so its table takes the next version rather than
      // reusing 8: an install that already ran 8 must still get this one.
      { version: 9, name: 'followup_dispositions', up: (db) => this.addFollowUpDispositions(db) },
      { version: 10, name: 'completion_claim_reference', up: (db) => {
        addColumnIfMissing(db, 'ceo_followup_threads', 'completion_claim_ref', 'completion_claim_ref TEXT');
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_ceo_completion_claim ON ceo_followup_threads(completion_claim_ref) WHERE completion_claim_ref IS NOT NULL');
      } },
      // #304: a delegated task carries an explicit contract. Every column is nullable, so a thread
      // created before this migration keeps exactly today's behaviour. Numbered above #305's
      // completion_claim_reference (10) because that one is already on main.
      { version: 11, name: 'delegation_contract', up: (db) => this.addDelegationContractColumns(db) },
      // #295: a mediation records the structured brief it reasoned from, so a proposal can be
      // reviewed part by part. Nullable: a conflict opened before this has no brief and reads as before.
      { version: 12, name: 'mediation_brief', up: (db) => this.addMediationBriefColumns(db) },
      // #304: a command waiting for its draft to be approved carries its contract, so a follow-up
      // started later in approval mode keeps what the CEO asked for. Nullable: old rows are unchanged.
      { version: 13, name: 'pending_command_contract', up: (db) => this.addPendingCommandContractColumn(db) },
      // #304: a claim records the contract revision it answered, so an approval cannot settle a
      // claim the CEO has since rewritten. Nullable: a thread without a contract has no revision.
      // Numbered 14 because the pending-command contract took 13 on main.
      { version: 14, name: 'completion_claim_revision', up: (db) => this.addCompletionClaimRevisionColumn(db) },
      // #307: the CEO's short priorities list, and the one priority a task can serve. Nullable: a
      // task created before this is untagged and ranks exactly as it does today.
      { version: 15, name: 'ceo_priorities', up: (db) => this.addCeoPriorities(db) },
      // #295: the mediator asks the colleague before escalating. On for existing installs, because
      // that is the behaviour the issue asks for; the column exists so the owner can turn it off.
      { version: 16, name: 'mediation_ask_peer', up: (db) => {
        addColumnIfMissing(db, 'ceo_executive_settings', 'mediation_ask_peer', 'mediation_ask_peer INTEGER NOT NULL DEFAULT 1');
      } },
      // #305 remainder: the completion_claims audit table and the owner's auto-accept / stale-claim
      // settings. Auto-accept stays off (NULL) until the owner sets it; a claim already waiting
      // when this lands gets its audit row from the thread's live reference.
      { version: 17, name: 'completion_claims_audit', up: (db) => this.addCompletionClaimsAudit(db) },
      // #304 remainder: contract edits are audited, and the thread records which revision the
      // employee was last briefed on so an edit owes exactly one update briefing (AC4).
      // Numbered 18 because #305's completion_claims audit took 17 on main.
      { version: 18, name: 'contract_audit_and_briefing', up: (db) => this.addContractAuditAndBriefing(db) },
      // #260 slice 3: a follow-up task can point at the Team Coordinator project task it serves.
      // The ids reference the main database's tc_* rows; nothing is copied between stores.
      { version: 19, name: 'team_task_link', up: (db) => {
        addColumnIfMissing(db, 'ceo_followup_threads', 'tc_project_id', 'tc_project_id TEXT');
        addColumnIfMissing(db, 'ceo_followup_threads', 'tc_objective_id', 'tc_objective_id TEXT');
        addColumnIfMissing(db, 'ceo_followup_threads', 'tc_task_id', 'tc_task_id TEXT');
        addColumnIfMissing(db, 'ceo_followup_threads', 'tc_linked_at', 'tc_linked_at INTEGER');
      } },
    ]);
    this.preferences = new ExecutivePreferenceStore(this.db);
    this.reminders = new CeoReminderStore(this.db);
    this.priorities = new CeoPriorityStore(this.db);
  }

  /** A database that never held a roster gets the table here, with the column already in it. */
  private addRosterContext(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_roster (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        phone TEXT NOT NULL,
        chat_id TEXT NOT NULL UNIQUE,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        work_start_hour INTEGER NOT NULL DEFAULT 9,
        work_end_hour INTEGER NOT NULL DEFAULT 21,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    addColumnIfMissing(db, 'team_roster', 'context', "context TEXT NOT NULL DEFAULT ''");
  }

  /** #302: a digest needs a window to report against, and an escalation needs a way to leave the list. */
  private addDigestWindowColumns(db: Database): void {
    addColumnIfMissing(db, 'ceo_executive_settings', 'last_digest_at', 'last_digest_at INTEGER');
    addColumnIfMissing(db, 'ceo_followup_threads', 'completed_at', 'completed_at INTEGER');
    addColumnIfMissing(db, 'ceo_followup_threads', 'ceo_ack_at', 'ceo_ack_at INTEGER');
  }

  /** #307: the owner's priorities, and the link from a task to the one it serves. */
  private addCeoPriorities(db: Database): void {
    db.exec(CEO_PRIORITIES_SCHEMA);
    addColumnIfMissing(db, 'ceo_followup_threads', 'priority_id', 'priority_id TEXT');
  }

  /** #304: the contract a delegated task carries, as nullable columns so old rows are unchanged. */
  private addDelegationContractColumns(db: Database): void {
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_deliverable', 'contract_deliverable TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_done_when', 'contract_done_when TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_due_at', 'contract_due_at INTEGER');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_authority', 'contract_authority TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_scope_notes', 'contract_scope_notes TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_checkin_minutes', 'contract_checkin_minutes INTEGER');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_verifier', 'contract_verifier TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_criticality', 'contract_criticality TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_revision', 'contract_revision INTEGER');
  }

  /** #304: the contract travels with a command that waits for approval. */
  private addPendingCommandContractColumn(db: Database): void {
    const table = db.query<{ name: string }, []>('PRAGMA table_info(ceo_pending_commands)').all();
    if (table.length === 0) return;
    addColumnIfMissing(db, 'ceo_pending_commands', 'contract_json', 'contract_json TEXT');
  }

  /** #304: the contract revision a completion claim answered. */
  private addCompletionClaimRevisionColumn(db: Database): void {
    addColumnIfMissing(db, 'ceo_followup_threads', 'completion_claim_revision', 'completion_claim_revision INTEGER');
  }

  /** #304 remainder: the contract audit trail, and the last revision the employee was briefed on. */
  private addContractAuditAndBriefing(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ceo_contract_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        previous_revision INTEGER NOT NULL,
        actor TEXT NOT NULL CHECK (actor IN ('capture', 'panel')),
        changed_fields TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_ceo_contract_audit_thread ON ceo_contract_audit(thread_id, id DESC);
    `);
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefed_revision', 'contract_briefed_revision INTEGER');
    // Approval mode: the briefing draft raised for a revision. The revision counts as briefed only
    // once that draft is actually sent; a rejected draft leaves it unbriefed and is not re-raised.
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefing_draft_id', 'contract_briefing_draft_id TEXT');
    addColumnIfMissing(db, 'ceo_followup_threads', 'contract_briefing_draft_revision', 'contract_briefing_draft_revision INTEGER');
  }

  /** #295: the structured brief behind a mediation, as nullable columns so old rows are unchanged. */
  private addMediationBriefColumns(db: Database): void {
    // A database that never held a conflict gets the table from the baseline; only add the columns
    // when the table is there, so a legacy schema from before conflicts existed still upgrades.
    const table = db.query<{ name: string }, []>('PRAGMA table_info(team_conflicts)').all();
    if (table.length === 0) return;
    addColumnIfMissing(db, 'team_conflicts', 'brief_json', 'brief_json TEXT');
    addColumnIfMissing(db, 'team_conflicts', 'brief_stage', 'brief_stage TEXT');
  }

  /** #305 remainder: the claim audit table, its settings, and a backfill for claims already waiting. */
  private addCompletionClaimsAudit(db: Database): void {
    addColumnIfMissing(db, 'ceo_executive_settings', 'claim_auto_accept_hours', 'claim_auto_accept_hours INTEGER');
    addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_remind_hours', 'claim_stale_remind_hours INTEGER NOT NULL DEFAULT 24');
    addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_escalate_hours', 'claim_stale_escalate_hours INTEGER NOT NULL DEFAULT 72');
    addColumnIfMissing(db, 'ceo_executive_settings', 'claim_stale_park_hours', 'claim_stale_park_hours INTEGER NOT NULL DEFAULT 168');
    db.exec(`
      CREATE TABLE IF NOT EXISTS ceo_completion_claims (
        ref TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '{"files":[],"links":[],"messagesSinceStart":0}',
        contract_revision INTEGER,
        criticality TEXT NOT NULL DEFAULT 'normal' CHECK (criticality IN ('low', 'normal', 'high')),
        claimed_at INTEGER NOT NULL,
        decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'rejected', 'auto_accepted', 'superseded', 'expired_parked')),
        verified_by TEXT,
        verified_at INTEGER,
        reason TEXT,
        stale_stage TEXT NOT NULL DEFAULT 'none' CHECK (stale_stage IN ('none', 'reminded', 'escalated', 'parked')),
        stale_stage_at INTEGER,
        remainder_of_ref TEXT,
        superseded_by_progress INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_ceo_completion_claims_thread ON ceo_completion_claims(thread_id, claimed_at);
      CREATE INDEX IF NOT EXISTS idx_ceo_completion_claims_open ON ceo_completion_claims(decision, claimed_at) WHERE decision = 'pending';
    `);
    const threadsTable = db.query<{ name: string }, []>('PRAGMA table_info(ceo_followup_threads)').all();
    if (threadsTable.length === 0) return;
    db.exec(`
      INSERT OR IGNORE INTO ceo_completion_claims (ref, thread_id, chat_id, task_key, message_id, contract_revision, criticality, claimed_at)
      SELECT completion_claim_ref, id, chat_id, task_key, 'legacy', completion_claim_revision,
             CASE WHEN contract_criticality IN ('low', 'high') THEN contract_criticality ELSE 'normal' END,
             updated_at
      FROM ceo_followup_threads
      WHERE completion_claim_ref IS NOT NULL AND state = 'awaiting_verification' AND status = 'active';
    `);
  }

  /** #289: every due nudge records the one decision taken, so the CEO can see why one never arrived. */
  private addFollowUpDispositions(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS followup_dispositions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('send', 'wait', 'revise', 'withdraw')),
        reason TEXT NOT NULL,
        until_at INTEGER,
        decided_at INTEGER NOT NULL,
        UNIQUE(thread_id, due_at)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_followup_dispositions_thread_due ON followup_dispositions(thread_id, due_at);
      CREATE INDEX IF NOT EXISTS idx_followup_dispositions_thread ON followup_dispositions(thread_id, decided_at DESC);
    `);
  }

  /** #289: one row per due event; the same due time is decided once, however often the tick runs. */
  recordFollowUpDisposition(input: {
    threadId: string; dueAt: number; kind: 'send' | 'wait' | 'revise' | 'withdraw';
    reason: string; untilAt?: number | null;
  }, now = Date.now()): void {
    this.db.prepare(`INSERT OR IGNORE INTO followup_dispositions (thread_id, due_at, kind, reason, until_at, decided_at)
                     VALUES (?, ?, ?, ?, ?, ?)`)
      .run(input.threadId, input.dueAt, input.kind, input.reason, input.untilAt ?? null, now);
  }

  listFollowUpDispositions(threadId: string, limit = 5): Array<{
    threadId: string; dueAt: number; kind: 'send' | 'wait' | 'revise' | 'withdraw'; reason: string; untilAt: number | null; decidedAt: number;
  }> {
    return this.db.query(`SELECT * FROM followup_dispositions WHERE thread_id = ? ORDER BY decided_at DESC, id DESC LIMIT ?`)
      .all(threadId, limit)
      .flatMap((row) => {
        if (!isRecord(row) || typeof row.thread_id !== 'string') return [];
        const kind: 'send' | 'wait' | 'revise' | 'withdraw' = row.kind === 'wait' || row.kind === 'revise' || row.kind === 'withdraw' ? row.kind : 'send';
        return [{
          threadId: row.thread_id,
          dueAt: typeof row.due_at === 'number' ? row.due_at : 0,
          kind,
          reason: typeof row.reason === 'string' ? row.reason : '',
          untilAt: typeof row.until_at === 'number' ? row.until_at : null,
          decidedAt: typeof row.decided_at === 'number' ? row.decided_at : 0,
        }];
      });
  }

  private migrateToStableTaskIdentity(db: Database): void {
    addColumnIfMissing(db, 'ceo_executive_settings', 'time_zone', 'time_zone TEXT');
    addColumnIfMissing(db, 'ceo_executive_settings', 'message_locale', 'message_locale TEXT');
    addColumnIfMissing(db, 'ceo_executive_settings', 'message_templates_json', 'message_templates_json TEXT');
    addColumnIfMissing(db, 'ceo_executive_settings', 'notify_policy', 'notify_policy TEXT');
    addColumnIfMissing(db, 'ceo_executive_settings', 'mediation_min_wait_minutes', 'mediation_min_wait_minutes INTEGER');

    const tableInfo = db.query<{ name: string; pk: number }, []>('PRAGMA table_info(ceo_followup_threads)').all();
    const idCol = tableInfo.find((c) => c.name === 'id');
    if (idCol && idCol.pk === 1) {
      return;
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS ceo_followup_threads_v5 (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        task_key TEXT NOT NULL UNIQUE,
        employee_name TEXT,
        task_summary TEXT NOT NULL,
        ceo_chat_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
        state TEXT NOT NULL DEFAULT 'pending',
        eta_at INTEGER,
        nudge_count INTEGER NOT NULL DEFAULT 0,
        next_nudge_at INTEGER,
        snoozed_until INTEGER,
        blocker_reason TEXT,
        waiting_on_member_id TEXT,
        last_employee_reply_at INTEGER,
        check_in_sent_at INTEGER,
        missed_commitments INTEGER NOT NULL DEFAULT 0,
        delivery_failure_count INTEGER NOT NULL DEFAULT 0,
        last_delivery_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);

    const oldRows = db.query<Record<string, unknown>, []>('SELECT * FROM ceo_followup_threads').all();
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO ceo_followup_threads_v5 (
        id, chat_id, task_key, employee_name, task_summary, ceo_chat_id, status, state,
        eta_at, nudge_count, next_nudge_at, snoozed_until, blocker_reason, waiting_on_member_id,
        last_employee_reply_at, check_in_sent_at, missed_commitments, delivery_failure_count,
        last_delivery_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const row of oldRows) {
      const chatId = typeof row.chat_id === 'string' ? row.chat_id : '';
      const createdAt = typeof row.created_at === 'number' ? row.created_at : Date.now();
      const rawTaskKey = typeof row.task_key === 'string' && row.task_key ? row.task_key : `legacy-${chatId}-${createdAt}`;
      const rawId = typeof row.id === 'string' && row.id ? row.id : rawTaskKey;
      insertStmt.run(
        rawId,
        chatId,
        rawTaskKey,
        typeof row.employee_name === 'string' ? row.employee_name : null,
        typeof row.task_summary === 'string' ? row.task_summary : '',
        typeof row.ceo_chat_id === 'string' ? row.ceo_chat_id : '',
        row.status === 'completed' ? 'completed' : 'active',
        typeof row.state === 'string' ? row.state : 'pending',
        typeof row.eta_at === 'number' ? row.eta_at : null,
        typeof row.nudge_count === 'number' ? row.nudge_count : 0,
        typeof row.next_nudge_at === 'number' ? row.next_nudge_at : null,
        typeof row.snoozed_until === 'number' ? row.snoozed_until : null,
        typeof row.blocker_reason === 'string' ? row.blocker_reason : null,
        typeof row.waiting_on_member_id === 'string' ? row.waiting_on_member_id : null,
        typeof row.last_employee_reply_at === 'number' ? row.last_employee_reply_at : null,
        typeof row.check_in_sent_at === 'number' ? row.check_in_sent_at : null,
        typeof row.missed_commitments === 'number' ? row.missed_commitments : 0,
        typeof row.delivery_failure_count === 'number' ? row.delivery_failure_count : 0,
        typeof row.last_delivery_error === 'string' ? row.last_delivery_error : null,
        createdAt,
        typeof row.updated_at === 'number' ? row.updated_at : createdAt
      );
    }

    db.exec(`
      DROP TABLE ceo_followup_threads;
      ALTER TABLE ceo_followup_threads_v5 RENAME TO ceo_followup_threads;
      CREATE INDEX IF NOT EXISTS idx_ceo_followup_threads_chat ON ceo_followup_threads(chat_id, status);
      CREATE INDEX IF NOT EXISTS idx_ceo_followup_threads_updated ON ceo_followup_threads(updated_at DESC);
    `);
  }

  /** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
  private createBaselineSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ceo_executive_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        ceo_phone TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'approval' CHECK (execution_mode IN ('approval', 'direct')),
        auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_start_hour INTEGER NOT NULL DEFAULT 21,
        quiet_end_hour INTEGER NOT NULL DEFAULT 9,
        nudge_intervals_json TEXT NOT NULL DEFAULT '[180,360,60]',
        digest_times_json TEXT NOT NULL DEFAULT '["10:00","18:00"]',
        last_digest_slot TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ceo_pending_commands (
        draft_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        employee_name TEXT,
        task_summary TEXT NOT NULL,
        ceo_chat_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_ceo_pending_commands_chat ON ceo_pending_commands(chat_id);
      CREATE TABLE IF NOT EXISTS ceo_followup_threads (
        chat_id TEXT PRIMARY KEY,
        employee_name TEXT,
        task_summary TEXT NOT NULL,
        ceo_chat_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
        state TEXT NOT NULL DEFAULT 'pending',
        eta_at INTEGER,
        nudge_count INTEGER NOT NULL DEFAULT 0,
        next_nudge_at INTEGER,
        snoozed_until INTEGER,
        blocker_reason TEXT,
        waiting_on_member_id TEXT,
        last_employee_reply_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_roster (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        phone TEXT NOT NULL,
        chat_id TEXT NOT NULL UNIQUE,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        work_start_hour INTEGER NOT NULL DEFAULT 9,
        work_end_hour INTEGER NOT NULL DEFAULT 21,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_conflicts (
        id TEXT PRIMARY KEY,
        thread_chat_id TEXT NOT NULL,
        peer_chat_id TEXT,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'auto_resolved', 'escalated_to_ceo', 'resolved')),
        options_json TEXT NOT NULL DEFAULT '[]',
        resolution TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    const addIfMissing = (table: string, column: string, ddl: string) => addColumnIfMissing(this.db, table, column, ddl);
    addIfMissing('ceo_executive_settings', 'auto_follow_up_enabled', 'auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0');
    addIfMissing('ceo_executive_settings', 'quiet_start_hour', 'quiet_start_hour INTEGER NOT NULL DEFAULT 21');
    addIfMissing('ceo_executive_settings', 'quiet_end_hour', 'quiet_end_hour INTEGER NOT NULL DEFAULT 9');
    addIfMissing('ceo_executive_settings', 'nudge_intervals_json', `nudge_intervals_json TEXT NOT NULL DEFAULT '[180,360,60]'`);
    addIfMissing('ceo_executive_settings', 'digest_times_json', `digest_times_json TEXT NOT NULL DEFAULT '["10:00","18:00"]'`);
    addIfMissing('ceo_executive_settings', 'last_digest_slot', 'last_digest_slot TEXT');
    addIfMissing('ceo_executive_settings', 'time_zone', 'time_zone TEXT');
    addIfMissing('ceo_executive_settings', 'message_locale', 'message_locale TEXT');
    addIfMissing('ceo_executive_settings', 'message_templates_json', 'message_templates_json TEXT');

    addIfMissing('ceo_followup_threads', 'state', `state TEXT NOT NULL DEFAULT 'pending'`);
    addIfMissing('ceo_followup_threads', 'eta_at', 'eta_at INTEGER');
    addIfMissing('ceo_followup_threads', 'nudge_count', 'nudge_count INTEGER NOT NULL DEFAULT 0');
    addIfMissing('ceo_followup_threads', 'next_nudge_at', 'next_nudge_at INTEGER');
    addIfMissing('ceo_followup_threads', 'snoozed_until', 'snoozed_until INTEGER');
    addIfMissing('ceo_followup_threads', 'blocker_reason', 'blocker_reason TEXT');
    addIfMissing('ceo_followup_threads', 'check_in_sent_at', 'check_in_sent_at INTEGER');
    addIfMissing('ceo_followup_threads', 'missed_commitments', 'missed_commitments INTEGER NOT NULL DEFAULT 0');
    addIfMissing('ceo_followup_threads', 'waiting_on_member_id', 'waiting_on_member_id TEXT');
    addIfMissing('ceo_followup_threads', 'last_employee_reply_at', 'last_employee_reply_at INTEGER');
    addIfMissing('ceo_followup_threads', 'delivery_failure_count', 'delivery_failure_count INTEGER NOT NULL DEFAULT 0');
    addIfMissing('ceo_followup_threads', 'last_delivery_error', 'last_delivery_error TEXT');
    addIfMissing('ceo_followup_threads', 'task_key', 'task_key TEXT');
  }

  getSettings(): CeoExecutiveSettings {
    const row = this.db
      .query(
        `SELECT ceo_phone, execution_mode, auto_follow_up_enabled, quiet_start_hour, quiet_end_hour,
                nudge_intervals_json, digest_times_json, last_digest_slot, last_digest_at, time_zone,
                message_locale, message_templates_json, notify_policy, mediation_min_wait_minutes,
                mediation_ask_peer, claim_auto_accept_hours, claim_stale_remind_hours,
                claim_stale_escalate_hours, claim_stale_park_hours, updated_at
         FROM ceo_executive_settings WHERE id = 1`
      )
      .get();
    if (!isRecord(row)) {
      return {
        ceoPhone: null,
        executionMode: 'approval',
        autoFollowUpEnabled: false,
        quietStartHour: 21,
        quietEndHour: 9,
        nudgeIntervalsMinutes: [...DEFAULT_NUDGE_INTERVALS],
        digestTimes: [...DEFAULT_DIGEST_TIMES],
        lastDigestSlot: null,
        lastDigestAt: null,
        timeZone: null,
        messageLocale: DEFAULT_EXECUTIVE_LOCALE,
        messageTemplates: {},
        notifyPolicy: DEFAULT_NOTIFY_POLICY,
        mediationMinWaitMinutes: 0,
        mediationAskPeer: true,
        claimAutoAcceptHours: null,
        claimStaleRemindHours: 24,
        claimStaleEscalateHours: 72,
        claimStaleParkHours: 168,
        updatedAt: 0,
      };
    }
    return {
      ceoPhone: typeof row.ceo_phone === 'string' ? row.ceo_phone : null,
      executionMode: row.execution_mode === 'direct' ? 'direct' : 'approval',
      autoFollowUpEnabled: row.auto_follow_up_enabled === 1,
      quietStartHour: clampHour(row.quiet_start_hour, 21),
      quietEndHour: clampHour(row.quiet_end_hour, 9),
      nudgeIntervalsMinutes: sanitizeNudgeIntervals(parseJsonArrayRaw(row.nudge_intervals_json) ?? DEFAULT_NUDGE_INTERVALS),
      digestTimes: sanitizeDigestTimes(parseJsonArrayRaw(row.digest_times_json) ?? DEFAULT_DIGEST_TIMES),
      lastDigestSlot: typeof row.last_digest_slot === 'string' ? row.last_digest_slot : null,
      lastDigestAt: typeof row.last_digest_at === 'number' ? row.last_digest_at : null,
      timeZone: typeof row.time_zone === 'string' && isValidTimeZone(row.time_zone) ? row.time_zone : null,
      messageLocale: isExecutiveLocale(row.message_locale) ? row.message_locale : DEFAULT_EXECUTIVE_LOCALE,
      messageTemplates: parseStoredTemplates(row.message_templates_json),
      notifyPolicy: isNotifyPolicy(row.notify_policy) ? row.notify_policy : DEFAULT_NOTIFY_POLICY,
      mediationMinWaitMinutes: isMinWait(row.mediation_min_wait_minutes) ? row.mediation_min_wait_minutes : 0,
      mediationAskPeer: row.mediation_ask_peer !== 0,
      // #305: an unreadable stored auto-accept value fails closed to off, never to a guess.
      claimAutoAcceptHours: isClaimAutoAcceptHours(row.claim_auto_accept_hours) ? row.claim_auto_accept_hours : null,
      claimStaleRemindHours: isClaimStaleHours(row.claim_stale_remind_hours) ? row.claim_stale_remind_hours : 24,
      claimStaleEscalateHours: isClaimStaleHours(row.claim_stale_escalate_hours) ? row.claim_stale_escalate_hours : 72,
      claimStaleParkHours: isClaimStaleHours(row.claim_stale_park_hours) ? row.claim_stale_park_hours : 168,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  updateSettings(input: {
    ceoPhone?: string | null;
    executionMode?: ExecutiveExecutionMode;
    autoFollowUpEnabled?: boolean;
    quietStartHour?: number;
    quietEndHour?: number;
    nudgeIntervalsMinutes?: number[];
    digestTimes?: string[];
    lastDigestSlot?: string | null;
    lastDigestAt?: number | null;
    timeZone?: string | null;
    messageLocale?: string;
    messageTemplates?: unknown;
    notifyPolicy?: string;
    mediationMinWaitMinutes?: number;
    mediationAskPeer?: boolean;
    claimAutoAcceptHours?: number | null;
    claimStaleRemindHours?: number;
    claimStaleEscalateHours?: number;
    claimStaleParkHours?: number;
  }, now = Date.now()): CeoExecutiveSettings {
    const current = this.getSettings();
    let nextPhone = current.ceoPhone;
    if (input.ceoPhone !== undefined) {
      if (input.ceoPhone === null || input.ceoPhone.trim() === '') {
        nextPhone = null;
      } else {
        const normalized = normalizePhoneDigits(input.ceoPhone);
        if (!normalized) {
          throw new Error('Invalid CEO phone number (expected 8-15 digits)');
        }
        // A local trunk prefix (01xxxxxxxxx) can never equal a WhatsApp ID, so the CEO would never
        // be recognized; the number must carry its country code (+201xxxxxxxxx).
        if (normalized.startsWith('0')) {
          throw new Error('CEO phone number needs its country code, for example +201xxxxxxxxx');
        }
        nextPhone = normalized;
      }
    }
    const nextMode: ExecutiveExecutionMode = input.executionMode ?? current.executionMode;
    const nextAuto = input.autoFollowUpEnabled ?? current.autoFollowUpEnabled;
    const nextQuietStart = input.quietStartHour !== undefined ? clampHour(input.quietStartHour, current.quietStartHour) : current.quietStartHour;
    const nextQuietEnd = input.quietEndHour !== undefined ? clampHour(input.quietEndHour, current.quietEndHour) : current.quietEndHour;
    const nextIntervals = input.nudgeIntervalsMinutes !== undefined
      ? sanitizeNudgeIntervals(input.nudgeIntervalsMinutes)
      : current.nudgeIntervalsMinutes;
    const nextDigestTimes = input.digestTimes !== undefined
      ? sanitizeDigestTimes(input.digestTimes)
      : current.digestTimes;
    const nextDigestSlot = input.lastDigestSlot !== undefined ? input.lastDigestSlot : current.lastDigestSlot;
    const nextDigestAt = input.lastDigestAt !== undefined ? input.lastDigestAt : current.lastDigestAt;
    let nextTimeZone = current.timeZone;
    if (input.timeZone !== undefined) {
      const zone = input.timeZone?.trim() ?? '';
      if (zone && !isValidTimeZone(zone)) throw new Error('Invalid time zone (expected an IANA zone such as Africa/Cairo)');
      nextTimeZone = zone || null;
    }
    let nextLocale = current.messageLocale;
    if (input.messageLocale !== undefined) {
      if (!isExecutiveLocale(input.messageLocale)) {
        throw new Error(`Invalid message locale (expected one of ${EXECUTIVE_LOCALES.join(', ')})`);
      }
      nextLocale = input.messageLocale;
    }
    let nextNotifyPolicy = current.notifyPolicy;
    if (input.notifyPolicy !== undefined) {
      if (!isNotifyPolicy(input.notifyPolicy)) {
        throw new Error(`Invalid notify policy (expected one of ${NOTIFY_POLICIES.join(', ')})`);
      }
      nextNotifyPolicy = input.notifyPolicy;
    }
    let nextMinWait = current.mediationMinWaitMinutes;
    if (input.mediationMinWaitMinutes !== undefined) {
      if (!isMinWait(input.mediationMinWaitMinutes)) {
        throw new Error(`Invalid mediation minimum wait (expected whole minutes from 0 to ${MAX_MEDIATION_MIN_WAIT_MINUTES})`);
      }
      nextMinWait = input.mediationMinWaitMinutes;
    }
    let nextTemplates = current.messageTemplates;
    const nextAskPeer = input.mediationAskPeer ?? current.mediationAskPeer;
    // #305: auto-accept is opt-in hours or off; the stale ladder must ascend or a rung is unreachable.
    let nextAutoAcceptHours = current.claimAutoAcceptHours;
    if (input.claimAutoAcceptHours !== undefined) {
      if (input.claimAutoAcceptHours !== null && !isClaimAutoAcceptHours(input.claimAutoAcceptHours)) {
        throw new Error(`Invalid claim auto-accept hours (expected whole hours from 1 to ${MAX_CLAIM_AUTO_ACCEPT_HOURS}, or null for off)`);
      }
      nextAutoAcceptHours = input.claimAutoAcceptHours;
    }
    const nextStaleRemind = input.claimStaleRemindHours ?? current.claimStaleRemindHours;
    const nextStaleEscalate = input.claimStaleEscalateHours ?? current.claimStaleEscalateHours;
    const nextStalePark = input.claimStaleParkHours ?? current.claimStaleParkHours;
    if (!isClaimStaleHours(nextStaleRemind) || !isClaimStaleHours(nextStaleEscalate) || !isClaimStaleHours(nextStalePark) ||
        !(nextStaleRemind < nextStaleEscalate && nextStaleEscalate < nextStalePark)) {
      throw new Error(`Invalid claim stale thresholds (expected ascending whole hours from 1 to ${MAX_CLAIM_STALE_HOURS}: remind < escalate < park)`);
    }
    if (input.messageTemplates !== undefined) {
      const checked = validateTemplateOverrides(input.messageTemplates);
      if (!checked.ok) throw new Error(checked.error);
      nextTemplates = checked.overrides;
    }

    this.db
      .prepare(`
        INSERT INTO ceo_executive_settings (
          id, ceo_phone, execution_mode, auto_follow_up_enabled, quiet_start_hour, quiet_end_hour,
          nudge_intervals_json, digest_times_json, last_digest_slot, last_digest_at, time_zone,
          message_locale, message_templates_json, notify_policy, mediation_min_wait_minutes,
          mediation_ask_peer, claim_auto_accept_hours, claim_stale_remind_hours,
          claim_stale_escalate_hours, claim_stale_park_hours, updated_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          ceo_phone = excluded.ceo_phone,
          execution_mode = excluded.execution_mode,
          auto_follow_up_enabled = excluded.auto_follow_up_enabled,
          quiet_start_hour = excluded.quiet_start_hour,
          quiet_end_hour = excluded.quiet_end_hour,
          nudge_intervals_json = excluded.nudge_intervals_json,
          digest_times_json = excluded.digest_times_json,
          last_digest_slot = excluded.last_digest_slot,
          last_digest_at = excluded.last_digest_at,
          time_zone = excluded.time_zone,
          message_locale = excluded.message_locale,
          message_templates_json = excluded.message_templates_json,
          notify_policy = excluded.notify_policy,
          mediation_min_wait_minutes = excluded.mediation_min_wait_minutes,
          mediation_ask_peer = excluded.mediation_ask_peer,
          claim_auto_accept_hours = excluded.claim_auto_accept_hours,
          claim_stale_remind_hours = excluded.claim_stale_remind_hours,
          claim_stale_escalate_hours = excluded.claim_stale_escalate_hours,
          claim_stale_park_hours = excluded.claim_stale_park_hours,
          updated_at = excluded.updated_at
      `)
      .run(
        nextPhone,
        nextMode,
        nextAuto ? 1 : 0,
        nextQuietStart,
        nextQuietEnd,
        JSON.stringify(nextIntervals),
        JSON.stringify(nextDigestTimes),
        nextDigestSlot,
        nextDigestAt,
        nextTimeZone,
        nextLocale,
        JSON.stringify(nextTemplates),
        nextNotifyPolicy,
        nextMinWait,
        nextAskPeer ? 1 : 0,
        nextAutoAcceptHours,
        nextStaleRemind,
        nextStaleEscalate,
        nextStalePark,
        now
      );
    return this.getSettings();
  }

  /**
   * #306: keeps the outcome of an employee reply, without its text, for the task log.
   * The first record for a message stands; records older than 30 days are pruned.
   */
  recordReplyRouting(record: Omit<ReplyRoutingRecord, 'createdAt'>, now = Date.now()): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO ceo_reply_routing (chat_id, task_key, message_id, routing, reason, messaged_ceo, summary, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.chatId, record.taskKey, record.messageId, record.routing, record.reason, record.messagedCeo ? 1 : 0, record.summary, now);
    // The newest reply that says something about a task stays, however old, so the digest keeps its context.
    this.db.prepare(`DELETE FROM ceo_reply_routing WHERE created_at < ? AND id NOT IN (
      SELECT MAX(id) FROM ceo_reply_routing WHERE routing != 'ignore' GROUP BY chat_id, task_key
    )`).run(now - REPLY_ROUTING_RETENTION_MS);
  }

  markReplyRoutingNotified(chatId: string, messageId: string): void {
    this.db.prepare('UPDATE ceo_reply_routing SET messaged_ceo = 1 WHERE chat_id = ? AND message_id = ?').run(chatId, messageId);
  }

  /**
   * #306: the summary of the newest reply on each chat's current task, for the digest. An acknowledgement
   * does not replace it; a newer reply without a summary (an absence, an unreadable reply) clears it.
   */
  latestReplySummaries(): Map<string, string> {
    const rows = this.db
      .query(`SELECT r.chat_id AS chat_id, r.task_key AS task_key, r.summary AS summary
              FROM ceo_reply_routing r
              JOIN ceo_followup_threads t ON t.chat_id = r.chat_id
                AND (t.task_key = r.task_key OR t.id = r.task_key)
              WHERE r.summary IS NOT NULL
                AND r.id = (SELECT MAX(id) FROM ceo_reply_routing n
                            WHERE n.chat_id = r.chat_id AND n.task_key = r.task_key AND n.routing != 'ignore')`)
      .all();
    const summaries = new Map<string, string>();
    for (const row of rows) {
      if (isRecord(row) && typeof row.summary === 'string') {
        if (typeof row.task_key === 'string') summaries.set(row.task_key, row.summary);
        if (typeof row.chat_id === 'string') summaries.set(row.chat_id, row.summary);
      }
    }
    return summaries;
  }

  /** Oldest first. */
  listReplyRoutings(chatId: string, limit = 200): ReplyRoutingRecord[] {
    const rows = this.db
      .query(`SELECT chat_id, task_key, message_id, routing, reason, messaged_ceo, summary, created_at
              FROM ceo_reply_routing WHERE chat_id = ? ORDER BY id DESC LIMIT ?`)
      .all(chatId, limit);
    return rows.flatMap((row) => {
      const record = toReplyRoutingRecord(row);
      return record ? [record] : [];
    }).toReversed();
  }

  isVerifiedCeoSender(senderJid: string): boolean {
    const { ceoPhone } = this.getSettings();
    if (!ceoPhone) return false;
    const senderDigits = normalizePhoneDigits(senderJid);
    return senderDigits !== null && senderDigits === ceoPhone;
  }

  upsertRosterMember(input: {
    id?: string;
    name: string;
    role: string;
    phone: string;
    aliases?: string[];
    workStartHour?: number;
    workEndHour?: number;
    active?: boolean;
    /** Omitted keeps the saved context; an empty string clears it. */
    context?: string;
  }, now = Date.now()): TeamRosterMember {
    const digits = normalizePhoneDigits(input.phone);
    if (!digits) throw new Error('Invalid team member phone number');
    if (digits.startsWith('0')) throw new Error('Team member phone number needs its country code, for example +201xxxxxxxxx');
    const name = input.name.trim();
    const role = input.role.trim() || 'team';
    if (!name) throw new Error('Team member name is required');
    const chatId = `${digits}@s.whatsapp.net`;
    const id = input.id?.trim() || `member_${digits}`;
    const aliases = (input.aliases ?? []).map((a) => a.trim()).filter(Boolean);
    const workStart = clampHour(input.workStartHour, 9);
    const workEnd = clampHour(input.workEndHour, 21);
    const active = input.active ?? true;
    const context = input.context?.trim().slice(0, MAX_ROSTER_CONTEXT);

    // Editing a member by id may change their number: update that row in place, unless the
    // new number already belongs to someone else on the roster.
    const editing = input.id?.trim() ? this.getRosterMemberById(input.id.trim()) : undefined;
    if (editing) {
      const holder = this.getRosterMemberByChatId(chatId);
      if (holder && holder.id !== editing.id) throw new Error(`This number already belongs to ${holder.name} on the roster`);
      this.db.prepare(`
        UPDATE team_roster SET name = ?, role = ?, phone = ?, chat_id = ?, aliases_json = ?, work_start_hour = ?,
          work_end_hour = ?, active = ?, context = ?, updated_at = ?
        WHERE id = ?
      `).run(name, role, `+${digits}`, chatId, JSON.stringify(input.aliases ? aliases : editing.aliases),
        input.workStartHour === undefined ? editing.workStartHour : workStart,
        input.workEndHour === undefined ? editing.workEndHour : workEnd,
        active ? 1 : 0, context ?? editing.context, now, editing.id);
      const updated = this.getRosterMemberById(editing.id);
      if (!updated) throw new Error('Failed to save roster member');
      return updated;
    }

    const existingContext = this.getRosterMemberByChatId(chatId)?.context ?? '';
    this.db
      .prepare(`
        INSERT INTO team_roster (id, name, role, phone, chat_id, aliases_json, work_start_hour, work_end_hour, active, context, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET
          name = excluded.name,
          role = excluded.role,
          phone = excluded.phone,
          aliases_json = excluded.aliases_json,
          work_start_hour = excluded.work_start_hour,
          work_end_hour = excluded.work_end_hour,
          active = excluded.active,
          context = excluded.context,
          updated_at = excluded.updated_at
      `)
      .run(id, name, role, `+${digits}`, chatId, JSON.stringify(aliases), workStart, workEnd, active ? 1 : 0, context ?? existingContext, now);

    const saved = this.getRosterMemberByChatId(chatId);
    if (!saved) throw new Error('Failed to save roster member');
    return saved;
  }

  private mapRosterRow(row: unknown): TeamRosterMember | undefined {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.chat_id !== 'string') {
      return undefined;
    }
    return {
      id: row.id,
      name: row.name,
      role: typeof row.role === 'string' ? row.role : 'team',
      phone: typeof row.phone === 'string' ? row.phone : `+${row.chat_id.replace(/@.*/, '')}`,
      chatId: row.chat_id,
      aliases: parseStringArray(row.aliases_json, []),
      workStartHour: clampHour(row.work_start_hour, 9),
      workEndHour: clampHour(row.work_end_hour, 21),
      active: row.active !== 0,
      context: typeof row.context === 'string' ? row.context : '',
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  getRosterMemberByChatId(chatId: string): TeamRosterMember | undefined {
    const row = this.db.query('SELECT * FROM team_roster WHERE chat_id = ?').get(chatId);
    return this.mapRosterRow(row);
  }

  listRoster(activeOnly = false): TeamRosterMember[] {
    const sql = activeOnly
      ? 'SELECT * FROM team_roster WHERE active = 1 ORDER BY name ASC'
      : 'SELECT * FROM team_roster ORDER BY name ASC';
    const rows = this.db.query(sql).all();
    const list: TeamRosterMember[] = [];
    for (const row of rows) {
      const mapped = this.mapRosterRow(row);
      if (mapped) list.push(mapped);
    }
    return list;
  }

  getRosterMemberById(id: string): TeamRosterMember | undefined {
    return this.mapRosterRow(this.db.query('SELECT * FROM team_roster WHERE id = ?').get(id));
  }

  deleteRosterMember(id: string): boolean {
    const res = this.db.query('DELETE FROM team_roster WHERE id = ?').run(id);
    return res.changes > 0;
  }

  resolveRosterMember(query: string): TeamRosterMember | undefined {
    const q = query.trim().toLowerCase();
    if (!q) return undefined;
    const digits = normalizePhoneDigits(q);
    const members = this.listRoster(true);
    if (digits) {
      const byPhone = members.find((m) => normalizePhoneDigits(m.phone) === digits);
      if (byPhone) return byPhone;
    }
    return members.find((m) =>
      m.name.toLowerCase() === q
      || m.role.toLowerCase() === q
      || m.aliases.some((a) => a.toLowerCase() === q)
      || m.name.toLowerCase().includes(q)
      || m.role.toLowerCase().includes(q)
    );
  }

  createFollowUpTask(input: {
    id?: string;
    chatId: string;
    employeeName?: string | null;
    taskSummary: string;
    ceoChatId: string;
    taskKey?: string;
    nextNudgeAt?: number | null;
    startedAt?: number;
    /** #304: the contract's own check-in cadence applies from the first look. */
    contract?: DelegationContract | null;
  }, now = Date.now()): CeoFollowUpThread {
    const settings = this.getSettings();
    const firstIntervalMin = firstIntervalMinutes(settings, input.contract);
    const defaultNextNudge = input.nextNudgeAt !== undefined
      ? input.nextNudgeAt
      : (settings.autoFollowUpEnabled ? now + firstIntervalMin * 60_000 : null);
    const id = input.id?.trim() || crypto.randomUUID();
    const taskKey = input.taskKey?.trim() || crypto.randomUUID();

    this.db
      .prepare(`
        INSERT INTO ceo_followup_threads (
          id, chat_id, task_key, employee_name, task_summary, ceo_chat_id, status, state,
          nudge_count, next_nudge_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 'active', 'pending', 0, ?, ?, ?)
      `)
      .run(id, input.chatId, taskKey, input.employeeName ?? null, input.taskSummary, input.ceoChatId, defaultNextNudge, input.startedAt ?? now, now);

    this.closeMediationWaits(input.chatId, now);
    const saved = this.getFollowUpThread(id);
    if (!saved) throw new Error('Failed to persist follow-up thread');
    return saved;
  }

  upsertFollowUpThread(input: {
    id?: string;
    chatId: string;
    employeeName?: string | null;
    taskSummary: string;
    ceoChatId: string;
    taskKey?: string;
    nextNudgeAt?: number | null;
    startedAt?: number;
  }, now = Date.now()): CeoFollowUpThread {
    const id = input.id?.trim();
    const taskKey = input.taskKey?.trim();
    const lookupKey = id || taskKey;
    const existing = lookupKey
      ? this.getFollowUpThread(lookupKey)
      : this.db
          .query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = 'active' AND task_summary = ? LIMIT 1`)
          .get(input.chatId, input.taskSummary);

    if (existing) {
      const mapped = this.mapFollowUpRow(existing);
      if (mapped) {
        const updated = this.updateFollowUpThreadState(mapped.id, {
          nextNudgeAt: input.nextNudgeAt,
          status: 'active',
          state: 'pending',
          nudgeCount: 0,
        }, now);
        if (updated) return updated;
      }
    }

    return this.createFollowUpTask(input, now);
  }

  settleCompletionClaim(input: { ref: string; ceoChatId: string; sender: string; approve: boolean; reason?: string | null }, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      if (!/^\d+(?::\d+)?@s\.whatsapp\.net$/.test(input.sender) ||
        !this.isVerifiedCeoSender(input.sender) || input.ceoChatId !== `${this.getSettings().ceoPhone}@s.whatsapp.net`) return;
      const row = this.db.query(`
        SELECT * FROM ceo_followup_threads
        WHERE completion_claim_ref = ? AND ceo_chat_id = ?
          AND state = 'awaiting_verification' AND status = 'active'
      `).get(input.ref, input.ceoChatId);
      const thread = this.mapFollowUpRow(row);
      if (!thread) return;
      // #304: the CEO has rewritten the contract since this claim was made, so approving it would
      // accept work against a promise the employee never saw. The claim stays open and is refused.
      const claimedRevision = thread.completionClaimRevision ?? null;
      if (!isRecord(row)) return;
      const currentRevision = readVerifiedContractRevision(row);
      const unreadableContract = currentRevision === null && hasPersistedContract(row);
      if (unreadableContract || claimedRevision !== currentRevision) {
        outcome = { kind: 'stale', thread, claimedRevision, currentRevision };
        return;
      }
      const firstInterval = firstIntervalMinutes(this.getSettings(), thread.contract) * 60_000;
      const settled = this.updateFollowUpThreadState(thread.id, input.approve
        ? { status: 'completed', state: 'completed', nextNudgeAt: null, etaAt: null, completionSettled: true }
        : { state: 'replied', nextNudgeAt: now + firstInterval, completionSettled: true }, now);
      if (settled) {
        // #305: the decision lands on the claim's audit row in the same transaction as the state.
        this.decideCompletionClaimAudit(input.ref, input.approve ? 'approved' : 'rejected', input.sender, now, input.reason ?? null);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  /** #305: opens the audit row for a claim; a claim that finishes a withdrawn partial links it. */
  recordCompletionClaim(input: {
    ref: string; threadId: string; chatId: string; taskKey: string; messageId: string;
    evidence: { files: string[]; links: string[]; messagesSinceStart: number };
    contractRevision: number | null; criticality: 'low' | 'normal' | 'high'; remainderOfRef?: string | null;
  }, now: number): void {
    const remainderOfRef = input.remainderOfRef !== undefined ? input.remainderOfRef : (() => {
      const prior = this.db.query(
        `SELECT ref FROM ceo_completion_claims
         WHERE thread_id = ? AND decision = 'superseded' AND superseded_by_progress = 1
         ORDER BY claimed_at DESC LIMIT 1`
      ).get(input.threadId);
      return isRecord(prior) && typeof prior.ref === 'string' ? prior.ref : null;
    })();
    this.db.prepare(`
      INSERT OR IGNORE INTO ceo_completion_claims
        (ref, thread_id, chat_id, task_key, message_id, evidence_json, contract_revision, criticality, claimed_at, remainder_of_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.ref, input.threadId, input.chatId, input.taskKey, input.messageId,
      JSON.stringify(input.evidence), input.contractRevision, input.criticality, now, remainderOfRef
    );
  }

  getCompletionClaim(ref: string): CompletionClaimRecord | null {
    const row = this.db.query('SELECT * FROM ceo_completion_claims WHERE ref = ?').get(ref);
    return this.mapCompletionClaimRow(row);
  }

  listCompletionClaims(threadId: string): CompletionClaimRecord[] {
    return this.db.query('SELECT * FROM ceo_completion_claims WHERE thread_id = ? ORDER BY claimed_at ASC, ref ASC')
      .all(threadId)
      .flatMap((row) => {
        const mapped = this.mapCompletionClaimRow(row);
        return mapped ? [mapped] : [];
      });
  }

  /** #305: claims still waiting on a verifier whose thread is still awaiting verification. */
  listOpenCompletionClaims(): CompletionClaimRecord[] {
    return this.db.query(`
      SELECT c.* FROM ceo_completion_claims c
      JOIN ceo_followup_threads t ON t.id = c.thread_id
      WHERE c.decision = 'pending' AND t.status = 'active' AND t.state = 'awaiting_verification'
        AND t.completion_claim_ref = c.ref
      ORDER BY c.claimed_at ASC
    `).all().flatMap((row) => {
      const mapped = this.mapCompletionClaimRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /** The newest claim decision for a thread, for digest marking; null when no claim was ever made. */
  completionDecisionForThread(threadId: string): CompletionClaimRecord | null {
    const row = this.db.query('SELECT * FROM ceo_completion_claims WHERE thread_id = ? ORDER BY claimed_at DESC, ref DESC LIMIT 1').get(threadId);
    return this.mapCompletionClaimRow(row);
  }

  /** #305: records a stale-ladder rung once; a decided claim never advances. */
  advanceCompletionClaimStale(ref: string, stage: 'reminded' | 'escalated' | 'parked', now: number): void {
    this.db.prepare(`UPDATE ceo_completion_claims SET stale_stage = ?, stale_stage_at = ? WHERE ref = ? AND decision = 'pending'`)
      .run(stage, now, ref);
  }

  /**
   * #305: settles a claim without review under the owner's auto-accept setting. The same revision
   * fence as a manual approval applies, and only an explicitly low-criticality claim can settle.
   */
  autoAcceptCompletionClaim(ref: string, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      const settings = this.getSettings();
      if (settings.claimAutoAcceptHours === null) return;
      const claim = this.getCompletionClaim(ref);
      if (!claim || claim.decision !== 'pending' || claim.criticality !== 'low') return;
      if (now - claim.claimedAt < settings.claimAutoAcceptHours * 3_600_000) return;
      const thread = this.getFollowUpThread(claim.threadId);
      if (!thread || thread.status !== 'active' || thread.state !== 'awaiting_verification' || thread.completionClaimRef !== ref) return;
      // A contract that names a roster member as verifier was never meant to settle unreviewed.
      // Only the CEO can settle today, so such a claim waits for the CEO instead of auto-accepting.
      if (typeof thread.contract?.verifier === 'object') return;
      const row = this.db.query('SELECT * FROM ceo_followup_threads WHERE id = ?').get(thread.id);
      if (!isRecord(row)) return;
      const currentRevision = readVerifiedContractRevision(row);
      const unreadableContract = currentRevision === null && hasPersistedContract(row);
      if (unreadableContract || claim.contractRevision !== currentRevision) {
        outcome = { kind: 'stale', thread, claimedRevision: claim.contractRevision, currentRevision };
        return;
      }
      const settled = this.updateFollowUpThreadState(thread.id, { status: 'completed', state: 'completed', nextNudgeAt: null, etaAt: null, completionSettled: true }, now);
      if (settled) {
        this.decideCompletionClaimAudit(ref, 'auto_accepted', 'auto_accept', now, null);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  /**
   * #305: the ladder's last rung. The claim expires unreviewed, the task returns to follow-up with
   * a fresh look scheduled, and nothing is accepted — the safe parked state is never silent.
   */
  parkCompletionClaim(ref: string, now: number): CompletionSettlement {
    let outcome: CompletionSettlement = { kind: 'unmatched' };
    this.db.transaction(() => {
      const claim = this.getCompletionClaim(ref);
      if (!claim || claim.decision !== 'pending') return;
      const thread = this.getFollowUpThread(claim.threadId);
      if (!thread || thread.status !== 'active' || thread.state !== 'awaiting_verification' || thread.completionClaimRef !== ref) return;
      const firstInterval = firstIntervalMinutes(this.getSettings(), thread.contract) * 60_000;
      const settled = this.updateFollowUpThreadState(thread.id, { state: 'replied', nextNudgeAt: now + firstInterval, completionSettled: true }, now);
      if (settled) {
        this.db.prepare(`UPDATE ceo_completion_claims SET decision = 'expired_parked', stale_stage = 'parked', stale_stage_at = ? WHERE ref = ? AND decision = 'pending'`)
          .run(now, ref);
        outcome = { kind: 'settled', thread: settled };
      }
    }).immediate();
    return outcome;
  }

  /** #305: a completion the owner records directly still leaves its audit row. */
  recordManualCompletion(threadId: string, now: number): void {
    const thread = this.getFollowUpThread(threadId);
    if (!thread) return;
    this.db.prepare(`
      INSERT OR IGNORE INTO ceo_completion_claims
        (ref, thread_id, chat_id, task_key, message_id, contract_revision, criticality, claimed_at, decision, verified_by, verified_at)
      VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 'approved', 'owner', ?)
    `).run(
      crypto.randomUUID(), thread.id, thread.chatId, thread.taskKey,
      thread.contract?.revision ?? null, thread.contract?.criticality ?? 'normal', now, now
    );
  }

  private decideCompletionClaimAudit(
    ref: string, decision: 'approved' | 'rejected' | 'auto_accepted', verifiedBy: string, now: number, reason: string | null
  ): void {
    this.db.prepare(`UPDATE ceo_completion_claims SET decision = ?, verified_by = ?, verified_at = ?, reason = ? WHERE ref = ? AND decision = 'pending'`)
      .run(decision, verifiedBy, now, reason, ref);
  }

  private mapCompletionClaimRow(row: unknown): CompletionClaimRecord | null {
    if (!isRecord(row) || typeof row.ref !== 'string' || typeof row.thread_id !== 'string') return null;
    const decision: CompletionClaimRecord['decision'] =
      row.decision === 'approved' || row.decision === 'rejected' || row.decision === 'auto_accepted' ||
      row.decision === 'superseded' || row.decision === 'expired_parked' ? row.decision : 'pending';
    const staleStage: CompletionClaimRecord['staleStage'] =
      row.stale_stage === 'reminded' || row.stale_stage === 'escalated' || row.stale_stage === 'parked' ? row.stale_stage : 'none';
    let evidence: CompletionClaimRecord['evidence'] = { files: [], links: [], messagesSinceStart: 0 };
    if (typeof row.evidence_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(row.evidence_json);
        if (isRecord(parsed)) {
          evidence = {
            files: Array.isArray(parsed.files) ? parsed.files.filter((f): f is string => typeof f === 'string') : [],
            links: Array.isArray(parsed.links) ? parsed.links.filter((l): l is string => typeof l === 'string') : [],
            messagesSinceStart: typeof parsed.messagesSinceStart === 'number' ? parsed.messagesSinceStart : 0,
          };
        }
      } catch { /* a claim with unreadable evidence still audits its decision */ }
    }
    return {
      ref: row.ref,
      threadId: row.thread_id,
      chatId: typeof row.chat_id === 'string' ? row.chat_id : '',
      taskKey: typeof row.task_key === 'string' ? row.task_key : '',
      messageId: typeof row.message_id === 'string' ? row.message_id : '',
      evidence,
      contractRevision: typeof row.contract_revision === 'number' ? row.contract_revision : null,
      criticality: row.criticality === 'low' || row.criticality === 'high' ? row.criticality : 'normal',
      claimedAt: typeof row.claimed_at === 'number' ? row.claimed_at : 0,
      decision,
      verifiedBy: typeof row.verified_by === 'string' ? row.verified_by : null,
      verifiedAt: typeof row.verified_at === 'number' ? row.verified_at : null,
      reason: typeof row.reason === 'string' ? row.reason : null,
      staleStage,
      staleStageAt: typeof row.stale_stage_at === 'number' ? row.stale_stage_at : null,
      remainderOfRef: typeof row.remainder_of_ref === 'string' ? row.remainder_of_ref : null,
    };
  }

  updateFollowUpThreadState(idOrChatId: string, patch: {
    status?: 'active' | 'completed';
    state?: FollowUpThreadState;
    etaAt?: number | null;
    nudgeCount?: number;
    nextNudgeAt?: number | null;
    snoozedUntil?: number | null;
    blockerReason?: string | null;
    waitingOnMemberId?: string | null;
    lastEmployeeReplyAt?: number | null;
    completionClaimRef?: string | null;
    completionClaimRevision?: number | null;
    completionSource?: Omit<ReplyRoutingRecord, 'createdAt' | 'messagedCeo'>;
    /** #305: privacy-filtered evidence recorded on the claim's audit row. */
    completionEvidence?: { files: string[]; links: string[]; messagesSinceStart: number };
    /** #305: the open claim is being withdrawn because the employee reported partial progress. */
    completionSupersededByProgress?: boolean;
    /** #305: this transition settles the claim; the caller stamps its decision in the same transaction. */
    completionSettled?: boolean;
    checkInSentAt?: number | null;
    missedCommitments?: number;
    deliveryFailureCount?: number;
    lastDeliveryError?: string | null;
    /** #302: only an explicit clear is allowed; completion time is stamped here, not by callers. */
    ceoAckAt?: number | null;
  }, now = Date.now()): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    const status = patch.status ?? existing.status;
    const state = patch.state ?? existing.state;
    const completionClaimRef = status === 'active' && state === 'awaiting_verification'
      ? (patch.completionClaimRef !== undefined ? patch.completionClaimRef : existing.completionClaimRef ?? null)
      : null;
    // #304: the revision travels with the claim and is dropped with it, so a settled claim can never
    // be read against a contract it never saw.
    const completionClaimRevision = completionClaimRef === null
      ? null
      : (patch.completionClaimRevision !== undefined
        ? patch.completionClaimRevision
        : completionClaimRef === existing.completionClaimRef ? existing.completionClaimRevision ?? null : null);
    const etaAt = patch.etaAt !== undefined ? patch.etaAt : existing.etaAt;
    const nudgeCount = patch.nudgeCount ?? existing.nudgeCount;
    // #289: a completed task has nothing left to nudge, whatever the caller passed.
    const nextNudgeAt = status === 'completed' ? null : (patch.nextNudgeAt !== undefined ? patch.nextNudgeAt : existing.nextNudgeAt);
    const snoozedUntil = patch.snoozedUntil !== undefined ? patch.snoozedUntil : existing.snoozedUntil;
    const blockerReason = patch.blockerReason !== undefined ? patch.blockerReason : existing.blockerReason;
    const waitingOnMemberId = patch.waitingOnMemberId !== undefined ? patch.waitingOnMemberId : existing.waitingOnMemberId;
    const lastEmployeeReplyAt = patch.lastEmployeeReplyAt !== undefined ? patch.lastEmployeeReplyAt : existing.lastEmployeeReplyAt;
    const checkInSentAt = patch.checkInSentAt !== undefined ? patch.checkInSentAt : existing.checkInSentAt;
    const missedCommitments = patch.missedCommitments ?? existing.missedCommitments;
    const deliveryFailureCount = patch.deliveryFailureCount ?? existing.deliveryFailureCount;
    const lastDeliveryError = patch.lastDeliveryError !== undefined ? patch.lastDeliveryError : existing.lastDeliveryError;
    // #302: completion is stamped once, on the transition, and a reopened task forgets it.
    const completedAt = status === 'completed'
      ? (existing.status === 'completed' ? existing.completedAt : now)
      : null;
    // #302 review: a new escalation or return to active work is a new decision, so an
    // acknowledgement of the previous escalation no longer applies.
    const reEscalated = state === 'escalated' && existing.state !== 'escalated';
    const leftEscalation = existing.state === 'escalated' && state !== 'escalated';
    const reopened = existing.status === 'completed' && status === 'active';
    const clearAck = reEscalated || leftEscalation || reopened || (state === 'awaiting_verification' && patch.completionClaimRef !== undefined);
    const ceoAckAt = status === 'completed'
      ? existing.ceoAckAt
      : (patch.ceoAckAt !== undefined ? patch.ceoAckAt : (clearAck ? null : existing.ceoAckAt));

    let applied = false;
    this.db.transaction(() => {
      if (patch.completionSource) {
        const source = patch.completionSource;
        const seen = this.db.query('SELECT 1 FROM ceo_reply_routing WHERE chat_id = ? AND message_id = ?')
          .get(source.chatId, source.messageId);
        if (seen) return;
        this.recordReplyRouting({ ...source, messagedCeo: false }, now);
      }
      this.db.prepare(`
        UPDATE ceo_followup_threads
        SET status = ?, state = ?, eta_at = ?, nudge_count = ?, next_nudge_at = ?,
            snoozed_until = ?, blocker_reason = ?, waiting_on_member_id = ?,
            last_employee_reply_at = ?, check_in_sent_at = ?, missed_commitments = ?, delivery_failure_count = ?, last_delivery_error = ?,
            completed_at = ?, ceo_ack_at = ?, completion_claim_ref = ?, completion_claim_revision = ?, updated_at = ?
        WHERE id = ?
      `).run(
        status, state, etaAt, nudgeCount, nextNudgeAt,
        snoozedUntil, blockerReason, waitingOnMemberId,
        lastEmployeeReplyAt, checkInSentAt, missedCommitments, deliveryFailureCount, lastDeliveryError,
        completedAt, ceoAckAt, completionClaimRef, completionClaimRevision, now, existing.id
      );
      // #305: the claim audit moves with the thread state in this transaction. A replaced or
      // withdrawn open claim is superseded, never erased; a new claim opens its audit row.
      const priorRef = existing.completionClaimRef ?? null;
      if (priorRef !== null && priorRef !== completionClaimRef && !patch.completionSettled) {
        this.db.prepare(`UPDATE ceo_completion_claims SET decision = 'superseded', superseded_by_progress = ? WHERE ref = ? AND decision = 'pending'`)
          .run(patch.completionSupersededByProgress ? 1 : 0, priorRef);
      }
      if (completionClaimRef !== null && completionClaimRef !== priorRef && patch.completionSource) {
        this.recordCompletionClaim({
          ref: completionClaimRef,
          threadId: existing.id,
          chatId: existing.chatId,
          taskKey: existing.taskKey,
          messageId: patch.completionSource.messageId,
          evidence: patch.completionEvidence ?? { files: [], links: [], messagesSinceStart: 0 },
          contractRevision: completionClaimRevision,
          criticality: existing.contract?.criticality ?? 'normal',
        }, now);
      }
      applied = true;
      if (status === 'completed' && existing.status !== 'completed' && existing.nextNudgeAt !== null) {
        this.recordFollowUpDisposition({
          threadId: existing.id,
          dueAt: existing.nextNudgeAt,
          kind: 'withdraw',
          reason: 'the task is no longer active',
          untilAt: null,
        }, now);
      }
    }).immediate();
    return applied ? this.getFollowUpThread(existing.id) : undefined;
  }

  /** The task and its initial contract commit together after provider acceptance. */
  recordDirectDelegation(input: {
    commandId: string; chatId: string; employeeName: string | null; taskSummary: string; ceoChatId: string;
    contract: DelegationContract;
    /** #304: a command that waited for approval keeps the time it was given. */
    startedAt?: number;
  }, now = Date.now()): CeoFollowUpThread | undefined {
    let recorded: CeoFollowUpThread | undefined;
    this.db.transaction(() => {
      const existing = this.getFollowUpThreadByTaskKey(input.commandId);
      if (existing) {
        if (existing.chatId !== input.chatId || existing.ceoChatId !== input.ceoChatId) {
          throw new Error('Delegation command recipient changed');
        }
        recorded = existing;
        return;
      }
      const task = this.createFollowUpTask({
        taskKey: input.commandId,
        chatId: input.chatId,
        ceoChatId: input.ceoChatId,
        employeeName: input.employeeName,
        taskSummary: input.taskSummary,
        startedAt: input.startedAt,
        contract: input.contract
      }, now);
      if (!this.setDelegationContract(task.id, input.contract, now)?.contract) throw new Error('Delegation contract not stored');
      // The employee already read this revision: direct mode sent it as its own message, and
      // approval mode carried it inside the draft the CEO approved.
      const stored = this.getFollowUpThread(task.id);
      if (stored?.contract) this.markContractBriefed(task.id, stored.contract.revision, now);
      recorded = this.getFollowUpThread(task.id);
    }).immediate();
    return recorded;
  }

  /**
   * #304: records the contract for a thread. A revision is bumped on every write, because a reply
   * matched against the previous revision is answering an older promise. The criticality floor
   * applies here, in the single write path, and every write lands in the audit trail.
   */
  setDelegationContract(idOrChatId: string, contract: DelegationContract, now = Date.now()): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    if (!contract.deliverable.trim() || contract.deliverable.length > 300 || !contract.doneWhen.length ||
        contract.doneWhen.length > 3 || contract.doneWhen.some((entry) => !entry.trim() || entry.length > 200)) {
      throw new Error('A contract requires a deliverable and one to three criteria');
    }
    const applied = applyContractPolicy(contract);
    let written = false;
    this.db.transaction(() => {
      const updated = this.writeContractColumns(existing.id, applied, null, now);
      if (!updated) return;
      written = true;
      this.recordContractAudit(existing, applied, 'capture', now);
    }).immediate();
    return written ? this.getFollowUpThread(existing.id) : undefined;
  }

  /** Writes the contract columns and bumps the revision; expectedRevision fences panel edits. */
  private writeContractColumns(
    threadId: string,
    contract: DelegationContract,
    expectedRevision: number | null,
    now: number,
  ): boolean {
    const fence = expectedRevision === null
      ? 'AND COALESCE(contract_revision, 0) >= 0 AND COALESCE(contract_revision, 0) < 9007199254740991'
      : 'AND COALESCE(contract_revision, 0) = ?';
    const params: Array<string | number | null> = [
      contract.deliverable,
      JSON.stringify(contract.doneWhen),
      contract.dueAt,
      contract.authority,
      contract.scopeNotes,
      contract.checkInEveryMinutes,
      JSON.stringify(contract.verifier),
      contract.criticality,
      now,
      threadId,
    ];
    if (expectedRevision !== null) params.push(expectedRevision);
    const updated = this.db.prepare(`
      UPDATE ceo_followup_threads
      SET contract_deliverable = ?, contract_done_when = ?, contract_due_at = ?, contract_authority = ?,
          contract_scope_notes = ?, contract_checkin_minutes = ?, contract_verifier = ?, contract_criticality = ?,
          contract_revision = COALESCE(contract_revision, 0) + 1, updated_at = ?
      WHERE id = ? ${fence}
    `).run(...params);
    return updated.changes === 1;
  }

  /** One audit row per contract write, in the caller's transaction: no write without its record. */
  private recordContractAudit(
    thread: CeoFollowUpThread,
    applied: DelegationContract,
    actor: 'capture' | 'panel',
    now: number,
  ): void {
    // Read the revision the write actually stored, so the audit never disagrees with the row.
    const storedRevision = this.db.query<{ contract_revision: number | null }, [string]>(
      'SELECT contract_revision FROM ceo_followup_threads WHERE id = ?'
    ).get(thread.id)?.contract_revision ?? (thread.contract?.revision ?? 0) + 1;
    const previousRevision = storedRevision - 1;
    const stored: DelegationContract = { ...applied, revision: storedRevision };
    this.db.prepare(`
      INSERT INTO ceo_contract_audit (thread_id, chat_id, task_key, revision, previous_revision, actor, changed_fields, contract_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      thread.id, thread.chatId, thread.taskKey, stored.revision, previousRevision, actor,
      JSON.stringify(changedContractFields(thread.contract ?? null, stored)),
      JSON.stringify(stored), now,
    );
  }

  /**
   * #304 remainder: the panel's contract edit. Validated strictly, fenced by the revision the
   * editor saw, audited in the same transaction, and a cadence change reschedules the next look
   * of a pending thread so the new cadence applies now, not after the old interval.
   */
  editDelegationContract(
    idOrChatId: string,
    input: unknown,
    expectedRevision: number,
    now = Date.now(),
  ): ContractEditResult {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return { kind: 'not_found' };
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return { kind: 'invalid', error: 'expectedRevision must be a non-negative integer' };
    }
    const validation = validateDelegationContract(input);
    if (!validation.ok) return { kind: 'invalid', error: validation.error };
    const currentRevision = existing.contract?.revision ?? 0;
    if (expectedRevision !== currentRevision) return { kind: 'conflict', currentRevision };
    const applied = applyContractPolicy({ ...validation.contract, revision: currentRevision });
    const changedFields = changedContractFields(existing.contract ?? null, applied);
    let written = false;
    this.db.transaction(() => {
      if (!this.writeContractColumns(existing.id, applied, expectedRevision, now)) return;
      written = true;
      this.recordContractAudit(existing, applied, 'panel', now);
      if (changedFields.includes('checkInEveryMinutes') && existing.status === 'active' &&
          existing.state === 'pending' && existing.nextNudgeAt !== null) {
        const nextNudgeAt = now + firstIntervalMinutes(this.getSettings(), applied) * 60_000;
        this.db.prepare('UPDATE ceo_followup_threads SET next_nudge_at = ? WHERE id = ?').run(nextNudgeAt, existing.id);
      }
    }).immediate();
    if (!written) {
      return { kind: 'conflict', currentRevision: this.getFollowUpThread(existing.id)?.contract?.revision ?? currentRevision };
    }
    const thread = this.getFollowUpThread(existing.id);
    if (!thread?.contract) return { kind: 'not_found' };
    return {
      kind: 'updated',
      thread,
      revision: thread.contract.revision,
      previousRevision: currentRevision,
      changedFields,
    };
  }

  /** #304 remainder: the contract's audit trail for one thread, newest first. */
  listContractHistory(threadId: string, limit = 20): ContractAuditEntry[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    const rows = this.db.query(
      'SELECT * FROM ceo_contract_audit WHERE thread_id = ? ORDER BY id DESC LIMIT ?'
    ).all(threadId, bounded);
    return rows.flatMap((row) => {
      if (!isRecord(row) || typeof row.thread_id !== 'string' || typeof row.contract_json !== 'string') return [];
      const contract = readStoredContract(row.contract_json);
      if (!contract) return [];
      let changedFields: string[] = [];
      if (typeof row.changed_fields === 'string') {
        try {
          const parsed: unknown = JSON.parse(row.changed_fields);
          if (Array.isArray(parsed)) changedFields = parsed.filter((entry): entry is string => typeof entry === 'string');
        } catch {
          changedFields = [];
        }
      }
      return [{
        id: typeof row.id === 'number' ? row.id : 0,
        threadId: row.thread_id,
        chatId: typeof row.chat_id === 'string' ? row.chat_id : '',
        taskKey: typeof row.task_key === 'string' ? row.task_key : '',
        revision: typeof row.revision === 'number' ? row.revision : contract.revision,
        previousRevision: typeof row.previous_revision === 'number' ? row.previous_revision : 0,
        actor: row.actor === 'panel' ? 'panel' as const : 'capture' as const,
        changedFields,
        contract,
        createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      }];
    });
  }

  /**
   * #304 remainder (AC4): active threads whose contract moved past the revision the employee
   * was briefed on. Escalated and verification-pending threads wait: the CEO is handling those
   * personally, and the briefing lands when the thread returns to ordinary follow-up.
   */
  listThreadsNeedingContractBriefing(limit = 10, offset = 0): CeoFollowUpThread[] {
    const bounded = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const skip = Math.max(0, Math.floor(offset) || 0);
    const rows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND contract_revision IS NOT NULL
         AND COALESCE(contract_briefed_revision, 0) < contract_revision
         AND COALESCE(contract_briefing_draft_revision, 0) < contract_revision
         AND state IN ('pending', 'replied', 'eta_committed', 'blocked')
       ORDER BY updated_at ASC, id ASC LIMIT ? OFFSET ?`
    ).all(bounded, skip);
    return rows.flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped?.contract ? [mapped] : [];
    });
  }

  /** Approval mode: remembers the draft raised for this revision so the next tick does not raise another. */
  recordContractBriefingDraft(threadId: string, revision: number, draftId: string, now = Date.now()): boolean {
    const updated = this.db.prepare(
      `UPDATE ceo_followup_threads
       SET contract_briefing_draft_id = ?, contract_briefing_draft_revision = ?, updated_at = ?
       WHERE id = ? AND contract_revision = ?`
    ).run(draftId, revision, now, threadId, revision);
    return updated.changes === 1;
  }

  /**
   * Approval mode: settles briefing drafts by their real outcome. A sent draft marks its revision
   * briefed (only if that revision is still current); a dropped draft leaves the revision unbriefed.
   * Returns the threads whose briefed revision moved.
   */
  syncContractBriefingDrafts(outcomeOf: (draftId: string) => DraftOutcome, now = Date.now()): CeoFollowUpThread[] {
    const pending = this.db.query<{ id: string; contract_briefing_draft_id: string; contract_briefing_draft_revision: number | null }, []>(
      `SELECT id, contract_briefing_draft_id, contract_briefing_draft_revision FROM ceo_followup_threads
       WHERE contract_briefing_draft_id IS NOT NULL LIMIT 200`
    ).all();
    const briefed: CeoFollowUpThread[] = [];
    for (const row of pending) {
      const outcome = outcomeOf(row.contract_briefing_draft_id);
      if (outcome === 'waiting') continue;
      this.db.transaction(() => {
        const cleared = this.db.prepare(
          'UPDATE ceo_followup_threads SET contract_briefing_draft_id = NULL WHERE id = ? AND contract_briefing_draft_id = ?'
        ).run(row.id, row.contract_briefing_draft_id).changes === 1;
        if (!cleared || outcome !== 'sent' || row.contract_briefing_draft_revision === null) return;
        if (this.markContractBriefed(row.id, row.contract_briefing_draft_revision, now)) {
          const thread = this.getFollowUpThread(row.id);
          if (thread) briefed.push(thread);
        }
      }).immediate();
    }
    return briefed;
  }

  /** Records that the employee was briefed on this revision; a stale mark never lands. */
  markContractBriefed(threadId: string, revision: number, now = Date.now()): boolean {
    const updated = this.db.prepare(
      'UPDATE ceo_followup_threads SET contract_briefed_revision = ?, updated_at = ? WHERE id = ? AND contract_revision = ?'
    ).run(revision, now, threadId, revision);
    return updated.changes === 1;
  }

  /**
   * #302: the CEO has seen this escalation. It leaves the digest's "needs your decision" list
   * without closing the task, so the employee follow-up itself is untouched.
   */
  acknowledgeFollowUpThread(idOrChatId: string, now = Date.now()): boolean {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing || existing.status !== 'active' || existing.state !== 'escalated') return false;
    const result = this.db.prepare(
      `UPDATE ceo_followup_threads
       SET ceo_ack_at = ?, updated_at = ?
       WHERE id = ? AND status = 'active' AND state = 'escalated'`
    ).run(now, now, existing.id);
    return result.changes > 0;
  }

  /**
   * #302: the nudge loop's own query. It returns every active thread whose next look is due, with no
   * row cap, so older due work cannot be hidden behind newer rows. A thread waiting on its check-in
   * answer carries no next nudge and is included on purpose: its window still has to be evaluated.
   * #304 remainder: a thread whose contract deadline has passed is due at once, nudge schedule or not.
   */
  listDueFollowUps(now: number): CeoFollowUpThread[] {
    const rows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND ((next_nudge_at IS NOT NULL AND next_nudge_at <= ?) OR check_in_sent_at IS NOT NULL
         OR (contract_due_at IS NOT NULL AND contract_due_at < ?))
       ORDER BY next_nudge_at IS NULL, next_nudge_at ASC, updated_at ASC`
    ).all(now, now);
    return rows.flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /**
   * #302: the digest's two lists. Completed work is limited to the window since the previous digest;
   * open work is everything still active and not yet acknowledged by the CEO.
   */
  listDigestWindow(sinceMs: number, untilMs: number): { completed: CeoFollowUpThread[]; open: CeoFollowUpThread[] } {
    const completedRows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'completed' AND COALESCE(completed_at, updated_at) >= ? AND COALESCE(completed_at, updated_at) < ?
       ORDER BY COALESCE(completed_at, updated_at) DESC`
    ).all(sinceMs, untilMs);
    const openRows = this.db.query(
      `SELECT * FROM ceo_followup_threads
       WHERE status = 'active' AND ceo_ack_at IS NULL
       ORDER BY updated_at DESC`
    ).all();
    const mapped = (rows: unknown[]) => rows.flatMap((row) => {
      const value = this.mapFollowUpRow(row);
      return value ? [value] : [];
    });
    return { completed: mapped(completedRows), open: mapped(openRows) };
  }

  private mapFollowUpRow(row: unknown): CeoFollowUpThread | undefined {
    if (!isRecord(row) || typeof row.chat_id !== 'string' || typeof row.task_summary !== 'string' || typeof row.ceo_chat_id !== 'string') {
      return undefined;
    }
    const matchedState = FOLLOW_UP_THREAD_STATES.find((s) => s === row.state);
    const rawState: FollowUpThreadState = matchedState ?? (row.status === 'completed' ? 'completed' : 'pending');

    const rawId = typeof row.id === 'string' && row.id
      ? row.id
      : (typeof row.task_key === 'string' && row.task_key
          ? row.task_key
          : `legacy-${row.chat_id}-${typeof row.created_at === 'number' ? row.created_at : 0}`);

    const rawTaskKey = typeof row.task_key === 'string' && row.task_key
      ? row.task_key
      : `legacy-${typeof row.created_at === 'number' ? row.created_at : 0}`;

    return {
      id: rawId,
      chatId: row.chat_id,
      taskKey: rawTaskKey,
      employeeName: typeof row.employee_name === 'string' ? row.employee_name : null,
      taskSummary: row.task_summary,
      ceoChatId: row.ceo_chat_id,
      status: row.status === 'completed' ? 'completed' : 'active',
      state: rawState,
      etaAt: typeof row.eta_at === 'number' ? row.eta_at : null,
      nudgeCount: typeof row.nudge_count === 'number' ? row.nudge_count : 0,
      nextNudgeAt: typeof row.next_nudge_at === 'number' ? row.next_nudge_at : null,
      snoozedUntil: typeof row.snoozed_until === 'number' ? row.snoozed_until : null,
      blockerReason: typeof row.blocker_reason === 'string' ? row.blocker_reason : null,
      waitingOnMemberId: typeof row.waiting_on_member_id === 'string' ? row.waiting_on_member_id : null,
      lastEmployeeReplyAt: typeof row.last_employee_reply_at === 'number' ? row.last_employee_reply_at : null,
      checkInSentAt: typeof row.check_in_sent_at === 'number' ? row.check_in_sent_at : null,
      missedCommitments: typeof row.missed_commitments === 'number' ? row.missed_commitments : 0,
      deliveryFailureCount: typeof row.delivery_failure_count === 'number' ? row.delivery_failure_count : 0,
      lastDeliveryError: typeof row.last_delivery_error === 'string' ? row.last_delivery_error : null,
      completionClaimRef: typeof row.completion_claim_ref === 'string' ? row.completion_claim_ref : null,
      completedAt: typeof row.completed_at === 'number' ? row.completed_at : null,
      ceoAckAt: typeof row.ceo_ack_at === 'number' ? row.ceo_ack_at : null,
      contract: readContract(row),
      contractBriefedRevision: typeof row.contract_briefed_revision === 'number' ? row.contract_briefed_revision : null,
      priorityId: typeof row.priority_id === 'string' ? row.priority_id : null,
      teamTask: typeof row.tc_project_id === 'string' && typeof row.tc_objective_id === 'string'
        && typeof row.tc_task_id === 'string' && typeof row.tc_linked_at === 'number'
        ? { projectId: row.tc_project_id, objectiveId: row.tc_objective_id, taskId: row.tc_task_id, linkedAt: row.tc_linked_at }
        : null,
      completionClaimRevision: typeof row.completion_claim_revision === 'number' ? row.completion_claim_revision : null,
      createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  /** Approval mode: the follow-up a CEO command will start once its draft is sent. */
  savePendingCommand(input: {
    draftId: string; chatId: string; employeeName: string | null; taskSummary: string; ceoChatId: string;
    /** #304: the contract the command carries, recorded now so approval mode does not lose it. */
    contract?: DelegationContract;
  }, now = Date.now()): void {
    this.db
      .query('INSERT OR IGNORE INTO ceo_pending_commands (draft_id, chat_id, employee_name, task_summary, ceo_chat_id, created_at, contract_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.draftId, input.chatId, input.employeeName, input.taskSummary, input.ceoChatId, now,
        input.contract ? JSON.stringify(input.contract) : null);
  }

  hasPendingCommand(chatId: string): boolean {
    return this.db.query('SELECT 1 FROM ceo_pending_commands WHERE chat_id = ? LIMIT 1').get(chatId) !== null;
  }

  /**
   * Starts the follow-up of each command whose draft went out, timed from the command, and forgets
   * the commands whose draft never will. Each command starts once; returns the threads started now.
   */
  syncPendingCommands(outcomeOf: (draftId: string) => DraftOutcome, now = Date.now()): CeoFollowUpThread[] {
    const pending = this.db
      .query<{ draft_id: string; chat_id: string; employee_name: string | null; task_summary: string; ceo_chat_id: string; created_at: number; contract_json: string | null }, []>(
        'SELECT draft_id, chat_id, employee_name, task_summary, ceo_chat_id, created_at, contract_json FROM ceo_pending_commands ORDER BY created_at'
      )
      .all();
    const started: CeoFollowUpThread[] = [];
    for (const command of pending) {
      const outcome = outcomeOf(command.draft_id);
      if (outcome === 'waiting') continue;
      const rawContract = command.contract_json;
      const contract = outcome === 'sent' && rawContract !== null ? readStoredContract(rawContract) : null;
      if (outcome === 'sent' && rawContract !== null && !contract) continue;
      this.db.transaction(() => {
        const claimed = this.db.query('DELETE FROM ceo_pending_commands WHERE draft_id = ? AND contract_json IS ?')
          .run(command.draft_id, rawContract).changes === 1;
        if (!claimed || outcome === 'dropped') return;
        const thread = contract
          ? this.recordDirectDelegation({
            commandId: `pending:${command.draft_id}`, chatId: command.chat_id, employeeName: command.employee_name,
            taskSummary: command.task_summary, ceoChatId: command.ceo_chat_id, contract, startedAt: command.created_at,
          }, now)
          : this.upsertFollowUpThread({
            chatId: command.chat_id,
            employeeName: command.employee_name,
            taskSummary: command.task_summary,
            ceoChatId: command.ceo_chat_id,
            startedAt: command.created_at,
          }, now);
        if (thread) started.push(thread);
      }).immediate();
    }
    return started;
  }

  /** #307: the owner's priorities, most important first. */
  listPriorities(now = Date.now()): CeoPriority[] {
    return this.priorities.live(now);
  }

  /**
   * #307: replaces the owner's priorities in the order given. A task that pointed at a priority the
   * owner dropped becomes untagged rather than keeping a link to something that no longer exists.
   */
  replacePriorities(inputs: readonly { id?: string; title: string; endsAt?: number | null }[], now = Date.now()): CeoPriority[] {
    const applied = this.priorities.replace(inputs, now);
    this.db.query('UPDATE ceo_followup_threads SET priority_id = NULL WHERE priority_id IS NOT NULL AND priority_id NOT IN (SELECT id FROM ceo_priorities)').run();
    return applied;
  }

  /**
   * #307: the one priority a task serves, or null to untag it. The task's own timestamps are left
   * alone: tagging is the owner's filing, not news about the work, so it must not reorder by age.
   */
  setThreadPriority(idOrChatId: string, priorityId: string | null): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(idOrChatId);
    if (!existing) return undefined;
    if (priorityId !== null && !this.priorities.get(priorityId)) throw new Error('unknown_priority');
    this.db.query('UPDATE ceo_followup_threads SET priority_id = ? WHERE id = ?').run(priorityId, existing.id);
    return this.getFollowUpThread(existing.id);
  }

  /**
   * #260 slice 3: point a follow-up task at a Team Coordinator task, or clear the link with null.
   * The caller checks the ids against the main database first; the store only records them.
   * A completed task keeps its link as history but cannot gain a new one.
   */
  setTeamTaskLink(threadId: string, link: Omit<ExecutiveTeamTaskLink, 'linkedAt'> | null, now: number): CeoFollowUpThread | undefined {
    const existing = this.getFollowUpThread(threadId);
    if (!existing || existing.id !== threadId) return undefined;
    if (link === null) {
      this.db.query(`UPDATE ceo_followup_threads SET tc_project_id = NULL, tc_objective_id = NULL, tc_task_id = NULL,
        tc_linked_at = NULL WHERE id = ?`).run(existing.id);
      return this.getFollowUpThread(existing.id);
    }
    if (existing.status !== 'active') throw new Error('follow_up_not_active');
    if (![link.projectId, link.objectiveId, link.taskId].every(value => typeof value === 'string' && value.trim().length > 0)) {
      throw new TypeError('invalid_team_task_link');
    }
    // One linked active follow-up per chat, and one per task: checked and written together.
    this.db.transaction(() => {
      const clash = this.db.query(`SELECT 1 FROM ceo_followup_threads WHERE status = 'active' AND tc_task_id IS NOT NULL
        AND id <> ? AND (chat_id = ? OR tc_task_id = ?) LIMIT 1`).get(existing.id, existing.chatId, link.taskId);
      if (clash) throw new Error('team_link_conflict');
      this.db.query(`UPDATE ceo_followup_threads SET tc_project_id = ?, tc_objective_id = ?, tc_task_id = ?, tc_linked_at = ?
        WHERE id = ?`).run(link.projectId, link.objectiveId, link.taskId, now, existing.id);
    }).immediate();
    return this.getFollowUpThread(existing.id);
  }

  /**
   * #260 slice 3: the active follow-ups on a chat that are linked to a Team Coordinator task. The
   * link route allows one per chat; more than one means the caller must fail closed, never pick.
   */
  listActiveLinkedThreads(chatId: string): CeoFollowUpThread[] {
    return this.db.query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = 'active'
      AND tc_task_id IS NOT NULL ORDER BY id`).all(chatId).flatMap((row) => {
      const mapped = this.mapFollowUpRow(row);
      return mapped ? [mapped] : [];
    });
  }

  /** #260 slice 3: the active follow-up already linked to a Team Coordinator task, if any. */
  findActiveByTeamTask(taskId: string): CeoFollowUpThread | undefined {
    const row = this.db.query(`SELECT * FROM ceo_followup_threads WHERE tc_task_id = ? AND status = 'active' LIMIT 1`).get(taskId);
    return this.mapFollowUpRow(row);
  }

  getFollowUpThread(idOrChatId: string): CeoFollowUpThread | undefined {
    let row = this.db
      .query('SELECT * FROM ceo_followup_threads WHERE id = ? OR task_key = ? LIMIT 1')
      .get(idOrChatId, idOrChatId);
    if (!row) {
      row = this.db
        .query(`SELECT * FROM ceo_followup_threads WHERE chat_id = ? ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`)
        .get(idOrChatId);
    }
    return this.mapFollowUpRow(row);
  }

  getFollowUpThreadByTaskKey(taskKey: string): CeoFollowUpThread | undefined {
    const row = this.db.query('SELECT * FROM ceo_followup_threads WHERE task_key = ? LIMIT 1').get(taskKey);
    return this.mapFollowUpRow(row);
  }

  listFollowUpThreadsForChat(chatId: string, status?: CeoFollowUpThread['status']): CeoFollowUpThread[] {
    const rows = status
      ? this.db.query('SELECT * FROM ceo_followup_threads WHERE chat_id = ? AND status = ? ORDER BY updated_at DESC').all(chatId, status)
      : this.db.query('SELECT * FROM ceo_followup_threads WHERE chat_id = ? ORDER BY updated_at DESC').all(chatId);
    return rows.flatMap((r) => {
      const mapped = this.mapFollowUpRow(r);
      return mapped ? [mapped] : [];
    });
  }

  listFollowUpChatIds(): string[] {
    return this.db.query<{ chat_id: string }, []>('SELECT DISTINCT chat_id FROM ceo_followup_threads').all().map((row) => row.chat_id);
  }

  pageFollowUps(status:'active'|'completed',offset:number,limit:number) {
    const total=this.db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM ceo_followup_threads WHERE status=?').get(status)?.n??0;
    const items=this.db.query('SELECT * FROM ceo_followup_threads WHERE status=? ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?')
      .all(status,limit,offset).flatMap(row=>{const value=this.mapFollowUpRow(row);return value?[value]:[]});
    return {items,total,nextOffset:offset+limit<total?offset+limit:null};
  }

  pageOpenConflicts(offset:number,limit:number) {
    const total=this.db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM team_conflicts WHERE status IN ('open','escalated_to_ceo')").get()?.n??0;
    const items=this.db.query("SELECT * FROM team_conflicts WHERE status IN ('open','escalated_to_ceo') ORDER BY updated_at DESC,id ASC LIMIT ? OFFSET ?")
      .all(limit,offset).flatMap(row=>{const value=this.mapConflictRow(row);return value?[value]:[]});
    return {items,total,nextOffset:offset+limit<total?offset+limit:null};
  }

  listFollowUpThreads(limit = 20, status?: CeoFollowUpThread['status']): CeoFollowUpThread[] {
    const rows = status
      ? this.db.query('SELECT * FROM ceo_followup_threads WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit)
      : this.db.query('SELECT * FROM ceo_followup_threads ORDER BY updated_at DESC LIMIT ?').all(limit);
    const threads: CeoFollowUpThread[] = [];
    for (const row of rows) {
      const mapped = this.mapFollowUpRow(row);
      if (mapped) threads.push(mapped);
    }
    return threads;
  }

  createConflict(input: {
    id?: string;
    threadChatId: string;
    peerChatId?: string | null;
    summary: string;
    status: TeamConflictStatus;
    options?: Array<{ key: 'A' | 'B'; label: string }>;
    resolution?: string | null;
  }, now = Date.now()): TeamConflict {
    const id = input.id?.trim() || `conflict_${crypto.randomUUID().slice(0, 8)}`;
    const options = input.options ?? [];
    this.db.prepare(`
      INSERT INTO team_conflicts (id, thread_chat_id, peer_chat_id, summary, status, options_json, resolution, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.threadChatId,
      input.peerChatId ?? null,
      input.summary,
      input.status,
      JSON.stringify(options),
      input.resolution ?? null,
      now,
      now
    );
    const saved = this.getConflict(id);
    if (!saved) throw new Error('Failed to create conflict');
    return saved;
  }

  private mapConflictRow(row: unknown): TeamConflict | undefined {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.thread_chat_id !== 'string' || typeof row.summary !== 'string') {
      return undefined;
    }
    const status: TeamConflictStatus = row.status === 'auto_resolved' || row.status === 'escalated_to_ceo' || row.status === 'resolved'
      ? row.status
      : 'open';
    return {
      id: row.id,
      threadChatId: row.thread_chat_id,
      peerChatId: typeof row.peer_chat_id === 'string' ? row.peer_chat_id : null,
      summary: row.summary,
      status,
      options: parseDecisionOptions(row.options_json),
      resolution: typeof row.resolution === 'string' ? row.resolution : null,
      createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    };
  }

  /** #295: records a "when" decision once per employee message; a repeat of the same message keeps the first. */
  recordMediationDecision(input: {
    threadChatId: string;
    peer: MediationPeer;
    sourceMessageId: string;
    /** The employee message the wait started from; a resumed run names it too. */
    originMessageId?: string;
    /** When the minimum wait started counting; defaults to now. */
    clockStart?: number;
    decision: MediationDecision['decision'];
    reason: string;
    waitUntil: number | null;
    conflictId: string | null;
  }, now = Date.now()): void {
    this.db.query(`
      INSERT OR IGNORE INTO team_mediation_decisions (thread_chat_id, peer_chat_id, peer_name, peer_key,
        source_message_id, origin_message_id, decision, reason, wait_until, conflict_id, clock_start, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.threadChatId, input.peer.chatId, input.peer.name, mediationPeerKey(input.peer), input.sourceMessageId,
      input.originMessageId ?? input.sourceMessageId, input.decision, input.reason, input.waitUntil, input.conflictId,
      input.clockStart ?? now, now);
    // Closed decisions are kept 30 days, for the record of how a wait was handled.
    this.db.query('DELETE FROM team_mediation_decisions WHERE closed_at IS NOT NULL AND closed_at < ?').run(now - 30 * 24 * 60 * 60_000);
  }

  /** #295: true once the colleague has been asked privately since this task started. */
  peerAskedSince(threadChatId: string, since: number): boolean {
    return this.db
      .query("SELECT 1 FROM team_mediation_decisions WHERE thread_chat_id = ? AND reason = 'peer_asked' AND created_at >= ? LIMIT 1")
      .get(threadChatId, since) !== null;
  }

  getMediationDecision(threadChatId: string, sourceMessageId: string): MediationDecision | undefined {
    const row = this.db.query<MediationDecisionRow, [string, string]>(
      'SELECT * FROM team_mediation_decisions WHERE thread_chat_id = ? AND source_message_id = ?'
    ).get(threadChatId, sourceMessageId);
    return row ? mapMediationDecision(row) : undefined;
  }

  /** #295: the decisions on one employee's reported waits, oldest first. */
  listMediationDecisions(threadChatId: string, limit = 50): MediationDecision[] {
    return this.db.query<MediationDecisionRow, [string, number]>(
      'SELECT * FROM team_mediation_decisions WHERE thread_chat_id = ? ORDER BY id ASC LIMIT ?'
    ).all(threadChatId, limit).map(mapMediationDecision);
  }

  /**
   * #295: the latest open wait of this employee on this colleague since `since` (the start of the
   * current task), which carries the minimum-wait clock forward; undefined on a first report.
   */
  openMediationWait(threadChatId: string, peer: MediationPeer, since: number): MediationDecision | undefined {
    const row = this.db.query<MediationDecisionRow, [string, string, number]>(`
      SELECT * FROM team_mediation_decisions
      WHERE thread_chat_id = ? AND peer_key = ? AND decision = 'wait' AND closed_at IS NULL AND created_at >= ?
      ORDER BY id DESC LIMIT 1
    `).get(threadChatId, mediationPeerKey(peer), since);
    return row ? mapMediationDecision(row) : undefined;
  }

  /** #295: ends the open waits of one employee, on one colleague or on all of them. */
  closeMediationWaits(threadChatId: string, now: number, peer?: MediationPeer): void {
    try {
      if (peer) {
        this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND peer_key = ? AND closed_at IS NULL')
          .run(now, threadChatId, mediationPeerKey(peer));
      } else {
        this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND closed_at IS NULL').run(now, threadChatId);
      }
    } catch {
      // Table may not exist yet in legacy or partial test databases
    }
  }

  /** #295: moves a wait's due time, after a run that failed before deciding. */
  deferMediationWait(id: number, until: number): void {
    this.db.query('UPDATE team_mediation_decisions SET wait_until = ? WHERE id = ? AND closed_at IS NULL').run(until, id);
  }

  /** #295: ends one wait, by its row. */
  closeMediationWait(id: number, now: number): void {
    this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now, id);
  }

  /** #295: ends an employee's open waits on everyone but this colleague. */
  closeOtherMediationWaits(threadChatId: string, peer: MediationPeer, now: number): void {
    this.db.query('UPDATE team_mediation_decisions SET closed_at = ? WHERE thread_chat_id = ? AND peer_key <> ? AND closed_at IS NULL')
      .run(now, threadChatId, mediationPeerKey(peer));
  }

  /** #295: open waits whose time has passed and that no later decision on the same wait replaced. */
  listDueMediationWaits(now: number, limit = 20): MediationDecision[] {
    return this.db.query<MediationDecisionRow, [number, number]>(`
      SELECT * FROM team_mediation_decisions AS d
      WHERE d.decision = 'wait' AND d.closed_at IS NULL AND d.wait_until <= ?
        AND NOT EXISTS (SELECT 1 FROM team_mediation_decisions AS later
          WHERE later.thread_chat_id = d.thread_chat_id AND later.peer_key = d.peer_key AND later.id > d.id)
      ORDER BY d.wait_until ASC, d.id ASC LIMIT ?
    `).all(now, limit).map(mapMediationDecision);
  }

  /** Internal assistant note, deliberately omitted from generic conflict/dashboard/MCP projections. */
  getConflictBrief(id: string): MediationBrief | null {
    const row = this.db.query<{ brief_json: string | null }, [string]>(
      "SELECT brief_json FROM team_conflicts WHERE id=? AND brief_stage='advisory'"
    ).get(id);
    return readBrief(row?.brief_json);
  }

  /** First valid advisory note wins; it cannot change a conflict decision or its update time. */
  setConflictBrief(id: string, input: MediationBrief): MediationBrief | null {
    const brief = parseMediationBrief(input);
    if (!brief) return null;
    this.db.query("UPDATE team_conflicts SET brief_json=?, brief_stage='advisory' WHERE id=? AND status='escalated_to_ceo' AND brief_json IS NULL")
      .run(JSON.stringify(brief), id);
    return this.getConflictBrief(id);
  }

  getConflict(id: string): TeamConflict | undefined {
    const row = this.db.query('SELECT * FROM team_conflicts WHERE id = ?').get(id);
    return this.mapConflictRow(row);
  }

  listConflicts(limit = 20): TeamConflict[] {
    const rows = this.db.query('SELECT * FROM team_conflicts ORDER BY updated_at DESC LIMIT ?').all(limit);
    const list: TeamConflict[] = [];
    for (const row of rows) {
      const mapped = this.mapConflictRow(row);
      if (mapped) list.push(mapped);
    }
    return list;
  }

  resolveConflict(id: string, status: TeamConflictStatus, resolution: string, now = Date.now()): TeamConflict | undefined {
    this.db.prepare('UPDATE team_conflicts SET status = ?, resolution = ?, updated_at = ? WHERE id = ?')
      .run(status, resolution, now, id);
    return this.getConflict(id);
  }

  close(): void {
    this.db.close();
  }
}

const REPLY_ROUTINGS: readonly ReplyRouting[] = ['ignore', 'digest', 'notify', 'decide'];
const REPLY_ROUTING_REASONS: readonly ReplyRoutingReason[] = [
  'acknowledgement', 'completion_claim', 'absence', 'blocker', 'waiting_on_peer', 'new_time', 'progress_update', 'no_task_news', 'deadline_extension', 'asks_ceo', 'unreadable'
];

function toReplyRoutingRecord(row: unknown): ReplyRoutingRecord | null {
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
