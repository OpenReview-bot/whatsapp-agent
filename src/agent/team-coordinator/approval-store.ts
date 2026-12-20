import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { ContactIdentityDirectory, RecipientBinding } from '../../identity/contact-directory';
import { migrateApprovalSchema } from './approval-schema';
import { isEpochMillis, isTeamCoordinatorId } from './contracts';
import { isTeamTextInput, teamApprovalDigest, type TeamSendProvenance, type TeamTextInput } from './delivery';
import { TeamPolicy, type TeamPolicyRuntime } from './policy';
import { TeamPolicyStore, type TeamAuthority, type TeamPrincipal } from './policy-store';
import { TeamCoordinatorRepository } from './repository';

const DAY_MS = 86_400_000;
const conflict = () => new Error('Coordinator approval conflict');
const unavailable = () => new Error('Coordinator approval unavailable');

export interface ApprovalDecision {
  mutationId: string;
  expectedRevision: number;
  decision: 'approve' | 'reject';
}

interface ApprovalContext {
  purpose: string;
  instructionIds?: readonly string[];
}

interface ApprovalRow {
  digest: string;
  purpose: string;
  instructions: string;
  proposed_at: number;
  expires_at: number;
  resolution: 'approved' | 'rejected' | null;
  mutation_id: string | null;
  resolved_by: string | null;
  resolved_at: number | null;
  revoked_at: number | null;
}

function receipt(id: string, row: ApprovalRow, resolutionOnly = false) {
  const revoked = !resolutionOnly && row.revoked_at !== null;
  return { id, digest: row.digest, expiresAt: row.expires_at,
    state: revoked ? 'revoked' as const : row.resolution ?? 'pending' as const,
    revision: revoked ? 2 : row.resolution === null ? 0 : 1,
    resolvedAt: row.resolved_at, resolvedBy: row.resolved_by, revokedAt: revoked ? row.revoked_at : null };
}

function sameBinding(a: RecipientBinding, b: RecipientBinding): boolean {
  return a.brandId === b.brandId && a.jid === b.jid && a.contactId === b.contactId
    && a.rawContactId === b.rawContactId && a.aliasId === b.aliasId && a.identityVersion === b.identityVersion;
}

/** Internal exact-text approval receipts, not a sender. All callers supply authenticated principals and host-owned runtime. */
export class TeamApprovalStore {
  private readonly repository: TeamCoordinatorRepository;
  private readonly policyStore: TeamPolicyStore;
  private readonly policy: TeamPolicy;

  constructor(private readonly db: Database, authority: TeamAuthority, directory: ContactIdentityDirectory) {
    this.repository = new TeamCoordinatorRepository(db);
    this.policyStore = new TeamPolicyStore(db, authority, directory);
    this.policy = new TeamPolicy(this.policyStore, this.repository, directory);
    migrateApprovalSchema(db);
  }

  propose(actor: TeamPrincipal, input: TeamTextInput, context: ApprovalContext, runtime: TeamPolicyRuntime) {
    if (actor.role !== 'coordinator' || !this.policyStore.isTrustedPrincipal(actor)) throw unavailable();
    const digest = this.digest(input);
    const { purpose } = context;
    const ids = context.instructionIds ?? [];
    if (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 200 || !Array.isArray(ids)
      || ids.length > 100 || !Array.from(ids).every(isTeamCoordinatorId) || new Set(ids).size !== ids.length) throw unavailable();
    const instructions = JSON.stringify((ids as readonly string[]).toSorted((a, b) => a < b ? -1 : a > b ? 1 : 0));
    return sqliteTransaction(this.db, 'immediate', () => {
      const prior = this.read(input);
      if (prior) {
        if (prior.digest !== digest || prior.purpose !== purpose || prior.instructions !== instructions) throw conflict();
        return receipt(input.team.approvalId, prior);
      }
      const { team, expiresAt } = input;
      const latest = this.latestSource(input);
      if (latest && (input.sourceRevision <= latest.source_revision || latest.project_id !== team.projectId
        || latest.objective_id !== team.objectiveId || latest.task_id !== team.taskId)) throw conflict();
      if (!this.current(input, { purpose, instructionIds: ids }, runtime)) throw unavailable();
      const insert = this.db.query(`
        INSERT INTO tc_approvals (workspace_id, project_id, objective_id, task_id, approval_id, source_id,
          source_revision, digest, purpose, instructions, proposed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(team.workspaceId, team.projectId, team.objectiveId, team.taskId, team.approvalId, input.sourceId,
        input.sourceRevision, digest, purpose, instructions, runtime.now, expiresAt);
      if (insert.changes !== 1) throw conflict();
      return receipt(team.approvalId, this.exact(input, digest));
    });
  }

  decide(actor: TeamPrincipal, input: TeamTextInput, change: ApprovalDecision, runtime: TeamPolicyRuntime) {
    this.requireOwner(actor);
    const digest = this.digest(input);
    if (!isTeamCoordinatorId(change.mutationId) || !isEpochMillis(runtime.now) || change.expectedRevision !== 0
      || (change.decision !== 'approve' && change.decision !== 'reject')) throw conflict();
    const resolution = change.decision === 'approve' ? 'approved' : 'rejected';
    return sqliteTransaction(this.db, 'immediate', () => {
      const prior = this.exact(input, digest);
      if (prior.mutation_id === change.mutationId && prior.resolution === resolution && prior.resolved_by === actor.actorId) {
        return receipt(input.team.approvalId, prior, true);
      }
      if (prior.resolution !== null) throw conflict();
      if (this.db.query('SELECT 1 FROM tc_approvals WHERE workspace_id=? AND mutation_id=?')
        .get(input.team.workspaceId, change.mutationId) !== null) throw conflict();
      if (runtime.now < prior.proposed_at
        || (resolution === 'approved' && (!this.isLatestSource(input) || !this.current(input, this.context(prior), runtime)))) throw unavailable();
      const update = this.db.query(`
        UPDATE tc_approvals SET resolution=?, mutation_id=?, resolved_by=?, resolved_at=?
        WHERE workspace_id=? AND approval_id=? AND resolution IS NULL
      `).run(resolution, change.mutationId, actor.actorId, runtime.now, input.team.workspaceId, input.team.approvalId);
      if (update.changes !== 1) throw conflict();
      return receipt(input.team.approvalId, this.exact(input, digest), true);
    });
  }

  revoke(actor: TeamPrincipal, input: TeamTextInput, expectedRevision: number, now: number) {
    this.requireOwner(actor);
    const digest = this.digest(input);
    if (expectedRevision !== 1 || !isEpochMillis(now)) throw conflict();
    return sqliteTransaction(this.db, 'immediate', () => {
      const prior = this.exact(input, digest);
      if (prior.resolution !== 'approved' || prior.resolved_by !== actor.actorId
          || prior.resolved_at === null || now < prior.resolved_at) throw conflict();
      if (prior.revoked_at !== null) return receipt(input.team.approvalId, prior);
      const update = this.db.query(`
        UPDATE tc_approvals SET revoked_at=? WHERE workspace_id=? AND approval_id=? AND revoked_at IS NULL
      `).run(now, input.team.workspaceId, input.team.approvalId);
      if (update.changes !== 1) throw conflict();
      return receipt(input.team.approvalId, this.exact(input, digest));
    });
  }

  /** For owner review only. Resolve trusted material on this store's existing read snapshot. */
  readPendingPreview(actor: TeamPrincipal, projectId: string, approvalId: string, now: number,
    resolve: (db: Database) => { input: TeamTextInput; runtime: Omit<TeamPolicyRuntime, 'now'> } | undefined) {
    if (actor.role !== 'owner' || !this.policyStore.isTrustedPrincipal(actor)
      || ![projectId, approvalId].every(isTeamCoordinatorId) || !isEpochMillis(now)) return undefined;
    return sqliteTransaction(this.db, 'deferred', () => {
      const proposal = resolve(this.db);
      if (!proposal) return undefined;
      const { input, runtime } = proposal;
      // The preview never exposes inbox context. Quoted text cannot be reviewed here.
      if (!this.isScopedText(input) || input.replyToMessageId !== undefined || input.team.projectId !== projectId
        || input.team.approvalId !== approvalId) return undefined;

      const row = this.read(input);
      if (!row || row.resolution !== null || row.revoked_at !== null || now < row.proposed_at
        || row.expires_at !== input.expiresAt) return undefined;
      const digest = teamApprovalDigest(input);
      if (row.digest !== digest || !this.isLatestSource(input)
        || !this.current(input, this.context(row), { ...runtime, now })) return undefined;
      return { id: approvalId, revision: 0 as const, digest, expiresAt: row.expires_at,
        recipientMemberId: input.team.memberId, text: input.text };
    });
  }

  /** Bounded catalog of exact, currently reviewable proposals. Cursor scans candidates, not merely visible results. */
  listPendingPreviews(actor: TeamPrincipal, projectId: string, now: number, after: string | undefined, limit: number,
    canRead: (db: Database) => boolean,
    resolve: (approvalId: string, db: Database) => { input: TeamTextInput; runtime: Omit<TeamPolicyRuntime, 'now'> } | undefined) {
    if (actor.role !== 'owner' || !this.policyStore.isTrustedPrincipal(actor) || !isTeamCoordinatorId(projectId)
      || !isEpochMillis(now) || (after !== undefined && !isTeamCoordinatorId(after))
      || !Number.isInteger(limit) || limit < 1 || limit > 20) return undefined;
    return sqliteTransaction(this.db, 'deferred', () => {
      if (!Object.is(canRead(this.db), true) || !this.db.query('SELECT 1 FROM tc_projects WHERE workspace_id=? AND project_id=?').get(actor.workspaceId, projectId)) return undefined;
      const rows = this.db.query<{approval_id:string; task_id:string}, [string,string,string,number,number,number]>(`
        SELECT approval_id,task_id FROM tc_approvals
        WHERE workspace_id=? AND project_id=? AND approval_id>? AND resolution IS NULL
          AND revoked_at IS NULL AND proposed_at<=? AND expires_at>?
        ORDER BY approval_id LIMIT ?
      `).all(actor.workspaceId, projectId, after ?? '', now, now, limit + 1);
      const items = rows.slice(0, limit).flatMap(row => {
        const preview = this.readPendingPreview(actor, projectId, row.approval_id, now, db => resolve(row.approval_id, db));
        return preview ? [{...preview, taskId:row.task_id}] : [];
      });
      return {items, nextCursor: rows.length > limit ? (rows[limit-1]?.approval_id ?? null) : null};
    });
  }

  /** Advisory on its own. At network start use the transaction's DB with the other effect fences. */
  readApproved(input: TeamTextInput, runtime: TeamPolicyRuntime) {
    try {
      const digest = this.digest(input);
      return sqliteTransaction(this.db, 'deferred', () => {
        const row = this.exact(input, digest);
        return row.resolution === 'approved' && row.resolved_by === this.policyStore.authority.ownerId
          && row.resolved_at !== null && row.resolved_at <= runtime.now && row.revoked_at === null
          && this.isLatestSource(input) && this.current(input, this.context(row), runtime)
          ? receipt(input.team.approvalId, row) : undefined;
      });
    } catch {
      return undefined;
    }
  }

  /** Approved evidence for the network-start fence, keyed by provenance alone: the intent text is
   * never reconstructed here; the caller compares the stored digest against the queued intent. */
  readApprovedEvidence(team: TeamSendProvenance, now: number) {
    try {
      if (!isEpochMillis(now) || team.workspaceId !== this.policyStore.authority.workspaceId) return undefined;
      const row = this.db.query<ApprovalRow & { source_id: string; source_revision: number }, [string, string, string, string, string]>(`
        SELECT digest,purpose,instructions,proposed_at,expires_at,resolution,mutation_id,resolved_by,resolved_at,revoked_at,source_id,source_revision
        FROM tc_approvals WHERE workspace_id=? AND project_id=? AND objective_id=? AND task_id=? AND approval_id=?
      `).get(team.workspaceId, team.projectId, team.objectiveId, team.taskId, team.approvalId);
      if (!row || row.resolution !== 'approved' || row.resolved_by !== this.policyStore.authority.ownerId
        || row.resolved_at === null || row.resolved_at > now || row.revoked_at !== null
        || row.expires_at <= now || row.expires_at - now > DAY_MS) return undefined;
      const latest = this.db.query<{ source_revision: number }, [string, string]>(`
        SELECT source_revision FROM tc_approvals WHERE workspace_id=? AND source_id=?
        ORDER BY source_revision DESC LIMIT 1
      `).get(team.workspaceId, row.source_id);
      if (latest?.source_revision !== row.source_revision) return undefined;
      const context = this.context(row);
      return { digest: row.digest, expiresAt: row.expires_at, purpose: context.purpose,
        instructionIds: context.instructionIds ?? [] };
    } catch {
      return undefined;
    }
  }

  private current(input: TeamTextInput, context: ApprovalContext, runtime: TeamPolicyRuntime): boolean {
    const { team, expiresAt } = input;
    const authority = this.policyStore.authority;
    if (!isEpochMillis(runtime.now) || expiresAt <= runtime.now || expiresAt - runtime.now > DAY_MS
      || !runtime.delivery || !Object.is(runtime.delivery.initiating, false) || runtime.delivery.lastInboundAt === null
      || !isEpochMillis(runtime.delivery.lastInboundAt) || runtime.delivery.lastInboundAt > runtime.now
      || runtime.now - runtime.delivery.lastInboundAt >= DAY_MS) return false;
    const deadline = this.repository.getTask(team, team.taskId)?.dueAt;
    const grant = this.policyStore.readGrant(team, team.grantId);
    const enrollment = this.policyStore.readEnrollment(team, team.memberId);
    if (!grant || expiresAt > grant.endsAt || (deadline !== null && deadline !== undefined && expiresAt > deadline)
      || !enrollment || enrollment.consentGeneration !== team.consentGeneration
      || !sameBinding(enrollment.binding, input.recipientBinding)) return false;
    const verdict = this.policy.evaluate({ workspaceId: team.workspaceId, actorId: authority.coordinatorId, role: 'coordinator' },
      { ...team, ...context, policyRevision: input.policyRevision, expectedTaskRevision: team.taskRevision, expiresAt }, runtime);
    return verdict.decision === 'approval_required' || verdict.decision === 'eligible';
  }

  private context(row: ApprovalRow): ApprovalContext {
    const ids: unknown = JSON.parse(row.instructions);
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every(isTeamCoordinatorId)) throw unavailable();
    return { purpose: row.purpose, instructionIds: ids };
  }

  private isScopedText(input: TeamTextInput): boolean {
    const authority = this.policyStore.authority;
    return isTeamTextInput(input) && input.team.workspaceId === authority.workspaceId
      && input.team.transportAccountId === authority.transportAccountId && input.recipientBinding.brandId === authority.brandId
      && input.team.approvalRevision === 1;
  }

  private digest(input: TeamTextInput): string {
    if (!this.isScopedText(input)) throw unavailable();
    return teamApprovalDigest(input);
  }

  private latestSource(input: TeamTextInput) {
    return this.db.query<{
      source_revision: number; project_id: string; objective_id: string; task_id: string;
    }, [string, string]>(`
      SELECT source_revision, project_id, objective_id, task_id FROM tc_approvals
      WHERE workspace_id=? AND source_id=? ORDER BY source_revision DESC LIMIT 1
    `).get(input.team.workspaceId, input.sourceId);
  }

  private isLatestSource(input: TeamTextInput): boolean {
    return this.latestSource(input)?.source_revision === input.sourceRevision;
  }

  private read(input: TeamTextInput): ApprovalRow | null {
    const { team } = input;
    return this.db.query<ApprovalRow, [string, string, string, string, string]>(`
      SELECT digest,purpose,instructions,proposed_at,expires_at,resolution,mutation_id,resolved_by,resolved_at,revoked_at
      FROM tc_approvals WHERE workspace_id=? AND project_id=? AND objective_id=? AND task_id=? AND approval_id=?
    `).get(team.workspaceId, team.projectId, team.objectiveId, team.taskId, team.approvalId);
  }

  private exact(input: TeamTextInput, digest: string): ApprovalRow {
    const row = this.read(input);
    if (!row || row.digest !== digest || row.expires_at !== input.expiresAt) throw unavailable();
    return row;
  }

  private requireOwner(actor: TeamPrincipal): void {
    if (actor.role !== 'owner' || !this.policyStore.isTrustedPrincipal(actor)) throw new Error('Approval requires the authenticated owner');
  }
}
