import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { TeamTaskReadProjection } from '../../src/agent/team-coordinator/task-read';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import type { TaskScope } from '../../src/agent/team-coordinator/contracts';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { isRecord } from '../../src/domain/sqlite-values';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const id = () => crypto.randomUUID();
const NOW = Date.now() - 60_000;
const token = ['task', 'fixture', 'owner', id()].join('-');
const authorized = { authorization: `Bearer ${token}` };
const prefix = '/api/team-coordinator/v1/tasks';
const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

function fixture(enabled = true, dashboardToken = token, futureAssignedAt?: number) {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  disposers.push(() => db.close(), () => memoryStore.close());
  const repo = new TeamCoordinatorRepository(db);
  const owner = { actorId: id(), workspaceId: id() };
  const allowedProject = id();
  const deniedProject = id();
  const externalWorkspace = id();
  for (const [workspaceId, projectId] of [
    [owner.workspaceId, allowedProject], [owner.workspaceId, deniedProject], [externalWorkspace, allowedProject]
  ] as const) repo.createProject(workspaceId, projectId);

  function task(scope: TaskScope, submit = false) {
    const taskId = id();
    const assigneeId = id();
    const criterionId = id();
    const evidenceId = id();
    const event = (actorId = owner.actorId, occurredAt = NOW) =>
      ({ ...scope, actorId, occurredAt, mutationId: id(), outboxId: id() });
    repo.createObjective(scope);
    repo.commitTask({
      ...event(), kind: 'create', task: { ...scope, id: taskId, assigneeId, title: 'sensitive title marker', dueAt: NOW,
        zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0, criteriaIds: [criterionId] },
      criteria: [{ ...scope, id: criterionId, taskId, reviewerId: owner.actorId, verification: 'reviewer_evidence' }]
    });
    if (submit) {
      repo.commitTask({ ...event(owner.actorId, futureAssignedAt ?? NOW + 1), kind: 'transition', taskId, command: { kind: 'assign', expectedRevision: 0 } });
      repo.commitTask({ ...event(owner.actorId, NOW + 2), kind: 'transition', taskId, command: { kind: 'start', expectedRevision: 1 } });
      repo.commitTask({ ...event(assigneeId, NOW + 3), kind: 'transition', taskId, command: {
        kind: 'submit', expectedRevision: 2, claim: {
          workspaceId: scope.workspaceId, projectId: scope.projectId, taskId, id: evidenceId, kind: 'participant_claim',
          sourceId: 'https://private.invalid/do-not-disclose', authorId: assigneeId, observedAt: NOW + 3, recordedAt: NOW + 3,
          excerptHash: 'a'.repeat(64)
        }
      } });
    }
    return { taskId, assigneeId, evidenceId };
  }
  const scope = { workspaceId: owner.workspaceId, projectId: allowedProject };
  const submitted = task({ ...scope, objectiveId: id() }, true);
  const second = task({ ...scope, objectiveId: id() });
  const denied = task({ ...scope, objectiveId: id(), projectId: deniedProject });
  const external = task({ ...scope, objectiveId: id(), workspaceId: externalWorkspace });
  db.exec('PRAGMA query_only = ON');
  const allowed = new Set<string>([allowedProject]);
  let reads = 0;
  const app = createApiServer({
    dashboardToken,
    teamCoordinatorDigest: enabled ? {
      database: db, dashboardOwner: owner,
      canReadProject: (candidate) => {
        reads++;
        return candidate.workspaceId === owner.workspaceId && candidate.actorId === owner.actorId && allowed.has(candidate.projectId);
      }
    } : undefined,
    memoryStore,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'fixture-no-model-call' })), memoryStore),
    sse: new SSEBroadcaster(),
  });
  const query = '?projectId=' + allowedProject;
  return { app, query, db, owner, submitted, second, denied, deniedProject, external, reads: () => reads, allowed, allowedProject };
}

async function oneListPage(response: Response) {
  const value: unknown = await response.json();
  if (!isRecord(value) || !Array.isArray(value.tasks) || value.tasks.length !== 1) throw new Error('Expected one task');
  const task: unknown = value.tasks[0];
  if (!isRecord(task) || typeof task.taskId !== 'string') throw new Error('Expected task identity');
  const cursor = value.nextCursor;
  if (cursor === null) return { taskId: task.taskId, cursor };
  if (!isRecord(cursor) || typeof cursor.taskId !== 'string' || typeof cursor.objectiveId !== 'string') throw new Error('Expected cursor');
  return { taskId: task.taskId, cursor: { afterTaskId: cursor.taskId, afterObjectiveId: cursor.objectiveId } };
}

test('task read routes stay disabled without mapping and reject unauthenticated or tokenless sessions', async () => {
  const disabled = fixture(false);
  const result = await disabled.app.request(prefix + disabled.query, { headers: authorized });
  expect(result.status).toBe(503);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(disabled.reads()).toBe(0);
  const tokenless = fixture(true, '');
  expect((await tokenless.app.request(prefix + tokenless.query)).status).toBe(401);
  expect(tokenless.reads()).toBe(0);
  const f = fixture();
  const timeline = prefix + '/' + f.submitted.taskId + '/timeline' + f.query;
  expect((await f.app.request(timeline)).status).toBe(401);
  expect(f.reads()).toBe(0);

  const session = await f.app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(session.status).toBe(200);
  expect(cookie).not.toBe('');
  expect((await f.app.request(timeline, { headers: { cookie } })).status).toBe(200);
  await f.app.request('/api/auth/session', { method: 'DELETE', headers: { cookie } });
  expect((await f.app.request(timeline, { headers: { cookie } })).status).toBe(401);
});

test('list paginates only the owned project; task detail shows proof state without raw source or task text', async () => {
  const f = fixture();
  const headers = authorized;
  const first = await f.app.request(prefix + f.query + '&limit=1', { headers });
  expect(first.status).toBe(200);
  const { taskId, cursor } = await oneListPage(first);
  if (!cursor) throw new Error('Expected another list page');
  const second = await f.app.request(prefix + f.query + '&limit=1&' + new URLSearchParams(cursor).toString(), { headers });
  expect(second.status).toBe(200);
  const page = await oneListPage(second);
  expect(page.cursor).toBeNull();
  expect(new Set([taskId, page.taskId])).toEqual(new Set([f.submitted.taskId, f.second.taskId]));

  const detail = await f.app.request(prefix + '/' + f.submitted.taskId + f.query, { headers });
  expect(detail.status).toBe(200);
  const raw = await detail.text();
  expect(JSON.parse(raw)).toMatchObject({
    taskId: f.submitted.taskId, state: 'submitted', substantiation: 'participant_claim', criterionCount: 1,
    evidence: [{ evidenceId: f.submitted.evidenceId, kind: 'participant_claim', observedAt: NOW + 3 }]
  });
  expect(raw).not.toContain('private.invalid');
  expect(raw).not.toContain('sensitive title marker');
  expect(raw).not.toContain(f.submitted.assigneeId);
});

test('timeline returns stable scoped metadata-only revisions and rejects malformed requests before grants', async () => {
  const f = fixture();
  const headers = authorized;
  const url = prefix + '/' + f.submitted.taskId + '/timeline' + f.query;
  for (const suffix of ['&limit=21', '&afterRevision=-1', '&afterRevision=0&afterRevision=1', '&afterRevision=9007199254740992', '&actorId=' + id()]) {
    expect((await f.app.request(url + suffix, { headers })).status).toBe(400);
  }
  expect(f.reads()).toBe(0);
  const first = await f.app.request(url + '&limit=2', { headers });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    events: [{ revision: 0, kind: 'task.created' }, { revision: 1, kind: 'task.assigned' }], nextCursor: { revision: 1 }
  });
  const second = await f.app.request(url + '&limit=2&afterRevision=1', { headers });
  expect(second.status).toBe(200);
  const raw = await second.text();
  expect(JSON.parse(raw)).toMatchObject({
    events: [{ revision: 2, kind: 'task.started' }, { revision: 3, kind: 'task.submitted' }], nextCursor: null
  });
  expect(raw).not.toContain('private.invalid');
  expect(raw).not.toContain('claimEvidenceId');
  expect(raw).not.toContain(f.submitted.assigneeId);
  expect(raw).not.toContain(f.submitted.evidenceId);
});

test('timeline stops before a future revision even when later revisions have earlier timestamps', async () => {
  const future = Date.now() + 60_000;
  const f = fixture(true, token, future);
  const url = prefix + '/' + f.submitted.taskId + '/timeline' + f.query;
  const first = await f.app.request(url + '&limit=2', { headers: authorized });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    events: [{ revision: 0, kind: 'task.created' }], nextCursor: { revision: 0 }, blockedByCutoff: true,
  });
  const waiting = await f.app.request(url + '&limit=2&afterRevision=0', { headers: authorized });
  expect(waiting.status).toBe(200);
  expect(await waiting.json()).toMatchObject({ events: [], nextCursor: { revision: 0 }, blockedByCutoff: true });

  const later = new TeamTaskReadProjection(f.db, f.owner, () => true);
  const resumed = later.timeline(f.allowedProject, f.submitted.taskId, future + 1, 2, 0);
  expect(resumed.events.map(event => event.revision)).toEqual([1, 2]);
  expect(resumed.nextCursor).toEqual({ revision: 2 });
  expect(resumed.blockedByCutoff).toBe(false);
  const finalPage = later.timeline(f.allowedProject, f.submitted.taskId, future + 1, 2, 2);
  expect(finalPage.events.map(event => event.revision)).toEqual([3]);
  expect(finalPage.nextCursor).toBeNull();
});

test('wrong project, outside workspace and live-revoked grants are indistinguishable from absent tasks', async () => {
  const f = fixture();
  const headers = authorized;
  const expected = await f.app.request(prefix + '/' + id() + f.query, { headers });
  expect(expected.status).toBe(404);
  const body = await expected.text();
  for (const url of [
    prefix + '/' + f.denied.taskId + '?projectId=' + f.deniedProject,
    prefix + '/' + f.denied.taskId + f.query,
    prefix + '/' + f.external.taskId + f.query,
  ]) {
    const denied = await f.app.request(url, { headers });
    expect(denied.status).toBe(404);
    expect(await denied.text()).toBe(body);
  }
  f.allowed.clear();
  const revoked = await f.app.request(prefix + '/' + f.submitted.taskId + '/timeline' + f.query, { headers });
  expect(revoked.status).toBe(404);
  expect(await revoked.text()).toBe(body);
  expect((await f.app.request(prefix + f.query, { method: 'POST', headers })).status).toBe(404);
});
