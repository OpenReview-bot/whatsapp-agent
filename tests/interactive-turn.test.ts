import { describe, expect, it } from 'bun:test';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { evaluatePermission } from '../src/domain/permission-engine';
import { DEFAULT_POLICY_CONFIG } from '../src/ai/moderator-agent';
import { INTERACTIVE_SELECTION_INTENT, POLICY_RULE_INTENTS } from '../src/domain/moderator-intents';
import type { AutonomousOperator } from '../src/agent/autonomous-operator';
import type { ModeratorAgent } from '../src/ai/moderator-agent';
import type { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import type { SalesTurnResult } from '../src/sales/sales-agent';

const tapMsg: ChatMessage = {
  id: 'wamid.TAP1', chatId: '201010000000@s.whatsapp.net', sender: 'contact', text: 'SKU-42',
  type: 'text', timestamp: 1, isFromMe: false,
  interactiveSelection: {
    status: 'matched', tapKind: 'button_reply', selectedId: 'sku_42', selectedTitle: 'SKU-42',
    promptMessageId: 'wamid.P1', promptIntentId: 'intent-1'
  }
};

const agentReply: Awaited<ReturnType<ModeratorAgent['processInboundMessage']>> = {
  decision: { action: 'reply', intent: 'interactive_selection', replyText: 'On it', confidence: 1, reasoning: 'tap', simulatedDelayMs: 0 },
  shouldSendImmediately: true
};

const salesReply: SalesTurnResult = {
  decision: agentReply.decision,
  shouldSendImmediately: true,
  deal: {
    brandId: 'shop_1', chatId: tapMsg.chatId, stage: 'discovery', intentScore: 0, detectedSignals: [],
    recommendedSkus: [], discountAppliedPct: 0, nextBestAction: 'none', turnCount: 1, lastUpdatedAt: 1,
    qualification: {}, qualified: false, stageEnteredAt: 1, createdAt: 1, nextActionState: 'none'
  },
  analysis: {
    isSalesRelevant: false, signals: [], intentDelta: 0,
    recommendedStage: 'discovery', tactic: 'soft_followup_seed', requestedDiscountPct: 0
  }
};

function fixtures() {
  const calls: string[] = [];
  const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
    processInboundMessage: async () => { calls.push('moderator'); return agentReply; }
  };
  const memory: Pick<MemoryStore, 'getChat'> = {
    getChat: (chatId) => ({ id: chatId, name: 'Test', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' })
  };
  const operator: Pick<AutonomousOperator, 'resolve'> = {
    resolve: async () => { calls.push('operator'); return { status: 'answered', reply: 'stock', workflowId: 'flow', evidence: [{ kind: 'provider', source: 'inventory.lookup' }] }; }
  };
  return { calls, moderator, memory, operator };
}

describe('#418 deterministic tap routing in the turn coordinator', () => {
  it('a matched tap goes straight to the moderator, skipping planner/sales/operator lanes', async () => {
    const f = fixtures();
    const handler = new AgentTurnCoordinator({
      moderator: f.moderator, memory: f.memory, operator: f.operator, brandId: 'shop_1', enabled: true,
      planner: { process: async () => { f.calls.push('planner'); return agentReply; } },
      salesAgent: {
        shouldHandleTurn: () => true,
        handleTurn: async () => { f.calls.push('sales'); return salesReply; }
      }
    });
    const result = await handler.processInboundMessage(tapMsg);
    expect(f.calls).toEqual(['moderator']);
    expect(result.decision.intent).toBe('interactive_selection');
  });

  it('an unmatched selection keeps the ordinary lanes', async () => {
    const f = fixtures();
    const handler = new AgentTurnCoordinator({
      moderator: f.moderator, memory: f.memory, operator: f.operator, brandId: 'shop_1', enabled: true
    });
    await handler.processInboundMessage({
      ...tapMsg,
      interactiveSelection: {
        status: 'stale_prompt', tapKind: 'button_reply', selectedId: 'sku_42',
        selectedTitle: 'SKU-42', promptMessageId: 'wamid.P0'
      }
    });
    expect(f.calls).toEqual(['operator']);
  });
});

describe('#418 moderator decision contract for interactive prompts', () => {
  const base = { action: 'reply', intent: 'general_faq', replyText: 'Pick one', reasoning: 'offer choices', confidence: 0.9 };

  it('accepts a valid interactive prompt on a decision', () => {
    const parsed = parseModeratorDecision(JSON.stringify({
      ...base,
      interactive: { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 'A' }] }
    }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.interactive?.kind).toBe('buttons');
  });

  it('fails closed on an invalid interactive prompt instead of sending anything', () => {
    const parsed = parseModeratorDecision(JSON.stringify({
      ...base,
      interactive: { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 't'.repeat(21) }] }
    }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toBe('invalid_interactive');
  });

  it('a decision without interactive parses exactly as before', () => {
    const parsed = parseModeratorDecision(JSON.stringify(base));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.interactive).toBeUndefined();
  });
});

describe('#418 interactive_selection policy intent', () => {
  it('is a policy-rule intent the owner can name, with an allow rule in the default policy', () => {
    expect(POLICY_RULE_INTENTS).toContain(INTERACTIVE_SELECTION_INTENT);
    const result = evaluatePermission(DEFAULT_POLICY_CONFIG, {
      intent: INTERACTIVE_SELECTION_INTENT, confidence: 1, requestedAction: 'reply', inboundText: 'Confirm'
    });
    expect(result.action).toBe('reply');
    expect(result.matchedRuleId).toBe('interactive_selection');
  });
});
