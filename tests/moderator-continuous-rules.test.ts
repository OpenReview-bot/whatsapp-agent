import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { DualMemoryManager } from '../src/domain/learning-memory';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #321 remainder: a continuous rule matched on one turn keeps governing the next turns of the
// chat, across a restart, and a dry run never spends a turn of the window.

function makeGeminiStub(fn: GeminiClient['generateContent']): GeminiClient {
  const client = new GeminiClient({ apiKey: 'test-key' });
  client.generateContent = fn;
  return client;
}

function incoming(id: string, chatId: string, text: string): ChatMessage {
  return { id, chatId, sender: chatId, senderName: 'سامي', text, timestamp: Date.now(), isFromMe: false, type: 'text' };
}

function setup(name: string) {
  const memory = new MemoryStore({ dataDir: testDataDir(name) });
  const storageDir = join(mkdtempSync(join(tmpdir(), 't-cont-')), 'l');
  const dualMemory = new DualMemoryManager({ storageDir, persistSqlite: false });
  dualMemory.addEnforcedRule('[when: refund] [continuous: 3] لا تذكر مدة الاسترجاع قبل مراجعة السياسة');
  const systems: string[] = [];
  const gemini = makeGeminiStub(async (_contents, opts) => {
    systems.push(opts?.systemInstruction ?? '');
    return { text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'أهلاً بك', confidence: 0.95 }) };
  });
  return { memory, dualMemory, gemini, systems };
}

describe('continuous rules across turns (#321)', () => {
  it('carries a matched rule into the next turns, then lets it expire', async () => {
    const { memory, dualMemory, gemini, systems } = setup('memory-continuous-carry');
    const chatId = 'continuous_contact@s.whatsapp.net';
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, { dualMemoryManager: dualMemory });
    const ruleId = `wb-${dualMemory.getWorkbook().enforcedRules.length}`;

    const first = await agent.processInboundMessage(incoming('c1', chatId, 'I want a refund'));
    expect(first.decision.rulesInjected).toContain(ruleId);
    expect(first.decision.ruleTrace?.continuousWindows).toEqual([{ ruleId, turnsRemaining: 2, continuousTurns: 3 }]);
    expect(systems[0]).toContain('لا تذكر مدة الاسترجاع');

    const second = await agent.processInboundMessage(incoming('c2', chatId, 'and how long does delivery take?'));
    expect(second.decision.rulesInjected).toContain(ruleId);
    expect(second.decision.ruleTrace?.matches.find((match) => match.ruleId === ruleId)).toMatchObject({
      via: 'continuous', carried: true, turnsRemaining: 2
    });
    expect(systems[1]).toContain('لا تذكر مدة الاسترجاع');

    const third = await agent.processInboundMessage(incoming('c3', chatId, 'ok thanks'));
    expect(third.decision.rulesInjected).toContain(ruleId);
    expect(third.decision.ruleTrace?.continuousWindows).toBeUndefined();

    const fourth = await agent.processInboundMessage(incoming('c4', chatId, 'hello again'));
    expect(fourth.decision.rulesInjected).not.toContain(ruleId);
    expect(fourth.decision.ruleTrace?.misses).toContainEqual({ ruleId, reason: 'keyword_miss' });
    expect(systems[3]).not.toContain('لا تذكر مدة الاسترجاع');
  });

  it('keeps the window across an agent restart because it lives in the store', async () => {
    const { memory, dualMemory, gemini, systems } = setup('memory-continuous-restart');
    const chatId = 'continuous_restart@s.whatsapp.net';
    const ruleId = `wb-${dualMemory.getWorkbook().enforcedRules.length}`;

    const before = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, { dualMemoryManager: dualMemory });
    await before.processInboundMessage(incoming('r1', chatId, 'refund please'));
    expect(memory.getRuleWindows(chatId).get(ruleId)).toMatchObject({ turnsRemaining: 2, continuousTurns: 3 });

    const after = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, { dualMemoryManager: dualMemory });
    const result = await after.processInboundMessage(incoming('r2', chatId, 'any update?'));
    expect(result.decision.rulesInjected).toContain(ruleId);
    expect(result.decision.ruleTrace?.matches.find((match) => match.ruleId === ruleId)?.carried).toBe(true);
    expect(systems.at(-1)).toContain('لا تذكر مدة الاسترجاع');
  });

  it('does not spend a window turn on a dry run', async () => {
    const { memory, dualMemory, gemini } = setup('memory-continuous-dryrun');
    const chatId = 'continuous_dryrun@s.whatsapp.net';
    const ruleId = `wb-${dualMemory.getWorkbook().enforcedRules.length}`;
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, { dualMemoryManager: dualMemory });

    await agent.processInboundMessage(incoming('d1', chatId, 'refund'));
    expect(memory.getRuleWindows(chatId).get(ruleId)?.turnsRemaining).toBe(2);
    await agent.processInboundMessage(incoming('d2', chatId, 'preview only'), { dryRun: true });
    expect(memory.getRuleWindows(chatId).get(ruleId)?.turnsRemaining).toBe(2);
  });

  it('ends the window when the rule is edited away from continuous', async () => {
    const { memory, dualMemory, gemini } = setup('memory-continuous-edit');
    const chatId = 'continuous_edit@s.whatsapp.net';
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(gemini), memory, { dualMemoryManager: dualMemory });

    await agent.processInboundMessage(incoming('e1', chatId, 'refund'));
    expect(memory.getRuleWindows(chatId).size).toBe(1);

    // The owner rewrites the workbook without the continuous marker: the next turn prunes the
    // window instead of carrying a rule that no longer asks for continuity.
    const workbook = dualMemory.getWorkbook();
    dualMemory.replaceWorkbookRules(workbook.enforcedRules.map((rule) => rule.replace('[continuous: 3] ', '')));
    const result = await agent.processInboundMessage(incoming('e2', chatId, 'still waiting'));
    expect(result.decision.ruleTrace?.matches.some((match) => match.carried)).toBe(false);
    expect(memory.getRuleWindows(chatId).size).toBe(0);
  });
});
