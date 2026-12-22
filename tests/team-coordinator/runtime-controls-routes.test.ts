import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { createTeamRuntimeFactsPort } from '../../src/agent/team-coordinator/runtime-facts';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';
import { parseControlsPatch, registerTeamCoordinatorRuntimeControlsRoutes } from '../../src/server/team-coordinator-runtime-controls-routes';

/** #260 slice 3: owner routes for the team follow-up runtime controls and recipient opt-ins. */
const id = () => crypto.randomUUID();
const jid = '15550100123@s.whatsapp.net';
const now = 1_800_000_000_000;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

function fixture() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  cleanup.push(() => db.close());
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  cleanup.push(() => directory.close());
  directory.observeAlias({ brandId: 'synthetic', jid });
  directory.observeAlias({ brandId: 'synthetic', jid: '90123@lid' });
  directory.verifyAliasRelationship({ brandId: 'synthetic', primaryJid: jid, relatedJid: '90123@lid',
    source: 'owner_verified', evidenceRef: id() });
  const owner = { workspaceId: id(), actorId: id() };
  const projectId = id(), otherProject = id(), readOnlyProject = id(), memberId = id();
  const authority = { workspaceId: owner.workspaceId, ownerId: owner.actorId, coordinatorId: id(),
    brandId: 'synthetic', transportAccountId: id() };
  const repo = new TeamCoordinatorRepository(db);
  repo.createProject(owner.workspaceId, projectId);
  repo.createProject(owner.workspaceId, otherProject);
  repo.createProject(owner.workspaceId, readOnlyProject);
  const policy = new TeamPolicyStore(db, authority, directory);
  const principal = { ...owner, role: 'owner' as const };
  policy.recordEnrollment(principal, { workspaceId: owner.workspaceId, projectId, memberId, jid, intent: 'grant',
    consentSource: id(), expectedRevision: 0 }, now);
  const app = new Hono();
  registerTeamCoordinatorRuntimeControlsRoutes(app, c => c.req.header('x-owner') === 'yes', {
    database: db, dashboardOwner: owner, now: () => now,
    canReadProject: (scope, conn) => conn.inTransaction && scope.actorId === owner.actorId && scope.projectId !== otherProject,
    canManageProject: (scope, conn) => conn.inTransaction && scope.actorId === owner.actorId && scope.projectId === projectId,
  }, () => 'http://localhost');
  const path = (project: string = projectId, suffix = '') => `/api/team-coordinator/v1/projects/${project}/runtime-controls${suffix}`;
  const request = (url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => app.request(url, {
    method, headers: { 'x-owner': 'yes', 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { db, directory, owner, authority, projectId, otherProject, readOnlyProject, memberId, policy, principal, path, request, app };
}

describe('team runtime controls routes (#260 slice 3)', () => {
  test('reads the closed defaults until the owner sets anything', async () => {
    const f = fixture();
    expect((await f.app.request(f.path())).status).toBe(401);
    const res = await f.request(f.path());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      projectId: f.projectId, stored: false, projectMode: 'shadow', paused: false, risk: 'sensitive',
      releaseApprovedAt: null, humanEscalationReady: false, updatedBy: null, updatedAt: null, optedInMemberIds: [],
    });
    expect((await f.request(f.path(f.otherProject))).status).toBe(404);
    expect((await f.request(f.path(id()))).status).toBe(404);
    expect((await f.request(f.path('not-an-id'))).status).toBe(400);
    expect((await f.request(f.path() + '?x=1')).status).toBe(400);
  });

  test('the owner changes controls with a strict partial update that records who did it', async () => {
    const f = fixture();
    const res = await f.request(f.path(), 'PATCH', { projectMode: 'copilot', risk: 'standard', releaseApproved: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ stored: true, projectMode: 'copilot', risk: 'standard', paused: false,
      releaseApprovedAt: now, humanEscalationReady: false, updatedBy: f.owner.actorId, updatedAt: now });
    const second = await f.request(f.path(), 'PATCH', { paused: true, releaseApproved: false });
    expect(await second.json()).toMatchObject({ projectMode: 'copilot', paused: true, releaseApprovedAt: null });

    for (const body of [{}, { projectMode: 'live' }, { risk: 'low' }, { paused: 'yes' }, { extra: true }, [], null]) {
      expect((await f.request(f.path(), 'PATCH', body)).status).toBe(400);
    }
    // A project the owner can read but not manage refuses writes.
    expect((await f.request(f.path(id()), 'PATCH', { paused: true })).status).toBe(404);
    expect((await f.request(f.path(f.readOnlyProject))).status).toBe(200);
    expect((await f.request(f.path(f.readOnlyProject), 'PATCH', { paused: true })).status).toBe(404);
    expect((await f.request(f.path(f.otherProject), 'PATCH', { paused: true })).status).toBe(404);
    expect((await f.request(f.path(), 'PATCH', { paused: true, note: 'x'.repeat(2000) })).status).toBe(413);
    expect((await f.request(f.path(), 'PATCH', { paused: false }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await f.request(f.path(), 'PATCH', { paused: false }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await f.app.request(f.path(), { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: false }) })).status).toBe(401);
  });

  test('opt-ins apply to an enrolled member only and reach the delivery fence facts', async () => {
    const f = fixture();
    expect((await f.request(f.path(f.projectId, `/opt-ins/${id()}`), 'PUT', {})).status).toBe(404);
    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'PUT', { note: 'x' })).status).toBe(400);
    const put = await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'PUT', {});
    expect(put.status).toBe(200);
    expect(await (await f.request(f.path())).json()).toMatchObject({ optedInMemberIds: [f.memberId] });

    const facts = createTeamRuntimeFactsPort({ authority: f.authority, directory: f.directory, database: f.db,
      transport: 'meta-cloud', chatMode: () => 'autopilot', lastInboundAt: () => now - 100 });
    const team = { workspaceId: f.owner.workspaceId, projectId: f.projectId, objectiveId: id(), taskId: id(), taskRevision: 1,
      memberId: f.memberId, enrollmentRevision: 1, consentGeneration: 1, grantId: id(), grantRevision: 1, approvalId: id(),
      approvalRevision: 1, transportAccountId: f.authority.transportAccountId, action: 'ask' as const };
    // The fence reads used actions from the send ledger; an empty ledger is enough here.
    f.db.run('CREATE TABLE send_intents (source_kind TEXT, state TEXT, payload_json TEXT)');
    expect(facts.readRuntimeFacts(team, f.db, now)?.delivery.recipientOptIn).toBe(true);

    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'DELETE')).status).toBe(200);
    expect(await (await f.request(f.path())).json()).toMatchObject({ optedInMemberIds: [] });
    expect(facts.readRuntimeFacts(team, f.db, now)?.delivery.recipientOptIn).toBe(false);
  });

  test('a revoked enrollment can no longer be opted in and drops out of the list', async () => {
    const f = fixture();
    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'PUT', {})).status).toBe(200);
    f.policy.recordEnrollment(f.principal, { workspaceId: f.owner.workspaceId, projectId: f.projectId, memberId: f.memberId,
      jid, intent: 'revoke', consentSource: id(), expectedRevision: 1 }, now + 1);
    expect(await (await f.request(f.path())).json()).toMatchObject({ optedInMemberIds: [] });
    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'PUT', {})).status).toBe(404);
    // Revoking still clears the stale row, and a re-enrollment starts without an opt-in.
    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'DELETE')).status).toBe(200);
    expect(f.db.query('SELECT COUNT(*) AS n FROM tc_recipient_opt_ins').get()).toEqual({ n: 0 });
  });

  test('an opt-in recorded before a revocation does not count for a re-enrollment', async () => {
    const f = fixture();
    expect((await f.request(f.path(f.projectId, `/opt-ins/${f.memberId}`), 'PUT', {})).status).toBe(200);
    f.policy.recordEnrollment(f.principal, { workspaceId: f.owner.workspaceId, projectId: f.projectId, memberId: f.memberId,
      jid, intent: 'revoke', consentSource: id(), expectedRevision: 1 }, now + 1);
    f.policy.recordEnrollment(f.principal, { workspaceId: f.owner.workspaceId, projectId: f.projectId, memberId: f.memberId,
      jid, intent: 'grant', consentSource: id(), expectedRevision: 2 }, now + 2);
    expect(await (await f.request(f.path())).json()).toMatchObject({ optedInMemberIds: [] });
    f.db.run('CREATE TABLE send_intents (source_kind TEXT, state TEXT, payload_json TEXT)');
    const facts = createTeamRuntimeFactsPort({ authority: f.authority, directory: f.directory, database: f.db,
      transport: 'meta-cloud', chatMode: () => 'autopilot', lastInboundAt: () => now - 100 });
    const team = { workspaceId: f.owner.workspaceId, projectId: f.projectId, objectiveId: id(), taskId: id(), taskRevision: 1,
      memberId: f.memberId, enrollmentRevision: 3, consentGeneration: 2, grantId: id(), grantRevision: 1, approvalId: id(),
      approvalRevision: 1, transportAccountId: f.authority.transportAccountId, action: 'ask' as const };
    expect(facts.readRuntimeFacts(team, f.db, now + 3)?.delivery.recipientOptIn).toBe(false);
  });

  test('routes report unavailable when the host has no coordinator scope', async () => {
    const app = new Hono();
    registerTeamCoordinatorRuntimeControlsRoutes(app, () => true);
    expect((await app.request(`/api/team-coordinator/v1/projects/${id()}/runtime-controls`)).status).toBe(503);
  });

  test('parseControlsPatch accepts only known fields with their exact types', () => {
    expect(parseControlsPatch({ projectMode: 'autopilot', humanEscalationReady: true }))
      .toEqual({ projectMode: 'autopilot', humanEscalationReady: true });
    expect(parseControlsPatch({ risk: 'employment' })).toEqual({ risk: 'employment' });
    expect(parseControlsPatch({ projectMode: 'autopilot', paused: 1 })).toBeUndefined();
  });
});
