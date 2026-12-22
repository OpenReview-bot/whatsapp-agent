import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import type { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { DualMemoryManager } from '../src/domain/learning-memory';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import type { LlmProvider } from '../src/ai/providers/llm-provider';

// #321: the decision records which rules the turn was matched against and which were injected, and a
// workbook that only has always-on rules still produces the prompt it produced before.

function makeGeminiStub(fn: GeminiClient['generateContent']): LlmProvider {
  return llmProviderFromGeminiStub(fn);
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

describe('intent-conditioned rules in the moderator (#321 remainder)', () => {
  it('fails safe on the first turn: an intent-only rule stays out and the trace records intent_unknown', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-intent-first') });
    try {
      const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-intent-first'), persistSqlite: false });
      dualMemory.addEnforcedRule('[when: intent=financial_transaction] لا تطلب تحويلاً قبل تأكيد الطلب');
      let capturedSys = '';
      const mockGemini = makeGeminiStub(async (_contents, opts) => {
        capturedSys = opts?.systemInstruction ?? '';
        return { text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'أهلاً', confidence: 0.95 }) };
      });
      const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
      const chatId = 'intent_first@s.whatsapp.net';
      const result = await agent.processInboundMessage({
        id: 'msg_intent_first', chatId, sender: chatId, text: 'السلام عليكم', timestamp: Date.now(), isFromMe: false, type: 'text'
      });
      expect(capturedSys).not.toContain('لا تطلب تحويلاً');
      const trace = result.decision.ruleTrace;
      expect(trace?.misses.find((m) => m.reason === 'intent_unknown')).toBeDefined();
      expect(trace?.rulesInjected).not.toContain(trace?.misses.find((m) => m.reason === 'intent_unknown')?.ruleId ?? 'none');
    } finally {
      memory.close();
    }
  });

  it('carries the classified intent into the next turn so the intent rule fires into the prompt', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-intent-carry') });
    try {
      const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-intent-carry'), persistSqlite: false });
      dualMemory.addEnforcedRule('[when: intent=financial_transaction] لا تطلب تحويلاً قبل تأكيد الطلب');
      const systems: string[] = [];
      let turn = 0;
      const mockGemini = makeGeminiStub(async (_contents, opts) => {
        systems.push(opts?.systemInstruction ?? '');
        turn += 1;
        return {
          text: JSON.stringify(turn === 1
            ? { action: 'reply', intent: 'financial_transaction', replyText: 'تمام، أكّد الطلب الأول', confidence: 0.95 }
            : { action: 'reply', intent: 'financial_transaction', replyText: 'حوّل على الرقم ده', confidence: 0.95 })
        };
      });
      const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
      const chatId = 'intent_carry@s.whatsapp.net';
      const first = await agent.processInboundMessage({
        id: 'msg_carry_1', chatId, sender: chatId, text: 'عايز أدفع', timestamp: Date.now(), isFromMe: false, type: 'text'
      });
      // Turn 1: no intent carried yet, so the rule matched only after classification and held the reply.
      expect(first.decision.action).toBe('draft');
      expect(first.decision.ruleTrace?.matches.some((m) => m.late === true && m.via === 'intent')).toBe(true);
      const second = await agent.processInboundMessage({
        id: 'msg_carry_2', chatId, sender: chatId, text: 'أكدت الطلب', timestamp: Date.now() + 1000, isFromMe: false, type: 'text'
      });
      // Turn 2: the carried intent fires the rule into the prompt, so the reply is written under it.
      expect(systems[1]).toContain('لا تطلب تحويلاً قبل تأكيد الطلب');
      const match = second.decision.ruleTrace?.matches.find((m) => m.via === 'intent');
      expect(match?.intentSource).toBe('previous_turn');
      expect(match?.late).toBeUndefined();
      expect(second.decision.reasoning).not.toContain('not in the prompt');
    } finally {
      memory.close();
    }
  });

  it('backs a claim the owner approved in a fired rule, and holds one they did not', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-rule-values') });
    try {
      const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-rule-values'), persistSqlite: false });
      dualMemory.addEnforcedRule('[when: سعر][values: 500 EGP, 10%] السعر المعتمد 500 جنيه وخصم 10% كحد أقصى');
      const mockGemini = makeGeminiStub(async () => ({
        text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'السعر 500 جنيه وبخصم 10% النهاردة', confidence: 0.95 })
      }));
      const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
      const chatId = 'rule_values@s.whatsapp.net';
      const approved = await agent.processInboundMessage({
        id: 'msg_values_1', chatId, sender: chatId, text: 'السعر كام؟', timestamp: Date.now(), isFromMe: false, type: 'text'
      });
      expect(approved.decision.action).toBe('reply');
      expect(approved.shouldSendImmediately).toBe(true);
      expect(approved.decision.claimGate?.unverified).toEqual([]);
      expect(approved.decision.claimGate?.evidence.some((label) => label.includes('500 EGP'))).toBe(true);

      const overGemini = makeGeminiStub(async () => ({
        text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'السعر 600 جنيه', confidence: 0.95 })
      }));
      const overAgent = new ModeratorAgent(overGemini, memory, { dualMemoryManager: dualMemory });
      const held = await overAgent.processInboundMessage({
        id: 'msg_values_2', chatId, sender: chatId, text: 'السعر كام؟', timestamp: Date.now() + 1000, isFromMe: false, type: 'text'
      });
      expect(held.decision.action).toBe('draft');
      expect(held.decision.claimGate?.unverified.length).toBeGreaterThan(0);

      // #320: both verdicts persist beside their turns, so the sent reply renders its gate
      // evidence next to the message and the held draft keeps its blocked verdict on record.
      const sentGate = memory.getClaimGateTraces(chatId).get('msg_values_1');
      expect(sentGate?.unverified).toEqual([]);
      expect(sentGate?.records?.some((record) => record.verdict === 'verified')).toBe(true);
      const heldGate = memory.getClaimGateTraces(chatId).get('msg_values_2');
      expect(heldGate?.unverified.length).toBeGreaterThan(0);
    } finally {
      memory.close();
    }
  });

  it('persists the trace beside the turn and on the draft it creates', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-trace-store') });
    try {
      const dualMemory = new DualMemoryManager({ storageDir: testDataDir('workbook-trace-store'), persistSqlite: false });
      dualMemory.addEnforcedRule('[when: استرجاع] الاسترجاع خلال 14 يوم من الاستلام');
      const mockGemini = makeGeminiStub(async () => ({
        text: JSON.stringify({ action: 'draft', intent: 'general_faq', replyText: 'الاسترجاع خلال 14 يوم', confidence: 0.9 })
      }));
      const agent = new ModeratorAgent(mockGemini, memory, { dualMemoryManager: dualMemory });
      const chatId = 'trace_store@s.whatsapp.net';
      const result = await agent.processInboundMessage({
        id: 'msg_trace_store', chatId, sender: chatId, text: 'عايز استرجاع', timestamp: Date.now(), isFromMe: false, type: 'text'
      });
      expect(result.draftCreated?.ruleTrace?.matches.some((m) => m.via === 'keyword' && m.detail === 'استرجاع')).toBe(true);
      const stored = memory.getRuleTraces(chatId).get('msg_trace_store');
      expect(stored?.rulesInjected.length).toBeGreaterThan(0);
      expect(stored?.matches.find((m) => m.detail === 'استرجاع')?.action).toContain('الاسترجاع خلال 14 يوم');
      const draft = memory.getPendingDrafts(chatId)[0];
      expect(draft?.ruleTrace?.matches.some((m) => m.via === 'keyword')).toBe(true);
    } finally {
      memory.close();
    }
  });
});
