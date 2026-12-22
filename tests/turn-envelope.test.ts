import { afterEach, describe, expect, it } from 'bun:test';
import { verifyEnvelope, type TurnLane } from '../src/ai/decision-envelope';
import { replayEnvelope } from '../src/ai/decision-replay';
import { AgentTurnCoordinator, type DecisionResult } from '../src/agent/turn-coordinator';
import { MemoryStore } from '../src/domain/memory-store';
import type { AgentDecision, ChatMessage } from '../src/domain/types';
import type { Resolution } from '../src/agent/autonomous-operator';

/** #214 slice 3: every turn writes an insert-only `turn` envelope naming the lane that produced its verdict. */
const CHAT = '201000000314@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const message = (text: string, id = `m-${crypto.randomUUID()}`): ChatMessage => ({
  id, chatId: CHAT, sender: CHAT, text, timestamp: Date.now(), isFromMe: false, type: 'text',
});

const reply = (over: Partial<AgentDecision> = {}): DecisionResult => ({
  decision: { action: 'reply', intent: 'price_question', replyText: 'السعر 250 جنيه', reasoning: 'r', confidence: 0.9, simulatedDelayMs: 0, ...over },
  shouldSendImmediately: true,
});

function setup(options: { moderator?: () => Promise<DecisionResult>; operatorReply?: string; enabled?: boolean } = {}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  const coordinator = new AgentTurnCoordinator({
    moderator: { processInboundMessage: options.moderator ?? (async () => reply()) },
    memory: memoryStore,
    operator: {
      resolve: async (): Promise<Resolution> => options.operatorReply
        ? { status: 'answered', reply: options.operatorReply, workflowId: 'flow', evidence: [{ kind: 'provider', source: 'stock' }] }
        : { status: 'clarification', reply: '', workflowId: 'flow', evidence: [] },
    },
    brandId: 'shop',
    enabled: options.enabled ?? false,
  });
  return { memoryStore, coordinator, envelopes: memoryStore.getDecisionEnvelopeStore() };
}

const turnEnvelopes = (memoryStore: MemoryStore) =>
  memoryStore.getDecisionEnvelopeStore().listForChat(CHAT).filter((envelope) => envelope.kind === 'turn');

describe('turn decision envelope (#214 slice 3)', () => {
  it('a moderator turn records lane moderator, keeps no customer or reply text, and verifies', async () => {
    const { memoryStore, coordinator } = setup();
    const inbound = message('بكام الشنطة الحمرا؟');
    memoryStore.addMessage(inbound);
    await coordinator.processInboundMessage(inbound);
    const [turn] = turnEnvelopes(memoryStore);
    expect(turn?.evidence.lane).toBe('moderator');
    expect(turn?.evidence.inputMessageId).toBe(inbound.id);
    expect(turn?.verdict).toMatchObject({ action: 'reply', intent: 'price_question' });
    expect(turn && verifyEnvelope(turn)).toBe(true);
    const stored = JSON.stringify(turn);
    expect(stored).not.toContain('الشنطة');
    // The reply's words, not its digits: hex hashes and ids in the envelope can contain "250".
    expect(stored).not.toContain('السعر');
    expect(stored).not.toContain('جنيه');
  });

  it('a lane that never reaches the moderator still writes its envelope', async () => {
    let moderatorCalls = 0;
    const { memoryStore, coordinator } = setup({
      enabled: true,
      operatorReply: 'متاح 3 قطع',
      moderator: async () => { moderatorCalls += 1; return reply(); },
    });
    const inbound = message('هل SKU-RED-1 متاح؟');
    memoryStore.addMessage(inbound);
    await coordinator.processInboundMessage(inbound);
    expect(moderatorCalls).toBe(0);
    const lanes: Array<TurnLane | undefined> = turnEnvelopes(memoryStore).map((envelope) => envelope.evidence.lane);
    expect(lanes).toEqual(['operator']);
  });

  it('a timed-out turn records lane timeout with an ignore verdict', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memoryStore);
    memoryStore.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const pending: Array<() => void> = [];
    const coordinator = new AgentTurnCoordinator({
      moderator: { processInboundMessage: () => new Promise<DecisionResult>((resolve) => { pending.push(() => resolve(reply())); }) },
      memory: memoryStore,
      operator: { resolve: async (): Promise<Resolution> => ({ status: 'clarification', reply: '', workflowId: 'flow', evidence: [] }) },
      enabled: false,
    }, { turnTimeoutMs: 20 });
    const inbound = message('hello');
    memoryStore.addMessage(inbound);
    const result = await coordinator.processInboundMessage(inbound);
    for (const settle of pending) settle();
    expect(result.decision.intent).toBe('processing_timeout');
    expect(turnEnvelopes(memoryStore).map((envelope) => [envelope.evidence.lane, envelope.verdict.action])).toEqual([['timeout', 'ignore']]);
  });

  it('a failing envelope store never changes the turn', async () => {
    const { memoryStore, coordinator } = setup();
    memoryStore.getDecisionEnvelopeStore().append = () => { throw new Error('disk full'); };
    const inbound = message('hi');
    memoryStore.addMessage(inbound);
    const result = await coordinator.processInboundMessage(inbound);
    expect(result.decision.action).toBe('reply');
  });

  it('a turn envelope replays like a moderator one', async () => {
    const { memoryStore, coordinator } = setup();
    const inbound = message('بكام؟');
    memoryStore.addMessage(inbound);
    await coordinator.processInboundMessage(inbound);
    const [turn] = turnEnvelopes(memoryStore);
    if (!turn) throw new Error('turn envelope missing');
    const report = await replayEnvelope(turn, {
      candidate: { id: 'c1', version: 1 },
      readInput: (chatId, id) => memoryStore.getMessage(chatId, id)?.text,
    });
    // No prompt stamp or model on this stub verdict, so the replay names what is missing.
    expect(report.status).toBe('incomplete');
    expect(report.missing).toEqual(['prompt_version', 'model']);
    expect(report.realEffects).toBe(0);
  });
});
