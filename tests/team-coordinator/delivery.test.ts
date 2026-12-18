import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContactIdentityDirectory } from '../../src/identity/contact-directory';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { MemoryStore } from '../../src/domain/memory-store';
import { SendIntentService } from '../../src/domain/send-intent-service';
import { createTeamDeliveryVerifier, queueTeamText, teamApprovalDigest, type TeamTextInput } from '../../src/agent/team-coordinator/delivery';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const temporary: string[] = [];
const stores = new Set<MemoryStore>();
const directories = new Set<ContactIdentityDirectory>();
const brandId = 'synthetic-brand';
const jid = '15550100123@s.whatsapp.net';
const id = () => crypto.randomUUID();
const reply = (input: TeamTextInput) => ({
  transport: 'meta-cloud' as const, transportAccountId: input.team.transportAccountId,
  lastInboundAt: Date.now() - 1000, releaseApproved: true, optedIn: true, humanEscalation: true, initiating: false,
});

afterEach(() => {
  for (const memory of stores) memory.close();
  stores.clear();
  for (const directory of directories) directory.close();
  directories.clear();
  for (const folder of temporary.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'tc-delivery-'));
  temporary.push(folder);
  const open = () => {
    const memory = new MemoryStore({ dataDir: folder });
    stores.add(memory);
    return memory;
  };
  const memory = open();
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  directories.add(directory);
  directory.observeAlias({ brandId, jid });
  const input: TeamTextInput = {
    sourceKind: 'team', sourceId: id(), sourceRevision: 1, actionKind: 'text',
    chatId: jid, text: 'Synthetic team follow-up', policyRevision: 2, expiresAt: Date.now() + 60_000,
    recipientBinding: directory.bindRecipient({ brandId, jid }),
    team: {
      workspaceId: id(), projectId: id(), objectiveId: id(), taskId: id(), taskRevision: 3,
      memberId: id(), enrollmentRevision: 4, consentGeneration: 1, grantId: id(), grantRevision: 5,
      approvalId: id(), approvalRevision: 6, transportAccountId: id(), action: 'ask',
    },
  };
  return { memory, open, input, folder, directory };
}

test('queues one exact team intent across restart, with no unrelated chat or event projection', async () => {
  const { memory, open, input, directory } = fixture();
  const before = queueTeamText(memory.getSendLedger(), input).intent;
  expect(() => queueTeamText(memory.getSendLedger(), { ...input, text: 'Changed action' })).toThrow('different payload');
  memory.close();
  stores.delete(memory);
  const restored = open();
  const replay = queueTeamText(restored.getSendLedger(), input);
  expect(replay.created).toBe(false);
  expect(replay.intent.id).toBe(before.id);
  expect(restored.getSendLedger().getOutstanding(jid)).toEqual([]);
  const published: unknown[] = [];
  let calls = 0;
  const service = new SendIntentService({
    memoryStore: restored, brandId, recipientDirectory: directory,
    verifyTeamDelivery: createTeamDeliveryVerifier(() => ({
      approvedDigest: teamApprovalDigest(input), team: input.team, binding: input.recipientBinding,
      decision: 'approval_required', expiresAt: input.expiresAt, policyRevision: input.policyRevision, reply: reply(input),
    })),
    sendText: async () => ({ messageId: `synthetic-${++calls}` }),
    publish: (...args) => { published.push(args); },
  });
  expect((await service.dispatch(before.id)).intent.state).toBe('accepted');
  expect((await service.dispatch(before.id)).intent.state).toBe('accepted');
  expect(calls).toBe(1);
  expect(restored.getMessages(jid, 10)).toEqual([]);
  expect(published).toEqual([]);
});

test.each(['unconfigured', 'revoked', 'digest', 'recipient', 'window', 'account', 'baileys'] as const)(
  'refuses %s at the transport-start fence without a network marker',
  async kind => {
    const { memory, input, directory } = fixture();
    const queued = queueTeamText(memory.getSendLedger(), input).intent;
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory, brandId, recipientDirectory: directory,
      verifyTeamDelivery: kind === 'unconfigured' ? undefined : createTeamDeliveryVerifier(() => ({
        approvedDigest: kind === 'digest' ? teamApprovalDigest({ ...input, text: 'Changed' }) : teamApprovalDigest(input),
        team: kind === 'revoked' ? { ...input.team, consentGeneration: 2 } : input.team,
        binding: kind === 'recipient' ? { ...input.recipientBinding, identityVersion: 2 } : input.recipientBinding,
        decision: 'eligible', expiresAt: input.expiresAt, policyRevision: input.policyRevision, reply: {
          ...reply(input),
          ...(kind === 'window' ? { lastInboundAt: 0 } : {}),
          ...(kind === 'account' ? { transportAccountId: id() } : {}),
          ...(kind === 'baileys' ? { transport: 'baileys' as const } : {}),
        },
      })),
      sendText: async () => ({ messageId: `synthetic-${++calls}` }),
    });
    expect((await service.dispatch(queued.id)).intent.state).toBe('failed');
    expect(memory.getSendLedger().getAttempts(queued.id)[0]?.networkStartedAt).toBeUndefined();
    expect(calls).toBe(0);
  },
);

test('uncertain team work is never dispatched again or converted into a UI retry after restart', async () => {
  const { memory, open, input, directory } = fixture();
  const queued = queueTeamText(memory.getSendLedger(), input).intent;
  const verifyTeamDelivery = createTeamDeliveryVerifier(() => ({
    approvedDigest: teamApprovalDigest(input), team: input.team, binding: input.recipientBinding,
    decision: 'eligible', expiresAt: input.expiresAt, policyRevision: input.policyRevision, reply: reply(input),
  }));
  let calls = 0;
  const service = new SendIntentService({ memoryStore: memory, brandId, recipientDirectory: directory, verifyTeamDelivery, sendText: async () => {
    calls++;
    throw new Error('Synthetic uncertain acceptance');
  } });
  expect((await service.dispatch(queued.id)).intent.state).toBe('uncertain');
  memory.close();
  stores.delete(memory);
  const restored = open();
  const next = new SendIntentService({ memoryStore: restored, brandId, recipientDirectory: directory, verifyTeamDelivery,
    sendText: async () => ({ messageId: `synthetic-${++calls}` }) });
  expect(await next.dispatchDue()).toEqual([]);
  const app = createApiServer({
    memoryStore: restored, sendIntents: next, sse: new SSEBroadcaster(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({
      generateContent: async () => { throw new Error('No model calls in delivery tests'); },
    }), restored),
  });
  const retry = (intentId: string) => app.request(`/api/send-intents/${intentId}/retry`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true, clientMutationId: id() }),
  });
  const unavailable = await retry(id());
  const hidden = await retry(queued.id);
  expect(unavailable.status).toBe(409);
  expect(hidden.status).toBe(unavailable.status);
  expect(await hidden.json()).toEqual(await unavailable.json());
  expect(() => restored.getSendLedger().createRetryIntent({
    sourceKind: 'ui', sourceId: id(), sourceRevision: 1, actionKind: 'text', parentIntentId: queued.id,
    chatId: jid, text: input.text, policyRevision: input.policyRevision,
  })).toThrow('cannot be manually replayed');
  expect(calls).toBe(1);
});

test('reads the stored approval inside the claim transaction and observes current revocation', async () => {
  const { memory, folder, input, directory } = fixture();
  const db = new Database(join(folder, 'fable_whatsapp.db'));
  try {
    db.run('CREATE TABLE test_team_approval (id TEXT PRIMARY KEY, digest TEXT, active INTEGER NOT NULL)');
    db.run('INSERT INTO test_team_approval VALUES (?, ?, 1)', [input.team.approvalId, teamApprovalDigest(input)]);
    const queued = queueTeamText(memory.getSendLedger(), input).intent;
    db.run('UPDATE test_team_approval SET active=0 WHERE id=?', [input.team.approvalId]);
    const checked: boolean[] = [];
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory, brandId, recipientDirectory: directory,
      verifyTeamDelivery: createTeamDeliveryVerifier((team, fencedDb) => {
        checked.push(fencedDb.inTransaction);
        const approval = fencedDb.query<{ digest: string }, [string]>(
          'SELECT digest FROM test_team_approval WHERE id=? AND active=1',
        ).get(team.approvalId);
        return approval ? { approvedDigest: approval.digest, team: input.team, binding: input.recipientBinding,
          decision: 'approval_required', expiresAt: input.expiresAt, policyRevision: input.policyRevision, reply: reply(input) } : undefined;
      }),
      sendText: async () => ({ messageId: `synthetic-${++calls}` }),
    });
    expect((await service.dispatch(queued.id)).intent.state).toBe('failed');
    expect(checked).toEqual([true]);
    expect(calls).toBe(0);
  } finally { db.close(); }
});

test.each(['missing directory', 'changed directory binding'] as const)(
  'requires independently current recipient identity: %s', async kind => {
    const { memory, input, directory } = fixture();
    const queued = queueTeamText(memory.getSendLedger(), input).intent;
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory, brandId,
      recipientDirectory: kind === 'missing directory' ? undefined : directory,
      verifyTeamDelivery: createTeamDeliveryVerifier(() => {
        if (kind === 'changed directory binding') {
          const secondJid = '15550100124@s.whatsapp.net';
          directory.observeAlias({ brandId, jid: secondJid });
          directory.verifyAliasRelationship({
            brandId, primaryJid: secondJid, relatedJid: jid,
            source: 'provider_verified', evidenceRef: 'synthetic-verified-change',
          });
        }
        return {
          approvedDigest: teamApprovalDigest(input), team: input.team, binding: input.recipientBinding,
          decision: 'eligible', expiresAt: input.expiresAt, policyRevision: input.policyRevision, reply: reply(input),
        };
      }),
      sendText: async () => ({ messageId: `synthetic-${++calls}` }),
    });
    expect((await service.dispatch(queued.id)).intent.state).toBe('failed');
    expect(memory.getSendLedger().getAttempts(queued.id)[0]?.networkStartedAt).toBeUndefined();
    expect(calls).toBe(0);
  },
);
