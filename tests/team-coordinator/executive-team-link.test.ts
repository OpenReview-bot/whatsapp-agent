import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';
import { registerExecutiveTeamLinkRoutes } from '../../src/server/team-coordinator-executive-team-link-routes';

/** #260 slice 3: an executive follow-up points at the Team Coordinator task it serves. */
const id = () => crypto.randomUUID();
const jid = '15550100123@s.whatsapp.net';
const otherJid = '15550100999@s.whatsapp.net';
const now = 1_800_000_000_000;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

function fixture() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  cleanup.push(() => db.close());
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  cleanup.push(() => directory.close());
  for (const [primary, lid] of [[jid, '90123@lid'], [otherJid, '90999@lid']] as const) {
    directory.observeAlias({ brandId: 'synthetic', jid: primary });
    directory.observeAlias({ brandId: 'synthetic', jid: lid });
    directory.verifyAliasRelationship({ brandId: 'synthetic', primaryJid: primary, relatedJid: lid,
      source: 'owner_verified', evidenceRef: id() });
  }
  const owner = { workspaceId: id(), actorId: id() };
  const scope = { workspaceId: owner.workspaceId, projectId: id(), objectiveId: id() };
  const readOnlyProject = id();
  const memberId = id(), otherMember = id(), taskId = id(), otherTask = id();
  const repo = new TeamCoordinatorRepository(db);
  repo.createProject(scope.workspaceId, scope.projectId);
  repo.createProject(scope.workspaceId, readOnlyProject);
  repo.createObjective(scope);
  for (const [task, assignee] of [[taskId, memberId], [otherTask, otherMember]] as const) {
    const criterionId = id();
    repo.commitTask({ kind: 'create', task: { ...scope, id: task, assigneeId: assignee, title: 'Synthetic task',
      dueAt: now + 90_000, zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0, criteriaIds: [criterionId] },
    criteria: [{ ...scope, id: criterionId, taskId: task, verification: 'reviewer_evidence', reviewerId: owner.actorId }],
    mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id() });
  }
  const authority = { workspaceId: owner.workspaceId, ownerId: owner.actorId, coordinatorId: id(),
    brandId: 'synthetic', transportAccountId: id() };
  const policy = new TeamPolicyStore(db, authority, directory);
  const principal = { ...owner, role: 'owner' as const };
  policy.recordEnrollment(principal, { ...scope, memberId, jid, intent: 'grant', consentSource: id(), expectedRevision: 0 }, now);
  policy.recordEnrollment(principal, { ...scope, memberId: otherMember, jid: otherJid, intent: 'grant', consentSource: id(),
    expectedRevision: 0 }, now);
  const store = new CeoExecutiveSettingsStore(':memory:');
  cleanup.push(() => store.close());
  const thread = store.createFollowUpTask({ chatId: jid, taskSummary: 'Send the launch deck', ceoChatId: '15550100000@s.whatsapp.net' }, now);
  const app = new Hono();
  registerExecutiveTeamLinkRoutes(app, c => c.req.header('x-owner') === 'yes', {
    database: db, dashboardOwner: owner, store, now: () => now + 5,
    canReadProject: (s, conn) => conn.inTransaction && s.actorId === owner.actorId,
    canManageProject: (s, conn) => conn.inTransaction && s.actorId === owner.actorId && s.projectId === scope.projectId,
  }, () => 'http://localhost');
  const path = (threadId: string = thread.id) => `/api/team-coordinator/v1/executive/followups/${threadId}/team-task`;
  const request = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) => app.request(url, {
    method, headers: { 'x-owner': 'yes', 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { db, store, owner, scope, readOnlyProject, memberId, taskId, otherTask, policy, principal, thread, app, path, request };
}

describe('executive follow-up to Team Coordinator task link (#260 slice 3)', () => {
  test('the owner links a follow-up to the task its own employee is assigned, and can clear it', async () => {
    const f = fixture();
    expect(f.thread.teamTask).toBeNull();
    const link = { projectId: f.scope.projectId, objectiveId: f.scope.objectiveId, taskId: f.taskId };
    expect((await f.app.request(f.path(), { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(link) })).status).toBe(401);
    const res = await f.request(f.path(), 'PUT', link);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ thread: { id: f.thread.id, teamTask: { ...link, linkedAt: now + 5 } } });
    expect(f.store.getFollowUpThread(f.thread.id)?.teamTask).toEqual({ ...link, linkedAt: now + 5 });
    // The chat id resolves the same follow-up, like the other follow-up routes.
    expect((await f.request(f.path(jid), 'PUT', link)).status).toBe(200);

    const cleared = await f.request(f.path(), 'DELETE');
    expect(cleared.status).toBe(200);
    expect(f.store.getFollowUpThread(f.thread.id)?.teamTask).toBeNull();
  });

  test('refuses a task assigned to someone else, an unknown task, and a project the owner cannot manage', async () => {
    const f = fixture();
    const base = { projectId: f.scope.projectId, objectiveId: f.scope.objectiveId };
    expect((await f.request(f.path(), 'PUT', { ...base, taskId: f.otherTask })).status).toBe(409);
    expect((await f.request(f.path(), 'PUT', { ...base, taskId: id() })).status).toBe(404);
    expect((await f.request(f.path(), 'PUT', { ...base, projectId: f.readOnlyProject, taskId: f.taskId })).status).toBe(404);
    expect((await f.request(f.path(id()), 'PUT', { ...base, taskId: f.taskId })).status).toBe(404);
    for (const body of [{}, { ...base }, { ...base, taskId: 'x' }, { ...base, taskId: f.taskId, extra: 1 }]) {
      expect((await f.request(f.path(), 'PUT', body)).status).toBe(400);
    }
    expect((await f.request(f.path(), 'PUT', { ...base, taskId: f.taskId }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await f.request(f.path(), 'PUT', { ...base, taskId: f.taskId, pad: 'x'.repeat(2000) })).status).toBe(413);
    expect(f.store.getFollowUpThread(f.thread.id)?.teamTask).toBeNull();
  });

  test('a revoked enrollment, a completed follow-up or a task already linked elsewhere refuse the link', async () => {
    const f = fixture();
    const link = { projectId: f.scope.projectId, objectiveId: f.scope.objectiveId, taskId: f.taskId };
    f.policy.recordEnrollment(f.principal, { ...f.scope, memberId: f.memberId, jid, intent: 'revoke', consentSource: id(),
      expectedRevision: 1 }, now + 1);
    expect(await (await f.request(f.path(), 'PUT', link)).json()).toEqual({ error: 'ASSIGNEE_MISMATCH' });

    const g = fixture();
    const gLink = { projectId: g.scope.projectId, objectiveId: g.scope.objectiveId, taskId: g.taskId };
    expect((await g.request(g.path(), 'PUT', gLink)).status).toBe(200);
    const second = g.store.createFollowUpTask({ chatId: jid, taskSummary: 'Second task', ceoChatId: '15550100000@s.whatsapp.net' }, now);
    expect(await (await g.request(g.path(second.id), 'PUT', gLink)).json()).toEqual({ error: 'TASK_ALREADY_LINKED' });
    g.store.updateFollowUpThreadState(second.id, { status: 'completed', state: 'completed' }, now);
    expect((await g.request(g.path(second.id), 'PUT', gLink)).status).toBe(409);
    // A second active follow-up on the same chat cannot be linked to another task either.
    const third = g.store.createFollowUpTask({ chatId: jid, taskSummary: 'Third task', ceoChatId: '15550100000@s.whatsapp.net' }, now);
    expect(await (await g.request(g.path(third.id), 'PUT', { ...gLink, taskId: g.otherTask })).json()).toEqual({ error: 'CHAT_ALREADY_LINKED' });
  });

  test('lists no pending proposals before any linked message was proposed', async () => {
    const f = fixture();
    const url = '/api/team-coordinator/v1/executive/team-proposals';
    expect((await f.app.request(url)).status).toBe(401);
    const res = await f.app.request(url, { headers: { 'x-owner': 'yes' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
    expect((await f.app.request(url + '?all=1', { headers: { 'x-owner': 'yes' } })).status).toBe(400);
  });

  test('routes report unavailable without a coordinator scope', async () => {
    const app = new Hono();
    registerExecutiveTeamLinkRoutes(app, () => true);
    expect((await app.request(`/api/team-coordinator/v1/executive/followups/${id()}/team-task`, { method: 'DELETE' })).status).toBe(503);
  });
});
