import { describe, expect, it } from 'bun:test';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import type { AutonomousOperator } from '../src/agent/autonomous-operator';
import type { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #495 replan semantics: an edit replans only a reply produced from stale
// text; a delete never replans; queued sends answering a corrected message
// are superseded before the network; draft approval on a deleted or
// post-draft-edited message fails closed.

const CHAT = '201000000001@s.whatsapp.net';
const T0 = 1_700_000_000_000;

function inbound(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, chatId: CHAT, sender: CHAT, senderName: 'Customer', text,
    timestamp: T0, isFromMe: false, type: 'text', status: 'delivered', ...extra,
  };
}

type DecisionResult = Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;

function replyResult(text: string): DecisionResult {
  return {
    decision: { action: 'reply', intent: 'general', replyText: text, reasoning: 'r', confidence: 1, simulatedDelayMs: 0 },
    shouldSendImmediately: true,
  };
}

function makeCoordinator(memory: MemoryStore, moderator: Pick<ModeratorAgent, 'processInboundMessage'>) {
  const operator: Pick<AutonomousOperator, 'resolve'> = {
    resolve: async () => ({ status: 'waiting_provider', reply: '', workflowId: 'w', evidence: [] }),
  };
  return new AgentTurnCoordinator({ moderator, memory, operator, brandId: 'shop_1', enabled: false });
}

describe('turn replan on edit/delete (#495)', () => {
  it('answers the corrected text when the edit lands before the turn starts', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-replan-1') });
    memory.addMessage(inbound('m-1', 'price of the red one?'));
    memory.applyMessageEdit(CHAT, 'm-1', { text: 'price of the blue one?', editedAt: T0 + 1000, actor: CHAT });
    const seen: string[] = [];
    const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
      processInboundMessage: async (message) => { seen.push(message.text); return replyResult('answer'); },
    };
    const coordinator = makeCoordinator(memory, moderator);
    // The turn arrives carrying the stale snapshot (burst payload).
    const result = await coordinator.processInboundMessage(inbound('m-1', 'price of the red one?'));
    expect(seen).toEqual(['price of the blue one?']);
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('re-runs the turn once when the edit lands while the reply is being produced', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-replan-2') });
    memory.addMessage(inbound('m-1', 'order 2 pieces'));
    const seen: string[] = [];
    const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
      processInboundMessage: async (message) => {
        seen.push(message.text);
        if (seen.length === 1) {
          // The customer corrects the quantity mid-turn.
          memory.applyMessageEdit(CHAT, 'm-1', { text: 'order 5 pieces', editedAt: Date.now(), actor: CHAT });
          return replyResult('confirmed 2');
        }
        return replyResult('confirmed 5');
      },
    };
    const coordinator = makeCoordinator(memory, moderator);
    const result = await coordinator.processInboundMessage(inbound('m-1', 'order 2 pieces'));
    expect(seen).toEqual(['order 2 pieces', 'order 5 pieces']);
    expect(result.decision.replyText).toBe('confirmed 5');
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('drops the reply when the answered message is deleted mid-turn', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-replan-3') });
    memory.addMessage(inbound('m-1', 'never mind this'));
    const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
      processInboundMessage: async () => {
        memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: Date.now(), actor: CHAT });
        return replyResult('reply to retracted text');
      },
    };
    const coordinator = makeCoordinator(memory, moderator);
    const result = await coordinator.processInboundMessage(inbound('m-1', 'never mind this'));
    expect(result.decision.action).toBe('ignore');
    expect(result.decision.intent).toBe('answered_message_deleted');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('never starts a turn for an already-deleted message', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-replan-4') });
    memory.addMessage(inbound('m-1', 'retracted before reply'));
    memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: T0 + 1000, actor: CHAT });
    let calls = 0;
    const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
      processInboundMessage: async () => { calls++; return replyResult('nope'); },
    };
    const coordinator = makeCoordinator(memory, moderator);
    const result = await coordinator.processInboundMessage(inbound('m-1', 'retracted before reply'));
    expect(calls).toBe(0);
    expect(result.decision.action).toBe('ignore');
    expect(result.shouldSendImmediately).toBe(false);
  });
});

function makeSendService(memory: MemoryStore, sent: string[], hooks: { onPrepareText?: () => void } = {}) {
  return new SendIntentService({
    memoryStore: memory,
    sendText: async (_chatId, text) => { sent.push(text); return { messageId: `sent-${sent.length}` }; },
    sendReaction: async () => ({ messageId: 'reaction-1' }),
    ...(hooks.onPrepareText ? { prepareText: async () => { hooks.onPrepareText?.(); } } : {}),
  });
}

describe('queued-send supersede and dispatch fence (#495)', () => {
  it('supersedes a queued reply answering an edited message; the network never sees it', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-fence-1') });
    memory.addMessage(inbound('m-1', 'original question'));
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    const ledger = memory.getSendLedger();
    const intent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-1:reply`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'stale answer', replyToMessageId: 'm-1', policyRevision: 1,
    });
    memory.applyMessageEdit(CHAT, 'm-1', { text: 'corrected question', editedAt: Date.now() + 1000, actor: CHAT });
    const superseded = service.supersedeForAnsweredMessage(CHAT, ['m-1'], 'answered_message_edited');
    expect(superseded.map((row) => row.id)).toEqual([intent.id]);
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('superseded');
    expect(sent).toEqual([]);
  });

  it('fences at dispatch when the edit lands after the intent was created', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-fence-2') });
    memory.addMessage(inbound('m-1', 'original question'));
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    const ledger = memory.getSendLedger();
    const intent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-1:reply`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'stale answer', replyToMessageId: 'm-1', policyRevision: 1,
    });
    memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: Date.now() + 1000, actor: CHAT });
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('superseded');
    expect(sent).toEqual([]);
  });

  it('fences between preparation and network start when the edit lands mid-dispatch', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-fence-3') });
    memory.addMessage(inbound('m-1', 'original question'));
    const sent: string[] = [];
    const service = makeSendService(memory, sent, {
      onPrepareText: () => {
        memory.applyMessageEdit(CHAT, 'm-1', { text: 'corrected mid-flight', editedAt: Date.now() + 1000, actor: CHAT });
      },
    });
    const batch = await service.createTextBatch([{
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-1:reply`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'stale answer', replyToMessageId: 'm-1', policyRevision: 1,
    }]);
    const intent = batch[0]?.intent;
    if (!intent) throw new Error('Expected intent');
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('superseded');
    expect(sent).toEqual([]);
  });

  it('does not fence an owner-typed manual send', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-fence-4') });
    memory.addMessage(inbound('m-1', 'original question'));
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    const ledger = memory.getSendLedger();
    const intent = ledger.createIntent({
      sourceKind: 'ui', sourceId: 'ui-send-1', sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'owner words', replyToMessageId: 'm-1', policyRevision: 1,
    });
    memory.applyMessageEdit(CHAT, 'm-1', { text: 'corrected question', editedAt: Date.now() + 1000, actor: CHAT });
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('accepted');
    expect(sent).toEqual(['owner words']);
  });

  it('supersedes a queued reaction to a deleted message', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-fence-5') });
    memory.addMessage(inbound('m-1', 'react to me'));
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    const ledger = memory.getSendLedger();
    const intent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:m-1:reaction`, sourceRevision: 1,
      actionKind: 'reaction', chatId: CHAT, text: '👍', replyToMessageId: 'm-1', policyRevision: 1,
    });
    memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: Date.now() + 1000, actor: CHAT });
    const result = await service.dispatch(intent.id);
    expect(result.intent.state).toBe('superseded');
  });
});

function seedDraft(memory: MemoryStore) {
  memory.addMessage(inbound('m-1', 'question as asked'));
  memory.saveDraft({
    id: 'draft-1', chatId: CHAT, incomingMessageId: 'm-1', incomingText: 'question as asked',
    proposedReply: 'the answer', reasoning: 'r', confidence: 1, status: 'pending', createdAt: T0 + 500,
  });
}

describe('draft approval fails closed (#495)', () => {

  it('refuses approval when the answered message was deleted after the draft', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-draft-1') });
    seedDraft(memory);
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    memory.applyMessageDelete(CHAT, 'm-1', { deletedAt: T0 + 1000, actor: CHAT });
    const approval = await service.approveDraft('draft-1');
    expect(approval.created).toBe(false);
    expect(approval.fenced).toBe('answered_message_deleted');
    expect(memory.getDraft('draft-1')?.status).toBe('expired');
    expect(sent).toEqual([]);
  });

  it('refuses approval when the answered message was edited after the draft', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-draft-2') });
    seedDraft(memory);
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    memory.applyMessageEdit(CHAT, 'm-1', { text: 'question corrected', editedAt: T0 + 1000, actor: CHAT });
    const approval = await service.approveDraft('draft-1');
    expect(approval.created).toBe(false);
    expect(approval.fenced).toBe('answered_message_edited');
    expect(memory.getDraft('draft-1')?.status).toBe('expired');
    expect(sent).toEqual([]);
  });

  it('approves normally when nothing changed', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-draft-3') });
    seedDraft(memory);
    const sent: string[] = [];
    const service = makeSendService(memory, sent);
    const approval = await service.approveDraft('draft-1');
    expect(approval.created).toBe(true);
    expect(approval.fenced).toBeUndefined();
    expect(sent).toEqual(['the answer']);
  });
});

describe('inbound job replan (#495)', () => {
  it('reopens a completed job with the corrected payload for a fresh turn', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-job-1') });
    const message = inbound('m-1', 'stale text');
    memory.saveInboundMessageWithJob(message, { createJob: true, trackLifecycle: false });
    const ledger = memory.getInboundJobLedger();
    const jobId = `${CHAT}:m-1`;
    ledger.claim(jobId, 'owner-1');
    ledger.complete(jobId);
    const corrected = { ...message, text: 'corrected text' };
    const reopened = ledger.reopenForReplan(jobId, corrected);
    expect(reopened?.reopened).toBe(true);
    expect(reopened?.job.state).toBe('pending');
    expect(reopened?.job.payload.text).toBe('corrected text');
    // A claimed (in-flight) job is never reopened under its owner.
    ledger.claim(jobId, 'owner-2');
    expect(ledger.reopenForReplan(jobId, corrected)?.reopened).toBe(false);
  });
});
