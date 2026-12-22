/**
 * #260 slice 3: executive team follow-ups on the fenced team path.
 *
 * A follow-up the owner linked to a Team Coordinator task (`teamTask`) no longer sends as an
 * `autopilot` intent. Each message becomes an exact-text team proposal instead:
 *
 * 1. `propose` builds the `TeamTextInput` from trusted stored state only (the linked task, the
 *    assignee's active enrollment on the follow-up's own chat, an active grant covering the
 *    assignee and the `ask` action, and the host runtime facts), stores it, and asks the approval
 *    store for an owner approval of that exact text. Nothing is queued to send yet, because a
 *    queued team intent dispatches at once and would fail at the fence without an approval.
 * 2. The owner approves or rejects through the approval routes; `resolve` hands them the stored
 *    proposal so the decision is made on the same material that will be sent.
 * 3. `release` queues the approved intent through `queueTeamText` and dispatches it. The send
 *    service's team fence re-reads every fact, grant, enrollment and approval at network start.
 *
 * Every missing fact refuses the proposal with a typed reason; nothing falls back to the old
 * executive path for a linked follow-up. Proposals are keyed by the executive logical message id,
 * so a retried nudge reuses its proposal instead of asking the owner twice.
 */
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { SENT_STATES, type SendIntent, type SendLedger } from '../../../domain/send-ledger';
import { isRecord, sqliteTransaction } from '../../../domain/sqlite-values';
import type { ContactIdentityDirectory } from '../../../identity/contact-directory';
import { TeamApprovalStore } from '../approval-store';
import { isTeamTextInput, queueTeamText, teamApprovalDigest, type TeamTextInput } from '../delivery';
import type { TeamRuntimeFactsPort } from '../live-delivery';
import type { TeamPolicyRuntime } from '../policy';
import { TeamPolicyStore, type Grant, type TeamAuthority } from '../policy-store';
import { TeamCoordinatorRepository } from '../repository';
import type { CeoFollowUpThread } from './ceo-settings';

const DAY_MS = 86_400_000;

export type TeamProposalRefusal =
  | 'not_linked' | 'task_missing' | 'not_enrolled' | 'no_grant' | 'facts_unavailable' | 'policy_denied' | 'invalid_text';

export type TeamProposalState = 'pending' | 'released' | 'rejected' | 'expired';

export type TeamProposalResult =
  | { kind: 'proposed'; approvalId: string; digest: string; state: TeamProposalState; intentId: string | null }
  | { kind: 'refused'; reason: TeamProposalRefusal };

export interface ExecutiveTeamBridgeDeps {
  authority: TeamAuthority;
  directory: ContactIdentityDirectory;
  /** Host Team Coordinator connection to the main database (foreign keys on). */
  database: Database;
  facts: TeamRuntimeFactsPort;
  ledger: () => SendLedger;
  /** Dispatches a queued intent through the send service (and its team fence). */
  dispatch: (intentId: string) => Promise<{ intent: SendIntent }>;
  /** How long an unanswered proposal stays approvable; at most one day, as the approval store requires. */
  ttlMs?: number;
}

interface ProposalRow {
  approval_id: string;
  logical_id: string;
  revision: number;
  thread_id: string;
  input_json: string;
  state: TeamProposalState;
  intent_id: string | null;
  expires_at: number;
}

/** A stable coordinator id (UUID shape) derived from the executive logical message id. */
export function teamIdFor(kind: 'source' | 'approval', logicalId: string): string {
  const h = createHash('sha256').update(`executive-team:${kind}:${logicalId}`).digest('hex');
  const variant = (8 | (Number.parseInt(h.charAt(16), 16) & 3)).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tc_executive_team_proposals (
    approval_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    logical_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    thread_id TEXT NOT NULL,
    input_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'released', 'rejected', 'expired')),
    intent_id TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (logical_id, revision)
  ) STRICT;
`;

const readText = (value: unknown): string => (typeof value === 'string' ? value : '');
const readCount = (value: unknown): number => (typeof value === 'number' ? value : -1);

/** Rebuilds a stored proposal field by field, then holds it to the same guard the ledger uses. */
function decodeInput(json: string): TeamTextInput | undefined {
  const value: unknown = JSON.parse(json);
  if (!isRecord(value) || !isRecord(value.recipientBinding) || !isRecord(value.team)) return undefined;
  const binding = value.recipientBinding, team = value.team;
  if (team.action !== 'ask' || value.sourceKind !== 'team' || value.actionKind !== 'text') return undefined;
  const candidate: TeamTextInput = {
    sourceKind: 'team', actionKind: 'text', sourceId: readText(value.sourceId), sourceRevision: readCount(value.sourceRevision),
    policyRevision: readCount(value.policyRevision), chatId: readText(value.chatId), text: readText(value.text),
    expiresAt: readCount(value.expiresAt),
    recipientBinding: { brandId: readText(binding.brandId), jid: readText(binding.jid), aliasId: readText(binding.aliasId),
      rawContactId: readText(binding.rawContactId), contactId: readText(binding.contactId), identityVersion: readCount(binding.identityVersion) },
    team: {
      workspaceId: readText(team.workspaceId), projectId: readText(team.projectId), objectiveId: readText(team.objectiveId),
      taskId: readText(team.taskId), taskRevision: readCount(team.taskRevision), memberId: readText(team.memberId),
      enrollmentRevision: readCount(team.enrollmentRevision), consentGeneration: readCount(team.consentGeneration),
      grantId: readText(team.grantId), grantRevision: readCount(team.grantRevision), approvalId: readText(team.approvalId),
      approvalRevision: readCount(team.approvalRevision), transportAccountId: readText(team.transportAccountId), action: 'ask',
    },
  };
  return isTeamTextInput(candidate) ? candidate : undefined;
}

export class ExecutiveTeamBridge {
  private readonly policyStore: TeamPolicyStore;
  private readonly repository: TeamCoordinatorRepository;
  private readonly approvals: TeamApprovalStore;
  private readonly db: Database;

  constructor(private readonly deps: ExecutiveTeamBridgeDeps) {
    this.db = deps.database;
    this.db.run(SCHEMA);
    this.policyStore = new TeamPolicyStore(this.db, deps.authority, deps.directory);
    this.repository = new TeamCoordinatorRepository(this.db);
    this.approvals = new TeamApprovalStore(this.db, deps.authority, deps.directory);
  }

  /** Builds and stores the exact-text proposal for one executive message to a linked follow-up. */
  propose(thread: CeoFollowUpThread, text: string, logicalId: string, now: number): TeamProposalResult {
    const prior = this.readByLogicalId(logicalId);
    // An unanswered proposal that expired is closed and asked again as a new revision, with a new
    // approval id, so expired approval evidence is never reused and the retry can still resume.
    if (prior && !(prior.state === 'pending' && prior.expires_at <= now && this.expire(prior.approval_id, now))) {
      return this.view(prior);
    }
    const revision = (prior?.revision ?? 0) + 1;
    const link = thread.teamTask;
    if (!link || thread.status !== 'active') return { kind: 'refused', reason: 'not_linked' };
    if (!text.trim() || text.length > 4096 || !logicalId.trim()) return { kind: 'refused', reason: 'invalid_text' };
    const scope = { workspaceId: this.deps.authority.workspaceId, projectId: link.projectId, objectiveId: link.objectiveId };
    try {
      const task = this.repository.getTask(scope, link.taskId);
      if (!task || !task.assigneeId) return { kind: 'refused', reason: 'task_missing' };
      const enrollment = this.policyStore.readEnrollment(scope, task.assigneeId);
      if (!enrollment?.active || enrollment.binding.jid !== thread.chatId) return { kind: 'refused', reason: 'not_enrolled' };
      const grant = this.activeGrant(scope, task.assigneeId, now);
      if (!grant) return { kind: 'refused', reason: 'no_grant' };
      const ttl = Math.min(this.deps.ttlMs ?? DAY_MS, DAY_MS);
      const expiresAt = Math.min(now + ttl, grant.endsAt, task.dueAt ?? Number.POSITIVE_INFINITY);
      if (expiresAt <= now) return { kind: 'refused', reason: 'no_grant' };
      const approvalId = teamIdFor('approval', revision === 1 ? logicalId : `${logicalId}#${revision}`);
      const input: TeamTextInput = {
        sourceKind: 'team', actionKind: 'text', sourceId: teamIdFor('source', logicalId), sourceRevision: revision,
        policyRevision: grant.policyRevision, chatId: thread.chatId, text, expiresAt,
        recipientBinding: enrollment.binding,
        team: {
          ...scope, taskId: link.taskId, taskRevision: task.revision, memberId: task.assigneeId,
          enrollmentRevision: enrollment.revision, consentGeneration: enrollment.consentGeneration,
          grantId: grant.grantId, grantRevision: grant.revision, approvalId, approvalRevision: 1,
          transportAccountId: this.deps.authority.transportAccountId, action: 'ask',
        },
      };
      if (!isTeamTextInput(input)) return { kind: 'refused', reason: 'invalid_text' };
      const runtime = this.runtime(input, now);
      if (!runtime) return { kind: 'refused', reason: 'facts_unavailable' };
      const coordinator = { workspaceId: scope.workspaceId, actorId: this.deps.authority.coordinatorId, role: 'coordinator' as const };
      try {
        // The approval carries the grant's own purpose: a grant covers one stated purpose only.
        this.approvals.propose(coordinator, input, { purpose: grant.purpose }, runtime);
      } catch {
        return { kind: 'refused', reason: 'policy_denied' };
      }
      this.db.query(`
        INSERT INTO tc_executive_team_proposals (approval_id, workspace_id, project_id, logical_id, revision, thread_id, input_json,
          state, intent_id, expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(approvalId, scope.workspaceId, link.projectId, logicalId, revision, thread.id, JSON.stringify(input), expiresAt, now, now);
      const stored = this.readByLogicalId(logicalId);
      return stored ? this.view(stored) : { kind: 'refused', reason: 'facts_unavailable' };
    } catch {
      return { kind: 'refused', reason: 'facts_unavailable' };
    }
  }

  /** The stored proposal and current policy facts, for the owner's approval decision. */
  resolve(approvalId: string, now: number): { input: TeamTextInput; runtime: Omit<TeamPolicyRuntime, 'now'> } | undefined {
    const row = this.readByApprovalId(approvalId);
    if (!row || row.state !== 'pending') return undefined;
    const input = decodeInput(row.input_json);
    const runtime = input && this.runtime(input, now);
    if (!input || !runtime) return undefined;
    const { now: _ignored, ...rest } = runtime;
    return { input, runtime: rest };
  }

  /** Records an owner rejection so the proposal is never released. */
  markRejected(approvalId: string, now: number): boolean {
    return this.db.query(`UPDATE tc_executive_team_proposals SET state = 'rejected', updated_at = ?
      WHERE approval_id = ? AND state = 'pending'`).run(now, approvalId).changes === 1;
  }

  /**
   * Queues an approved proposal and dispatches it. The intent is created once (the ledger is
   * idempotent on its source), so a crash between queueing and marking released reuses it.
   */
  async release(approvalId: string, now: number): Promise<{ intent: SendIntent } | undefined> {
    const row = this.readByApprovalId(approvalId);
    if (!row || row.state === 'rejected' || row.state === 'expired') return undefined;
    const input = decodeInput(row.input_json);
    if (!input || !this.approvals.readApprovedEvidence(input.team, now)) return undefined;
    const queued = queueTeamText(this.deps.ledger(), input, now).intent;
    sqliteTransaction(this.db, 'immediate', () => {
      this.db.query(`UPDATE tc_executive_team_proposals SET state = 'released', intent_id = ?, updated_at = ?
        WHERE approval_id = ?`).run(queued.id, now, approvalId);
    });
    return this.deps.dispatch(queued.id);
  }

  /** True when the owner approved this proposal and the approval is still live. */
  isApproved(approvalId: string, now: number): boolean {
    const row = this.readByApprovalId(approvalId);
    const input = row && decodeInput(row.input_json);
    return Boolean(input && this.approvals.readApprovedEvidence(input.team, now));
  }

  /** Pending proposals for one follow-up thread, newest first. */
  pendingForThread(threadId: string): Array<{ approvalId: string; logicalId: string }> {
    return this.db.query<{ approval_id: string; logical_id: string }, [string]>(`
      SELECT approval_id, logical_id FROM tc_executive_team_proposals
      WHERE thread_id = ? AND state = 'pending' ORDER BY created_at DESC
    `).all(threadId).map(row => ({ approvalId: row.approval_id, logicalId: row.logical_id }));
  }

  private runtime(input: TeamTextInput, now: number): TeamPolicyRuntime | undefined {
    const facts = this.deps.facts.readRuntimeFacts(input.team, this.db, now);
    return facts && { now, policyRevision: input.policyRevision, ...facts };
  }

  /** The newest live grant on the objective that covers the member and the `ask` action. */
  private activeGrant(scope: { workspaceId: string; projectId: string; objectiveId: string }, memberId: string, now: number): Grant | undefined {
    const ids = this.db.query<{ grant_id: string }, [string, string, string]>(`
      SELECT DISTINCT grant_id FROM tc_grants WHERE workspace_id = ? AND project_id = ? AND objective_id = ?
    `).all(scope.workspaceId, scope.projectId, scope.objectiveId);
    const live = ids.flatMap(({ grant_id }) => {
      const grant = this.policyStore.readGrant(scope, grant_id);
      return grant && grant.revokedAt === null && grant.startsAt <= now && now < grant.endsAt
        && grant.memberIds.includes(memberId) && grant.actions.includes('ask') ? [grant] : [];
    });
    return live.toSorted((a, b) => b.startsAt - a.startsAt)[0];
  }

  private view(row: ProposalRow): TeamProposalResult {
    const input = decodeInput(row.input_json);
    if (!input) return { kind: 'refused', reason: 'facts_unavailable' };
    return { kind: 'proposed', approvalId: row.approval_id, digest: teamApprovalDigest(input), state: row.state, intentId: row.intent_id };
  }

  /** The newest revision of the proposal for one executive logical message. */
  private readByLogicalId(logicalId: string): ProposalRow | undefined {
    return this.db.query<ProposalRow, [string]>(
      'SELECT * FROM tc_executive_team_proposals WHERE logical_id = ? ORDER BY revision DESC LIMIT 1'
    ).get(logicalId) ?? undefined;
  }

  private expire(approvalId: string, now: number): boolean {
    return this.db.query(`UPDATE tc_executive_team_proposals SET state = 'expired', updated_at = ?
      WHERE approval_id = ? AND state = 'pending'`).run(now, approvalId).changes === 1;
  }

  /**
   * What happened to an executive logical message on the team path: undefined when it was never
   * proposed, otherwise the newest proposal's state and the intent it was released as.
   */
  outcome(logicalId: string): { state: TeamProposalState; intentId: string | null } | undefined {
    const row = this.readByLogicalId(logicalId);
    return row && { state: row.state, intentId: row.intent_id };
  }

  private readByApprovalId(approvalId: string): ProposalRow | undefined {
    return this.db.query<ProposalRow, [string]>('SELECT * FROM tc_executive_team_proposals WHERE approval_id = ?').get(approvalId) ?? undefined;
  }
}

/** A linked follow-up message that did not go out now; `reason` is identifier-shaped, never message text. */
export class ExecutiveTeamSendError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ExecutiveTeamSendError';
  }
}

export interface ExecutiveTeamRouteDeps {
  bridge: Pick<ExecutiveTeamBridge, 'propose' | 'isApproved' | 'release' | 'outcome'>;
  /** The active follow-ups on this chat that the owner linked to a Team Coordinator task. */
  linkedThreads: (chatId: string) => CeoFollowUpThread[];
  ledger: () => SendLedger;
  now?: () => number;
}

/**
 * The executive sender's team route. Resolves false when the chat has no linked follow-up, so the
 * executive path sends as before. For a linked chat it never falls back: the message goes through
 * the bridge, and anything short of a delivered team intent throws `ExecutiveTeamSendError`, which
 * the follow-up autopilot records as a delivery failure and retries with the same logical id.
 * The retry reuses the proposal, so the owner is asked once per message, and a proposal the owner
 * approved is released on the retry even if the release right after the approval did not run.
 */
/**
 * A chat that is no longer linked. A message already released on the team path never goes out a
 * second time on the old path: delivered counts as sent, and an uncertain or still-sending one
 * fails the attempt. A message that was only proposed, rejected or expired never reached the
 * chat, so the existing path may send it.
 */
function notLinked(deps: ExecutiveTeamRouteDeps, logicalId: string): boolean {
  const prior = deps.bridge.outcome(logicalId);
  if (prior?.state !== 'released' || !prior.intentId) return false;
  const intent = deps.ledger().getIntent(prior.intentId);
  if (intent && SENT_STATES.has(intent.state)) return true;
  if (intent && (intent.state === 'failed' || intent.state === 'superseded')) return false;
  throw new ExecutiveTeamSendError(`team_delivery_${intent?.state ?? 'missing'}`);
}

export function createExecutiveTeamRoute(deps: ExecutiveTeamRouteDeps) {
  return async (chatId: string, text: string, logicalId: string, actionKind: 'text' | 'voice'): Promise<boolean> => {
    const linked = deps.linkedThreads(chatId);
    if (linked.length === 0) return notLinked(deps, logicalId);
    // Two linked follow-ups on one chat cannot say which task a message belongs to: fail closed.
    if (linked.length > 1) throw new ExecutiveTeamSendError('team_link_conflict');
    const thread = linked[0];
    if (!thread) throw new ExecutiveTeamSendError('team_link_conflict');
    if (actionKind !== 'text') throw new ExecutiveTeamSendError('team_voice_unsupported');
    const now = deps.now?.() ?? Date.now();
    const result = deps.bridge.propose(thread, text, logicalId, now);
    if (result.kind === 'refused') throw new ExecutiveTeamSendError(`team_${result.reason}`);
    if (result.state === 'rejected') throw new ExecutiveTeamSendError('team_approval_rejected');
    if (result.state === 'expired') throw new ExecutiveTeamSendError('team_approval_expired');
    let intent = result.intentId ? deps.ledger().getIntent(result.intentId) : undefined;
    if (result.state === 'pending') {
      if (!deps.bridge.isApproved(result.approvalId, now)) throw new ExecutiveTeamSendError('team_approval_pending');
      intent = (await deps.bridge.release(result.approvalId, now))?.intent;
    }
    if (!intent || !SENT_STATES.has(intent.state)) throw new ExecutiveTeamSendError(`team_delivery_${intent?.state ?? 'missing'}`);
    return true;
  };
}

export interface PendingTeamProposal {
  approvalId: string;
  digest: string;
  projectId: string;
  threadId: string;
  chatId: string;
  text: string;
  expiresAt: number;
  createdAt: number;
}

/**
 * Pending, unexpired proposals for the owner to review, oldest first. The owner decides through the
 * approval route with the listed `approvalId`, `projectId` and `digest`.
 */
export function listPendingTeamProposals(
  db: Database, workspaceId: string, now: number, eligible: (projectId: string) => boolean = () => true, limit = 50,
): PendingTeamProposal[] {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tc_executive_team_proposals'").get()) return [];
  const max = Math.max(1, Math.min(limit, 200));
  const items: PendingTeamProposal[] = [];
  // Expired rows are filtered in SQL and project eligibility before the limit, so neither can
  // hide a live proposal the owner may decide.
  for (const row of db.query<ProposalRow & { project_id: string; created_at: number }, [string, number]>(`
    SELECT * FROM tc_executive_team_proposals WHERE workspace_id = ? AND state = 'pending' AND expires_at > ?
    ORDER BY created_at ASC, approval_id ASC
  `).iterate(workspaceId, now)) {
    if (!eligible(row.project_id)) continue;
    const input = decodeInput(row.input_json);
    if (!input) continue;
    items.push({ approvalId: row.approval_id, digest: teamApprovalDigest(input), projectId: row.project_id,
      threadId: row.thread_id, chatId: input.chatId, text: input.text, expiresAt: input.expiresAt, createdAt: row.created_at });
    if (items.length >= max) break;
  }
  return items;
}
