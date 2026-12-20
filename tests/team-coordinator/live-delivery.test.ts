import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamApprovalStore } from '../../src/agent/team-coordinator/approval-store';
import { queueTeamText, type TeamTextInput } from '../../src/agent/team-coordinator/delivery';
import { createProductionTeamDeliveryVerifier, type TeamRuntimeFacts } from '../../src/agent/team-coordinator/live-delivery';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';

const id = () => crypto.randomUUID();
const now = Date.now();
const jid = '15550100123@s.whatsapp.net';
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tc-live-delivery-'));
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  const scope = { workspaceId: id(), projectId: id(), objectiveId: id() };
  const authority = { workspaceId: scope.workspaceId, ownerId: id(), coordinatorId: id(),
    brandId: 'synthetic', transportAccountId: id() };
  const owner = { workspaceId: scope.workspaceId, actorId: authority.ownerId, role: 'owner' as const };
  const coordinator = { workspaceId: scope.workspaceId, actorId: authority.coordinatorId, role: 'coordinator' as const };
  const memberId = id(), taskId = id(), criterionId = id(), grantId = id(), source = id();
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  cleanup.push(() => directory.close());
  directory.observeAlias({ brandId: authority.brandId, jid });
  directory.observeAlias({ brandId: authority.brandId, jid: '90123@lid' });
  directory.verifyAliasRelationship({ brandId: authority.brandId, primaryJid: jid, relatedJid: '90123@lid',
    source: 'owner_verified', evidenceRef: source });
  const memory = new MemoryStore({ dataDir: dir });
  cleanup.push(() => memory.close());
  const db = new Database(join(dir, 'fable_whatsapp.db'));
  db.exec('PRAGMA foreign_keys = ON');
  cleanup.push(() => db.close());
  const tasks = new TeamCoordinatorRepository(db);
  const grants = new TeamPolicyStore(db, authority, directory);
  tasks.createProject(scope.workspaceId, scope.projectId);
  tasks.createObjective(scope);
  tasks.commitTask({ kind: 'create', task: { ...scope, id: taskId, assigneeId: memberId, title: 'Synthetic task',
    dueAt: now + 90_000, zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0, criteriaIds: [criterionId] },
  criteria: [{ ...scope, id: criterionId, taskId, verification: 'reviewer_evidence', reviewerId: owner.actorId }],
  mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id() });
  tasks.commitTask({ ...scope, kind: 'transition', taskId, command: { kind: 'assign', expectedRevision: 0 },
    mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id() });
  grants.recordEnrollment(owner, { ...scope, memberId, jid, intent: 'grant', consentSource: source, expectedRevision: 0 }, now);
  grants.issueGrant(owner, { ...scope, grantId, expectedRevision: 0, memberIds: [memberId], actions: ['ask'],
    purpose: 'synthetic-review', mode: 'copilot', maxActions: 2, startsAt: now, endsAt: now + 120_000,
    policyRevision: 2, approvedInstructionIds: [] });
  const input: TeamTextInput = { sourceKind: 'team', sourceId: id(), sourceRevision: 1, policyRevision: 2,
    actionKind: 'text', chatId: jid, text: 'Synthetic team follow-up', expiresAt: now + 60_000,
    recipientBinding: directory.bindRecipient({ brandId: authority.brandId, jid }),
    team: { ...scope, taskId, taskRevision: 1, memberId, enrollmentRevision: 1, consentGeneration: 1,
      grantId, grantRevision: 1, approvalId: id(), approvalRevision: 1, transportAccountId: authority.transportAccountId,
      action: 'ask' } };
  const runtime = { now, policyRevision: 2, projectMode: 'copilot' as const, chatMode: 'autopilot' as const,
    usedActions: 0, paused: false, risk: 'standard' as const,
    delivery: { transport: 'meta-cloud' as const, transportAccountId: authority.transportAccountId, releaseApproved: true,
      recipientOptIn: true, humanEscalation: true, initiating: false, lastInboundAt: now - 100, approvedTemplate: false } };
  const facts: TeamRuntimeFacts = { projectMode: 'copilot', chatMode: 'autopilot', usedActions: 0, paused: false,
    risk: 'standard', delivery: { ...runtime.delivery } };
  const approvals = new TeamApprovalStore(db, authority, directory);
  const approve = () => {
    approvals.propose(coordinator, input, { purpose: 'synthetic-review' }, runtime);
    return approvals.decide(owner, input, { mutationId: id(), expectedRevision: 0, decision: 'approve' }, runtime);
  };
  const service = (factsPort: { readRuntimeFacts: () => TeamRuntimeFacts | undefined }) => {
    let calls = 0;
    const svc = new SendIntentService({
      memoryStore: memory, brandId: authority.brandId, recipientDirectory: directory,
      verifyTeamDelivery: createProductionTeamDeliveryVerifier({ authority, directory, facts: factsPort, database: db }),
      sendText: async () => ({ messageId: `synthetic-${++calls}` }),
    });
    return { svc, calls: () => calls };
  };
  return { input, runtime, facts, approvals, approve, service, grants, tasks, owner, scope, db, memory, directory, authority };
}

test('production verifier dispatches an approved team intent on an eligible Meta reply', async () => {
  const f = fixture();
  f.approve();
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const { svc, calls } = f.service({ readRuntimeFacts: () => f.facts });
  const result = await svc.dispatch(queued.id, now + 1000);
  expect(result.intent.state).toBe('accepted');
  expect(calls()).toBe(1);
});

test('production verifier denies when host runtime facts are unavailable', async () => {
  const f = fixture();
  f.approve();
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const { svc, calls } = f.service({ readRuntimeFacts: () => undefined });
  const result = await svc.dispatch(queued.id, now + 1000);
  expect(result.intent.state).toBe('failed');
  expect(f.memory.getSendLedger().getAttempts(queued.id)[0]?.networkStartedAt).toBeUndefined();
  expect(calls()).toBe(0);
});

test('production verifier denies a merely pending approval', async () => {
  const f = fixture();
  f.approvals.propose({ workspaceId: f.scope.workspaceId, actorId: f.authority.coordinatorId, role: 'coordinator' },
    f.input, { purpose: 'synthetic-review' }, f.runtime);
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const { svc, calls } = f.service({ readRuntimeFacts: () => f.facts });
  expect((await svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
  expect(calls()).toBe(0);
});

test('production verifier denies after grant revocation and after approval revocation', async () => {
  const f = fixture();
  f.approve();
  f.grants.revokeGrant(f.owner, f.scope, f.input.team.grantId, 1, now + 100);
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const first = f.service({ readRuntimeFacts: () => f.facts });
  expect((await first.svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
  expect(first.calls()).toBe(0);

  const g = fixture();
  g.approve();
  g.approvals.revoke(g.owner, g.input, 1, now + 100);
  const queued2 = queueTeamText(g.memory.getSendLedger(), g.input, now).intent;
  const second = g.service({ readRuntimeFacts: () => g.facts });
  expect((await second.svc.dispatch(queued2.id, now + 1000)).intent.state).toBe('failed');
  expect(second.calls()).toBe(0);
});

test('production verifier keeps Baileys team delivery denied until the outbound gate lands', async () => {
  const f = fixture();
  f.approve();
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const baileysFacts: TeamRuntimeFacts = { ...f.facts,
    delivery: { ...f.facts.delivery, transport: 'baileys' } };
  const { svc, calls } = f.service({ readRuntimeFacts: () => baileysFacts });
  expect((await svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
  expect(calls()).toBe(0);
});

test('production verifier denies when the task revision moved after approval', async () => {
  const f = fixture();
  f.approve();
  f.tasks.commitTask({ ...f.scope, kind: 'transition', taskId: f.input.team.taskId,
    command: { kind: 'start', expectedRevision: 1 }, mutationId: id(), actorId: f.owner.actorId,
    occurredAt: now + 100, outboxId: id() });
  const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
  const { svc, calls } = f.service({ readRuntimeFacts: () => f.facts });
  expect((await svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
  expect(calls()).toBe(0);
});
