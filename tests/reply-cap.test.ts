import { describe, expect, it } from 'bun:test';
import { planReplyCapHold } from '../src/agent/reply-cap';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { resolveAutopilotReplyCap } from '../src/index';
import type { AgentDraft, ChatMessage } from '../src/domain/types';

const chatId = '201010000009@s.whatsapp.net';
const message: ChatMessage = {
  id: 'next-turn', chatId, sender: chatId, text: 'Are you open?', type: 'text', timestamp: 1, isFromMe: false,
};

describe('autopilot reply cap', () => {
  it('counts a split turn once and ignores automation unrelated to an AI reply', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      const ledger = memory.getSendLedger();
      for (const suffix of ['first:part-1-of-2', 'first:part-2-of-2', 'first:voice', 'second:part-1-of-1', 'third:product-image-A']) {
        ledger.createIntent({
          sourceKind: 'autopilot', sourceId: `${chatId}:${suffix}`, sourceRevision: 1,
          chatId, actionKind: 'text', text: suffix, policyRevision: 1,
        });
      }
      expect(ledger.countAutopilotReplyTurns(chatId, message.id, 10)).toBe(2);
      expect(ledger.countAutopilotReplyTurns(chatId, 'second', 10)).toBe(1);
    } finally { memory.close(); }
  });

  it('resets after a confirmed dashboard text but not a queued manual send', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      const ledger = memory.getSendLedger();
      ledger.createIntent({
        sourceKind: 'autopilot', sourceId: `${chatId}:older:part-1-of-1`, sourceRevision: 1,
        chatId, actionKind: 'text', text: 'older reply', policyRevision: 1,
      }, 1);
      const owner = ledger.createIntent({
        sourceKind: 'ui', sourceId: 'owner-1', sourceRevision: 1,
        chatId, actionKind: 'text', text: 'manual reply', policyRevision: 1,
      }, 2);
      expect(ledger.countAutopilotReplyTurns(chatId, message.id, 10)).toBe(1);
      const service = new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: 'owner-confirmed' }) });
      expect((await service.dispatch(owner.id)).intent.state).toBe('accepted');
      expect(ledger.countAutopilotReplyTurns(chatId, message.id, 10)).toBe(0);
    } finally { memory.close(); }
  });

  it('persists a cap handoff but cannot send the internal note as a reply', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      const plan = planReplyCapHold(message, { cap: 2, used: 2 }, Date.now());
      if (!plan) throw new Error('expected handoff');
      memory.saveDraft(plan.draft);
      expect(memory.getDraft(plan.draft.id)?.hold).toMatchObject({ kind: 'reply_cap', used: 2, cap: 2 });
      expect(memory.getDraft(plan.draft.id)?.proposedReply).toBe('');
      let calls = 0;
      const service = new SendIntentService({ memoryStore: memory, sendText: async () => {
        calls += 1;
        return { messageId: 'manual-approved' };
      }});
      expect((await service.approveDraft(plan.draft.id)).created).toBe(false);
      expect(calls).toBe(0);
      expect((await service.approveDraft(plan.draft.id, 'We are open')).created).toBe(true);
      expect(calls).toBe(1);
    } finally { memory.close(); }
  });

  it('holds before generation at the cap or when the ledger is unavailable', async () => {
    for (const count of [() => 2, () => { throw new Error('fixture ledger unavailable'); }]) {
      const drafts: AgentDraft[] = [];
      let modelCalls = 0;
      const coordinator = new AgentTurnCoordinator({
        enabled: false,
        autopilotReplyCap: 2,
        memory: { getChat: () => undefined, getSendLedger: () => ({ countAutopilotReplyTurns: count }), saveDraft: d => { drafts.push(d); } },
        moderator: { processInboundMessage: async () => {
          modelCalls += 1;
          throw new Error('the capped turn should not generate');
        }},
        operator: { resolve: async () => ({ status: 'waiting_provider', reply: '', workflowId: 'fixture', evidence: [] }) },
      });
      const result = await coordinator.processInboundMessage(message);
      expect(result.shouldSendImmediately).toBe(false);
      expect(result.decision.action).toBe('draft');
      expect(modelCalls).toBe(0);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.hold?.handoffNote).toContain('Are you open?');
    }
  });

  it('rechecks the allowance immediately before dispatching a previously computed reply', async () => {
    let used = 0;
    const coordinator = new AgentTurnCoordinator({
      enabled: false,
      autopilotReplyCap: 1,
      memory: { getChat: () => undefined, getSendLedger: () => ({ countAutopilotReplyTurns: () => used }) },
      moderator: { processInboundMessage: async () => ({
        decision: { action: 'reply', intent: 'fixture', replyText: 'Open today', reasoning: 'fixture', confidence: 1, simulatedDelayMs: 0 },
        shouldSendImmediately: true,
      }) },
      operator: { resolve: async () => ({ status: 'waiting_provider', reply: '', workflowId: 'fixture', evidence: [] }) },
    });
    expect((await coordinator.processInboundMessage(message)).shouldSendImmediately).toBe(true);
    used += 1;
    expect(coordinator.checkAutopilotReplyCap(message)).toMatchObject({ shouldSendImmediately: false, decision: { action: 'draft', intent: 'autopilot_reply_cap' } });
  });

  it('does not hold when disabled and clamps configured positive limits', () => {
    expect(planReplyCapHold(message, { cap: 0, used: 50 }, 1)).toBeUndefined();
    expect(planReplyCapHold(message, { cap: 3, used: 2 }, 1)).toBeUndefined();
    expect(resolveAutopilotReplyCap({}, {})).toBe(0);
    expect(resolveAutopilotReplyCap({}, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: '500' })).toBe(100);
  });
});
