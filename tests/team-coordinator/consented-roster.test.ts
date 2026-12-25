import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { createDraftProvider } from '../../src/ai/providers/draft';
import { createFakeLlmProvider } from '../../src/ai/providers/fake-provider';
import type { LlmGenerateOptions } from '../../src/ai/providers/llm-provider';
import type {
  AssigneeVerdict, ConsentCheckContext, ConsentedRosterSource,
} from '../../src/agent/team-coordinator/consented-roster';
import { ContactOnboardingService } from '../../src/agent/team-coordinator/executive/enrollment';
import { ProductionParticipantAuthorization } from '../../src/agent/team-coordinator/production-participant-authorization';
import { ProductionTeamCoordinatorHost } from '../../src/agent/team-coordinator/production-host';
import { createProductionDraftMount } from '../../src/agent/team-coordinator/production-draft';
import { registerDashboardAuth } from '../../src/server/dashboard-auth';
import { registerTeamCoordinatorDraftProposeRoutes } from '../../src/server/team-coordinator-draft-propose-routes';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

function provisionedHost() {
  const folder = mkdtempSync(join(tmpdir(), 'tc-consented-roster-'));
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
  return { host, owner, project: created.project, folder };
}

const accountJid = '12025550100@s.whatsapp.net';
const memberPhone = '12025550123@s.whatsapp.net';

function authorization(host: ProductionTeamCoordinatorHost, folder: string) {
  const auth = new ProductionParticipantAuthorization(host, join(folder, 'identity.db'), () => accountJid);
  cleanup.push(() => auth.close());
  return auth;
}

function providerEvent(text: string, messageId: string) {
  return { accountJid, phoneJid: memberPhone, lidJid: null, messageId, observedAt: Date.now(), text };
}

/** Drives one participant from pending request to recorded consent through the real provider-event path. */
function consentMember(auth: ProductionParticipantAuthorization, host: ProductionTeamCoordinatorHost, projectId: string) {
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
  return { enrollmentId, memberId: member.member_id };
}

test('roster lists pending requests as unassignable and consented members as assignable', () => {
  const { host, owner, project, folder } = provisionedHost();
  const auth = authorization(host, folder);
  const scope = { workspaceId: owner.workspaceId, projectId: project.id, ownerId: owner.actorId };
  const onboarding = new ContactOnboardingService(host.database);
  const pending = onboarding.proposeEnrollment({
    workspaceId: owner.workspaceId, projectId: project.id, displayName: 'Pending Person',
    rawPhoneOrCard: '+12025550124', role: 'QA', zone: 'UTC',
  });
  const pendingId = pending.enrollmentId;
  const before = auth.roster(scope, '');
  expect(before?.items).toEqual([expect.objectContaining({
    memberId: null, enrollmentId: pendingId, consentState: 'pending_consent', assignable: false,
  })]);
  expect(auth.assignablePeople(scope, host.database)).toEqual([]);

  const { memberId } = consentMember(auth, host, project.id);
  const after = auth.roster(scope, '');
  const consented = after?.items.find(item => item.memberId === memberId);
  expect(consented).toMatchObject({ consentState: 'consented', assignable: true, reason: null });
  expect(consented?.consentGeneration).toBeGreaterThan(0);
  expect(auth.assignablePeople(scope, host.database)).toEqual([{ id: memberId, displayName: 'Synthetic Member' }]);
});

test('revoked consent removes assignability and every check lands in the consent audit', () => {
  const { host, owner, project, folder } = provisionedHost();
  const auth = authorization(host, folder);
  const scope = { workspaceId: owner.workspaceId, projectId: project.id, ownerId: owner.actorId };
  const { enrollmentId, memberId } = consentMember(auth, host, project.id);
  const granted = auth.verifyAssignees(scope, [memberId], host.database, 'draft_admission');
  expect(granted).toEqual([expect.objectContaining({ memberId, consented: true, reason: null })]);

  auth.accept(providerEvent(`TC-REVOKE ${enrollmentId}`, 'consent-revoke'));
  const revoked = auth.verifyAssignees(scope, [memberId], host.database, 'draft_release');
  expect(revoked).toEqual([expect.objectContaining({ memberId, consented: false, reason: 'consent_revoked' })]);
  expect(auth.assignablePeople(scope, host.database)).toEqual([]);
  const roster = auth.roster(scope, '');
  expect(roster?.items.find(item => item.memberId === memberId)).toMatchObject({
    consentState: 'revoked', assignable: false, reason: 'consent_revoked',
  });

  const audit = auth.consentAudit(scope);
  expect(audit.items.map(entry => [entry.context, entry.verdict])).toEqual(expect.arrayContaining([
    ['draft_admission', 'consented'], ['draft_release', 'refused'],
  ]));
  expect(audit.items.every(entry => entry.memberId === memberId)).toBe(true);
});

class FakeRoster implements ConsentedRosterSource {
  readonly audits: { memberId: string; verdict: string; context: ConsentCheckContext }[] = [];
  constructor(readonly people: Map<string, { displayName: string; consented: boolean; reason: string | null }>) {}
  assignablePeople() {
    for (const [memberId, p] of this.people) {
      this.audits.push({ memberId, verdict: p.consented ? 'consented' : 'refused', context: 'draft_admission' });
    }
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
  roster() { return { items: [], nextCursor: null }; }
  recordConsentAudit(_scope: unknown, verdicts: readonly AssigneeVerdict[], context: ConsentCheckContext) {
    for (const verdict of verdicts) this.audits.push({ memberId: verdict.memberId, verdict: verdict.consented ? 'consented' : 'refused', context });
  }
  consentAudit() { return { items: [], nextCursor: null }; }
  summary(scope: { workspaceId: string; ownerId: string }) { return { available: true, consentedMembers: this.assignablePeople().length, ownerId: scope.ownerId }; }
}

async function mountedDraft(
  host: ProductionTeamCoordinatorHost,
  roster: FakeRoster | undefined,
  handler: (options: LlmGenerateOptions) => Promise<{ text: string; toolCalls: never[]; modelId?: string }>,
) {
  const provider = createFakeLlmProvider(async (_messages, options) => handler(options));
  const mount = createProductionDraftMount({ host, draft: createDraftProvider({ provider }), resolveZone: () => 'UTC', roster });
  if (!mount) throw new Error('Expected production draft mount');
  const owner = host.dashboardOwner;
  if (!owner) throw new Error('Expected dashboard owner');
  const token = 'synthetic-sufficiently-long-fixture';
  const app = new Hono();
  const auth = registerDashboardAuth(app, token);
  registerTeamCoordinatorDraftProposeRoutes(app, auth, {
    dashboardOwner: owner, workflow: mount.workflow, resolveCurrentProject: mount.resolveCurrentProject,
  });
  const session = await app.request('/api/auth/session', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
  const post = (payload: unknown) => app.request('/api/team-coordinator/v1/objectives/propose', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(payload),
  });
  return { mount, post };
}

function proposal(assigneeId: string | null) {
  return JSON.stringify({
    objective: 'Synthetic objective',
    tasks: [{ key: 'collect', title: 'Collect feedback', assigneeId, criteria: [], deadline: 'none' }],
    dependencies: [], questions: [],
  });
}

test('draft assigns only consented roster members and records the admission and release checks', async () => {
  const { host, project } = provisionedHost();
  const memberId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([[memberId, { displayName: 'Synthetic Member', consented: true, reason: null }]]));
  const { post } = await mountedDraft(host, roster, async options => ({ text: proposal(memberId), toolCalls: [], modelId: options.model }));
  const response = await post({ projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' });
  expect(response.status).toBe(200);
  const completed = await response.json();
  expect(completed.artifact.review.tasks[0]).toMatchObject({ assigneeId: memberId, assigneeReason: 'assigned' });
  expect(roster.audits.map(a => a.context)).toEqual(expect.arrayContaining(['draft_admission', 'draft_release']));
});

test('unresolved assignees carry an honest reason: model choice vs empty consented roster', async () => {
  const { host, project } = provisionedHost();
  const memberId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([[memberId, { displayName: 'Synthetic Member', consented: true, reason: null }]]));
  const withRoster = await mountedDraft(host, roster, async options => ({ text: proposal(null), toolCalls: [], modelId: options.model }));
  const modelChoice = await (await withRoster.post({ projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' })).json();
  expect(modelChoice.artifact.review.tasks[0]).toMatchObject({ assigneeId: null, assigneeReason: 'model_unresolved' });

  const withoutRoster = await mountedDraft(host, undefined, async options => ({ text: proposal(null), toolCalls: [], modelId: options.model }));
  const empty = await (await withoutRoster.post({ projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' })).json();
  expect(empty.artifact.review.tasks[0]).toMatchObject({ assigneeId: null, assigneeReason: 'no_consented_members' });
});

test('consent revoked during the model wait holds the draft with a refused release audit', async () => {
  const { host, project } = provisionedHost();
  const memberId = crypto.randomUUID();
  const person = { displayName: 'Synthetic Member', consented: true, reason: null as string | null };
  const roster = new FakeRoster(new Map([[memberId, person]]));
  const gate = Promise.withResolvers<void>();
  const { post } = await mountedDraft(host, roster, async options => {
    await gate.promise;
    return { text: proposal(memberId), toolCalls: [], modelId: options.model };
  });
  const inFlight = post({ projectId: project.id, requestId: crypto.randomUUID(), brief: 'Prepare the launch checklist' });
  await Bun.sleep(20);
  person.consented = false;
  person.reason = 'consent_revoked';
  gate.resolve();
  const response = await inFlight;
  expect(response.status).toBe(503);
  expect(host.database.query('SELECT status FROM tc_draft_request_receipts').get()).toEqual({ status: 'pending' });
  expect(host.database.query('SELECT count(*) AS count FROM tc_draft_review_artifacts').get()).toEqual({ count: 0 });
  await Bun.sleep(5);
  expect(roster.audits).toContainEqual({ memberId, verdict: 'refused', context: 'draft_release' });
});

test('a request naming a non-consented person is refused before any model call', async () => {
  const { host, project } = provisionedHost();
  const pendingId = crypto.randomUUID();
  const roster = new FakeRoster(new Map([[pendingId, { displayName: 'Pending Person', consented: false, reason: 'pending_consent' }]]));
  let calls = 0;
  const { post } = await mountedDraft(host, roster, async options => {
    calls++;
    return { text: proposal(null), toolCalls: [], modelId: options.model };
  });
  const response = await post({
    projectId: project.id, requestId: crypto.randomUUID(), brief: 'Assign this', requestedPersonIds: [pendingId],
  });
  expect(response.status).toBe(400);
  expect(calls).toBe(0);
});

test('voice-donor checks land in the consent audit with their own contexts (ADR-0003)', () => {
  const { host, owner, project, folder } = provisionedHost();
  const auth = authorization(host, folder);
  const scope = { workspaceId: owner.workspaceId, projectId: project.id, ownerId: owner.actorId };
  const { memberId } = consentMember(auth, host, project.id);
  auth.verifyAssignees(scope, [memberId], host.database, 'draft_admission');
  auth.verifyAssignees(scope, [memberId], host.database, 'voice_donor_clone');
  auth.verifyAssignees(scope, [memberId], host.database, 'voice_donor_use');
  expect(auth.consentAudit(scope).items.map(entry => entry.context)).toEqual(['draft_admission', 'voice_donor_clone', 'voice_donor_use']);
});
