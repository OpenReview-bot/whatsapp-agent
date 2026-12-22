import { afterEach, describe, expect, it } from 'bun:test';
import { AutonomousRunBrake } from '../src/agent/run-brake';
import { BudgetPolicyStore } from '../src/ai/budget-policy-store';
import type { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeMessage(id: string, text: string): ChatMessage {
  return {
    id,
    chatId: '201000000001@s.whatsapp.net',
    sender: '201000000001@s.whatsapp.net',
    senderName: 'Test Customer',
    isFromMe: false,
    type: 'text',
    text,
    timestamp: 1_700_000_000_000,
  };
}

describe('ModeratorAgent control-plane guards', () => {
  it('holds turn for human review without calling Gemini when runBrake is open', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify({ action: 'reply', intent: 'casual_chat', replyText: 'ok', reasoning: 'r', confidence: 0.9 }) };
      },
    };
    const runBrake = new AutonomousRunBrake('default', { consecutiveProviderRefusals: 2 }, 0);
    runBrake.recordOutcome({ runId: 'f1', at: 1_000, outcome: 'provider_refusal' });
    runBrake.recordOutcome({ runId: 'f2', at: 2_000, outcome: 'provider_refusal' });

    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
      brandId: 'default',
      runBrake,
      now: () => 5_000,
      persona: { language: 'ar-EG' },
    });

    const msg = makeMessage('msg-brake-1', 'ممكن تفاصيل الأسعار؟');
    memory.addMessage(msg);
    memory.setChatMode(msg.chatId, 'autopilot');

    const res = await agent.processInboundMessage(msg);
    expect(modelCalls).toBe(0);
    expect(res.decision.action).toBe('human');
    expect(res.decision.intent).toBe('run_brake_hold');
    expect(res.shouldSendImmediately).toBe(false);
  });

  it('holds turn for human review without calling Gemini when budgetPolicies blocks unpriced model', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    stores.push(memory);
    let modelCalls = 0;
    const gemini: Pick<GeminiClient, 'generateContent'> = {
      generateContent: async () => {
        modelCalls += 1;
        return { text: JSON.stringify({ action: 'reply', intent: 'casual_chat', replyText: 'ok', reasoning: 'r', confidence: 0.9 }) };
      },
    };
    const budgetPolicies = new BudgetPolicyStore();
    budgetPolicies.upsertPolicy({
      workspaceId: 'default',
      scopeType: 'workspace',
      scopeId: 'default',
      windowKind: 'daily',
      limitMicroUsd: 100_000,
      unpricedPolicy: 'block',
    });
    const usageLedger = new AiUsageLedger();

    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
      brandId: 'default',
      budgetPolicies,
      usageLedger,
      now: () => 5_000,
      persona: { language: 'ar-EG', model: 'unpriced-experimental-model-z' },
    });

    const msg = makeMessage('msg-budget-1', 'عايز أعرف تفاصيل الباقة');
    memory.addMessage(msg);
    memory.setChatMode(msg.chatId, 'autopilot');

    const res = await agent.processInboundMessage(msg);
    expect(modelCalls).toBe(0);
    expect(res.decision.action).toBe('human');
    expect(res.decision.intent).toBe('budget_hold');
    expect(res.shouldSendImmediately).toBe(false);
    expect(budgetPolicies.listIncidents('default', 'open')).toHaveLength(1);
  });

  it('#215: a daily budget counts only today\'s spend, so yesterday\'s spend no longer blocks a turn', async () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 11, 22, 12, 0);
    const run = async (spendAt: number) => {
      const memory = new MemoryStore({ dbPath: ':memory:' });
      stores.push(memory);
      let modelCalls = 0;
      const gemini: Pick<GeminiClient, 'generateContent'> = {
        generateContent: async () => {
          modelCalls += 1;
          return { text: JSON.stringify({ action: 'reply', intent: 'casual_chat', replyText: 'ok', reasoning: 'r', confidence: 0.9 }) };
        },
      };
      const budgetPolicies = memory.getBudgetPolicyStore();
      budgetPolicies.upsertPolicy({ workspaceId: 'default', scopeType: 'workspace', scopeId: 'default', windowKind: 'daily', limitMicroUsd: 100_000, unpricedPolicy: 'warn' });
      const usageLedger = memory.getUsageLedger();
      usageLedger.record({ accountId: 'default', provider: 'google', model: 'gemini-2.5-flash', promptTokens: 1_000_000, completionTokens: 0 }, spendAt);
      const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, {
        brandId: 'default', budgetPolicies, usageLedger, now: () => now, persona: { language: 'ar-EG', model: 'gemini-2.5-flash' },
      });
      const msg = makeMessage(`msg-window-${spendAt}`, 'عايز أعرف تفاصيل الباقة');
      memory.addMessage(msg);
      memory.setChatMode(msg.chatId, 'autopilot');
      const res = await agent.processInboundMessage(msg);
      return { intent: res.decision.intent, modelCalls };
    };
    // 150,000 micro-USD spent today is over the 100,000 daily limit.
    expect(await run(now - 60_000)).toEqual({ intent: 'budget_hold', modelCalls: 0 });
    // The same spend yesterday belongs to an earlier window.
    const yesterday = await run(now - DAY);
    expect(yesterday.intent).not.toBe('budget_hold');
    expect(yesterday.modelCalls).toBeGreaterThan(0);
  });
});
