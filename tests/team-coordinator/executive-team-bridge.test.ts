import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamApprovalStore } from '../../src/agent/team-coordinator/approval-store';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { Hono } from 'hono';
import { createExecutiveSenders } from '../../src/agent/team-coordinator/executive/executive-sender';
import {
  createExecutiveTeamRoute, ExecutiveTeamBridge, ExecutiveTeamSendError, listPendingTeamProposals, teamIdFor,
} from '../../src/agent/team-coordinator/executive/team-bridge';
import { registerTeamCoordinatorApprovalRoutes } from '../../src/server/team-coordinator-approval-routes';
import { createProductionTeamDeliveryVerifier } from '../../src/agent/team-coordinator/live-delivery';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { createTeamRuntimeFactsPort } from '../../src/agent/team-coordinator/runtime-facts';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';

/** #260 slice 3: executive follow-ups linked to a project task send through the team fence. */
const id = () => crypto.randomUUID();
const now = Date.now();
const jid = '15550100123@s.whatsapp.net';
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).toReversed()) close(); });

interface Options { grant?: boolean; enable?: boolean; enrolledJid?: string; ttlMs?: number }

function fixture(options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-exec-bridge-'));
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  const scope = { workspaceId: id(), projectId: id(), objectiveId: id() };
  const authority = { workspaceId: scope.workspaceId, ownerId: id(), coordinatorId: id(),
    brandId: 'synthetic', transportAccountId: id() };
  const owner = { workspaceId: scope.workspaceId, actorId: authority.ownerId, role: 'owner' as const };
  const memberId = id(), taskId = id(), criterionId = id();
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  cleanup.push(() => directory.close());
  for (const [primary, lid] of [[jid, '90123@lid'], ['15550100999@s.whatsapp.net', '90999@lid']] as const) {
    directory.observeAlias({ brandId: authority.brandId, jid: primary });
    directory.observeAlias({ brandId: authority.brandId, jid: lid });
    directory.verifyAliasRelationship({ brandId: authority.brandId, primaryJid: primary, relatedJid: lid,
      source: 'owner_verified', evidenceRef: id() });
  }
  const memory = new MemoryStore({ dataDir: dir });
  cleanup.push(() => memory.close());
  const db = new Database(join(dir, 'fable_whatsapp.db'));
  db.exec('PRAGMA foreign_keys = ON');
  cleanup.push(() => db.close());
  const tasks = new TeamCoordinatorRepository(db);
  const policy = new TeamPolicyStore(db, authority, directory);
  tasks.createProject(scope.workspaceId, scope.projectId);
  tasks.createObjective(scope);
  tasks.commitTask({ kind: 'create', task: { ...scope, id: taskId, assigneeId: memberId, title: 'Synthetic task',
    dueAt: now + 3 * 86_400_000, zone: 'UTC', state: 'proposed', health: 'unknown', revision: 0, criteriaIds: [criterionId] },
  criteria: [{ ...scope, id: criterionId, taskId, verification: 'reviewer_evidence', reviewerId: owner.actorId }],
  mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id() });
  tasks.commitTask({ ...scope, kind: 'transition', taskId, command: { kind: 'assign', expectedRevision: 0 },
    mutationId: id(), actorId: owner.actorId, occurredAt: now, outboxId: id() });
  policy.recordEnrollment(owner, { ...scope, memberId, jid: options.enrolledJid ?? jid, intent: 'grant',
    consentSource: id(), expectedRevision: 0 }, now);
  if (options.grant !== false) {
    policy.issueGrant(owner, { ...scope, grantId: id(), expectedRevision: 0, memberIds: [memberId], actions: ['ask'],
      purpose: 'synthetic-review', mode: 'copilot', maxActions: 3, startsAt: now - 1000, endsAt: now + 2 * 86_400_000,
      policyRevision: 2, approvedInstructionIds: [] });
  }
  const facts = createTeamRuntimeFactsPort({ authority, directory, database: db, transport: 'meta-cloud',
    chatMode: (chatId) => (chatId === jid ? 'autopilot' : undefined), lastInboundAt: () => now - 100 });
  if (options.enable !== false) {
    facts.controls.set({ ...scope, updatedBy: owner.actorId, now, projectMode: 'copilot', risk: 'standard',
      releaseApproved: true, humanEscalationReady: true });
    const binding = policy.readEnrollment(scope, memberId)?.binding;
    if (binding) facts.controls.recordOptIn({ ...scope, contactId: binding.contactId, recordedBy: owner.actorId, now });
  }
  let calls = 0;
  const service = new SendIntentService({
    memoryStore: memory, brandId: authority.brandId, recipientDirectory: directory,
    verifyTeamDelivery: createProductionTeamDeliveryVerifier({ authority, directory, facts, database: db }),
    sendText: async () => ({ messageId: `synthetic-${++calls}` }),
  });
  const bridge = new ExecutiveTeamBridge({ authority, directory, database: db, facts,
    ledger: () => memory.getSendLedger(), dispatch: (intentId) => service.dispatch(intentId, now + 1000), ttlMs: options.ttlMs });
  const executive = new CeoExecutiveSettingsStore(':memory:');
  cleanup.push(() => executive.close());
  const created = executive.createFollowUpTask({ chatId: jid, taskSummary: 'Send the launch deck',
    ceoChatId: '15550100000@s.whatsapp.net' }, now);
  const thread = executive.setTeamTaskLink(created.id, { projectId: scope.projectId, objectiveId: scope.objectiveId, taskId }, now);
  if (!thread) throw new Error('link failed');
  const approvals = new TeamApprovalStore(db, authority, directory);
  const decide = (approvalId: string, decision: 'approve' | 'reject', at = now + 10) => {
    const resolved = bridge.resolve(approvalId, at);
    if (!resolved) throw new Error('unresolved');
    return approvals.decide(owner, resolved.input, { mutationId: id(), expectedRevision: 0, decision },
      { ...resolved.runtime, now: at });
  };
  return { bridge, thread, executive, created, decide, calls: () => calls, memory, db, scope, owner, authority, directory, service };
}

describe('executive team bridge (#260 slice 3)', () => {
  test('a linked follow-up message waits for the owner, then sends once through the fence', async () => {
    const f = fixture();
    const proposed = f.bridge.propose(f.thread, 'Hi, how is the launch deck going?', 'nudge:1', now);
    expect(proposed).toMatchObject({ kind: 'proposed', state: 'pending', intentId: null, approvalId: teamIdFor('approval', 'nudge:1') });
    if (proposed.kind !== 'proposed') throw new Error('expected a proposal');
    // A retry of the same logical message reuses the proposal instead of asking twice.
    expect(f.bridge.propose(f.thread, 'Hi, how is the launch deck going?', 'nudge:1', now + 5)).toEqual(proposed);
    expect(f.bridge.pendingForThread(f.thread.id)).toEqual([{ approvalId: proposed.approvalId, logicalId: 'nudge:1' }]);
    // Nothing is queued or sent before the owner approves.
    expect(await f.bridge.release(proposed.approvalId, now + 5)).toBeUndefined();
    expect(f.memory.getSendLedger().due(now + 60_000)).toHaveLength(0);

    expect(f.decide(proposed.approvalId, 'approve').state).toBe('approved');
    const sent = await f.bridge.release(proposed.approvalId, now + 20);
    expect(sent?.intent.state).toBe('accepted');
    expect(sent?.intent.sourceKind).toBe('team');
    expect(f.calls()).toBe(1);
    expect(f.bridge.propose(f.thread, 'Hi, how is the launch deck going?', 'nudge:1', now + 30))
      .toMatchObject({ kind: 'proposed', state: 'released', intentId: sent?.intent.id });
    // Releasing again reuses the same intent; the message is not sent twice.
    await f.bridge.release(proposed.approvalId, now + 40);
    expect(f.calls()).toBe(1);
  });

  test('a rejected proposal is never released', async () => {
    const f = fixture();
    const proposed = f.bridge.propose(f.thread, 'Status update please', 'nudge:2', now);
    if (proposed.kind !== 'proposed') throw new Error('expected a proposal');
    expect(f.decide(proposed.approvalId, 'reject').state).toBe('rejected');
    expect(f.bridge.markRejected(proposed.approvalId, now + 11)).toBe(true);
    expect(await f.bridge.release(proposed.approvalId, now + 20)).toBeUndefined();
    expect(f.calls()).toBe(0);
    expect(f.bridge.resolve(proposed.approvalId, now + 20)).toBeUndefined();
  });

  test('each missing fact refuses with its own reason and stores nothing', () => {
    const unlinked = fixture();
    expect(unlinked.bridge.propose(unlinked.created, 'Hi', 'a', now)).toEqual({ kind: 'refused', reason: 'not_linked' });
    const noGrant = fixture({ grant: false });
    expect(noGrant.bridge.propose(noGrant.thread, 'Hi', 'b', now)).toEqual({ kind: 'refused', reason: 'no_grant' });
    const otherChat = fixture({ enrolledJid: '15550100999@s.whatsapp.net' });
    expect(otherChat.bridge.propose(otherChat.thread, 'Hi', 'c', now)).toEqual({ kind: 'refused', reason: 'not_enrolled' });
    const closed = fixture({ enable: false });
    expect(closed.bridge.propose(closed.thread, 'Hi', 'd', now)).toEqual({ kind: 'refused', reason: 'policy_denied' });
    expect(closed.bridge.pendingForThread(closed.thread.id)).toEqual([]);
    const blank = fixture();
    expect(blank.bridge.propose(blank.thread, '   ', 'e', now)).toEqual({ kind: 'refused', reason: 'invalid_text' });
  });

  test('the executive sender routes a linked chat through the bridge and never falls back', async () => {
    const f = fixture();
    let clock = now + 1;
    const route = createExecutiveTeamRoute({ bridge: f.bridge, ledger: () => f.memory.getSendLedger(), now: () => clock,
      linkedThreads: (chatId) => f.executive.listActiveLinkedThreads(chatId) });
    let legacy = 0;
    const senders = createExecutiveSenders({
      getService: () => { legacy++; return f.service; }, getLedger: () => f.memory.getSendLedger(), policyRevision: () => 1,
      teamRoute: () => route,
    });
    const pending = await senders.sendText(jid, 'Any update on the deck?', 'nudge:7').catch((error: unknown) => error);
    expect(pending).toBeInstanceOf(ExecutiveTeamSendError);
    expect(pending instanceof ExecutiveTeamSendError ? pending.reason : '').toBe('team_approval_pending');
    expect(legacy).toBe(0);
    const voice = await senders.sendVoice(jid, 'Any update on the deck?', 'nudge:7v').catch((error: unknown) => error);
    expect(voice instanceof ExecutiveTeamSendError ? voice.reason : '').toBe('team_voice_unsupported');

    // The owner approves; the next retry of the same logical message releases and sends it once.
    f.decide(teamIdFor('approval', 'nudge:7'), 'approve', now + 10);
    clock = now + 20;
    await senders.sendText(jid, 'Any update on the deck?', 'nudge:7');
    expect(f.calls()).toBe(1);
    await senders.sendText(jid, 'Any update on the deck?', 'nudge:7');
    expect(f.calls()).toBe(1);
    expect(legacy).toBe(0);

    // A chat with no linked follow-up takes the existing executive path.
    expect(await route('15550100777@s.whatsapp.net', 'hello', 'x:1', 'text')).toBe(false);
  });

  test('the owner approval route releases the approved send and lists what waits', async () => {
    const f = fixture();
    const proposed = f.bridge.propose(f.thread, 'Can you share the deck today?', 'nudge:9', now);
    if (proposed.kind !== 'proposed') throw new Error('expected a proposal');
    const listed = listPendingTeamProposals(f.db, f.scope.workspaceId, now + 1);
    expect(listed).toEqual([{ approvalId: proposed.approvalId, digest: proposed.digest, projectId: f.scope.projectId,
      threadId: f.thread.id, chatId: jid, text: 'Can you share the deck today?', expiresAt: expect.any(Number), createdAt: now }]);
    const released: Promise<unknown>[] = [];
    const app = new Hono();
    registerTeamCoordinatorApprovalRoutes(app, () => true, {
      database: f.db, directory: f.directory, authority: f.authority, now: () => now + 10,
      dashboardOwner: { workspaceId: f.owner.workspaceId, actorId: f.owner.actorId },
      canDecideProject: (scope) => scope.projectId === f.scope.projectId,
      resolveApproval: (scope, _db, at) => f.bridge.resolve(scope.approvalId, at),
      onDecided: (approvalId, state, at) => { if (state === 'approved') released.push(f.bridge.release(approvalId, at)); },
    });
    const res = await app.request(`/api/team-coordinator/v1/approvals/${proposed.approvalId}/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: f.scope.projectId, digest: proposed.digest, mutationId: id(), expectedRevision: 0, decision: 'approve' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: proposed.approvalId, state: 'approved' });
    await Promise.all(released);
    expect(f.calls()).toBe(1);
    expect(listPendingTeamProposals(f.db, f.scope.workspaceId, now + 20)).toEqual([]);
  });

  test('an unanswered proposal expires and is asked again as a new revision', () => {
    const f = fixture({ ttlMs: 60_000 });
    const first = f.bridge.propose(f.thread, 'Any news?', 'nudge:e', now);
    if (first.kind !== 'proposed') throw new Error('expected a proposal');
    expect(listPendingTeamProposals(f.db, f.scope.workspaceId, now + 60_001)).toEqual([]);
    const second = f.bridge.propose(f.thread, 'Any news?', 'nudge:e', now + 60_001);
    expect(second).toMatchObject({ kind: 'proposed', state: 'pending', approvalId: teamIdFor('approval', 'nudge:e#2') });
    expect(f.bridge.outcome('nudge:e')).toEqual({ state: 'pending', intentId: null });
    expect(listPendingTeamProposals(f.db, f.scope.workspaceId, now + 60_002).map(item => item.approvalId))
      .toEqual([teamIdFor('approval', 'nudge:e#2')]);
    // Projects the owner cannot manage never use up the list.
    expect(listPendingTeamProposals(f.db, f.scope.workspaceId, now + 60_002, () => false)).toEqual([]);
  });

  test('two linked follow-ups on one chat fail closed, and an unlinked chat never resends a delivered message', async () => {
    const f = fixture();
    const route = (threads: () => ReturnType<typeof f.executive.listActiveLinkedThreads>) => createExecutiveTeamRoute({
      bridge: f.bridge, ledger: () => f.memory.getSendLedger(), now: () => now + 20, linkedThreads: threads });
    const conflict = await route(() => [f.thread, f.thread])(jid, 'x', 'c:1', 'text').catch((error: unknown) => error);
    expect(conflict instanceof ExecutiveTeamSendError ? conflict.reason : '').toBe('team_link_conflict');
    const second = f.executive.createFollowUpTask({ chatId: jid, taskSummary: 'Other', ceoChatId: '15550100000@s.whatsapp.net' }, now);
    expect(() => f.executive.setTeamTaskLink(second.id, { projectId: f.scope.projectId, objectiveId: f.scope.objectiveId, taskId: id() }, now))
      .toThrow('team_link_conflict');

    const proposed = f.bridge.propose(f.thread, 'Deck status?', 'nudge:u', now);
    if (proposed.kind !== 'proposed') throw new Error('expected a proposal');
    // Only proposed: it never reached the chat, so an unlinked chat may send it the old way.
    expect(await route(() => [])(jid, 'Deck status?', 'nudge:u', 'text')).toBe(false);
    f.decide(proposed.approvalId, 'approve');
    await f.bridge.release(proposed.approvalId, now + 20);
    expect(f.calls()).toBe(1);
    // Delivered on the team path: after an unlink it counts as sent and is not sent again.
    expect(await route(() => [])(jid, 'Deck status?', 'nudge:u', 'text')).toBe(true);
    expect(f.calls()).toBe(1);
  });

  test('derived ids are stable and shaped like coordinator ids', () => {
    expect(teamIdFor('source', 'x')).toBe(teamIdFor('source', 'x'));
    expect(teamIdFor('source', 'x')).not.toBe(teamIdFor('approval', 'x'));
    expect(teamIdFor('approval', 'nudge:1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
