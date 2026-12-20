import type { Database } from 'bun:sqlite';
import type { AgentMode } from '../../domain/types';
import type { ContactIdentityDirectory } from '../../identity/contact-directory';
import type { TransportKind } from '../../transport/capabilities';
import { TeamApprovalStore } from './approval-store';
import { isEpochMillis } from './contracts';
import {
  createTeamDeliveryVerifier, isTeamSendProvenance,
  type LiveTeamDelivery, type TeamDeliveryVerifier, type TeamSendProvenance,
} from './delivery';
import { TeamPolicy } from './policy';
import { TeamPolicyStore, type TeamAuthority, type TeamMode } from './policy-store';
import { TeamCoordinatorRepository } from './repository';

/** Host-owned runtime facts for one team delivery decision. A proposal, inbound text or model
 * result must never supply these fields; the composition root sources them from trusted state
 * (see docs/architecture/team-follow-up-verifier-wiring-inventory.md for the per-fact sources). */
export interface TeamRuntimeFacts {
  projectMode: TeamMode;
  chatMode: AgentMode;
  usedActions: number;
  paused: boolean;
  risk: 'standard' | 'sensitive' | 'employment';
  delivery: {
    transport: TransportKind;
    transportAccountId: string;
    releaseApproved: boolean;
    recipientOptIn: boolean;
    humanEscalation: boolean;
    initiating: boolean;
    lastInboundAt: number | null;
    approvedTemplate: boolean;
  };
}

export interface TeamRuntimeFactsPort {
  readRuntimeFacts(team: TeamSendProvenance, db: Database, now: number): TeamRuntimeFacts | undefined;
}

export interface LiveTeamDeliveryDeps {
  authority: TeamAuthority;
  directory: ContactIdentityDirectory;
  facts: TeamRuntimeFactsPort;
  /** Host Team Coordinator connection to the main database file, opened with foreign keys on
   * (`ProductionTeamCoordinatorHost.database`). The send ledger's fenced handle runs with foreign
   * keys off (orphan-repair invariant), so Team Coordinator stores cannot construct over it; the
   * ledger fence transaction's write lock on the same file keeps Team Coordinator state stable
   * across the read, and the post-fence window matches any verifier's. */
  database: Database;
}

/** Reads the live delivery evidence for one team provenance at network start: approved evidence,
 * enrollment, grant, task and a fresh policy evaluation, all from current stored state.
 * Fails closed: any missing, stale or revoked evidence reads as no delivery. */
export function createLiveTeamDeliveryReader(deps: LiveTeamDeliveryDeps) {
  // Stores migrate their schemas on construction, so they are built once here: constructing them
  // inside the ledger fence transaction would collide with its write lock on the same file.
  const policyStore = new TeamPolicyStore(deps.database, deps.authority, deps.directory);
  const repository = new TeamCoordinatorRepository(deps.database);
  const approvals = new TeamApprovalStore(deps.database, deps.authority, deps.directory);
  const policy = new TeamPolicy(policyStore, repository, deps.directory);
  return (team: TeamSendProvenance, db: Database, now: number): LiveTeamDelivery | undefined => {
    try {
      if (!isTeamSendProvenance(team) || !isEpochMillis(now)
        || team.workspaceId !== deps.authority.workspaceId
        || team.transportAccountId !== deps.authority.transportAccountId) return undefined;
      const facts = deps.facts.readRuntimeFacts(team, db, now);
      if (!facts || !isEpochMillis(facts.delivery.lastInboundAt)) return undefined;
      const evidence = approvals.readApprovedEvidence(team, now);
      if (!evidence) { return undefined; }
      const enrollment = policyStore.readEnrollment(team, team.memberId);
      const grant = policyStore.readGrant(team, team.grantId);
      const task = repository.getTask(team, team.taskId);
      if (!enrollment || !grant || !task) return undefined;
      if (enrollment.consentGeneration !== team.consentGeneration
        || evidence.expiresAt > grant.endsAt
        || (task.dueAt !== null && task.dueAt !== undefined && evidence.expiresAt > task.dueAt)) return undefined;
      const verdict = policy.evaluate(
        { workspaceId: team.workspaceId, actorId: deps.authority.coordinatorId, role: 'coordinator' },
        { workspaceId: team.workspaceId, projectId: team.projectId, objectiveId: team.objectiveId,
          taskId: team.taskId, expectedTaskRevision: team.taskRevision, memberId: team.memberId,
          enrollmentRevision: team.enrollmentRevision, grantId: team.grantId, grantRevision: team.grantRevision,
          policyRevision: grant.policyRevision, action: team.action, purpose: evidence.purpose,
          instructionIds: evidence.instructionIds, expiresAt: evidence.expiresAt },
        { now, policyRevision: grant.policyRevision, projectMode: facts.projectMode, chatMode: facts.chatMode,
          usedActions: facts.usedActions, paused: facts.paused, risk: facts.risk, delivery: facts.delivery });
      if (verdict.decision !== 'eligible' && verdict.decision !== 'approval_required') return undefined;
      return {
        team: { ...team, taskRevision: task.revision, enrollmentRevision: enrollment.revision,
          consentGeneration: enrollment.consentGeneration, grantRevision: grant.revision, approvalRevision: 1 },
        binding: enrollment.binding,
        approvedDigest: evidence.digest,
        expiresAt: evidence.expiresAt,
        policyRevision: grant.policyRevision,
        decision: verdict.decision,
        reply: {
          transport: facts.delivery.transport,
          transportAccountId: facts.delivery.transportAccountId,
          lastInboundAt: facts.delivery.lastInboundAt,
          releaseApproved: facts.delivery.releaseApproved,
          optedIn: facts.delivery.recipientOptIn,
          humanEscalation: facts.delivery.humanEscalation,
          initiating: facts.delivery.initiating,
        },
      };
    } catch {
      return undefined;
    }
  };
}

/** The production `verifyTeamDelivery` for `SendIntentService`: the live reader above composed
 * with the delivery fence in `delivery.ts` (eligible non-initiating Meta reply, exact provenance,
 * binding and approval digest). Baileys team delivery stays denied until the account-level
 * outbound gate (#257) and the unification ADR (docs/adr/0001) say otherwise. */
export function createProductionTeamDeliveryVerifier(deps: LiveTeamDeliveryDeps): TeamDeliveryVerifier {
  return createTeamDeliveryVerifier(createLiveTeamDeliveryReader(deps));
}
