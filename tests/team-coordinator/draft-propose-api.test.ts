import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { TeamDraftWorkflow } from '../../src/agent/team-coordinator/draft-workflow';
import { ObjectiveDraftPlanner } from '../../src/agent/team-coordinator/planner';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { registerDashboardAuth } from '../../src/server/dashboard-auth';
import { registerTeamCoordinatorDraftProposeRoutes } from '../../src/server/team-coordinator-draft-propose-routes';

const path = '/api/team-coordinator/v1/objectives/propose';
const token = 'synthetic-sufficiently-long-fixture';

test('proposes a scoped unconfirmed review once behind the genuine browser session', async () => {
  using db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const owner = { workspaceId: crypto.randomUUID(), actorId: crypto.randomUUID() };
  const project = { id: crypto.randomUUID(), workspaceId: owner.workspaceId, zone: 'UTC' };
  new TeamCoordinatorRepository(db).createProject(owner.workspaceId, project.id);
  const person = crypto.randomUUID();
  let calls = 0;
  let allowed = true;
  let wait: { started: () => void; outcome: Promise<never> } | null = null;
  const planner = new ObjectiveDraftPlanner({ modelId: 'fixture', model: { generateOnce: ({ inputJson }) => {
    calls++;
    expect(inputJson).toContain(person);
    if (wait) {
      wait.started();
      return wait.outcome;
    }
    return Promise.resolve({ actualModelId: 'fixture', text: JSON.stringify({
      objective: 'Synthetic review', tasks: [{ key: 'task', title: 'Review quote',
        assigneeId: person, criteria: [], deadline: 'none' }], dependencies: [], questions: [],
    }) });
  } } });
  const workflow = new TeamDraftWorkflow(db, planner, (scope) => allowed && scope.projectId === project.id);
  const app = new Hono();
  const auth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftProposeRoutes(app, auth, { dashboardOwner: owner, workflow,
    resolveCurrentProject: scope => allowed && scope.projectId === project.id
      ? { principal: { role: 'owner', id: owner.actorId, workspaceId: owner.workspaceId },
        project, allowedPeople: [{ id: person, displayName: 'Fixture person' }] } : undefined });
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Private brief',
    deadlineNotRequired: true, requestedPersonIds: [person] };
  function post(payload: unknown, headers: Record<string, string> = { cookie }) {
    return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
  expect((await post(body, { authorization: 'Bearer ' + token })).status).toBe(401);
  expect((await post({ ...body, workspaceId: owner.workspaceId })).status).toBe(400);
  expect((await post({ ...body, brief: 'آ'.repeat(8500) })).status).toBe(400);
  expect((await post(`{"brief":"duplicate",${JSON.stringify(body).slice(1)}`)).status).toBe(400);
  expect((await post({ ...body, projectId: crypto.randomUUID() })).status).toBe(404);
  expect(calls).toBe(0);
  const response = await post(body);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const serialized = await response.text();
  expect(serialized).toContain('unconfirmed_model_proposal');
  expect(serialized).not.toMatch(/Private brief|requestDigest|fixture/);
  expect(await (await post(body)).text()).toBe(serialized);
  expect((await post({ ...body, brief: 'Different brief' })).status).toBe(409);
  expect(calls).toBe(1);
  const second = { ...body, requestId: crypto.randomUUID() };
  const modelStarted = Promise.withResolvers<void>();
  const modelWait = Promise.withResolvers<never>();
  wait = { started: modelStarted.resolve, outcome: modelWait.promise };
  const inFlight = post(second);
  await modelStarted.promise;
  const pending = await post(second);
  expect(pending.status).toBe(202);
  expect(await pending.text()).toBe('{"status":"pending"}');
  modelWait.reject(new Error('Private adapter failure'));
  expect(await (await inFlight).text()).toBe('{"status":"uncertain"}');
  expect(await (await post(second)).text()).toBe('{"status":"uncertain"}');
  expect(calls).toBe(2);
  allowed = false;
  expect((await post(body)).status).toBe(404);
  await app.request('/api/auth/session', { method: 'DELETE', headers: { cookie } });
  expect((await post(body)).status).toBe(401);
  const disabled = new Hono();
  registerTeamCoordinatorDraftProposeRoutes(disabled, registerDashboardAuth(disabled, ''));
  expect((await disabled.request(path, { method: 'POST' })).status).toBe(503);
});
