import type { DraftProvider } from '../../ai/providers/draft';
import { isValidTimeZone } from '../../domain/zoned-time';
import { sqliteTransaction } from '../../domain/sqlite-values';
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
 */
export interface ProductionDraftMount {
  readonly workflow: TeamDraftWorkflow;
  readonly resolveCurrentProject: (scope: OwnerProject) => TrustedObjectiveDraftContext | undefined;
  readonly draft: { readonly available: boolean; readonly provider: string; readonly modelId?: string };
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
 * zone from `resolveZone`, and no assignable people — production enrollment
 * requests are pending-consent records, never consented participants, so
 * drafts propose tasks with the assignee unresolved for owner assignment at
 * approval time instead of naming people who never consented.
 */
export function createProductionDraftMount(options: {
  host: ProductionTeamCoordinatorHost;
  draft: DraftProvider;
  resolveZone: () => string;
}): ProductionDraftMount | undefined {
  const { host, draft, resolveZone } = options;
  const owner = host.dashboardOwner;
  if (!owner) return undefined;
  const planner = new ObjectiveDraftPlanner({ modelId: draft.modelId ?? '', model: draft });
  const workflow = new TeamDraftWorkflow(host.database, owner, planner,
    (scope, prepared, db) => Object.is(host.canReadProject(scope, db), true)
      && prepared.project.zone === resolveZone(),
    () => slotAvailability(draft));
  const resolveCurrentProject = (scope: OwnerProject): TrustedObjectiveDraftContext | undefined => {
    if (scope.workspaceId !== owner.workspaceId || scope.actorId !== owner.actorId) return undefined;
    try {
      const readable = sqliteTransaction(host.database, 'deferred', () =>
        Object.is(host.canReadProject(scope, host.database), true)
        && host.database.query('SELECT 1 FROM tc_projects WHERE workspace_id=? AND project_id=?')
          .get(scope.workspaceId, scope.projectId) !== null);
      if (!readable) return undefined;
    } catch {
      return undefined;
    }
    return {
      principal: { role: 'owner', id: owner.actorId, workspaceId: owner.workspaceId },
      project: { id: scope.projectId, workspaceId: scope.workspaceId, zone: resolveZone() },
      allowedPeople: [],
    };
  };
  return {
    workflow,
    resolveCurrentProject,
    draft: { available: draft.available, provider: draft.id, ...(draft.modelId ? { modelId: draft.modelId } : {}) },
  };
}
