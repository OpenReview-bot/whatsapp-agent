import { Hono } from 'hono';
import { TeamDraftWorkflow } from '../src/agent/team-coordinator/draft-workflow';
import { ObjectiveDraftPlanner, type TrustedObjectiveDraftContext } from '../src/agent/team-coordinator/planner';
import { TeamCoordinatorRepository } from '../src/agent/team-coordinator/repository';
import { registerDashboardAuth } from '../src/server/dashboard-auth';
import { registerTeamCoordinatorContextRoutes } from '../src/server/team-coordinator-context-routes';
import { registerTeamCoordinatorDraftProposeRoutes } from '../src/server/team-coordinator-draft-propose-routes';
import { registerTeamCoordinatorProjectRoutes } from '../src/server/team-coordinator-project-routes';
import { openDatabase } from '../src/persistence/sqlite/datastore';

const LOOPBACK = '127.0.0.1';
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?$/i;
const ENV_TOKEN = 'COORDINATOR_DRAFT_PILOT_TOKEN';
const ENV_PORT = 'COORDINATOR_DRAFT_PILOT_PORT';
const DEFAULT_PORT = 4319;

/** Disposable, synthetic pilot API. Nothing survives a process restart. */
export function createCoordinatorDraftPilotApp(token: string) {
  if (!token.trim() || token.length > 512) throw new Error('Provide a nonblank pilot token of at most 512 characters.');
  const owner = Object.freeze({ actorId: crypto.randomUUID(), workspaceId: crypto.randomUUID() });
  const project = Object.freeze({ id: crypto.randomUUID(), workspaceId: owner.workspaceId, zone: 'Africa/Cairo' });
  const trusted = Object.freeze({
    principal: Object.freeze({ role: 'owner', id: owner.actorId, workspaceId: owner.workspaceId }),
    project,
    allowedPeople: Object.freeze([]),
  } satisfies TrustedObjectiveDraftContext);
  const db = openDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  new TeamCoordinatorRepository(db).createProject(owner.workspaceId, project.id);

  type Scope = Readonly<{ actorId: string; workspaceId: string; projectId: string }>;
  const scopeMatches = (scope: Scope) =>
    scope.actorId === owner.actorId && scope.workspaceId === owner.workspaceId && scope.projectId === project.id;

  const planner = new ObjectiveDraftPlanner({
    modelId: 'local-synthetic-fixture',
    model: {
      // This intentionally returns a prewritten fixture, not an analysis of the submitted brief.
      generateOnce: () => Promise.resolve({
        actualModelId: 'local-synthetic-fixture',
        text: JSON.stringify({
          objective: 'Prepare the synthetic project brief for review',
          tasks: [
            { key: 'outline', title: 'Outline the sample deliverables', assigneeId: null,
              criteria: ['Draft a list of deliverables'], deadline: 'objective' },
            { key: 'review', title: 'Review the outline with the pilot owner', assigneeId: null,
              criteria: ['Record open questions'], deadline: 'none' },
          ],
          dependencies: [{ prerequisite: 'outline', dependent: 'review' }],
          questions: [],
        }),
      }),
    },
  });
  const workflow = new TeamDraftWorkflow(db, planner, (scope, prepared, connection) =>
    connection === db && connection.inTransaction && scopeMatches(scope) && prepared.project.zone === project.zone
    && prepared.allowedPersonIds.length === 0);

  const app = new Hono();
  app.use('*', async (c, next) => {
    const host = c.req.header('Host') ?? new URL(c.req.url).host;
    const origin = c.req.header('Origin');
    if (!LOCAL_HOST.test(host) || (origin !== undefined && origin !== 'http://' + host.toLowerCase())) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'LOCAL_PILOT_ONLY' }, 403);
    }
    return next();
  });
  const dashboardAuth = registerDashboardAuth(app, token);
  registerTeamCoordinatorContextRoutes(app, dashboardAuth, { dashboardOwner: owner });
  registerTeamCoordinatorProjectRoutes(app, dashboardAuth, {
    dashboardOwner: owner, database: db, candidateProjectIds: [project.id],
    canReadProject: (scope, connection) => connection === db && connection.inTransaction && scopeMatches(scope),
  });
  registerTeamCoordinatorDraftProposeRoutes(app, dashboardAuth, {
    dashboardOwner: owner, workflow, resolveCurrentProject: (scope) => scopeMatches(scope) ? trusted : undefined,
  });
  return { app, close: () => db.close() };
}

if (import.meta.main) {
  const token = Bun.env[ENV_TOKEN];
  if (!token?.trim()) throw new Error(ENV_TOKEN + ' is required for this local fixture.');
  const rawPort = Bun.env[ENV_PORT];
  const port = rawPort === undefined ? DEFAULT_PORT : (/^[1-9]\d{0,4}$/.test(rawPort) ? Number(rawPort) : NaN);
  if (!Number.isSafeInteger(port) || port > 65535) throw new Error('Invalid ' + ENV_PORT);
  const fixture = createCoordinatorDraftPilotApp(token);
  const server = Bun.serve({ hostname: LOOPBACK, port, fetch: fixture.app.fetch });
  process.stdout.write('Synthetic draft pilot listening at http://' + LOOPBACK + ':' + server.port
    + ' (in memory; restarting clears draft receipts and sessions).\n');
}
