import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { isRecord } from '../../src/domain/sqlite-values';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const id = () => crypto.randomUUID();
const token = ['digest', 'fixture', 'owner', 'auth', id()].join('-');
const path = '/api/team-coordinator/v1/digest';
const bearer = { authorization: `Bearer ${token}` };
const close: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of close.splice(0)) cleanup();
});

function fixture({ dashboardToken = token, enabled = true } = {}) {
  const db = new Database(':memory:');
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  close.push(() => db.close(), () => memoryStore.close());
  db.exec('PRAGMA foreign_keys = ON');
  const repository = new TeamCoordinatorRepository(db);
  const ownerId = id();
  const workspaceId = id();
  const projectId = id();
  const otherProjectId = id();
  const outsideWorkspaceId = id();
  const now = Date.now();
  const owner = { actorId: ownerId, workspaceId };
  const allowed = new Set<string>([projectId]);
  let grantReads = 0;
  function createTask(workspace: string, project: string, createProject = true) {
    const scope = { workspaceId: workspace, projectId: project, objectiveId: id() };
    if (createProject) repository.createProject(workspace, project);
    repository.createObjective(scope);
    const taskId = id();
    const criterionId = id();
    repository.commitTask({
      ...scope, actorId: ownerId, occurredAt: now, mutationId: id(), outboxId: id(), kind: 'create',
      criteria: [{ ...scope, id: criterionId, taskId, reviewerId: ownerId, verification: 'reviewer_evidence' }],
      task: {
        ...scope, id: taskId, assigneeId: id(), title: 'synthetic-private-task',
        dueAt: null, zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0,
        criteriaIds: [criterionId]
      }
    });
    return taskId;
  }
  const ownedTask = createTask(workspaceId, projectId);
  const otherOwnedTask = createTask(workspaceId, projectId, false);
  const foreignTask = createTask(workspaceId, otherProjectId);
  createTask(outsideWorkspaceId, projectId);
  db.exec('PRAGMA query_only = ON');
  const app = createApiServer({
    dashboardToken,
    memoryStore,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'synthetic-model-inert' })), memoryStore),
    sse: new SSEBroadcaster(),
    teamCoordinatorDigest: enabled ? {
      database: db,
      dashboardOwner: owner,
      canReadProject: (scope: { workspaceId: string; projectId: string; actorId: string }, database: Database) => {
        grantReads++;
        expect(database).toBe(db);
        return scope.actorId === ownerId && scope.workspaceId === workspaceId && allowed.has(scope.projectId);
      }
    } : undefined
  });
  return {
    app, projectId, otherProjectId, ownedTask, otherOwnedTask, foreignTask, allowed,
    query: `${path}?projectId=${projectId}`, grantReads: () => grantReads
  };
}

test('is disabled by default and never treats legacy tokenless access as verified owner', async () => {
  const disabled = fixture({ enabled: false });
  const response = await disabled.app.request(disabled.query, { headers: bearer });
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(disabled.grantReads()).toBe(0);
  const tokenless = fixture({ dashboardToken: '' });
  expect(await (await tokenless.app.request('/api/auth/status')).json()).toEqual({ required: false, authenticated: true });
  expect((await tokenless.app.request(tokenless.query)).status).toBe(401);
  expect(tokenless.grantReads()).toBe(0);
});

test('requires real dashboard bearer/session and reads only the mapped project without private task text', async () => {
  const f = fixture();
  expect((await f.app.request(f.query)).status).toBe(401);
  expect((await f.app.request(f.query, { headers: { authorization: 'Bearer unrecognized' } })).status).toBe(401);
  expect(f.grantReads()).toBe(0);
  const result = await f.app.request(f.query, { headers: bearer });
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  const body = await result.text();
  expect(body).toContain(f.ownedTask);
  expect(body).not.toContain(f.foreignTask);
  expect(body).not.toContain('synthetic-private-task');

  const login = await f.app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  });
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(login.status).toBe(200);
  expect(cookie).not.toBe('');
  expect((await f.app.request(f.query, { headers: { cookie } })).status).toBe(200);
  await f.app.request('/api/auth/session', { method: 'DELETE', headers: { cookie } });
  expect((await f.app.request(f.query, { headers: { cookie } })).status).toBe(401);
});

async function readSingleTaskPage(response: Response) {
  const value: unknown = await response.json();
  if (!isRecord(value) || !Array.isArray(value.tasks) || value.tasks.length !== 1) throw new Error('Expected one task');
  const task: unknown = value.tasks[0];
  if (!isRecord(task) || typeof task.taskId !== 'string') throw new Error('Expected task identity');
  const cursor = value.nextCursor;
  if (cursor === null) return { taskId: task.taskId, nextCursor: null };
  if (!isRecord(cursor) || typeof cursor.objectiveId !== 'string' || typeof cursor.taskId !== 'string') {
    throw new Error('Expected cursor identity');
  }
  return { taskId: task.taskId, nextCursor: { objectiveId: cursor.objectiveId, taskId: cursor.taskId } };
}

test('bounds query and cursor; inaccessible, unknown and revoked projects return one generic response', async () => {
  const f = fixture();
  for (const suffix of [
    '&limit=21', '&limit=0', '&limit=1&limit=2', '&workspaceId=' + id(),
    '&actorId=' + id(), '&afterTaskId=' + id(), '&afterObjectiveId=' + id(), '&projectId=' + id(),
    '&limit=' + '1'.repeat(512)
  ]) {
    expect((await f.app.request(f.query + suffix, { headers: bearer })).status).toBe(400);
  }
  expect(f.grantReads()).toBe(0);
  const first = await f.app.request(f.query + '&limit=1', { headers: bearer });
  expect(first.status).toBe(200);
  const page = await readSingleTaskPage(first);
  if (!page.nextCursor) throw new Error('Expected next cursor');
  const next = new URLSearchParams({
    limit: '1', afterObjectiveId: page.nextCursor.objectiveId, afterTaskId: page.nextCursor.taskId
  });
  const second = await f.app.request(f.query + '&' + next.toString(), { headers: bearer });
  expect(second.status).toBe(200);
  const finalPage = await readSingleTaskPage(second);
  expect(finalPage.nextCursor).toBeNull();
  expect(new Set([page.taskId, finalPage.taskId])).toEqual(new Set([f.ownedTask, f.otherOwnedTask]));
  const denied = await f.app.request(path + '?projectId=' + f.otherProjectId, { headers: bearer });
  const unknown = await f.app.request(path + '?projectId=' + id(), { headers: bearer });
  expect(denied.status).toBe(404);
  expect(unknown.status).toBe(404);
  expect(await denied.text()).toBe(await unknown.text());
  f.allowed.delete(f.projectId);
  expect((await f.app.request(f.query, { headers: bearer })).status).toBe(404);
  expect((await f.app.request(f.query, { method: 'POST', headers: bearer })).status).toBe(404);
});
