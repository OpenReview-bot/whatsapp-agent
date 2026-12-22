import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { TeamApprovalStore } from '../../src/agent/team-coordinator/approval-store';
import { teamApprovalDigest, type TeamTextInput } from '../../src/agent/team-coordinator/delivery';
import type { TeamPolicyRuntime } from '../../src/agent/team-coordinator/policy';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { isRecord } from '../../src/domain/sqlite-values';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';
import { createApiServer } from '../../src/server/api';
import type { TeamCoordinatorApprovalRoutes } from '../../src/server/team-coordinator-approval-routes';
import { SSEBroadcaster } from '../../src/server/sse';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const id = () => crypto.randomUUID();
const now = Date.now();
const prefix = '/api/team-coordinator/v1';
const token = id();
const jid = '15550100123@s.whatsapp.net';
const disposers: (() => void)[] = [];
afterEach(() => { for (const dispose of disposers.splice(0).toReversed()) dispose(); });

function fixture() {
  const db = new Database(':memory:');
  const directory = new ContactIdentityDirectory({ dbPath: ':memory:', verifyEvidence: () => true });
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  disposers.push(() => db.close(), () => directory.close(), () => memoryStore.close());
  db.exec('PRAGMA foreign_keys = ON');
  const scope = { workspaceId: id(), projectId: id(), objectiveId: id() };
  const foreignWorkspaceId = id();
  const foreignObjectiveId = id();
  const deniedProjectId = id();
  const authority = { workspaceId: scope.workspaceId, ownerId: id(), coordinatorId: id(),
    brandId: 'fixture-composition', transportAccountId: id() };
  const owner = { workspaceId: scope.workspaceId, actorId: authority.ownerId, role: 'owner' as const };
  const coordinator = { workspaceId: scope.workspaceId, actorId: authority.coordinatorId, role: 'coordinator' as const };
  const memberId = id(), taskId = id(), criterionId = id(), grantId = id(), consentSource = id();
  directory.observeAlias({ brandId: authority.brandId, jid });
  directory.observeAlias({ brandId: authority.brandId, jid: '90123@lid' });
  directory.verifyAliasRelationship({
    brandId: authority.brandId, primaryJid: jid, relatedJid: '90123@lid',
    source: 'owner_verified', evidenceRef: consentSource
  });
  const tasks = new TeamCoordinatorRepository(db);
  const policy = new TeamPolicyStore(db, authority, directory);
  tasks.createProject(scope.workspaceId, scope.projectId);
  tasks.createProject(scope.workspaceId, deniedProjectId);
  tasks.createProject(foreignWorkspaceId, scope.projectId);
  tasks.createObjective(scope);
  tasks.createObjective({ workspaceId: foreignWorkspaceId, projectId: scope.projectId, objectiveId: foreignObjectiveId });
  tasks.commitTask({
    ...scope, kind: 'create', task: {
      ...scope, id: taskId, assigneeId: memberId, title: 'Synthetic private task', dueAt: null,
      zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0, criteriaIds: [criterionId]
    }, criteria: [{ ...scope, id: criterionId, taskId, verification: 'reviewer_evidence', reviewerId: owner.actorId }],
    mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id()
  });
  tasks.commitTask({
    ...scope, kind: 'transition', taskId, command: { kind: 'assign', expectedRevision: 0 },
    mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id()
  });
  policy.recordEnrollment(owner, { ...scope, memberId, jid, intent: 'grant', consentSource, expectedRevision: 0 }, now);
  policy.issueGrant(owner, {
    ...scope, grantId, expectedRevision: 0, memberIds: [memberId], actions: ['ask'], purpose: 'synthetic-review',
    mode: 'copilot', maxActions: 2, startsAt: now, endsAt: now + 120_000, policyRevision: 2, approvedInstructionIds: []
  });
  const input: TeamTextInput = {
    sourceKind: 'team', sourceId: id(), sourceRevision: 1, policyRevision: 2,
    actionKind: 'text', chatId: jid, text: 'synthetic approval text marker', expiresAt: now + 60_000,
    recipientBinding: directory.bindRecipient({ brandId: authority.brandId, jid }),
    team: { ...scope, taskId, taskRevision: 1, memberId, enrollmentRevision: 1, consentGeneration: 1,
      grantId, grantRevision: 1, approvalId: id(), approvalRevision: 1, transportAccountId: authority.transportAccountId, action: 'ask' }
  };
  const runtime: TeamPolicyRuntime = {
    now, policyRevision: 2, projectMode: 'copilot', chatMode: 'autopilot', usedActions: 0, paused: false, risk: 'standard',
    delivery: {
      transport: 'meta-cloud', transportAccountId: authority.transportAccountId, releaseApproved: true,
      recipientOptIn: true, humanEscalation: true, initiating: false, lastInboundAt: now - 100, approvedTemplate: false
    }
  };
  const approvals = new TeamApprovalStore(db, authority, directory);
  approvals.propose(coordinator, input, { purpose: 'synthetic-review' }, runtime);
  const matched = (candidate: { workspaceId: string; projectId: string; actorId: string }, txn: Database) =>
    txn.inTransaction && candidate.workspaceId === owner.workspaceId && candidate.actorId === owner.actorId
      && candidate.projectId === scope.projectId;
  let resolves = 0, readGrants = 0;
  const approval: Omit<TeamCoordinatorApprovalRoutes, 'database' | 'dashboardOwner'> = {
    authority, directory, now: () => now,
    canDecideProject: matched,
    resolveApproval(supplied, txn) {
      resolves++;
      return matched(supplied, txn) && supplied.approvalId === input.team.approvalId ? { input, runtime } : undefined;
    }
  };

  function app(options: { enabled?: boolean; mapped?: boolean; token?: string; mismatchedAuthority?: boolean; roster?: boolean; context?: boolean; candidateProjectIds?: readonly string[]; preview?: boolean; denyRead?: boolean; denyDecide?: boolean } = {}) {
    return createApiServer({
      dashboardToken: options.token ?? token,
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'fixture-no-model-call' })), memoryStore),
      sse: new SSEBroadcaster(),
      teamCoordinatorDigest: options.mapped === false ? undefined : {
        database: db, dashboardOwner: { workspaceId: owner.workspaceId, actorId: owner.actorId },
        canReadProject(candidate, txn) { readGrants++; return options.denyRead !== true && matched(candidate, txn); }
      },
      teamCoordinatorMetadata: options.enabled === true,
      teamCoordinatorRoster: options.roster === true,
      teamCoordinatorContext: options.context === true,
      teamCoordinatorProjects: options.candidateProjectIds === undefined
        ? undefined
        : { candidateProjectIds: options.candidateProjectIds },
      teamCoordinatorApprovalPreview: options.preview === true,
      teamCoordinatorApproval: options.enabled === true ? {
        ...approval, authority: options.mismatchedAuthority ? { ...authority, ownerId: id() } : authority,
        canDecideProject: (candidate, txn) => options.denyDecide !== true && matched(candidate, txn)
      } : undefined
    });
  }
  const path = `${prefix}/approvals/${input.team.approvalId}/decide`;
  const body = { projectId: scope.projectId, digest: teamApprovalDigest(input), mutationId: id(), expectedRevision: 0, decision: 'approve' };
  const query = '?projectId=' + scope.projectId;
  const outbox = () => db.query('SELECT * FROM tc_outbox ORDER BY rowid').all();
  return {
    app, approvals, input, runtime, resolves: () => resolves, readGrants: () => readGrants, path, body, query, outbox,
    workspaceId: scope.workspaceId, projectId: scope.projectId, objectiveId: scope.objectiveId, foreignObjectiveId, deniedProjectId
  };
}

const bearer = { authorization: `Bearer ${token}` };
const post = (app: ReturnType<typeof createApiServer>, path: string, body: unknown, headers: Record<string, string>) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('application mounts extra routes disabled unless the exact trusted owner mapping and token are configured', async () => {
  const f = fixture();
  for (const app of [f.app(), f.app({ enabled: true, mapped: false }), f.app({ enabled: true, token: '' })]) {
    const metadata = await app.request(prefix + '/objectives' + f.query, { headers: bearer });
    expect(metadata.status).toBe(503);
    expect(metadata.headers.get('cache-control')).toBe('no-store');
    expect((await post(app, f.path, f.body, bearer)).status).toBe(503);
  }
  const mismatched = f.app({ enabled: true, mismatchedAuthority: true });
  expect((await post(mismatched, f.path, f.body, bearer)).status).toBe(503);
  expect(f.resolves()).toBe(0);
  expect(f.readGrants()).toBe(0);
  expect(f.approvals.readApproved(f.input, f.runtime)).toBeUndefined();
});

test('mapped auth is shared by digest, tasks, metadata and decisions; only an approval receipt changes', async () => {
  const f = fixture();
  const app = f.app({ enabled: true });
  const outbox = f.outbox();
  expect((await app.request(prefix + '/objectives' + f.query)).status).toBe(401);
  expect((await post(app, f.path, f.body, { authorization: 'Bearer unrelated' })).status).toBe(401);
  expect(f.resolves()).toBe(0);
  expect(f.readGrants()).toBe(0);

  const login = await app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).not.toBe('');
  const headers = { cookie };
  const metadata = await app.request(prefix + '/objectives' + f.query, { headers });
  expect(metadata.status).toBe(200);
  const raw = await metadata.text();
  expect(JSON.parse(raw)).toEqual({ objectives: [{ id: f.objectiveId }], nextCursor: null });
  expect(raw).not.toContain(f.foreignObjectiveId);
  expect((await app.request(prefix + '/capabilities' + f.query, { headers })).status).toBe(200);
  expect((await app.request(prefix + '/digest' + f.query, { headers })).status).toBe(200);
  expect((await app.request(prefix + '/tasks' + f.query, { headers })).status).toBe(200);
  expect((await app.request(prefix + '/objectives?projectId=' + f.deniedProjectId, { headers })).status).toBe(404);
  expect((await post(app, f.path, { ...f.body, projectId: f.deniedProjectId }, headers)).status).toBe(404);
  expect(f.resolves()).toBe(0);

  const decided = await post(app, f.path, f.body, headers);
  expect(decided.status).toBe(200);
  expect(await decided.json()).toEqual({
    id: f.input.team.approvalId, state: 'approved', revision: 1, resolvedAt: now
  });
  expect(f.approvals.readApproved(f.input, f.runtime)).toBeDefined();
  expect(f.outbox()).toEqual(outbox);
  await app.request('/api/auth/session', { method: 'DELETE', headers });
  expect((await app.request(prefix + '/objectives' + f.query, { headers })).status).toBe(401);
  expect((await post(app, f.path, f.body, headers)).status).toBe(401);
});

test('roster has an independent default-off flag and uses the mapped dashboard and project read grant', async () => {
  const f = fixture();
  const roster = prefix + '/members' + f.query;
  const off = f.app({ enabled: true });
  expect((await off.request(roster, { headers: bearer })).status).toBe(503);
  const noMapping = f.app({ roster: true, mapped: false });
  expect((await noMapping.request(roster, { headers: bearer })).status).toBe(503);
  const app = f.app({ roster: true });
  expect((await app.request(roster)).status).toBe(401);
  const response = await app.request(roster, { headers: bearer });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    members: [{ memberId: f.input.team.memberId, revision: 1, revoked: false }], nextCursor: null
  });
  expect((await app.request(prefix + '/members?projectId=' + f.deniedProjectId, { headers: bearer })).status).toBe(404);
  expect((await app.request(prefix + '/objectives' + f.query, { headers: bearer })).status).toBe(503);
});

test('approval preview explicitly shares decision scope, hides inactive proposals and never enqueues a send', async () => {
  const f = fixture();
  const path = prefix + '/approvals/' + f.input.team.approvalId;
  expect((await f.app({ enabled: true }).request(path + f.query, { headers: bearer })).status).toBe(503);
  expect((await f.app({ preview: true }).request(path + f.query, { headers: bearer })).status).toBe(503);
  expect((await f.app({ enabled: true, preview: true, mismatchedAuthority: true })
    .request(path + f.query, { headers: bearer })).status).toBe(503);

  const app = f.app({ enabled: true, preview: true });
  const outbox = f.outbox();
  expect((await app.request(path + f.query)).status).toBe(401);
  expect((await app.request(path + '?projectId=' + f.deniedProjectId, { headers: bearer })).status).toBe(404);
  for (const options of [{ denyRead: true }, { denyDecide: true }]) {
    const denied = f.app({ enabled: true, preview: true, ...options });
    expect((await denied.request(path + f.query, { headers: bearer })).status).toBe(404);
  }
  expect(f.resolves()).toBe(0);
  const preview = await app.request(path + f.query, { headers: bearer });
  expect(preview.status).toBe(200);
  expect(preview.headers.get('cache-control')).toBe('no-store');
  expect(await preview.json()).toEqual({
    id: f.input.team.approvalId, revision: 0, digest: teamApprovalDigest(f.input),
    expiresAt: f.input.expiresAt, recipientMemberId: f.input.team.memberId, text: f.input.text
  });
  expect(f.approvals.readApproved(f.input, f.runtime)).toBeUndefined();
  expect(f.outbox()).toEqual(outbox);
  expect((await post(app, f.path, f.body, bearer)).status).toBe(200);
  expect((await app.request(path + f.query, { headers: bearer })).status).toBe(404);
  expect(f.outbox()).toEqual(outbox);
});

test('catalog is a separate candidate-list opt-in; no owner mapping or token leaves it unavailable', async () => {
  const f = fixture();
  const catalog = prefix + '/projects';
  const candidateProjectIds = [f.projectId];
  for (const app of [
    f.app(), f.app({ enabled: true, roster: true, preview: true }),
    f.app({ candidateProjectIds, mapped: false }), f.app({ candidateProjectIds, token: '' }),
  ]) {
    const unavailable = await app.request(catalog, { headers: bearer });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');
  }
  const empty = f.app({ candidateProjectIds: [] });
  expect((await empty.request(catalog)).status).toBe(401);
  const response = await empty.request(catalog, { headers: bearer });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ projects: [], nextCursor: null });
  expect(f.readGrants()).toBe(0);
  expect(f.resolves()).toBe(0);
});

test('configured catalog uses the actual owner session and shared project grant without enabling adjacent routes', async () => {
  const f = fixture();
  const catalog = prefix + '/projects';
  const candidateProjectIds = [f.projectId, f.deniedProjectId, id(), f.projectId];
  const app = f.app({ candidateProjectIds });
  expect((await app.request(catalog)).status).toBe(401);
  expect(f.readGrants()).toBe(0);
  const login = await app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).not.toBe('');
  const headers = { cookie };
  const visible = await app.request(catalog, { headers });
  expect(visible.status).toBe(200);
  expect(visible.headers.get('cache-control')).toBe('no-store');
  expect(await visible.json()).toEqual({ projects: [{ id: f.projectId }], nextCursor: null });
  expect((await app.request(catalog + '?afterProjectId=' + f.deniedProjectId, { headers })).status).toBe(404);
  const denied = await f.app({ candidateProjectIds, denyRead: true }).request(catalog, { headers: bearer });
  expect(denied.status).toBe(200);
  expect(await denied.json()).toEqual({ projects: [], nextCursor: null });
  for (const adjacent of ['/objectives', '/members', '/approvals/' + f.input.team.approvalId]) {
    expect((await app.request(prefix + adjacent + f.query, { headers })).status).toBe(503);
  }
  expect((await post(app, f.path, f.body, headers)).status).toBe(503);
  await app.request('/api/auth/session', { method: 'DELETE', headers });
  expect((await app.request(catalog, { headers })).status).toBe(401);
  expect(f.resolves()).toBe(0);
});

test('browser context mount requires its own opt-in, shared owner mapping, and a configured dashboard credential', async () => {
  const f = fixture();
  const context = prefix + '/context';
  for (const app of [
    f.app(), f.app({ enabled: true, roster: true, preview: true, candidateProjectIds: [f.projectId] }),
    f.app({ context: true, mapped: false }), f.app({ context: true, token: '' })
  ]) {
    const unavailable = await app.request(context, { headers: bearer });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');
  }
  expect(f.readGrants()).toBe(0);
  expect(f.resolves()).toBe(0);
});

test('context reports only the exact configured workspace and a live browser epoch independent of adjacent routes', async () => {
  const f = fixture();
  const context = prefix + '/context';
  const app = f.app({ context: true });
  expect((await app.request(context)).status).toBe(401);
  expect((await app.request(context, { headers: bearer })).status).toBe(401);
  const login = await app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).not.toBe('');
  const headers = { cookie };
  const response = await app.request(context, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('set-cookie')).toBeNull();
  const result: unknown = await response.json();
  if (!isRecord(result)) throw new Error('Expected browser context');
  expect(Number.isSafeInteger(result.sessionEpoch)).toBe(true);
  expect(result).toEqual({ workspaceId: f.workspaceId, sessionEpoch: result.sessionEpoch });
  expect(await (await app.request(context, { headers })).json()).toEqual(result);
  expect(f.readGrants()).toBe(0);
  for (const adjacent of ['/projects', '/objectives' + f.query, '/members' + f.query,
    '/approvals/' + f.input.team.approvalId + f.query]) {
    expect((await app.request(prefix + adjacent, { headers })).status).toBe(503);
  }
  expect(await (await app.request(prefix + '/digest' + f.query, { headers })).json())
    .toMatchObject({ workspaceId: f.workspaceId, projectId: f.projectId });
  await app.request('/api/auth/session', { method: 'DELETE', headers });
  expect((await app.request(context, { headers: { ...bearer, cookie } })).status).toBe(401);
  expect(f.resolves()).toBe(0);
});

test('pending approval catalog is fail-closed and exposes only verified previews, not send effects', async () => {
  const f=fixture();
  const path=prefix+'/approvals'+f.query;
  expect((await f.app({enabled:true}).request(path,{headers:bearer})).status).toBe(503);
  const app=f.app({enabled:true,preview:true});
  expect((await app.request(path)).status).toBe(401);
  expect((await app.request(prefix+'/approvals?projectId='+f.deniedProjectId,{headers:bearer})).status).toBe(404);
  const before=f.outbox();
  const response=await app.request(path,{headers:bearer});
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({items:[{id:f.input.team.approvalId,revision:0,digest:teamApprovalDigest(f.input),expiresAt:f.input.expiresAt,recipientMemberId:f.input.team.memberId,text:f.input.text,taskId:f.input.team.taskId}],nextCursor:null});
  expect((await post(app,f.path,f.body,bearer)).status).toBe(200);
  expect(await (await app.request(path,{headers:bearer})).json()).toEqual({items:[],nextCursor:null});
  expect(f.outbox()).toEqual(before);
});

test('main application registers draft route fail-closed without trusted draft host', async () => {
 const f=fixture();
 const app=f.app({enabled:true,context:true});
 const response=await post(app,prefix+'/objectives/propose',{projectId:f.projectId,requestId:id(),brief:'Synthetic'},bearer);
 expect(response.status).toBe(503);
 expect(await response.json()).toEqual({error:'TEAM_DRAFT_UNAVAILABLE'});
});
