import type { DraftProvider } from '../../ai/providers/draft';
import { isValidTimeZone } from '../../domain/zoned-time';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { AssigneeVerdict, ConsentedRosterScope, ConsentedRosterSource } from './consented-roster';
import { TeamDraftWorkflow, type DraftAvailability } from './draft-workflow';
import { ObjectiveDraftPlanner, type TrustedObjectiveDraftContext } from './planner';
import type { ProductionTeamCoordinatorHost } from './production-host';

type OwnerProject = Readonly<{ workspaceId: string; actorId: string; projectId: string }>;

/**
 * #258 slice 5: mount the objective-draft slot in the production coordinator
 * host. The host supplies the authenticated dashboard owner and project
 * authority; the slot supplies pinned single-shot drafting. The planner only
 * ever calls the slot, so the pinned-generation contract (one call, no
 * fallback, verified answering-model identity) holds end to end, and an
 * unavailable slot refuses new requests with its reason before any receipt
 * is reserved.
 *
 * #258 slice 11: draft assignees come only from the consented roster.
 * Admission reads the currently consented members, and the release check
 * re-verifies every admitted person inside the receipt transaction, so
 * consent revoked during the model wait holds the draft instead of naming
 * someone who no longer consents.
 *
 * #258 slice 12: admission and release fencing run inside the requesting
 * owner's roster partition. Any owner holding project authority may draft;
 * the roster only ever admits that owner's consented members, and the
 * release re-verification cannot borrow another owner's consent evidence.
 */
export interface ProductionDraftMount {
  readonly workflow: TeamDraftWorkflow;
  readonly resolveCurrentProject: (scope: OwnerProject) => TrustedObjectiveDraftContext | undefined;
  readonly draft: { readonly available: boolean; readonly provider: string; readonly modelId?: string };
  readonly consentedRoster: boolean;
}

/**
 * The workspace zone drafts are stamped with: the configured executive zone
 * when it is a valid IANA zone, else the process zone, else UTC. Always a
 * zone the planner admits, so a misconfigured zone never silently stamps a
 * draft with an unusable one.
 */
export function resolveDraftZone(configured: string | null | undefined): string {
  if (configured && isValidTimeZone(configured)) return configured;
  const processZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return processZone && isValidTimeZone(processZone) ? processZone : 'UTC';
}

function rosterScope(scope: OwnerProject): ConsentedRosterScope {
  return { workspaceId: scope.workspaceId, projectId: scope.projectId, ownerId: scope.actorId };
}

function slotAvailability(draft: DraftProvider): DraftAvailability {
  if (draft.available && draft.modelId) return { available: true };
  return {
    available: false,
    reason: draft.unavailableReason ?? 'the draft slot has no pinned model',
  };
}

/**
 * Builds the production draft mount, or undefined while the host has no
 * provisioned dashboard owner (setup still required). Draft facts are read
 * live per request: project authority from the host tables, the workspace
 * zone from `resolveZone`, and assignable people from the consented roster
 * when one is mounted — members whose recorded consent verifies at admission
 * time. Without a roster (no participant authorization bound), drafts keep
 * assignees unresolved with the honest `no_consented_members` reason rather
 * than naming people whose consent was never recorded.
 */
export function createProductionDraftMount(options: {
  host: ProductionTeamCoordinatorHost;
  draft: DraftProvider;
  resolveZone: () => string;
  roster?: ConsentedRosterSource;
}): ProductionDraftMount | undefined {
  const { host, draft, resolveZone, roster } = options;
  const owner = host.dashboardOwner;
  if (!owner) return undefined;
  const planner = new ObjectiveDraftPlanner({ modelId: draft.modelId ?? '', model: draft });
  // A refused release rolls its receipt transaction back, taking the audit
  // rows with it; refused verdicts are re-recorded once the transaction has
  // unwound so a held draft still leaves consent evidence behind.
  const pendingRefusalAudits: { scope: ConsentedRosterScope; verdicts: AssigneeVerdict[] }[] = [];
  const flushRefusalAudits = () => {
    if (!roster) return;
    for (const pending of pendingRefusalAudits.splice(0)) {
      try {
        roster.recordConsentAudit(pending.scope, pending.verdicts, 'draft_release');
      } catch {
        // The draft stays held either way; a failed audit write must not
        // turn a consent refusal into a release.
      }
    }
  };
  const workflow = new TeamDraftWorkflow(host.database, planner,
    (scope, prepared, db) => {
      if (!Object.is(host.hasProjectAuthority(scope, db), true) || prepared.project.zone !== resolveZone()) return false;
      if (!roster || prepared.allowedPersonIds.length === 0) return true;
      const verdicts = roster.verifyAssignees(rosterScope(scope), prepared.allowedPersonIds, db, 'draft_release');
      if (verdicts.every(verdict => verdict.consented)) return true;
      pendingRefusalAudits.push({ scope: rosterScope(scope), verdicts: verdicts.filter(verdict => !verdict.consented) });
      queueMicrotask(flushRefusalAudits);
      return false;
    },
    () => slotAvailability(draft));
  const resolveCurrentProject = (scope: OwnerProject): TrustedObjectiveDraftContext | undefined => {
    flushRefusalAudits();
    if (scope.workspaceId !== owner.workspaceId) return undefined;
    try {
      const facts = sqliteTransaction(host.database, roster ? 'immediate' : 'deferred', () => {
        if (!Object.is(host.hasProjectAuthority(scope, host.database), true)
          || host.database.query('SELECT 1 FROM tc_projects WHERE workspace_id=? AND project_id=?')
            .get(scope.workspaceId, scope.projectId) === null) return undefined;
        return { allowedPeople: roster ? roster.assignablePeople(rosterScope(scope), host.database) : [] };
      });
      if (!facts) return undefined;
      return {
        principal: { role: 'owner', id: scope.actorId, workspaceId: scope.workspaceId },
        project: { id: scope.projectId, workspaceId: scope.workspaceId, zone: resolveZone() },
        allowedPeople: facts.allowedPeople,
      };
    } catch {
      return undefined;
    }
  };
  return {
    workflow,
    resolveCurrentProject,
    draft: { available: draft.available, provider: draft.id, ...(draft.modelId ? { modelId: draft.modelId } : {}) },
    consentedRoster: roster !== undefined,
  };
}
