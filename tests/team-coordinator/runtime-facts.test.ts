import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamApprovalStore } from '../../src/agent/team-coordinator/approval-store';
import { queueTeamText, type TeamTextInput } from '../../src/agent/team-coordinator/delivery';
import { createProductionTeamDeliveryVerifier, type TeamRuntimeFacts, type TeamRuntimeFactsPort } from '../../src/agent/team-coordinator/live-delivery';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { countTeamActions, createTeamRuntimeFactsPort } from '../../src/agent/team-coordinator/runtime-facts';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';

/** #260 slice 2: the production runtime facts port. Every fact defaults closed. */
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
  const service = (factsPort: TeamRuntimeFactsPort) => {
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


function realPort(f: ReturnType<typeof fixture>, lastInboundAt: number | null = now - 100) {
  return createTeamRuntimeFactsPort({
    authority: f.authority, directory: f.directory, database: f.db, transport: 'meta-cloud',
    chatMode: (chatId) => (chatId === jid ? 'autopilot' : undefined),
    lastInboundAt: () => lastInboundAt,
  });
}

/** Turn every owner control on, as an owner would after reviewing the project. */
function enableAll(f: ReturnType<typeof fixture>, port: ReturnType<typeof realPort>) {
  port.controls.set({ workspaceId: f.scope.workspaceId, projectId: f.scope.projectId, updatedBy: f.owner.actorId, now,
    projectMode: 'copilot', risk: 'standard', releaseApproved: true, humanEscalationReady: true });
  port.controls.recordOptIn({ workspaceId: f.scope.workspaceId, projectId: f.scope.projectId,
    contactId: f.input.recipientBinding.contactId, recordedBy: f.owner.actorId, now });
}

describe('team runtime facts port (#260 slice 2)', () => {
  test('reads every fact closed when the owner set nothing', () => {
    const f = fixture();
    const facts = realPort(f).readRuntimeFacts(f.input.team, f.db, now);
    expect(facts).toMatchObject({
      projectMode: 'shadow', paused: false, risk: 'sensitive', usedActions: 0, chatMode: 'autopilot',
      delivery: { releaseApproved: false, recipientOptIn: false, humanEscalation: false, initiating: false, approvedTemplate: false },
    });
  });

  test('a team send is denied by default and delivered once the owner enables each piece', async () => {
    const f = fixture();
    f.approve();
    const port = realPort(f);
    const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
    const closed = f.service(port);
    expect((await closed.svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
    expect(closed.calls()).toBe(0);

    const g = fixture();
    g.approve();
    const open = realPort(g);
    enableAll(g, open);
    const queued2 = queueTeamText(g.memory.getSendLedger(), g.input, now).intent;
    const live = g.service(open);
    expect((await live.svc.dispatch(queued2.id, now + 1000)).intent.state).toBe('accepted');
    expect(live.calls()).toBe(1);
  });

  test('a pause, a revoked opt-in, a missing release or an employment risk each deny', async () => {
    const cases: Array<(f: ReturnType<typeof fixture>, port: ReturnType<typeof realPort>) => void> = [
      (f, port) => port.controls.set({ workspaceId: f.scope.workspaceId, projectId: f.scope.projectId, updatedBy: f.owner.actorId, now, paused: true }),
      (f, port) => port.controls.revokeOptIn(f.scope.workspaceId, f.scope.projectId, f.input.recipientBinding.contactId),
      (f, port) => port.controls.set({ workspaceId: f.scope.workspaceId, projectId: f.scope.projectId, updatedBy: f.owner.actorId, now, releaseApproved: false }),
      (f, port) => port.controls.set({ workspaceId: f.scope.workspaceId, projectId: f.scope.projectId, updatedBy: f.owner.actorId, now, risk: 'employment' }),
    ];
    for (const close of cases) {
      const f = fixture();
      f.approve();
      const port = realPort(f);
      enableAll(f, port);
      close(f, port);
      const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
      const { svc, calls } = f.service(port);
      expect((await svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
      expect(calls()).toBe(0);
    }
  });

  test('a recipient outside the 24-hour window is initiating and denied', async () => {
    const f = fixture();
    f.approve();
    const port = realPort(f, now - 25 * 60 * 60 * 1000);
    enableAll(f, port);
    const queued = queueTeamText(f.memory.getSendLedger(), f.input, now).intent;
    const { svc, calls } = f.service(port);
    expect((await svc.dispatch(queued.id, now + 1000)).intent.state).toBe('failed');
    expect(calls()).toBe(0);
  });

  test('counts the project team intents that used an action', () => {
    const f = fixture();
    queueTeamText(f.memory.getSendLedger(), f.input, now);
    expect(countTeamActions(f.db, f.scope)).toBe(1);
    expect(countTeamActions(f.db, { workspaceId: f.scope.workspaceId, projectId: id() })).toBe(0);
  });
});
