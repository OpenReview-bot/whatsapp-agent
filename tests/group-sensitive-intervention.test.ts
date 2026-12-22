import { afterEach, describe, expect, it } from 'bun:test';
import type { ChatContent } from '../src/ai/gemini-client';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import type { PolicyConfig } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #292 follow-up: in a group, a reply that corrects a member, takes a side in a dispute or touches a
// member's personal matter goes to the owner as a draft instead of being posted in the group.
const GROUP = '120363000000000292@g.us';
const MEMBER = '201000000292@s.whatsapp.net';
const DIRECT = '201000000293@s.whatsapp.net';

const decision = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  action: 'reply',
  intent: 'general_faq',
  replyText: 'لا يا أحمد، المعاد اتغير للساعة 5 مش 4.',
  reasoning: 'answering the member',
  confidence: 0.95,
  ...overrides,
});

const memories: MemoryStore[] = [];
afterEach(() => {
  for (const memory of memories.splice(0)) memory.close();
});

async function runTurn(chatId: string, response: string | string[], policy?: PolicyConfig) {
  const responses = Array.isArray(response) ? response : [response];
  const memory = new MemoryStore({ dbPath: ':memory:' });
  memories.push(memory);
  const prompts: ChatContent[][] = [];
  const gemini = llmProviderFromGeminiStub({
    generateContent: async (sent) => {
      prompts.push(sent);
      return { text: responses[Math.min(prompts.length, responses.length) - 1] ?? '' };
    },
  });
  const moderator = new ModeratorAgent(gemini, memory, policy ? { policy } : {});
  const message = {
    id: `msg-${crypto.randomUUID()}`, chatId, sender: MEMBER, text: 'المعاد الساعة 4 صح؟',
    timestamp: Date.now(), isFromMe: false, isGroup: chatId.endsWith('@g.us'), type: 'text' as const,
  };
  memory.addMessage(message);
  memory.setChatMode(chatId, 'autopilot');
  const result = await moderator.processInboundMessage(message);
  const promptText = prompts.flatMap((content) => content.flatMap((c) => c.parts.map((p) => p.text ?? ''))).join('\n');
  return { result, memory, promptText };
}

describe('sensitive group interventions go to the owner as a draft (#292)', () => {
  it.each(['correction', 'dispute', 'personal'])('holds a %s reply in a group for the owner', async (kind) => {
    const { result, memory } = await runTurn(GROUP, decision({ groupIntervention: kind }));
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain(`[Group guard: ${kind}`);
    expect(result.draftCreated?.proposedReply).toContain('المعاد اتغير');
    expect(memory.getPendingDrafts().map((draft) => draft.chatId)).toEqual([GROUP]);
  });

  it('posts an ordinary group reply the model did not flag', async () => {
    for (const flag of [undefined, null, false, 'none']) {
      const { result } = await runTurn(GROUP, decision({ groupIntervention: flag }));
      expect(result.decision.action).toBe('reply');
      expect(result.shouldSendImmediately).toBe(true);
    }
  });

  it('leaves one-to-one chats alone, flag or not', async () => {
    const { result } = await runTurn(DIRECT, decision({ groupIntervention: 'correction' }));
    expect(result.decision.action).toBe('reply');
    expect(result.shouldSendImmediately).toBe(true);
  });

  it('asks the model for the flag in groups only', async () => {
    expect((await runTurn(GROUP, decision())).promptText).toContain('"groupIntervention"');
    expect((await runTurn(DIRECT, decision())).promptText).not.toContain('groupIntervention');
  });

  it('holds a flagged group reply whatever action the model or the saved policy picks', async () => {
    const reply = await runTurn(GROUP, decision({ action: 'reply', groupIntervention: 'dispute' }));
    expect(reply.result.decision.action).toBe('draft');
    expect(reply.result.shouldSendImmediately).toBe(false);
    // #448 L6: `act` is not an action the prompt offers; it fails closed and is never sent.
    const act = await runTurn(GROUP, decision({ action: 'act', groupIntervention: 'dispute' }));
    expect(act.result.shouldSendImmediately).toBe(false);

    const replyByDefault = await runTurn(
      GROUP,
      decision({ intent: 'other', groupIntervention: 'personal' }),
      { version: 1, defaultAction: 'reply', minConfidence: 0.5, rules: [] },
    );
    expect(replyByDefault.result.decision.action).toBe('draft');
    expect(replyByDefault.result.shouldSendImmediately).toBe(false);
  });

  it.each(['personal', 'شخصي'])('saves no facts to the group from a held turn flagged %s', async (flag) => {
    const { memory } = await runTurn(GROUP, decision({ groupIntervention: flag, extractedFacts: ['أحمد في المستشفى'] }));
    expect(memory.getDossier(GROUP)?.facts ?? []).not.toContain('أحمد في المستشفى');
  });

  it('saves no empty draft when a flagged turn has nothing to say', async () => {
    const { result, memory } = await runTurn(GROUP, decision({ replyText: null, groupIntervention: 'dispute' }));
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.draftCreated).toBeUndefined();
    expect(memory.getPendingDrafts()).toEqual([]);
  });

  it('keeps the first answer\'s flag when a date check makes the model answer again', async () => {
    const stale = decision({ replyText: 'We are currently in 2019, so the old schedule holds.', groupIntervention: 'correction' });
    const { result, promptText } = await runTurn(GROUP, [stale, decision()]);
    expect(promptText).toContain('NOWGUARD AUDIT REMEDIATION');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('reads any flag the model gives as held, so an odd spelling never posts the reply', () => {
    const kinds = ['correction', ' Dispute ', 'personal', 'تصحيح', 7, ['dispute'], true, 'none', ' NULL ', 'no', 'false', 'n/a', '', false, null, undefined].map((value) => {
      const parsed = parseModeratorDecision(decision({ groupIntervention: value }));
      return parsed.ok ? parsed.value.groupIntervention : 'unparsed';
    });
    expect(kinds).toEqual([
      'correction', 'dispute', 'personal', 'unspecified', 'unspecified', 'unspecified', 'unspecified',
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    ]);
  });
});
