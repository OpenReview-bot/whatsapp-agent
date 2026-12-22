import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { createDraftProvider } from '../../src/ai/providers/draft';
import { createFakeLlmProvider } from '../../src/ai/providers/fake-provider';
import type {
  AssigneeVerdict, ConsentCheckContext, ConsentedRosterEntry, ConsentedRosterSource,
} from '../../src/agent/team-coordinator/consented-roster';
import {
  AssigneeNotConsented, DraftAssigneeAssignments,
} from '../../src/agent/team-coordinator/draft-assignee-assignments';
import { isRecord } from '../../src/domain/sqlite-values';
import { ProductionTeamCoordinatorHost } from '../../src/agent/team-coordinator/production-host';
import { createProductionDraftMount } from '../../src/agent/team-coordinator/production-draft';
import { registerDashboardAuth } from '../../src/server/dashboard-auth';
import { registerTeamCoordinatorDraftAssignmentRoutes } from '../../src/server/team-coordinator-draft-assignment-routes';
import { registerTeamCoordinatorDraftProposeRoutes } from '../../src/server/team-coordinator-draft-propose-routes';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

class FakeRoster implements ConsentedRosterSource {
  readonly audits: { memberId: string; verdict: string; context: ConsentCheckContext }[] = [];
  constructor(readonly people: Map<string, { displayName: string; consented: boolean; reason: string | null }>) {}
  assignablePeople() {
    return [...this.people].filter(([, p]) => p.consented).map(([id, p]) => ({ id, displayName: p.displayName }));
  }
  verifyAssignees(_scope: unknown, memberIds: readonly string[], _db: unknown, context: ConsentCheckContext): AssigneeVerdict[] {
    return memberIds.map(memberId => {
      const person = this.people.get(memberId);
      const verdict = { memberId, consented: person?.consented === true, reason: person?.consented ? null : person?.reason ?? 'consent_revoked', consentGeneration: person?.consented ? 1 : null };
      this.audits.push({ memberId, verdict: verdict.consented ? 'consented' : 'refused', context });
      return verdict;
    });
  }
  roster(_scope: unknown, _after: string): { items: ConsentedRosterEntry[]; nextCursor: string | null } {
    return {
      items: [...this.people].map(([memberId, p]) => ({
        ownerId: '00000000-0000-4000-8000-000000000001',
        memberId, enrollmentId: null, displayName: p.displayName,
        consentState: p.consented ? 'consented' as const : 'revoked' as const,
        assignable: p.consented, reason: p.reason, consentGeneration: p.consented ? 1 : null, revision: 1,
      })),
      nextCursor: null,
    };
  }
  recordConsentAudit(_scope: unknown, verdicts: readonly AssigneeVerdict[], context: ConsentCheckContext) {
    for (const verdict of verdicts) this.audits.push({ memberId: verdict.memberId, verdict: verdict.consented ? 'consented' : 'refused', context });
  }
  consentAudit() { return { items: [], nextCursor: null }; }
  summary(scope: { workspaceId: string; ownerId: string }) { return { available: true, consentedMembers: this.assignablePeople().length, ownerId: scope.ownerId }; }
}

function provisionedHost() {
  const folder = mkdtempSync(join(tmpdir(), 'tc-draft-assignments-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'host.db');
  new Database(dbPath).close();
  const first = new ProductionTeamCoordinatorHost(dbPath);
  expect(first.provision()).toBe(true);
  first.close();
  const host = new ProductionTeamCoordinatorHost(dbPath);
  cleanup.push(() => host.close());
  const owner = host.dashboardOwner;
  if (!owner) throw new Error('Expected provisioned dashboard owner');
  const created = host.createProject('Synthetic project', crypto.randomUUID());
  if (!created) throw new Error('Expected project creation');
  return { host, owner, project: created.project };
}

async function draftWithUnresolvedTask(roster: FakeRoster) {
  const { host, owner, project } = provisionedHost();
  const provider = createFakeLlmProvider(async (_messages, options) => ({
    text: JSON.stringify({
      objective: 'Synthetic objective',
      tasks: [{ key: 'collect', title: 'Collect feedback', assigneeId: null, criteria: [], deadline: 'none' }],
      dependencies: [], questions: [],
    }),
    toolCalls: [], modelId: options.model,
  }));
  const mount = createProductionDraftMount({ host, draft: createDraftProvider({ provider }), resolveZone: () => 'UTC', roster });
  if (!mount) throw new Error('Expected production draft mount');
  const requestId = crypto.randomUUID();
  const result = await mount.workflow.propose(
    (() => { const ctx = mount.resolveCurrentProject({ ...owner, projectId: project.id }); if (!ctx) throw new Error('Expected context'); return ctx; })(),
    requestId,
    { projectId: project.id, brief: 'Prepare the launch checklist', desiredDueAt: null, deadlineNotRequired: true },
  );
  expect(result.status).toBe('completed');
  const assignments = new DraftAssigneeAssignments(host.database, owner, host.canReadProject);
  return { host, owner, project, requestId, assignments };
}

test('owner assigns an unresolved task to a consented member and the resolution shows owner provenance', async () => {
  const memberId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([[memberId, { displayName: 'Synthetic Member', consented: true, reason: null }]]));
  const { project, requestId, assignments } = await draftWithUnresolvedTask(roster);
  const scope = { projectId: project.id, requestId, taskKey: 'collect' };
  const before = assignments.resolve({ projectId: project.id, requestId }, roster);
  expect(before?.assignments).toEqual([expect.objectContaining({ taskKey: 'collect', assigneeId: null, source: 'none', reason: 'model_unresolved' })]);

  const assigned = assignments.assign(scope, memberId, roster);
  expect(assigned.assignments).toEqual([expect.objectContaining({ taskKey: 'collect', assigneeId: memberId, source: 'owner', reason: 'assigned' })]);
  expect(assigned.review.tasks[0]).toMatchObject({ assigneeId: memberId, assigneeReason: 'assigned' });
  expect(roster.audits).toContainEqual({ memberId, verdict: 'consented', context: 'owner_assignment' });

  const unassigned = assignments.assign(scope, null, roster);
  expect(unassigned.assignments).toEqual([expect.objectContaining({ assigneeId: null, source: 'owner', reason: 'owner_unassigned' })]);
  expect(unassigned.review.tasks[0]?.unresolved).toContain('assignee');
});

test('assigning a non-consented member is refused with the consent reason and writes nothing', async () => {
  const pendingId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([[pendingId, { displayName: 'Pending Person', consented: false, reason: 'pending_consent' }]]));
  const { host, project, requestId, assignments } = await draftWithUnresolvedTask(roster);
  let thrown: unknown;
  try {
    assignments.assign({ projectId: project.id, requestId, taskKey: 'collect' }, pendingId, roster);
  } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(AssigneeNotConsented);
  if (!(thrown instanceof AssigneeNotConsented)) throw new Error('Expected AssigneeNotConsented');
  expect(thrown.reason).toBe('pending_consent');
  expect(host.database.query('SELECT count(*) AS count FROM tc_draft_assignee_assignments').get()).toEqual({ count: 0 });
});

test('consent revoked after owner assignment degrades the task to unresolved with the revoked reason', async () => {
  const memberId = crypto.randomUUID();
  const person = { displayName: 'Synthetic Member', consented: true, reason: null as string | null };
  const roster = new FakeRoster(new Map([[memberId, person]]));
  const { project, requestId, assignments } = await draftWithUnresolvedTask(roster);
  assignments.assign({ projectId: project.id, requestId, taskKey: 'collect' }, memberId, roster);
  person.consented = false;
  person.reason = 'consent_revoked';
  const resolved = assignments.resolve({ projectId: project.id, requestId }, roster);
  expect(resolved?.assignments).toEqual([expect.objectContaining({ taskKey: 'collect', assigneeId: null, source: 'owner', reason: 'consent_revoked' })]);
  expect(resolved?.review.tasks[0]).toMatchObject({ assigneeId: null, assigneeReason: 'consent_revoked' });
  expect(resolved?.review.tasks[0]?.unresolved).toContain('assignee');
});

test('assignment routes expose the roster, refuse non-consented assignees with 422, and require the owner', async () => {
  const memberId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([
    [memberId, { displayName: 'Synthetic Member', consented: true, reason: null }],
    [pendingId, { displayName: 'Pending Person', consented: false, reason: 'pending_consent' }],
  ]));
  const { host, owner, project, requestId, assignments } = await draftWithUnresolvedTask(roster);
  const token = 'synthetic-sufficiently-long-fixture';
  const app = new Hono();
  const auth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftAssignmentRoutes(app, auth, {
    database: host.database, dashboardOwner: owner, canReadProject: host.canReadProject, roster, assignments,
  }, () => 'http://localhost');
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const base = '/api/team-coordinator/v1';
  const get = (path: string, headers: Record<string, string> = { cookie }) => app.request(base + path, { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = { cookie }) =>
    app.request(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  expect((await get(`/consented-roster?projectId=${project.id}`, {})).status).toBe(401);
  const rosterPage = await (await get(`/consented-roster?projectId=${project.id}`)).json();
  expect(rosterPage.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ memberId, consentState: 'consented', assignable: true }),
    expect.objectContaining({ memberId: pendingId, assignable: false }),
  ]));

  const refused = await post('/objectives/draft-assignments', { projectId: project.id, requestId, taskKey: 'collect', assigneeId: pendingId });
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({ error: 'ASSIGNEE_NOT_CONSENTED', reason: 'pending_consent' });

  const crossOrigin = await post('/objectives/draft-assignments',
    { projectId: project.id, requestId, taskKey: 'collect', assigneeId: memberId }, { cookie, origin: 'https://wrong.example' });
  expect(crossOrigin.status).toBe(403);

  const assigned = await post('/objectives/draft-assignments', { projectId: project.id, requestId, taskKey: 'collect', assigneeId: memberId });
  expect(assigned.status).toBe(200);
  expect((await assigned.json()).assignments).toEqual([expect.objectContaining({ assigneeId: memberId, source: 'owner' })]);

  const read = await get(`/objectives/draft-assignments?projectId=${project.id}&requestId=${requestId}`);
  expect(read.status).toBe(200);
  expect((await read.json()).review.tasks[0]).toMatchObject({ assigneeId: memberId, assigneeReason: 'assigned' });
  expect((await get(`/objectives/draft-assignments?projectId=${project.id}&requestId=${crypto.randomUUID()}`)).status).toBe(404);
});

test('a stored pre-slice artifact without assignee reasons still replays and resolves', async () => {
  const { host, owner, project } = provisionedHost();
  const provider = createFakeLlmProvider(async (_messages, options) => ({
    text: JSON.stringify({
      objective: 'Synthetic objective',
      tasks: [{ key: 'collect', title: 'Collect feedback', assigneeId: null, criteria: [], deadline: 'none' }],
      dependencies: [], questions: [],
    }),
    toolCalls: [], modelId: options.model,
  }));
  const mount = createProductionDraftMount({ host, draft: createDraftProvider({ provider }), resolveZone: () => 'UTC' });
  if (!mount) throw new Error('Expected production draft mount');
  const token = 'synthetic-sufficiently-long-fixture';
  const app = new Hono();
  const auth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftProposeRoutes(app, auth, {
    dashboardOwner: owner, workflow: mount.workflow, resolveCurrentProject: mount.resolveCurrentProject,
  });
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const body = { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' };
  const post = () => app.request('/api/team-coordinator/v1/objectives/propose', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });
  expect((await post()).status).toBe(200);
  // Rewrite the stored artifact to the pre-slice shape (no assigneeReason) with a matching digest.
  const row = host.database.query<{ review_json: string }, []>('SELECT review_json FROM tc_draft_review_artifacts').get();
  if (!row) throw new Error('Expected artifact');
  const parsed: unknown = JSON.parse(row.review_json);
  if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) throw new Error('Expected stored review');
  const legacyTasks = parsed.tasks.map(task => {
    if (!isRecord(task)) throw new Error('Expected stored task');
    const { assigneeReason: _reason, ...rest } = task;
    return rest;
  });
  const legacyBytes = JSON.stringify({ ...parsed, tasks: legacyTasks });
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(legacyBytes).digest('hex');
  host.database.query('UPDATE tc_draft_review_artifacts SET review_json=?, artifact_digest=?').run(legacyBytes, digest);
  host.database.query('UPDATE tc_draft_request_receipts SET receipt_hash=?').run(digest);
  const replay = await post();
  expect(replay.status).toBe(200);
  const completed = await replay.json();
  expect(completed.status).toBe('completed');
  expect(completed.artifact.review.tasks[0]).toMatchObject({ assigneeId: null, assigneeReason: 'no_consented_members' });
});
