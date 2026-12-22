/**
 * #260 slice 3: owner routes for the team follow-up runtime controls.
 *
 * Slice 2 put the fail-closed fact sources behind the team delivery fence (`runtime-facts.ts`):
 * every project starts in shadow mode with sensitive risk, no release approval, no escalation
 * path and no recipient opt-ins. These routes are the only way to change those facts. Each write
 * is the verified dashboard owner acting on a project they can manage, records who changed it,
 * and turns on nothing by itself: the fence still re-reads every fact, enrollment, grant and
 * approval at send time.
 */
import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isTeamCoordinatorId } from '../agent/team-coordinator/contracts';
import type { TeamMode } from '../agent/team-coordinator/policy-store';
import { TeamRuntimeControlsStore, type TeamRisk, type TeamRuntimeControls } from '../agent/team-coordinator/runtime-facts';
import { isRecord, sqliteTransaction } from '../domain/sqlite-values';
import type { TeamCoordinatorDigestRoutes } from './team-coordinator-routes';

export interface TeamRuntimeControlsRoutes extends TeamCoordinatorDigestRoutes {
  /** Must consult the authoritative grant for the exact scope, inside the write transaction. */
  readonly canManageProject: TeamCoordinatorDigestRoutes['canReadProject'];
  readonly now?: () => number;
}

const BASE = '/api/team-coordinator/v1/projects/:projectId/runtime-controls';
const MODES: readonly TeamMode[] = ['shadow', 'copilot', 'autopilot', 'paused'];
const RISKS: readonly TeamRisk[] = ['standard', 'sensitive', 'employment'];
const CONTROL_FIELDS = new Set(['projectMode', 'paused', 'risk', 'releaseApproved', 'humanEscalationReady']);
const isMode = (value: unknown): value is TeamMode => MODES.some(mode => mode === value);
const isRisk = (value: unknown): value is TeamRisk => RISKS.some(risk => risk === value);

interface ControlsPatch {
  projectMode?: TeamMode;
  paused?: boolean;
  risk?: TeamRisk;
  releaseApproved?: boolean;
  humanEscalationReady?: boolean;
}

/** A strict partial update: known fields only, at least one, each with its exact type. */
export function parseControlsPatch(body: unknown): ControlsPatch | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some(key => !CONTROL_FIELDS.has(key))) return undefined;
  const patch: ControlsPatch = {};
  if ('projectMode' in body) {
    if (!isMode(body.projectMode)) return undefined;
    patch.projectMode = body.projectMode;
  }
  if ('risk' in body) {
    if (!isRisk(body.risk)) return undefined;
    patch.risk = body.risk;
  }
  for (const field of ['paused', 'releaseApproved', 'humanEscalationReady'] as const) {
    if (!(field in body)) continue;
    const value = body[field];
    if (typeof value !== 'boolean') return undefined;
    patch[field] = value;
  }
  return patch;
}

/** The closed defaults the fence reads when the owner never set controls for a project. */
function view(projectId: string, stored: TeamRuntimeControls | undefined, optIns: string[]) {
  return {
    projectId,
    stored: stored !== undefined,
    projectMode: stored?.projectMode ?? 'shadow',
    paused: stored?.paused ?? false,
    risk: stored?.risk ?? 'sensitive',
    releaseApprovedAt: stored?.releaseApprovedAt ?? null,
    humanEscalationReady: stored?.humanEscalationReady ?? false,
    updatedBy: stored?.updatedBy ?? null,
    updatedAt: stored?.updatedAt ?? null,
    optedInMemberIds: optIns,
  };
}

/** The member's newest enrollment row; the opt-in is keyed by its contact. */
function newestEnrollment(db: Database, workspaceId: string, projectId: string, memberId: string):
  { contactId: string; active: boolean } | undefined {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tc_enrollments'").get()) return undefined;
  const row = db.query<{ contact_id: string; active: number }, [string, string, string]>(`
    SELECT contact_id, active FROM tc_enrollments
    WHERE workspace_id = ? AND project_id = ? AND member_id = ?
    ORDER BY revision DESC LIMIT 1
  `).get(workspaceId, projectId, memberId);
  return row ? { contactId: row.contact_id, active: row.active === 1 } : undefined;
}

/**
 * Members whose current active enrollment has an owner opt-in recorded after that enrollment was
 * verified. An opt-in from before a revocation never carries over to a later re-enrollment.
 */
function optedInMembers(db: Database, workspaceId: string, projectId: string): string[] {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tc_enrollments'").get()) return [];
  return db.query<{ member_id: string }, [string, string]>(`
    SELECT e.member_id FROM tc_enrollments e
    JOIN tc_recipient_opt_ins o
      ON o.workspace_id = e.workspace_id AND o.project_id = e.project_id AND o.contact_id = e.contact_id
      AND o.recorded_at >= json_extract(e.record_json, '$.verifiedAt')
    WHERE e.workspace_id = ? AND e.project_id = ? AND e.active = 1
      AND e.revision = (SELECT MAX(revision) FROM tc_enrollments x
        WHERE x.workspace_id = e.workspace_id AND x.project_id = e.project_id AND x.member_id = e.member_id)
    ORDER BY e.member_id
  `).all(workspaceId, projectId).map(row => row.member_id);
}

const TOO_LARGE = Symbol('too-large');

async function readBody(c: Context): Promise<unknown> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(c.req.header('content-type') ?? '')) return undefined;
  try {
    return JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 1024)) as unknown;
  } catch (error) {
    return error instanceof MediaTooLargeError ? TOO_LARGE : undefined;
  }
}

export function registerTeamCoordinatorRuntimeControlsRoutes(
  app: Hono,
  auth: (c: Context) => boolean,
  config?: TeamRuntimeControlsRoutes,
  effectiveOrigin?: (c: Context) => string,
): void {
  const db = config?.database;
  const owner = config && Object.freeze({ ...config.dashboardOwner });
  const usable = Boolean(db && owner && isTeamCoordinatorId(owner.workspaceId) && isTeamCoordinatorId(owner.actorId));
  let cached: TeamRuntimeControlsStore | undefined;
  const controls = () => {
    if (!usable || !db) return undefined;
    cached ??= new TeamRuntimeControlsStore(db);
    return cached;
  };
  const now = () => config?.now?.() ?? Date.now();
  const guard = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!usable) return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    return auth(c) ? undefined : c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
  };
  const crossOrigin = (c: Context) => {
    const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
    return effectiveOrigin && ((origin && origin !== effectiveOrigin(c)) || (site && site !== 'same-origin' && site !== 'none'))
      ? c.json({ error: 'CROSS_ORIGIN_FORBIDDEN' }, 403)
      : undefined;
  };
  const allowed = (database: Database, projectId: string, manage: boolean): boolean => {
    if (!config || !owner) return false;
    const scope = { ...owner, projectId };
    return Object.is(config.canReadProject(scope, database), true)
      && (!manage || Object.is(config.canManageProject(scope, database), true))
      && database.query('SELECT 1 FROM tc_projects WHERE workspace_id = ? AND project_id = ?').get(owner.workspaceId, projectId) !== null;
  };

  app.get(BASE, (c) => {
    const denied = guard(c);
    if (denied || !db || !owner) return denied ?? c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    const projectId = c.req.param('projectId');
    if (!isTeamCoordinatorId(projectId) || new URL(c.req.url).search) return c.json({ error: 'INVALID_REQUEST' }, 400);
    try {
      const store = controls();
      if (!store) return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
      const result = sqliteTransaction(db, 'deferred', () => allowed(db, projectId, false)
        ? view(projectId, store.read(owner.workspaceId, projectId), optedInMembers(db, owner.workspaceId, projectId))
        : undefined);
      return result ? c.json(result) : c.json({ error: 'PROJECT_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    }
  });

  app.patch(BASE, async (c) => {
    const denied = guard(c);
    if (denied || !db || !owner) return denied ?? c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    const forbidden = crossOrigin(c);
    if (forbidden) return forbidden;
    const projectId = c.req.param('projectId');
    const body = await readBody(c);
    if (!auth(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (body === TOO_LARGE) return c.json({ error: 'REQUEST_TOO_LARGE' }, 413);
    const patch = parseControlsPatch(body);
    if (!isTeamCoordinatorId(projectId) || !patch) return c.json({ error: 'INVALID_REQUEST' }, 400);
    try {
      const store = controls();
      if (!store) return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
      const result = sqliteTransaction(db, 'immediate', () => {
        if (!allowed(db, projectId, true)) return undefined;
        const stored = store.set({ ...patch, workspaceId: owner.workspaceId, projectId, updatedBy: owner.actorId, now: now() });
        return view(projectId, stored, optedInMembers(db, owner.workspaceId, projectId));
      });
      return result ? c.json(result) : c.json({ error: 'PROJECT_NOT_FOUND' }, 404);
    } catch {
      return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    }
  });

  const optIn = (grant: boolean) => async (c: Context) => {
    const denied = guard(c);
    if (denied || !db || !owner) return denied ?? c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    const forbidden = crossOrigin(c);
    if (forbidden) return forbidden;
    const projectId = c.req.param('projectId'), memberId = c.req.param('memberId');
    const body = grant ? await readBody(c) : {};
    if (!auth(c)) return c.json({ error: 'OWNER_AUTH_REQUIRED' }, 401);
    if (body === TOO_LARGE) return c.json({ error: 'REQUEST_TOO_LARGE' }, 413);
    if (!isRecord(body) || Object.keys(body).length !== 0) return c.json({ error: 'INVALID_REQUEST' }, 400);
    if (!isTeamCoordinatorId(projectId) || !isTeamCoordinatorId(memberId)) return c.json({ error: 'INVALID_REQUEST' }, 400);
    try {
      const store = controls();
      if (!store) return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
      const status = sqliteTransaction(db, 'immediate', () => {
        if (!allowed(db, projectId, true)) return 'project' as const;
        const enrollment = newestEnrollment(db, owner.workspaceId, projectId, memberId);
        // Granting needs an active enrollment; revoking clears the row even after the
        // enrollment itself was revoked, so no stale opt-in is left behind.
        if (!enrollment || (grant && !enrollment.active)) return 'member' as const;
        if (grant) {
          store.recordOptIn({ workspaceId: owner.workspaceId, projectId, contactId: enrollment.contactId,
            recordedBy: owner.actorId, now: now() });
        } else {
          store.revokeOptIn(owner.workspaceId, projectId, enrollment.contactId);
        }
        return 'ok' as const;
      });
      if (status === 'project') return c.json({ error: 'PROJECT_NOT_FOUND' }, 404);
      if (status === 'member') return c.json({ error: 'MEMBER_NOT_ENROLLED' }, 404);
      return c.json({ ok: true, projectId, memberId, optedIn: grant });
    } catch {
      return c.json({ error: 'RUNTIME_CONTROLS_UNAVAILABLE' }, 503);
    }
  };
  app.put(`${BASE}/opt-ins/:memberId`, optIn(true));
  app.delete(`${BASE}/opt-ins/:memberId`, optIn(false));
}
