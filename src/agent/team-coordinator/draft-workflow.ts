import type { Database } from 'bun:sqlite';
import { isTeamCoordinatorId } from './contracts';
import {
  TeamDraftRequestConflict, TeamDraftRequestReceipts, TeamDraftRequestUnavailable,
  type DraftReviewArtifact,
} from './draft-request-receipts';
import type { ObjectiveDraftPlanner, PreparedDraftReviewContext, TrustedObjectiveDraftContext } from './planner';

type Owner = Readonly<{ workspaceId: string; actorId: string }>;
type OwnerProject = Owner & Readonly<{ projectId: string }>;
type CheckCurrent = (scope: OwnerProject, prepared: PreparedDraftReviewContext, db: Database) => boolean;

export type DraftWorkflowResult =
  | { status: 'completed'; artifact: DraftReviewArtifact }
  | { status: 'pending' | 'failed' | 'uncertain' };

/** Slot availability at propose time; unavailable carries the operator-facing reason. */
export type DraftAvailability = { available: true } | { available: false; reason: string };

/**
 * Typed refusal for a new draft request while the draft slot is unavailable.
 * Raised before any receipt is reserved, so the request ID stays usable once
 * the slot is configured; stored outcomes still replay without a live slot.
 */
export class TeamDraftSlotUnavailable extends Error {
  constructor(readonly reason: string) {
    super('Objective draft generation is unavailable');
    this.name = 'TeamDraftSlotUnavailable';
  }
}

function receiptOperation<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof TeamDraftRequestConflict || error instanceof TeamDraftRequestUnavailable) throw error;
    throw new TeamDraftRequestUnavailable();
  }
}

/**
 * Host-only composition. The host authenticates the requesting owner and supplies project
 * facts, and checks that they remain current in the provided SQLite snapshot.
 * This produces an unconfirmed review, never an approval or an activation.
 *
 * #258 slice 12: the workflow is owner-agnostic — each proposal's receipts
 * are keyed to its own principal (the requesting owner), so two owners'
 * drafts, fences, and replays never share an owner partition. The host's
 * checkCurrent callback remains the authority that the principal may draft
 * against the project at reserve and release time.
 */
export class TeamDraftWorkflow {
  constructor(private readonly db: Database, private readonly planner: ObjectiveDraftPlanner,
    private readonly checkCurrent: CheckCurrent,
    private readonly draftAvailability: () => DraftAvailability = () => ({ available: true })) {}

  async propose(context: TrustedObjectiveDraftContext, requestId: string, request: unknown): Promise<DraftWorkflowResult> {
    if (!isTeamCoordinatorId(requestId)) throw new TypeError('Invalid draft request ID');
    const prepared = this.planner.prepareObjective(context, request);
    const facts = prepared.reviewContext;
    const owner: Owner = { workspaceId: facts.principal.workspaceId, actorId: facts.principal.id };
    if (!isTeamCoordinatorId(owner.workspaceId) || !isTeamCoordinatorId(owner.actorId)
      || facts.project.workspaceId !== owner.workspaceId || this.db.inTransaction) {
      throw new TeamDraftRequestUnavailable();
    }

    // Own the callback for this exact preparation. Concurrent requests never replace its facts.
    const receipts = receiptOperation(() => new TeamDraftRequestReceipts(this.db, owner,
      (scope, transaction) => this.checkCurrent(scope, facts, transaction)));
    const key = { requestId, projectId: facts.project.id, requestDigest: prepared.requestDigest };
    // A stored outcome replays without a live slot; only a genuinely new
    // request demands one, and its refusal reserves no receipt.
    if (!receiptOperation(() => receipts.existing(key))) {
      const availability = this.draftAvailability();
      if (!availability.available) throw new TeamDraftSlotUnavailable(availability.reason);
    }
    const reservation = receiptOperation(() => receipts.reserve(key));
    if (!reservation.took) {
      if (reservation.status !== 'completed') return { status: reservation.status };
      const artifact = receiptOperation(() => receipts.readDraftReview(key, facts));
      if (!artifact) throw new TeamDraftRequestUnavailable();
      return { status: 'completed', artifact };
    }

    const finish = (status: 'failed' | 'uncertain'): DraftWorkflowResult => {
      receiptOperation(() => receipts.finish(key, reservation.fence, { status, receiptHash: null }));
      return { status };
    };
    let proposal: Awaited<ReturnType<ObjectiveDraftPlanner['proposePreparedObjective']>>;
    try {
      proposal = await this.planner.proposePreparedObjective(prepared);
    } catch {
      return finish('uncertain');
    }
    if (proposal.status === 'deferred') {
      return finish(proposal.reason === 'model_unavailable' ? 'uncertain' : 'failed');
    }
    const artifact = receiptOperation(() =>
      receipts.completeWithDraftReview(key, reservation.fence, facts, proposal.draft));
    return { status: 'completed', artifact };
  }
}
