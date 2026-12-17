import { describe, expect, it } from 'bun:test';
import { countAutopilotSinceReset, decideReplyCap, planReplyCapHold, quoteForHandoff, replyCapDraftId } from '../src/agent/reply-cap';
import { resolveAutopilotReplyCap } from '../src/index';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import type { AgentDraft, ChatMessage } from '../src/domain/types';
import type { LedgerReply } from '../src/agent/reply-cap';

const intent = (sourceKind: string, createdAt: number): LedgerReply => ({ sourceKind, createdAt });

describe('#416 the autopilot reply cap', () => {
  it('never holds anything when the cap is off, which is the default', () => {
    expect(decideReplyCap({ cap: 0, used: 99 }, 'hello')).toEqual({ kind: 'pass' });
  });

  it('passes below the cap and holds at it', () => {
    expect(decideReplyCap({ cap: 3, used: 2 }, 'hello')).toEqual({ kind: 'pass' });
    const held = decideReplyCap({ cap: 3, used: 3 }, 'are you open tomorrow?');
    expect(held.kind).toBe('hold');
    if (held.kind !== 'hold') throw new Error('expected a hold');
    expect(held.handoffNote).toContain('3 of 3');
    expect(held.handoffNote).toContain('are you open tomorrow?');
  });

  it('keeps the handoff quote bounded so a long message cannot flood the owner', () => {
    const held = decideReplyCap({ cap: 1, used: 1 }, 'x'.repeat(500));
    if (held.kind !== 'hold') throw new Error('expected a hold');
    expect(held.handoffNote.length).toBeLessThan(400);
    expect(quoteForHandoff('a\n\n  b   c')).toBe('a b c');
  });

  it('counts autopilot sends only until the owner writes, then starts again', () => {
    // Newest first: two autopilot replies, then the owner's own send, then older autopilot replies.
    const intents = [
      intent('autopilot', 500),
      intent('autopilot', 400),
      intent('ui', 300),
      intent('autopilot', 200),
      intent('autopilot', 100),
    ];
    expect(countAutopilotSinceReset(intents)).toBe(2);
    expect(countAutopilotSinceReset([intent('ui', 900), intent('autopilot', 100)])).toBe(0);
    expect(countAutopilotSinceReset([])).toBe(0);
  });

  it('ignores other source kinds in the count', () => {
    const intents = [intent('team', 500), intent('mcp', 400), intent('autopilot', 300), intent('draft', 200)];
    expect(countAutopilotSinceReset(intents)).toBe(1);
  });
});

describe('#416 holding the reply itself', () => {
  const reply = {
    decision: { action: 'reply' as const, intent: 'answer', replyText: 'أهلاً', reasoning: 'answered', confidence: 0.9, simulatedDelayMs: 0 },
    shouldSendImmediately: true,
  };
  const message = { id: 'm1', chatId: 'chat@s.whatsapp.net', text: 'are you open?' };

  it('turns the reply into a held draft once the cap is used up', () => {
    const plan = planReplyCapHold(message, reply, { cap: 2, used: 2 }, 1_000);
    expect(plan.kind).toBe('hold');
    if (plan.kind !== 'hold') throw new Error('expected a hold');
    expect(plan.draft.id).toBe(replyCapDraftId('chat@s.whatsapp.net', 'm1'));
    expect(plan.draft.status).toBe('pending');
    expect(plan.draft.proposedReply).toBe('أهلاً');
    expect(plan.draft.expiresAt).toBe(1_000 + 24 * 60 * 60_000);
    expect(plan.draft.hold).toMatchObject({ kind: 'reply_cap', used: 2, cap: 2 });
    expect(plan.decision.action).toBe('draft');
    expect(plan.decision.replyText).toBe('أهلاً');
  });

  it('passes everything through below the cap, when the cap is off, and for a turn that was not sending anyway', () => {
    expect(planReplyCapHold(message, reply, { cap: 3, used: 1 }, 1_000).kind).toBe('pass');
    expect(planReplyCapHold(message, reply, { cap: 0, used: 9 }, 1_000).kind).toBe('pass');
    expect(planReplyCapHold(message, { ...reply, shouldSendImmediately: false }, { cap: 1, used: 5 }, 1_000).kind).toBe('pass');
  });

  it('is off unless the owner sets it, and clamps what a deployment passes', () => {
    expect(resolveAutopilotReplyCap({}, {})).toBe(0);
    expect(resolveAutopilotReplyCap({}, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: '4' })).toBe(4);
    expect(resolveAutopilotReplyCap({}, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: 'nonsense' })).toBe(0);
    expect(resolveAutopilotReplyCap({}, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: '-3' })).toBe(0);
    expect(resolveAutopilotReplyCap({ maxAutopilotRepliesPerConversation: 2.7 }, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: '9' })).toBe(2);
    expect(resolveAutopilotReplyCap({}, { AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT: '500' })).toBe(100);
  });
});

describe('#416 the coordinator holds the reply at the cap', () => {
  const incoming: ChatMessage = {
    id: 'in-cap-1', chatId: '201010000009@s.whatsapp.net', sender: 'contact', text: 'are you open?', type: 'text', timestamp: 1, isFromMe: false,
  };
  const moderatorReply = {
    decision: { action: 'reply' as const, intent: 'general_faq', replyText: 'we are open', confidence: 1, reasoning: 'base', simulatedDelayMs: 0 },
    shouldSendImmediately: true,
  };

  type CoordinatorDeps = ConstructorParameters<typeof AgentTurnCoordinator>[0];

  function build(cap: number | undefined, autopilotSends: number) {
    const drafts: AgentDraft[] = [];
    const memory: CoordinatorDeps['memory'] = {
      getChat: (chatId: string) => ({ id: chatId, name: 'Test', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' as const }),
      saveDraft: (draft: AgentDraft) => { drafts.push(draft); },
      getDraft: (id: string) => drafts.find((d) => d.id === id),
      expireHeldDraftsForChat: () => [] as string[],
      getSendLedger: () => ({
        recentNetworkStarts: () => Array.from({ length: autopilotSends }, (_, i) => ({
          intent: { sourceKind: 'autopilot' as const, createdAt: 100 + i }, networkStartedAt: 100 + i,
        })),
      }),
    };
    const operator: CoordinatorDeps['operator'] = { resolve: async () => ({ status: 'waiting_provider', reply: '', workflowId: 'f', evidence: [] }) };
    const coordinator = new AgentTurnCoordinator({
      moderator: { processInboundMessage: async () => moderatorReply },
      memory,
      operator,
      brandId: 'shop_1',
      enabled: false,
      autopilotReplyCap: cap,
    });
    return { coordinator, drafts };
  }

  it('sends as before when the cap is off, which is the default', async () => {
    const { coordinator, drafts } = build(undefined, 99);
    const result = await coordinator.processInboundMessage(incoming);
    expect(result.shouldSendImmediately).toBe(true);
    expect(drafts).toHaveLength(0);
  });

  it('holds the reply as a draft with the note once the ledger shows the cap is used', async () => {
    const { coordinator, drafts } = build(2, 2);
    const result = await coordinator.processInboundMessage(incoming);
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.action).toBe('draft');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.hold).toMatchObject({ kind: 'reply_cap', used: 2, cap: 2 });
    expect(drafts[0]?.proposedReply).toBe('we are open');
  });

  it('still sends when the ledger shows the conversation is under the cap', async () => {
    const { coordinator, drafts } = build(3, 1);
    const result = await coordinator.processInboundMessage(incoming);
    expect(result.shouldSendImmediately).toBe(true);
    expect(drafts).toHaveLength(0);
  });
});
