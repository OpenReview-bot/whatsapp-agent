import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { createDraftProvider } from '../../src/ai/providers/draft';
import { createFakeLlmProvider } from '../../src/ai/providers/fake-provider';
import {
  DraftAssignmentUnavailable, DraftAssigneeAssignments,
} from '../../src/agent/team-coordinator/draft-assignee-assignments';
import {
  ProductionParticipantAuthorization, readConsentedRosterOwnerSummaries,
} from '../../src/agent/team-coordinator/production-participant-authorization';
import { ProductionTeamCoordinatorHost } from '../../src/agent/team-coordinator/production-host';
import { createProductionDraftMount } from '../../src/agent/team-coordinator/production-draft';
import { registerDashboardAuth } from '../../src/server/dashboard-auth';
import { registerTeamCoordinatorDraftProposeRoutes } from '../../src/server/team-coordinator-draft-propose-routes';

/**
 * #258 slice 12: multi-owner rosters. Two owners share one workspace; each
 * owns a project with its own consented roster. Owner A's consent evidence,
 * audit rows, draft admission, and assignment overlay must never surface in
 * owner B's scope, and B's draft fencing re-verifies only inside B's roster.
 * The second owner is seeded at the authority-table level (the full
 * multi-account runtime is the #217/#219 chain); the roster authority must
 * already partition by owner.
 */

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

const accountJid = '12025550100@s.whatsapp.net';
const memberPhone = '12025550123@s.whatsapp.net';

function twoOwnerHost() {
  const folder = mkdtempSync(join(tmpdir(), 'tc-multi-owner-roster-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'host.db');
  new Database(dbPath).close();
  const first = new ProductionTeamCoordinatorHost(dbPath);
  expect(first.provision()).toBe(true);
  first.close();
  const host = new ProductionTeamCoordinatorHost(dbPath);
  cleanup.push(() => host.close());
  const ownerA = host.dashboardOwner;
  if (!ownerA) throw new Error('Expected provisioned dashboard owner');
  const createdA = host.createProject('Owner A project', crypto.randomUUID());
  if (!createdA) throw new Error('Expected project creation');
  // Seed owner B with its own project authority. The installation FK still
  // names the single dashboard owner (multi-account runtime is #217/#219),
  // so the fixture inserts B's authority rows with FK checks suspended.
  const ownerB = { workspaceId: ownerA.workspaceId, actorId: crypto.randomUUID() };
  const projectB = { id: crypto.randomUUID(), name: 'Owner B project' };
  host.database.run('PRAGMA foreign_keys = OFF');
  try {
    host.database.query('INSERT INTO tc_projects(workspace_id, project_id) VALUES (?, ?)')
      .run(ownerB.workspaceId, projectB.id);
    host.database.query(`INSERT INTO tc_host_projects(workspace_id, project_id, name, request_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(ownerB.workspaceId, projectB.id, projectB.name, crypto.randomUUID(), ownerB.actorId, Date.now());
    host.database.query(`INSERT INTO tc_host_project_authority(workspace_id, project_id, actor_id, role, granted_at)
      VALUES (?, ?, ?, 'owner', ?)`).run(ownerB.workspaceId, projectB.id, ownerB.actorId, Date.now());
  } finally {
    host.database.run('PRAGMA foreign_keys = ON');
  }
  const auth = new ProductionParticipantAuthorization(host, join(folder, 'identity.db'), () => accountJid);
  cleanup.push(() => auth.close());
  return { host, auth, ownerA, ownerB, projectA: createdA.project, projectB, folder };
}

function providerEvent(text: string, messageId: string) {
  return { accountJid, phoneJid: memberPhone, lidJid: null, messageId, observedAt: Date.now(), text };
}

/** Consents one member into owner A's project through the real provider-event path. */
function consentMemberA(auth: ProductionParticipantAuthorization, host: ProductionTeamCoordinatorHost, projectId: string) {
  expect(auth.bind()).toBe('ready');
  auth.accept(providerEvent('TC-ID', 'identity-probe'));
  const owner = host.dashboardOwner;
  if (!owner) throw new Error('Expected owner');
  const enrollmentId = crypto.randomUUID();
  host.database.query(`
    INSERT INTO tc_contact_enrollments (enrollment_id, workspace_id, project_id, display_name, e164, role, zone, status, updated_at)
    VALUES (?, ?, ?, 'Synthetic Member', '+12025550123', 'QA', 'UTC', 'pending_consent', ?)
  `).run(enrollmentId, owner.workspaceId, projectId, Date.now());
  const challenge = auth.challenge(projectId, enrollmentId);
  if (!challenge) throw new Error('Expected consent challenge');
  auth.accept(providerEvent(`TC-CONSENT ${challenge.token} GRANT`, 'consent-grant'));
  const member = host.database.query<{ member_id: string }, []>('SELECT member_id FROM tc_enrollments').get();
  if (!member) throw new Error('Expected enrolled member');
  return member.member_id;
}

test('roster, verification, and audit stay inside the requesting owner partition', () => {
  const { host, auth, ownerA, ownerB, projectA, projectB } = twoOwnerHost();
  const memberId = consentMemberA(auth, host, projectA.id);
  const scopeA = { workspaceId: ownerA.workspaceId, projectId: projectA.id, ownerId: ownerA.actorId };
  const scopeBOnA = { workspaceId: ownerB.workspaceId, projectId: projectA.id, ownerId: ownerB.actorId };
  const scopeB = { workspaceId: ownerB.workspaceId, projectId: projectB.id, ownerId: ownerB.actorId };

  // Owner A sees its consented member, stamped with A's owner partition.
  const rosterA = auth.roster(scopeA, '');
  expect(rosterA?.items.find(item => item.memberId === memberId)).toMatchObject({
    consentState: 'consented', assignable: true, ownerId: ownerA.actorId,
  });
  expect(auth.assignablePeople(scopeA, host.database)).toEqual([{ id: memberId, displayName: 'Synthetic Member' }]);

  // Owner B has no authority on A's project: no roster, no assignable people,
  // and A's member never verifies as consented inside B's scope.
  expect(auth.roster(scopeBOnA, '')).toBeUndefined();
  expect(auth.assignablePeople(scopeBOnA, host.database)).toEqual([]);
  const crossVerdict = auth.verifyAssignees(scopeBOnA, [memberId], host.database, 'draft_admission');
  expect(crossVerdict).toEqual([expect.objectContaining({ memberId, consented: false })]);

  // B's own roster is empty — A's member does not leak into it.
  expect(auth.roster(scopeB, '')?.items).toEqual([]);
  expect(auth.assignablePeople(scopeB, host.database)).toEqual([]);

  // Audit is partitioned by owner: B's refused attempt lands only in B's
  // partition; A's audit shows only A's own checks.
  const auditA = auth.consentAudit(scopeA);
  expect(auditA.items.length).toBeGreaterThan(0);
  expect(auditA.items.every(entry => entry.ownerId === ownerA.actorId)).toBe(true);
  expect(auditA.items.some(entry => entry.verdict === 'refused')).toBe(false);
  // B holds no authority on A's project, so B gets no audit read there; the
  // refusal row exists only under B's owner partition in storage.
  expect(auth.consentAudit(scopeBOnA).items).toEqual([]);
  const storedB = host.database.query<{ verdict: string; context: string }, [string]>(
    'SELECT verdict, context FROM tc_consent_check_audit WHERE owner_id=?',
  ).all(ownerB.actorId);
  expect(storedB).toEqual([{ verdict: 'refused', context: 'draft_admission' }]);
  expect(auth.consentAudit(scopeB).items).toEqual([]);
});

test('roster summary counts consented members per owner', () => {
  const { host, auth, ownerA, ownerB, projectA } = twoOwnerHost();
  consentMemberA(auth, host, projectA.id);
  expect(auth.summary({ workspaceId: ownerA.workspaceId, ownerId: ownerA.actorId }))
    .toEqual({ available: true, consentedMembers: 1, ownerId: ownerA.actorId });
  expect(auth.summary({ workspaceId: ownerB.workspaceId, ownerId: ownerB.actorId }))
    .toEqual({ available: true, consentedMembers: 0, ownerId: ownerB.actorId });
  expect(auth.summary({ workspaceId: ownerA.workspaceId, ownerId: crypto.randomUUID() }))
    .toEqual({ available: false, consentedMembers: 0, ownerId: expect.any(String) });

  const owners = readConsentedRosterOwnerSummaries(host.database);
  expect(owners).toEqual(expect.arrayContaining([
    expect.objectContaining({ ownerId: ownerA.actorId, enrolledMembers: 1 }),
    expect.objectContaining({ ownerId: ownerB.actorId, enrolledMembers: 0 }),
  ]));
});

test('draft admission fences inside the requesting owner roster only', () => {
  const { host, auth, ownerA, ownerB, projectA, projectB } = twoOwnerHost();
  const memberId = consentMemberA(auth, host, projectA.id);
  const provider = createFakeLlmProvider(async () => ({ text: '{}', toolCalls: [] }));
  const mount = createProductionDraftMount({
    host, draft: createDraftProvider({ provider }), resolveZone: () => 'UTC', roster: auth,
  });
  if (!mount) throw new Error('Expected production draft mount');

  const admittedA = mount.resolveCurrentProject({ ...ownerA, projectId: projectA.id });
  expect(admittedA?.allowedPeople).toEqual([{ id: memberId, displayName: 'Synthetic Member' }]);
  // B cannot draft against A's project, and B's own draft admits nobody from A's roster.
  expect(mount.resolveCurrentProject({ ...ownerB, projectId: projectA.id })).toBeUndefined();
  const admittedB = mount.resolveCurrentProject({ ...ownerB, projectId: projectB.id });
  expect(admittedB?.allowedPeople).toEqual([]);
  expect(admittedB?.principal.id).toBe(ownerB.actorId);
});

test('owner assignment flow cannot reach another owner draft or roster', async () => {
  const { host, auth, ownerA, ownerB, projectA } = twoOwnerHost();
  const memberId = consentMemberA(auth, host, projectA.id);
  const provider = createFakeLlmProvider(async (_messages, options) => ({
    text: JSON.stringify({
      objective: 'Synthetic objective',
      tasks: [{ key: 'collect', title: 'Collect feedback', assigneeId: null, criteria: [], deadline: 'none' }],
      dependencies: [], questions: [],
    }),
    toolCalls: [], modelId: options.model,
  }));
  const mount = createProductionDraftMount({
    host, draft: createDraftProvider({ provider }), resolveZone: () => 'UTC', roster: auth,
  });
  if (!mount) throw new Error('Expected production draft mount');
  const token = 'synthetic-sufficiently-long-fixture';
  const app = new Hono();
  const dashboardAuth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftProposeRoutes(app, dashboardAuth, {
    dashboardOwner: ownerA, workflow: mount.workflow, resolveCurrentProject: mount.resolveCurrentProject,
  });
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const requestId = crypto.randomUUID();
  const proposed = await app.request('/api/team-coordinator/v1/objectives/propose', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ projectId: projectA.id, requestId, brief: 'Prepare the launch checklist' }),
  });
  expect(proposed.status).toBe(200);

  const assignmentsA = new DraftAssigneeAssignments(host.database, ownerA, host.canReadProject);
  const resolvedA = assignmentsA.assign(
    { projectId: projectA.id, requestId, taskKey: 'collect' }, memberId, auth,
  );
  expect(resolvedA.assignments).toEqual([
    expect.objectContaining({ taskKey: 'collect', assigneeId: memberId, source: 'owner' }),
  ]);

  // Owner B's assignment surface cannot resolve or write A's draft overlay,
  // even naming A's project, request, and consented member.
  const assignmentsB = new DraftAssigneeAssignments(
    host.database, ownerB, (scope, db) => host.hasProjectAuthority(scope, db),
  );
  expect(assignmentsB.resolve({ projectId: projectA.id, requestId }, auth)).toBeUndefined();
  expect(() => assignmentsB.assign(
    { projectId: projectA.id, requestId, taskKey: 'collect' }, memberId, auth,
  )).toThrow(DraftAssignmentUnavailable);
  // A's overlay is untouched by B's attempts.
  expect(assignmentsA.resolve({ projectId: projectA.id, requestId }, auth)?.assignments)
    .toEqual([expect.objectContaining({ taskKey: 'collect', assigneeId: memberId, source: 'owner' })]);
});
