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

// #321: the decision records which rules the turn was matched against and which were injected, and a
// workbook that only has always-on rules still produces the prompt it produced before.

function makeGeminiStub(fn: GeminiClient['generateContent']): GeminiClient {
  const client = new GeminiClient({ apiKey: 'test-key' });
  client.generateContent = fn;
  return client;
}

describe('rule trace on the decision (#321)', () => {
  it('records the enforced rules considered and injected, and keeps the prompt block unchanged', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-rule-trace') });
    const storageDir = join(mkdtempSync(join(tmpdir(), 't-rules-')), 'l');
    const dualMemory = new DualMemoryManager({ storageDir, persistSqlite: false });
    dualMemory.addEnforcedRule('لا تذكر خصماً غير موجود في القائمة');
    dualMemory.addEnforcedRule('لا تعد بشحن في نفس اليوم');
    const chatId = 'rule_trace_contact@s.whatsapp.net';

    let capturedSys = '';
    const mockGemini = makeGeminiStub(async (_contents, opts) => {
      capturedSys = opts?.systemInstruction ?? '';
      return {
        text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'أهلاً بك', confidence: 0.95 })
      };
    });

    const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
    const incoming: ChatMessage = {
      id: 'msg_rule_trace',
      chatId,
      sender: chatId,
      senderName: 'سامي',
      text: 'السلام عليكم',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text'
    };

    const result = await agent.processInboundMessage(incoming);

    const ruleCount = dualMemory.getWorkbook().enforcedRules.length;
    const expectedIds = Array.from({ length: ruleCount }, (_, index) => `wb-${index + 1}`);
    expect(result.decision.rulesConsidered).toEqual(expectedIds);
    // Every rule in this workbook is always-on, so everything considered is injected.
    expect(result.decision.rulesInjected).toEqual(expectedIds);
    // The block a workbook of always-on rules produced before this change, character for character.
    expect(capturedSys).toContain(dualMemory.getEnforcedRulesForPrompt());
    expect(capturedSys).toContain('لا تذكر خصماً غير موجود في القائمة');
    expect(capturedSys).toContain('لا تعد بشحن في نفس اليوم');
  });

  it('records the default rules of a fresh workbook', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-rule-trace-empty') });
    const storageDir = join(mkdtempSync(join(tmpdir(), 't-rules-empty-')), 'l');
    const dualMemory = new DualMemoryManager({ storageDir, persistSqlite: false });
    const chatId = 'rule_trace_empty@s.whatsapp.net';

    const mockGemini = makeGeminiStub(async () => ({
      text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'أهلاً', confidence: 0.9 })
    }));

    const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
    const result = await agent.processInboundMessage({
      id: 'msg_rule_trace_empty',
      chatId,
      sender: chatId,
      text: 'هاي',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text'
    });

    // A fresh workbook still carries the default rules; the trace names them and injects them all.
    const ruleCount = dualMemory.getWorkbook().enforcedRules.length;
    expect(ruleCount).toBeGreaterThan(0);
    expect(result.decision.rulesConsidered).toEqual(Array.from({ length: ruleCount }, (_, index) => `wb-${index + 1}`));
    expect(result.decision.rulesInjected).toEqual(result.decision.rulesConsidered ?? []);
  });
});

it('holds a reply when its classified intent reveals an enforced rule missing from the prompt', async () => {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-late-intent-rule') });
  try {
    const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-late-intent-rule'), persistSqlite: false });
    dualMemory.addEnforcedRule('[when: intent=general_faq] راجع تعليمات الخدمة قبل الإجابة');
    const mockGemini = makeGeminiStub(async () => ({
      text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'متاح يا فندم', confidence: 0.99 })
    }));
    const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
    const chatId = 'rule_late_intent@s.whatsapp.net';
    const result = await agent.processInboundMessage({
      id: 'msg_late_intent_rule', chatId, sender: chatId, text: 'ممكن تفاصيل الخدمة؟',
      timestamp: Date.now(), isFromMe: false, type: 'text'
    });
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('not in the prompt');
  } finally {
    memory.close();
  }
});

it('holds a rewritten owner-approved template instead of passing it as approved wording', async () => {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-template-rule') });
  try {
    const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-template-rule'), persistSqlite: false });
    dualMemory.addEnforcedRule('[when: تفاصيل][template] نقدر نشارك التفاصيل بعد المراجعة');
    const mockGemini = makeGeminiStub(async () => ({
      text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'التفاصيل موجودة يا فندم', confidence: 0.99 })
    }));
    const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
    const chatId = 'rule_template@s.whatsapp.net';
    const result = await agent.processInboundMessage({
      id: 'msg_template_rule', chatId, sender: chatId, text: 'ممكن تفاصيل الخدمة؟',
      timestamp: Date.now(), isFromMe: false, type: 'text'
    });
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('Approved wording');
  } finally {
    memory.close();
  }
});
