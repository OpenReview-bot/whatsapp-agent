import type { Hono } from 'hono';
import { isEpochMillis, isTeamCoordinatorId } from '../agent/team-coordinator/contracts';
import { TeamDraftRequestConflict } from '../agent/team-coordinator/draft-request-receipts';
import { TeamDraftSlotUnavailable, type TeamDraftWorkflow } from '../agent/team-coordinator/draft-workflow';
import { ObjectiveDraftInputError, type TrustedObjectiveDraftContext } from '../agent/team-coordinator/planner';
import { isRecord } from '../domain/sqlite-values';
import type { DashboardAuth } from './dashboard-auth';

type DashboardOwner = Readonly<{ actorId: string; workspaceId: string }>;
type OwnerProject = DashboardOwner & Readonly<{ projectId: string }>;

export interface TeamCoordinatorDraftProposeRoutes {
  readonly dashboardOwner: DashboardOwner;
  readonly workflow: TeamDraftWorkflow;
  /** Host-owned current facts. Undefined means the exact project is unavailable to this owner. */
  readonly resolveCurrentProject: (scope: OwnerProject) => TrustedObjectiveDraftContext | undefined;
}

const PATH = '/api/team-coordinator/v1/objectives/propose';
const MAX_BODY_BYTES = 16 * 1024;
const FIELDS = new Set(['projectId', 'requestId', 'brief', 'desiredDueAt', 'deadlineNotRequired', 'requestedPersonIds']);

async function parseRequest(request: Request) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '') || !request.body) return undefined;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let count = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (count + chunk.value.byteLength > bytes.length) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      bytes.set(chunk.value, count);
      count += chunk.value.byteLength;
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || !Object.keys(data).every(key => FIELDS.has(key))) return undefined;
    const { projectId, requestId, brief, desiredDueAt, deadlineNotRequired, requestedPersonIds } = data;
    if (!isTeamCoordinatorId(projectId) || !isTeamCoordinatorId(requestId)
      || typeof brief !== 'string' || brief.length > 4000 || !brief.trim()
      || (desiredDueAt !== undefined && desiredDueAt !== null && !isEpochMillis(desiredDueAt))
      || (deadlineNotRequired !== undefined && typeof deadlineNotRequired !== 'boolean')
      || (deadlineNotRequired && desiredDueAt !== null && desiredDueAt !== undefined)
      || (requestedPersonIds !== undefined && (!Array.isArray(requestedPersonIds)
        || !requestedPersonIds.every(isTeamCoordinatorId)))) return undefined;
    // Accepted values contain no objects. Reject duplicate JSON members (even escaped aliases).
    let members = 0;
    for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
      if (/^\s*:/.test(raw.slice(token.index + token[0].length))) members++;
    }
    if (members !== Object.keys(data).length) return undefined;
    return { projectId, requestId, admission: { projectId, brief, desiredDueAt, deadlineNotRequired,
      allowedPersonIds: requestedPersonIds } };
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

/** Standalone host opt-in; this only produces an unconfirmed review. */
export function registerTeamCoordinatorDraftProposeRoutes(
  app: Hono, dashboardAuth: DashboardAuth, configuration?: TeamCoordinatorDraftProposeRoutes,
): void {
  const config = configuration && Object.freeze({ ...configuration });
  const owner = config && Object.freeze({ ...config.dashboardOwner });
  app.post(PATH, async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!config || !owner || !isTeamCoordinatorId(owner.workspaceId) || !isTeamCoordinatorId(owner.actorId)) {
      return c.json({ error: 'TEAM_DRAFT_UNAVAILABLE' }, 503);
    }
    const epoch = dashboardAuth.browserSessionEpoch(c);
    if (epoch === undefined) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (new URL(c.req.url).search) return c.json({ error: 'INVALID_TEAM_DRAFT_REQUEST' }, 400);
    const command = await parseRequest(c.req.raw);
    if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (!command) return c.json({ error: 'INVALID_TEAM_DRAFT_REQUEST' }, 400);

    try {
      const scope = Object.freeze({ ...owner, projectId: command.projectId });
      const facts = config.resolveCurrentProject(scope);
      if (!facts || facts.project.id !== scope.projectId || facts.project.workspaceId !== scope.workspaceId
        || facts.principal.id !== scope.actorId || facts.principal.workspaceId !== scope.workspaceId
        || facts.principal.role !== 'owner') return c.json({ error: 'TEAM_DRAFT_PROJECT_NOT_FOUND' }, 404);
      const result = await config.workflow.propose(facts, command.requestId, command.admission);
      if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
      return c.json(result, result.status === 'pending' ? 202 : 200);
    } catch (error) {
      if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
      if (error instanceof TeamDraftSlotUnavailable) {
        return c.json({ error: 'TEAM_DRAFT_SLOT_UNAVAILABLE', reason: error.reason }, 503);
      }
      if (error instanceof TeamDraftRequestConflict) return c.json({ error: 'TEAM_DRAFT_CONFLICT' }, 409);
      if (error instanceof ObjectiveDraftInputError && error.code === 'invalid_input') {
        return c.json({ error: 'INVALID_TEAM_DRAFT_REQUEST' }, 400);
      }
      return c.json({ error: 'TEAM_DRAFT_UNAVAILABLE' }, 503);
    }
  });
}
