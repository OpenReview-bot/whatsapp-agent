import type { Database } from 'bun:sqlite';
import { isRecord, sqliteTransaction } from '../../domain/sqlite-values';
import { runMigrations } from '../../persistence/sqlite/migrations';
import {
  assigneeReasonForRefusal, type ConsentedRosterScope, type ConsentedRosterSource,
} from './consented-roster';
import { isTeamCoordinatorId } from './contracts';
import { projectDraftForReview, type DraftReviewProjection } from './draft-review-projection';
import type { AssigneeReason } from './planner';
import { requireCoordinatorForeignKeys } from './schema';

type Owner = Readonly<{ workspaceId: string; actorId: string }>;
type Scope = Owner & Readonly<{ projectId: string }>;
type CanReadProject = (scope: Scope, db: Database) => boolean;

/**
 * #258 slice 11: the owner assignment flow for draft tasks whose assignee is
 * unresolved. Assignments live in an overlay keyed by the immutable review
 * artifact, never inside it: assigning re-verifies consent at assignment
 * time, and resolving re-verifies again, so consent revoked after drafting
 * or after assignment degrades the task to unresolved with the honest
 * reason instead of leaving a stale name on it.
 */
export class AssigneeNotConsented extends Error {
  constructor(readonly memberId: string, readonly reason: string) {
    super('Assignee has no recorded consent');
    this.name = 'AssigneeNotConsented';
  }
}

export class DraftAssignmentUnavailable extends Error {
  constructor() {
    super('Draft assignment unavailable');
    this.name = 'DraftAssignmentUnavailable';
  }
}

export interface ResolvedDraftTaskAssignment {
  readonly taskKey: string;
  readonly assigneeId: string | null;
  readonly source: 'model' | 'owner' | 'none';
  readonly reason: AssigneeReason;
}

export interface ResolvedDraftAssignments {
  readonly artifactDigest: string;
  readonly review: DraftReviewProjection;
  readonly assignments: ResolvedDraftTaskAssignment[];
}

interface ArtifactRow { artifact_digest: string; review_json: string }
interface OverlayRow { task_key: string; assignee_id: string | null }

const migration = `
  CREATE TABLE tc_draft_assignee_assignments (
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_id TEXT NOT NULL, request_id TEXT NOT NULL,
    task_key TEXT NOT NULL CHECK (task_key GLOB '[a-z]*' AND length(task_key) BETWEEN 1 AND 32),
    assignee_id TEXT,
    consent_generation INTEGER CHECK (consent_generation IS NULL OR consent_generation >= 1),
    assigned_at INTEGER NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    PRIMARY KEY (workspace_id, project_id, owner_id, request_id, task_key),
    FOREIGN KEY (workspace_id, project_id, owner_id, request_id)
      REFERENCES tc_draft_review_artifacts(workspace_id, project_id, owner_id, request_id)
  ) STRICT;
`;

export class DraftAssigneeAssignments {
  private readonly owner: Owner;

  constructor(private readonly db: Database, owner: Owner, private readonly canReadProject: CanReadProject) {
    if (!isTeamCoordinatorId(owner.workspaceId) || !isTeamCoordinatorId(owner.actorId)) {
      throw new TypeError('Invalid trusted draft assignment owner');
    }
    this.owner = Object.freeze({ workspaceId: owner.workspaceId, actorId: owner.actorId });
    requireCoordinatorForeignKeys(db);
    runMigrations(db, 'team_coordinator.draft_assignments', [{ version: 1, name: 'baseline', up: () => { db.exec(migration); } }]);
  }

  /**
   * Assigns (or unassigns with null) one draft task. A non-null assignee
   * must verify as consented in this same transaction; a refusal writes no
   * overlay row. Returns the fully resolved view after the write.
   */
  assign(
    scope: { projectId: string; requestId: string; taskKey: string },
    assigneeId: string | null,
    roster: ConsentedRosterSource,
  ): ResolvedDraftAssignments {
    if (!isTeamCoordinatorId(scope.projectId) || !isTeamCoordinatorId(scope.requestId)
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(scope.taskKey)
      || (assigneeId !== null && !isTeamCoordinatorId(assigneeId))) {
      throw new TypeError('Invalid draft assignment input');
    }
    // A refused assignment rolls its transaction back; the refusal verdict is
    // re-recorded afterwards so the audit shows the attempt, not just successes.
    let refused: { scope: Scope; memberId: string; reason: string } | undefined;
    try {
      return sqliteTransaction(this.db, 'immediate', () => {
      const full = this.requireScope(scope.projectId);
      const artifact = this.readArtifact(full, scope.requestId);
      if (!artifact.review.tasks.some(task => task.key === scope.taskKey)) throw new DraftAssignmentUnavailable();
      let consentGeneration: number | null = null;
      if (assigneeId !== null) {
        const [verdict] = roster.verifyAssignees(this.rosterScope(full), [assigneeId], this.db, 'owner_assignment');
        if (!verdict?.consented) {
          refused = { scope: full, memberId: assigneeId, reason: verdict?.reason ?? 'consent_unverified' };
          throw new AssigneeNotConsented(assigneeId, refused.reason);
        }
        consentGeneration = verdict.consentGeneration;
      }
      this.db.query(`
        INSERT INTO tc_draft_assignee_assignments
          (workspace_id, project_id, owner_id, request_id, task_key, assignee_id, consent_generation, assigned_at, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT (workspace_id, project_id, owner_id, request_id, task_key)
        DO UPDATE SET assignee_id=excluded.assignee_id, consent_generation=excluded.consent_generation,
          assigned_at=excluded.assigned_at, revision=tc_draft_assignee_assignments.revision+1
      `).run(full.workspaceId, full.projectId, full.actorId, scope.requestId, scope.taskKey,
        assigneeId, consentGeneration, Date.now());
      return this.resolveInTransaction(full, scope.requestId, roster, artifact);
      });
    } catch (error) {
      if (refused) {
        try {
          roster.recordConsentAudit(this.rosterScope(refused.scope),
            [{ memberId: refused.memberId, consented: false, reason: refused.reason, consentGeneration: null }],
            'owner_assignment');
        } catch {
          // The refusal stands regardless of the audit write.
        }
      }
      throw error;
    }
  }

  /** Owner read: the stored review with owner assignments applied and consent re-verified now. */
  resolve(scope: { projectId: string; requestId: string }, roster: ConsentedRosterSource): ResolvedDraftAssignments | undefined {
    if (!isTeamCoordinatorId(scope.projectId) || !isTeamCoordinatorId(scope.requestId)) return undefined;
    try {
      return sqliteTransaction(this.db, 'immediate', () => {
        const full = this.scopeOrUndefined(scope.projectId);
        if (!full) return undefined;
        const artifact = this.readArtifactOrUndefined(full, scope.requestId);
        if (!artifact) return undefined;
        return this.resolveInTransaction(full, scope.requestId, roster, artifact);
      });
    } catch {
      return undefined;
    }
  }

  /** #258 slice 12: consent checks run in this owner's roster partition only. */
  private rosterScope(scope: Scope): ConsentedRosterScope {
    return { workspaceId: scope.workspaceId, projectId: scope.projectId, ownerId: scope.actorId };
  }

  private scopeOrUndefined(projectId: string): Scope | undefined {
    const scope = Object.freeze({ ...this.owner, projectId });
    return Object.is(this.canReadProject(scope, this.db), true) ? scope : undefined;
  }

  private requireScope(projectId: string): Scope {
    const scope = this.scopeOrUndefined(projectId);
    if (!scope) throw new DraftAssignmentUnavailable();
    return scope;
  }

  private readArtifact(scope: Scope, requestId: string): { artifactDigest: string; review: DraftReviewProjection } {
    const artifact = this.readArtifactOrUndefined(scope, requestId);
    if (!artifact) throw new DraftAssignmentUnavailable();
    return artifact;
  }

  private readArtifactOrUndefined(scope: Scope, requestId: string): { artifactDigest: string; review: DraftReviewProjection } | undefined {
    const row = this.db.query<ArtifactRow, [string, string, string, string]>(`
      SELECT a.artifact_digest, a.review_json FROM tc_draft_review_artifacts a
      JOIN tc_draft_request_receipts r
        ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id AND r.owner_id=a.owner_id AND r.request_id=a.request_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.owner_id=? AND a.request_id=? AND r.status='completed'
    `).get(scope.workspaceId, scope.projectId, scope.actorId, requestId);
    if (!row) return undefined;
    const candidate: unknown = JSON.parse(row.review_json);
    if (!isRecord(candidate) || !isRecord(candidate.provenance) || !Array.isArray(candidate.tasks)
      || typeof candidate.zone !== 'string') return undefined;
    const people = new Set<string>();
    for (const task of candidate.tasks) {
      if (isRecord(task) && typeof task.assigneeId === 'string') people.add(task.assigneeId);
    }
    for (const overlay of this.readOverlay(scope, requestId)) {
      if (overlay.assignee_id) people.add(overlay.assignee_id);
    }
    // Reuse the review projection as the shape authority, with the artifact's
    // own scope facts; consent is judged separately below, never here.
    const review = projectDraftForReview({
      principal: { role: 'owner', id: scope.actorId, workspaceId: scope.workspaceId },
      project: { id: scope.projectId, workspaceId: scope.workspaceId, zone: candidate.zone },
      allowedPersonIds: [...people].slice(0, 30),
      desiredDueAt: typeof candidate.desiredDueAt === 'number' ? candidate.desiredDueAt : null,
      deadlineNotRequired: candidate.tasks.some(task => isRecord(task) && task.deadlineSource === 'owner_no_deadline'),
    }, { ...candidate, questions: [], provenance: { ...candidate.provenance, modelId: 'persisted-review', attempts: 1, elapsedMs: 0 } });
    return review ? { artifactDigest: row.artifact_digest, review } : undefined;
  }

  private readOverlay(scope: Scope, requestId: string): OverlayRow[] {
    return this.db.query<OverlayRow, [string, string, string, string]>(`
      SELECT task_key, assignee_id FROM tc_draft_assignee_assignments
      WHERE workspace_id=? AND project_id=? AND owner_id=? AND request_id=?
    `).all(scope.workspaceId, scope.projectId, scope.actorId, requestId);
  }

  private resolveInTransaction(
    scope: Scope,
    requestId: string,
    roster: ConsentedRosterSource,
    artifact: { artifactDigest: string; review: DraftReviewProjection },
  ): ResolvedDraftAssignments {
    const overlay = new Map(this.readOverlay(scope, requestId).map(row => [row.task_key, row.assignee_id]));
    const candidateIds = new Set<string>();
    for (const task of artifact.review.tasks) {
      const effective = overlay.has(task.key) ? overlay.get(task.key) ?? null : task.assigneeId;
      if (effective) candidateIds.add(effective);
    }
    const verdicts = new Map(
      roster.verifyAssignees(this.rosterScope(scope), [...candidateIds], this.db, 'assignment_resolution')
        .map(verdict => [verdict.memberId, verdict]),
    );
    const assignments: ResolvedDraftTaskAssignment[] = [];
    const tasks = artifact.review.tasks.map(task => {
      const ownerAssigned = overlay.has(task.key);
      const effective = ownerAssigned ? overlay.get(task.key) ?? null : task.assigneeId;
      const source: ResolvedDraftTaskAssignment['source'] = ownerAssigned ? 'owner' : effective ? 'model' : 'none';
      let assigneeId: string | null = effective;
      let reason: AssigneeReason;
      if (effective === null) {
        reason = ownerAssigned ? 'owner_unassigned' : task.assigneeReason;
      } else {
        const verdict = verdicts.get(effective);
        if (verdict?.consented) {
          reason = 'assigned';
        } else {
          assigneeId = null;
          reason = assigneeReasonForRefusal(verdict?.reason ?? null);
        }
      }
      assignments.push({ taskKey: task.key, assigneeId, source, reason });
      const rest = task.unresolved.filter(label => label !== 'assignee');
      const unresolved: typeof task.unresolved = assigneeId === null ? ['assignee', ...rest] : rest;
      return { ...task, assigneeId, assigneeReason: reason, unresolved };
    });
    return { artifactDigest: artifact.artifactDigest, review: { ...artifact.review, tasks }, assignments };
  }
}
