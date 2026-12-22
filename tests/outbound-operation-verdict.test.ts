import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { DEFAULT_OUTBOUND_POLICY, OutboundGate, type OutboundPolicy } from '../src/domain/outbound-budget';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { sendOperationView } from '../src/domain/send-operation';

/**
 * #719 (from #257 and #215): the outbound account budget acts at dispatch admission, and its
 * decision is what the operation view reports: a held operation names the budget or the pause and
 * when it will be tried again, and a refused cold send is stopped with its reason.
 */

const CHAT = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const initiated = (n: number): SendIntentInput => ({
  sourceKind: 'mcp', sourceId: `op-${n}`, sourceRevision: 1, actionKind: 'text',
  chatId: CHAT, text: `Offer ${n}`, policyRevision: 1, sendClass: 'initiated',
});

function setup(overrides: Partial<OutboundPolicy>, withInbound = true) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  memory.saveChat({ id: CHAT, name: 'Lead', isGroup: false, unreadCount: 0, agentMode: 'autopilot' });
  if (withInbound) {
    memory.addMessage({ id: 'in-1', chatId: CHAT, sender: CHAT, text: 'Hi', timestamp: Date.now() - 60_000, isFromMe: false, type: 'text' });
  }
  const gate = new OutboundGate({
    store: memory.getOutboundBudgetStore(),
    policy: () => ({ ...DEFAULT_OUTBOUND_POLICY, enabled: true, warmupEnabled: false, perMinute: 100, perHour: 100, perDay: 1, allowColdOutreach: false, ...overrides }),
    hasPriorInbound: (chatId) => memory.getMessages(chatId, 50).some((message) => !message.isFromMe),
  });
  const service = new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: `native-${Math.random()}` }), outboundGate: gate });
  return { memory, gate, service };
}

describe('outbound budget decisions on the operation view', () => {
  it('reports a send held by the daily budget with the time it will be tried again', async () => {
    const { memory, service } = setup({});
    expect((await service.sendText(initiated(1))).intent.state).toBe('accepted');
    const held = await service.sendText(initiated(2));
    expect(held.intent.state).toBe('queued');
    const view = sendOperationView(memory.getSendLedger(), held.intent.id, Date.now());
    expect(view?.verdict).toEqual({ kind: 'held', reason: 'outbound_budget_exceeded', until: held.intent.nextAttemptAt });
    expect(view?.cancellable).toBe(true);
  });

  it('reports a send held while proactive sends are paused', async () => {
    const { memory, gate, service } = setup({ perDay: 100 });
    gate.pause('baileys:default', 'manual', 'owner');
    const held = await service.sendText(initiated(1));
    expect(held.intent.state).toBe('queued');
    expect(sendOperationView(memory.getSendLedger(), held.intent.id, Date.now())?.verdict)
      .toMatchObject({ kind: 'held', reason: 'outbound_paused' });
  });

  it('reports a refused cold send as stopped with the eligibility reason', async () => {
    const { memory, service } = setup({ perDay: 100 }, false);
    const refused = await service.sendText(initiated(1));
    expect(refused.intent.state).toBe('failed');
    expect(sendOperationView(memory.getSendLedger(), refused.intent.id, Date.now())?.verdict)
      .toEqual({ kind: 'stopped', reason: 'outbound_ineligible_cold' });
  });
});
