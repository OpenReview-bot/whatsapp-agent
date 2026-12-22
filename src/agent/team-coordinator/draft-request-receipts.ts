import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { isRecord, sqliteTransaction } from '../../domain/sqlite-values';
import { isTeamCoordinatorId } from './contracts';
import { projectDraftForReview, type DraftReviewProjection, type TrustedDraftReviewContext } from './draft-review-projection';
import { requireCoordinatorForeignKeys } from './schema';
import { runMigrations } from '../../persistence/sqlite/migrations';

type Owner = Readonly<{ workspaceId: string; actorId: string }>;
type Scope = Owner & Readonly<{ projectId: string }>;
type Grant = (scope: Scope, db: Database) => boolean;
export interface DraftRequestKey { projectId: string; requestId: string; requestDigest: string }
export type DraftRequestOutcome =
  | { status: 'completed'; receiptHash: string }
  | { status: 'failed' | 'uncertain'; receiptHash: null };
type Receipt = { status: 'pending'; receiptHash: null } | DraftRequestOutcome;
export type DraftRequestReservation =
  | { took: true; fence: string; status: 'pending'; receiptHash: null }
  | (Receipt & { took: false });

export interface DraftReviewArtifact {
  readonly artifactDigest: string;
  readonly review: DraftReviewProjection;
}

interface ArtifactRow { artifact_digest: string; review_json: string }
const MAX_ARTIFACT_BYTES = 24_000;

interface ReceiptRow {
  request_digest: string;
  fence_digest: string;
  status: string;
  receipt_hash: string | null;
}

const migration = `
  CREATE TABLE IF NOT EXISTS tc_draft_request_receipts (
    request_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
    fence_digest TEXT NOT NULL CHECK (length(fence_digest) = 64 AND fence_digest NOT GLOB '*[^0-9a-f]*'),
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'uncertain')),
    receipt_hash TEXT,
    CHECK (
      (status = 'completed' AND receipt_hash IS NOT NULL AND length(receipt_hash) = 64
        AND receipt_hash NOT GLOB '*[^0-9a-f]*')
      OR (status <> 'completed' AND receipt_hash IS NULL)
    ),
    PRIMARY KEY (workspace_id, project_id, owner_id, request_id),
    FOREIGN KEY (workspace_id, project_id) REFERENCES tc_projects(workspace_id, project_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tc_draft_review_artifacts (
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_id TEXT NOT NULL, request_id TEXT NOT NULL,
    artifact_digest TEXT NOT NULL CHECK (length(artifact_digest)=64 AND artifact_digest NOT GLOB '*[^0-9a-f]*'),
    review_json TEXT NOT NULL CHECK (length(CAST(review_json AS BLOB)) BETWEEN 1 AND 24000),
    PRIMARY KEY (workspace_id, project_id, owner_id, request_id),
    FOREIGN KEY (workspace_id, project_id, owner_id, request_id)
      REFERENCES tc_draft_request_receipts(workspace_id, project_id, owner_id, request_id)
  ) STRICT, WITHOUT ROWID;
`;

export class TeamDraftRequestConflict extends Error {
  constructor() {
    super('Draft request conflict');
    this.name = 'TeamDraftRequestConflict';
  }
}

export class TeamDraftRequestUnavailable extends Error {
  constructor() {
    super('Draft request unavailable');
    this.name = 'TeamDraftRequestUnavailable';
  }
}

const validDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

function checkKey(request: DraftRequestKey): void {
  if (!isTeamCoordinatorId(request.requestId) || !isTeamCoordinatorId(request.projectId) || !validDigest(request.requestDigest)) {
    throw new TypeError('Invalid draft request key');
  }
}

function terminal(status: unknown, receiptHash: unknown): DraftRequestOutcome | undefined {
  if (status === 'completed' && validDigest(receiptHash)) return { status, receiptHash };
  if ((status === 'failed' || status === 'uncertain') && receiptHash === null) return { status, receiptHash: null };
  return undefined;
}

function persistedReceipt(row: ReceiptRow): Receipt {
  if (row.status === 'pending' && row.receipt_hash === null) return { status: 'pending', receiptHash: null };
  const outcome = terminal(row.status, row.receipt_hash);
  if (!outcome) throw new TeamDraftRequestUnavailable();
  return outcome;
}

/**
 * A bounded server-owned receipt ledger. Its caller must first verify the dashboard owner
 * used to construct it. Receipt replay never loads a brief, review artifact or planner.
 * Pending is not a renewable lease: a losing/restarted process never reacquires its fence.
 */
export class TeamDraftRequestReceipts {
  private readonly owner: Owner;

  constructor(private readonly db: Database, owner: Owner, private readonly canPlanProject: Grant) {
    if (!isTeamCoordinatorId(owner.workspaceId) || !isTeamCoordinatorId(owner.actorId)) {
      throw new TypeError('Invalid trusted draft request owner');
    }
    this.owner = Object.freeze({ workspaceId: owner.workspaceId, actorId: owner.actorId });
    requireCoordinatorForeignKeys(db);
    runMigrations(db, 'team_coordinator.draft_requests', [{ version: 1, name: 'baseline', up: () => { db.exec(migration); } }]);
  }

  /**
   * Read-only lookup of an already-recorded receipt for this exact request.
   * Lets the workflow replay a stored outcome without first demanding a live
   * draft slot, while a conflicting digest still refuses as a conflict.
   */
  existing(request: DraftRequestKey): Receipt | undefined {
    checkKey(request);
    return this.withProject(request.projectId, (scope) => {
      const row = this.find(scope, request.requestId);
      if (!row) return undefined;
      if (row.request_digest !== request.requestDigest) throw new TeamDraftRequestConflict();
      return persistedReceipt(row);
    }, 'deferred');
  }

  reserve(request: DraftRequestKey): DraftRequestReservation {
    checkKey(request);
    return this.withProject(request.projectId, (scope) => {
      const row = this.find(scope, request.requestId);
      if (row) {
        if (row.request_digest !== request.requestDigest) throw new TeamDraftRequestConflict();
        return { ...persistedReceipt(row), took: false };
      }
      const fence = randomBytes(32).toString('hex');
      this.db.query(`
        INSERT INTO tc_draft_request_receipts
          (request_id, workspace_id, project_id, owner_id, request_digest, fence_digest, status, receipt_hash)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL)
      `).run(request.requestId, scope.workspaceId, scope.projectId, scope.actorId, request.requestDigest, sha256(fence));
      return { took: true, fence, status: 'pending', receiptHash: null };
    });
  }

  finish(request: DraftRequestKey, fence: string, outcome: DraftRequestOutcome): DraftRequestOutcome {
    checkKey(request);
    const requested = terminal(outcome.status, outcome.receiptHash);
    if (!validDigest(fence) || !requested) throw new TypeError('Invalid draft request finish');
    const fenceDigest = sha256(fence);

    return this.withProject(request.projectId, (scope) => {
      const row = this.find(scope, request.requestId);
      if (!row || row.request_digest !== request.requestDigest || row.fence_digest !== fenceDigest) {
        throw new TeamDraftRequestConflict();
      }
      const previous = persistedReceipt(row);
      if (previous.status !== 'pending') {
        if (previous.status === requested.status && previous.receiptHash === requested.receiptHash) return previous;
        throw new TeamDraftRequestConflict();
      }
      this.setTerminal(scope, request, fenceDigest, requested);
      return requested;
    });
  }

  /** Persist only the verified, unconfirmed review projected from the admitted request facts. */
  completeWithDraftReview(request: DraftRequestKey, fence: string, facts: TrustedDraftReviewContext,
    candidate: unknown): DraftReviewArtifact {
    checkKey(request);
    if (!validDigest(fence)) throw new TypeError('Invalid draft request fence');
    const fenceDigest = sha256(fence);
    return this.withProject(request.projectId, (scope) => {
      const row = this.find(scope, request.requestId);
      if (!row || row.request_digest !== request.requestDigest || row.fence_digest !== fenceDigest) {
        throw new TeamDraftRequestConflict();
      }
      if (!this.matchesFacts(scope, facts)) throw new TeamDraftRequestUnavailable();
      const review = projectDraftForReview(facts, candidate);
      if (!review) throw new TeamDraftRequestUnavailable();
      const bytes = JSON.stringify(review);
      if (Buffer.byteLength(bytes) > MAX_ARTIFACT_BYTES) throw new TeamDraftRequestUnavailable();
      const artifactDigest = sha256(bytes);
      const previous = persistedReceipt(row);
      if (previous.status !== 'pending') {
        if (previous.status !== 'completed' || previous.receiptHash !== artifactDigest
          || this.verifiedArtifactBytes(scope, request.requestId, artifactDigest) !== bytes) {
          throw new TeamDraftRequestConflict();
        }
        return { review, artifactDigest };
      }
      this.setTerminal(scope, request, fenceDigest, { status: 'completed', receiptHash: artifactDigest });
      const insert = this.db.query(`
        INSERT INTO tc_draft_review_artifacts (workspace_id, project_id, owner_id, request_id, artifact_digest, review_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(scope.workspaceId, scope.projectId, scope.actorId, request.requestId, artifactDigest, bytes);
      if (insert.changes !== 1) throw new TeamDraftRequestUnavailable();
      return { review, artifactDigest };
    });
  }

  /** Owner read only; current admitted facts can invalidate a still-immutable historical artifact. */
  readDraftReview(request: DraftRequestKey, facts: TrustedDraftReviewContext): DraftReviewArtifact | undefined {
    checkKey(request);
    return this.withProject(request.projectId, (scope) => {
      if (!this.matchesFacts(scope, facts)) return undefined;
      const row = this.find(scope, request.requestId);
      if (!row || row.request_digest !== request.requestDigest) return undefined;
      const receipt = persistedReceipt(row);
      if (receipt.status !== 'completed') return undefined;
      const bytes = this.verifiedArtifactBytes(scope, request.requestId, receipt.receiptHash);
      if (bytes === undefined) return undefined; // Legacy receipt-only completion.
      const candidate: unknown = JSON.parse(bytes);
      if (!isRecord(candidate) || !isRecord(candidate.provenance)) throw new TeamDraftRequestUnavailable();
      // Reuse projection validation with fixed placeholders for deliberately discarded source fields.
      const review = projectDraftForReview(facts, { ...candidate, questions: [],
        provenance: { ...candidate.provenance, modelId: 'persisted-review', attempts: 1, elapsedMs: 0 } });
      if (!review) return undefined;
      // Pre-slice-11 artifacts serialize tasks without assigneeReason; accept
      // that exact legacy serialization alongside the canonical one so stored
      // reviews keep replaying with the derived reason attached.
      const legacyBytes = JSON.stringify({
        ...review,
        tasks: review.tasks.map(task => ({
          key: task.key, title: task.title, assigneeId: task.assigneeId, dueAt: task.dueAt,
          deadlineSource: task.deadlineSource, unresolved: task.unresolved, suggestedCriteria: task.suggestedCriteria,
        })),
      });
      if (JSON.stringify(review) !== bytes && legacyBytes !== bytes) throw new TeamDraftRequestUnavailable();
      return { review, artifactDigest: receipt.receiptHash };
    }, 'deferred');
  }

  private matchesFacts(scope: Scope, facts: TrustedDraftReviewContext): boolean {
    return facts.principal.role === 'owner' && facts.principal.id === scope.actorId
      && facts.principal.workspaceId === scope.workspaceId && facts.project.workspaceId === scope.workspaceId
      && facts.project.id === scope.projectId;
  }

  private verifiedArtifactBytes(scope: Scope, requestId: string, digest: string): string | undefined {
    const row = this.db.query<ArtifactRow, [string, string, string, string]>(`
      SELECT artifact_digest, review_json FROM tc_draft_review_artifacts
      WHERE workspace_id=? AND project_id=? AND owner_id=? AND request_id=?
    `).get(scope.workspaceId, scope.projectId, scope.actorId, requestId);
    if (!row) return undefined;
    if (typeof row.review_json !== 'string' || Buffer.byteLength(row.review_json) > MAX_ARTIFACT_BYTES
      || row.artifact_digest !== digest || sha256(row.review_json) !== digest) throw new TeamDraftRequestUnavailable();
    return row.review_json;
  }

  private setTerminal(scope: Scope, request: DraftRequestKey, fenceDigest: string, requested: DraftRequestOutcome): void {
    const update = this.db.query(`
      UPDATE tc_draft_request_receipts SET status=?, receipt_hash=?
      WHERE request_id=? AND workspace_id=? AND project_id=? AND owner_id=?
        AND request_digest=? AND fence_digest=? AND status='pending'
    `).run(requested.status, requested.receiptHash, request.requestId, scope.workspaceId, scope.projectId,
      scope.actorId, request.requestDigest, fenceDigest);
    if (update.changes !== 1) throw new TeamDraftRequestConflict();
  }

  private withProject<T>(projectId: string, work: (scope: Scope) => T, mode: 'immediate' | 'deferred' = 'immediate'): T {
    // A nested savepoint can release a fence/receipt before its outer transaction commits.
    if (this.db.inTransaction) throw new TeamDraftRequestUnavailable();
    requireCoordinatorForeignKeys(this.db);
    return sqliteTransaction(this.db, mode, () => {
      const scope = Object.freeze({ ...this.owner, projectId });
      if (!Object.is(this.canPlanProject(scope, this.db), true)
        || this.db.query('SELECT 1 FROM tc_projects WHERE workspace_id=? AND project_id=?')
          .get(scope.workspaceId, scope.projectId) === null) throw new TeamDraftRequestUnavailable();
      return work(scope);
    });
  }

  private find(scope: Scope, id: string): ReceiptRow | null {
    return this.db.query<ReceiptRow, [string, string, string, string]>(`
      SELECT request_digest, fence_digest, status, receipt_hash FROM tc_draft_request_receipts
      WHERE workspace_id=? AND project_id=? AND owner_id=? AND request_id=?
    `).get(scope.workspaceId, scope.projectId, scope.actorId, id);
  }
}
