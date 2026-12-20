import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { isTeamCoordinatorId } from '../agent/team-coordinator/contracts';
import type { ConsentedRosterSource } from '../agent/team-coordinator/consented-roster';
import {
  AssigneeNotConsented, DraftAssignmentUnavailable, type DraftAssigneeAssignments,
} from '../agent/team-coordinator/draft-assignee-assignments';
import { isRecord, sqliteTransaction } from '../domain/sqlite-values';
import type { DashboardAuth } from './dashboard-auth';

type DashboardOwner = Readonly<{ actorId: string; workspaceId: string }>;
type OwnerProject = DashboardOwner & Readonly<{ projectId: string }>;

export interface TeamCoordinatorDraftAssignmentRoutes {
  readonly database: Database;
  readonly dashboardOwner: DashboardOwner;
  readonly canReadProject: (scope: OwnerProject, db: Database) => boolean;
  readonly roster: ConsentedRosterSource;
  readonly assignments: DraftAssigneeAssignments;
}

/** #258 slice 12: roster reads run in the session owner's partition. */
function rosterScope(scope: OwnerProject) {
  return { workspaceId: scope.workspaceId, projectId: scope.projectId, ownerId: scope.actorId };
}

const ROSTER_PATH = '/api/team-coordinator/v1/consented-roster';
const ASSIGNMENTS_PATH = '/api/team-coordinator/v1/objectives/draft-assignments';
const AUDIT_PATH = '/api/team-coordinator/v1/consent-audit';
const MAX_BODY_BYTES = 4 * 1024;

async function parseAssignmentBody(request: Request) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '')) return undefined;
  try {
    const reader = request.body?.getReader();
    if (!reader) return undefined;
    const bytes = new Uint8Array(MAX_BODY_BYTES);
    let count = 0;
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
    reader.releaseLock();
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
    if (!isRecord(data) || Object.keys(data).length !== 4) return undefined;
    const { projectId, requestId, taskKey, assigneeId } = data;
    if (!isTeamCoordinatorId(projectId) || !isTeamCoordinatorId(requestId)
      || typeof taskKey !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(taskKey)
      || (assigneeId !== null && !isTeamCoordinatorId(assigneeId))) return undefined;
    return { projectId, requestId, taskKey, assigneeId };
  } catch {
    return undefined;
  }
}

/**
 * #258 slice 11 owner surfaces: the consented roster (who may be assigned,
 * with honest consent states), draft assignee assignments (assign an
 * unresolved task to a consented member; reads re-verify consent), and the
 * consent-check audit. Owner-only, no-store, cross-origin mutations refused.
 */
export function registerTeamCoordinatorDraftAssignmentRoutes(
  app: Hono,
  dashboardAuth: DashboardAuth,
  configuration?: TeamCoordinatorDraftAssignmentRoutes,
  effectiveOrigin?: (c: Context) => string,
): void {
  const config = configuration && Object.freeze({ ...configuration });
  const owner = config && Object.freeze({ ...config.dashboardOwner });
  const ready = Boolean(config && owner && isTeamCoordinatorId(owner.workspaceId) && isTeamCoordinatorId(owner.actorId));

  const guard = (c: Context, mutation = false) => {
    c.header('Cache-Control', 'no-store');
    if (!config || !owner || !ready) return c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    if (dashboardAuth.browserSessionEpoch(c) === undefined) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (mutation && effectiveOrigin) {
      const origin = c.req.header('origin');
      const site = c.req.header('sec-fetch-site');
      if ((origin && origin !== effectiveOrigin(c)) || (site && site !== 'same-origin' && site !== 'none')) {
        return c.json({ error: 'CROSS_ORIGIN_FORBIDDEN' }, 403);
      }
    }
    return undefined;
  };

  const projectScope = (c: Context) => {
    if (!owner) return undefined;
    const query = new URL(c.req.url).searchParams;
    const projectId = query.get('projectId');
    if (!isTeamCoordinatorId(projectId)) return undefined;
    return { query, scope: Object.freeze({ ...owner, projectId }) };
  };

  app.get(ROSTER_PATH, (c) => {
    const denied = guard(c);
    if (denied || !config || !owner) return denied ?? c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    const parsed = projectScope(c);
    const after = parsed?.query.get('after');
    if (!parsed || (after !== null && after !== undefined && !isTeamCoordinatorId(after))
      || parsed.query.size !== (after === null || after === undefined ? 1 : 2)) {
      return c.json({ error: 'INVALID_TEAM_ROSTER_QUERY' }, 400);
    }
    try {
      const page = config.roster.roster(rosterScope(parsed.scope), after ?? '');
      return page ? c.json(page) : c.json({ error: 'TEAM_ROSTER_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    }
  });

  app.get(AUDIT_PATH, (c) => {
    const denied = guard(c);
    if (denied || !config || !owner) return denied ?? c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    const parsed = projectScope(c);
    const afterRaw = parsed?.query.get('after');
    const after = afterRaw === null || afterRaw === undefined ? 0 : Number(afterRaw);
    if (!parsed || !Number.isSafeInteger(after) || after < 0
      || parsed.query.size !== (afterRaw === null || afterRaw === undefined ? 1 : 2)) {
      return c.json({ error: 'INVALID_CONSENT_AUDIT_QUERY' }, 400);
    }
    try {
      const readable = sqliteTransaction(config.database, 'deferred', () =>
        Object.is(config.canReadProject(parsed.scope, config.database), true));
      if (!readable) return c.json({ error: 'TEAM_ROSTER_NOT_FOUND' }, 404);
      return c.json(config.roster.consentAudit(rosterScope(parsed.scope), after));
    } catch {
      return c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    }
  });

  app.get(ASSIGNMENTS_PATH, (c) => {
    const denied = guard(c);
    if (denied || !config || !owner) return denied ?? c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    const parsed = projectScope(c);
    const requestId = parsed?.query.get('requestId');
    if (!parsed || !isTeamCoordinatorId(requestId) || parsed.query.size !== 2) {
      return c.json({ error: 'INVALID_DRAFT_ASSIGNMENT_QUERY' }, 400);
    }
    try {
      const resolved = config.assignments.resolve({ projectId: parsed.scope.projectId, requestId }, config.roster);
      return resolved ? c.json(resolved) : c.json({ error: 'DRAFT_ASSIGNMENT_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    }
  });

  app.post(ASSIGNMENTS_PATH, async (c) => {
    const denied = guard(c, true);
    if (denied || !config || !owner) return denied ?? c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    const epoch = dashboardAuth.browserSessionEpoch(c);
    const body = await parseAssignmentBody(c.req.raw);
    if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (!body) return c.json({ error: 'INVALID_DRAFT_ASSIGNMENT' }, 400);
    try {
      const resolved = config.assignments.assign(body, body.assigneeId, config.roster);
      if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
      return c.json(resolved);
    } catch (error) {
      if (dashboardAuth.browserSessionEpoch(c) !== epoch) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
      if (error instanceof AssigneeNotConsented) {
        return c.json({ error: 'ASSIGNEE_NOT_CONSENTED', reason: error.reason }, 422);
      }
      if (error instanceof DraftAssignmentUnavailable) return c.json({ error: 'DRAFT_ASSIGNMENT_NOT_FOUND' }, 404);
      return c.json({ error: 'TEAM_ROSTER_UNAVAILABLE' }, 503);
    }
  });
}
