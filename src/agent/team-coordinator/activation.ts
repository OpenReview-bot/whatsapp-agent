/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { ContactIdentityDirectory } from '../../identity/contact-directory';
import {
  activationHash, decodeReceipt, ObjectiveActivationError, parseActivatedInput, readScope, stageProjection,
  type ActivateObjectiveInput, type ActivationReceipt, type StageDraftInput,
} from './activation-contracts';
import { migrateActivationSchema } from './activation-schema';
import { isEpochMillis, type Criterion, type TaskScope } from './contracts';
import { requireCoordinatorForeignKeys } from './schema';
import { isRevision, TeamPolicyStore, type TeamAuthority, type TeamPrincipal } from './policy-store';
import { TeamCoordinatorRepository } from './repository';

interface DraftRow {
  project_id: string;
  objective_id: string;
  version: number;
  preview_hash: string;
  task_keys: string;
  has_dependencies: 0 | 1;
  receipt: string | null;
}

interface ActivationResult {
  status: 'committed' | 'replayed';
  receipt: ActivationReceipt;
}

function taskMutationMetadata(actorId: string, occurredAt: number) {
  return { mutationId: crypto.randomUUID(), actorId, occurredAt, outboxId: crypto.randomUUID() };
}

/** Read the workspace/project policy authority using the supplied active SQLite transaction, not the activation request or grant. */
export type CurrentPolicyRevision = (scope: Readonly<Pick<TaskScope, 'workspaceId' | 'projectId'>>, db: Database) => number | null;

export class ObjectiveActivationStore {
  private readonly tasks: TeamCoordinatorRepository;
  private readonly policy: TeamPolicyStore;

  constructor(private readonly db: Database, authority: TeamAuthority,
    private readonly directory: ContactIdentityDirectory, private readonly currentPolicyRevision: CurrentPolicyRevision) {
    this.tasks = new TeamCoordinatorRepository(db);
    this.policy = new TeamPolicyStore(db, authority, directory);
    migrateActivationSchema(db);
  }

  /** The objective core row is an inert scope reservation until an owner activation receipt exists. */
  stageDraft(actor: TeamPrincipal, input: StageDraftInput): { version: number; previewHash: string } {
    this.requireOwner(actor, input);
    const scope = readScope(input);
    const projection = stageProjection(input, actor.actorId);
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.readDraft(input);
      if (current?.receipt) throw new ObjectiveActivationError('already_activated');
      if ((current?.version ?? 0) !== input.expectedVersion || input.expectedVersion === Number.MAX_SAFE_INTEGER) {
        throw new ObjectiveActivationError('stale_draft');
      }
      const version = input.expectedVersion + 1;
      const previewHash = activationHash([scope, input.draftId, version, projection, actor.actorId]);
      const payload: [number, string, string, number] = [version, previewHash, JSON.stringify(projection.taskKeys), Number(projection.hasDependencies)];
      if (current === null) {
        this.tasks.createObjective(scope);
        this.db.query(`
          INSERT INTO tc_objective_drafts
            (workspace_id, project_id, objective_id, draft_id, version, preview_hash, task_keys, has_dependencies)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(scope.workspaceId, scope.projectId, scope.objectiveId, input.draftId, ...payload);
      } else {
        const altered = this.db.query(`
          UPDATE tc_objective_drafts SET version=?, preview_hash=?, task_keys=?, has_dependencies=?
          WHERE workspace_id=? AND project_id=? AND objective_id=? AND draft_id=? AND version=? AND receipt IS NULL
        `).run(...payload, scope.workspaceId, scope.projectId, scope.objectiveId, input.draftId, input.expectedVersion);
        if (altered.changes !== 1) throw new ObjectiveActivationError('stale_draft');
      }
      return { version, previewHash };
    });
  }

  /** The production boundary must supply an authenticated owner and a trusted clock; this never dispatches an effect. */
  activate(actor: TeamPrincipal, value: unknown, now: number): ActivationResult {
    const input = parseActivatedInput(value);
    this.requireOwner(actor, input);
    if (!isEpochMillis(now)) throw new ObjectiveActivationError('invalid_confirmation');
    return sqliteTransaction(this.db, 'immediate', () => {
      const digest = activationHash([input, actor.actorId]);
      const replay = this.tryReplay(input, actor.actorId, digest);
      if (replay !== null) return { status: 'replayed', receipt: replay };
      this.requireExactDraft(input);
      this.requireCurrentPolicy(input);
      this.requireCurrentGrant(input, now);
      const receipt = this.createTasks(actor, input, now);
      const saved = this.db.query(`
        UPDATE tc_objective_drafts SET activation_key=?, activation_digest=?, receipt=?
        WHERE workspace_id=? AND project_id=? AND objective_id=? AND draft_id=? AND version=? AND receipt IS NULL
      `).run(input.idempotencyKey, digest, JSON.stringify(receipt), input.workspaceId, input.projectId, input.objectiveId,
        input.draftId, input.expectedVersion);
      if (saved.changes !== 1) throw new ObjectiveActivationError('stale_draft');
      return { status: 'committed', receipt };
    });
  }

  private requireOwner(actor: TeamPrincipal, scope: Pick<TaskScope, 'workspaceId' | 'projectId'>): void {
    requireCoordinatorForeignKeys(this.db);
    if (actor.role !== 'owner' || actor.workspaceId !== scope.workspaceId || !this.policy.isTrustedPrincipal(actor)) {
      throw new ObjectiveActivationError('owner_required');
    }
  }

  private readDraft(input: TaskScope & { draftId: string }): DraftRow | null {
    const row = this.db.query<DraftRow, [string, string]>(`
      SELECT project_id, objective_id, version, preview_hash, task_keys, has_dependencies, receipt
      FROM tc_objective_drafts WHERE workspace_id=? AND draft_id=?
    `).get(input.workspaceId, input.draftId);
    if (!row || (row.project_id === input.projectId && row.objective_id === input.objectiveId)) return row;
    throw new ObjectiveActivationError('draft_not_found');
  }

  private tryReplay(input: ActivateObjectiveInput, actorId: string, digest: string): ActivationReceipt | null {
    const row = this.db.query<{ activation_digest: string; receipt: string }, [string, string]>(`
      SELECT activation_digest, receipt FROM tc_objective_drafts WHERE workspace_id=? AND activation_key=?
    `).get(input.workspaceId, input.idempotencyKey);
    if (!row) return null;
    if (row.activation_digest !== digest) throw new ObjectiveActivationError('idempotency_conflict');
    return decodeReceipt(row.receipt, input, actorId);
  }

  private requireExactDraft(input: ActivateObjectiveInput): void {
    const draft = this.readDraft(input);
    if (!draft) throw new ObjectiveActivationError('draft_not_found');
    if (draft.receipt !== null) throw new ObjectiveActivationError('already_activated');
    if (draft.version !== input.expectedVersion || draft.preview_hash !== input.previewHash) {
      throw new ObjectiveActivationError('stale_draft');
    }
    if (draft.has_dependencies === 1) throw new ObjectiveActivationError('dependencies_pending');
    const keys: unknown = JSON.parse(draft.task_keys);
    if (!Array.isArray(keys) || keys.length !== input.tasks.length || !input.tasks.every(task => keys.includes(task.key))) {
      throw new ObjectiveActivationError('invalid_confirmation');
    }
  }

  private requireCurrentPolicy(input: ActivateObjectiveInput): void {
    let current: number | null;
    try {
      current = this.currentPolicyRevision({ workspaceId: input.workspaceId, projectId: input.projectId }, this.db);
    } catch {
      throw new ObjectiveActivationError('policy_not_current');
    }
    if (!isRevision(current) || current !== input.policyRevision) throw new ObjectiveActivationError('policy_not_current');
  }

  private requireCurrentGrant(input: ActivateObjectiveInput, now: number): void {
    const grant = this.policy.readGrant(input, input.grantId);
    if (!grant || grant.ownerId !== this.policy.authority.ownerId || grant.revision !== input.expectedGrantRevision
      || grant.policyRevision !== input.policyRevision || grant.revokedAt !== null || grant.mode === 'paused'
      || now < grant.startsAt || now >= grant.endsAt) {
      throw new ObjectiveActivationError('grant_not_current');
    }
    for (const assigneeId of new Set(input.tasks.map(task => task.assigneeId))) {
      const enrollment = this.policy.readEnrollment(input, assigneeId);
      if (!grant.memberIds.includes(assigneeId) || !enrollment?.active
        || enrollment.transportAccountId !== this.policy.authority.transportAccountId
        || !grant.memberConsent.some(member => member.memberId === assigneeId && member.contactId === enrollment.binding.contactId
          && member.generation === enrollment.consentGeneration)) {
        throw new ObjectiveActivationError('member_not_granted');
      }
      try {
        const jid = this.directory.revalidateRecipient(enrollment.binding);
        if (!this.directory.resolve({ brandId: this.policy.authority.brandId, jid })?.verified) {
          throw new ObjectiveActivationError('member_not_granted');
        }
      } catch {
        throw new ObjectiveActivationError('member_not_granted');
      }
    }
  }

  private createTasks(actor: TeamPrincipal, input: ActivateObjectiveInput, now: number): ActivationReceipt {
    const scope = readScope(input);
    const tasks = input.tasks.map(approved => {
      const taskId = crypto.randomUUID();
      const criteria: Criterion[] = approved.criteria.map(criterion => ({
        ...scope, id: criterion.criterionId, taskId, verification: criterion.verification, reviewerId: actor.actorId,
      }));
      this.tasks.commitTask({ ...taskMutationMetadata(actor.actorId, now), kind: 'create', criteria, task: {
        ...scope, id: taskId, assigneeId: approved.assigneeId, title: approved.title, dueAt: approved.dueAt,
        zone: input.zone, state: 'proposed', health: 'unknown', revision: 0, criteriaIds: criteria.map(criterion => criterion.id),
      } });
      this.tasks.commitTask({ ...taskMutationMetadata(actor.actorId, now), ...scope, taskId, kind: 'transition', command: { kind: 'assign', expectedRevision: 0 } });
      return { key: approved.key, taskId, criteria: approved.criteria };
    });
    return {
      ...scope, draftId: input.draftId, version: input.expectedVersion, grantId: input.grantId,
      grantRevision: input.expectedGrantRevision, policyRevision: input.policyRevision, activatedBy: actor.actorId,
      activatedAt: now, objectiveTitle: input.objectiveTitle, tasks,
    };
  }
}
