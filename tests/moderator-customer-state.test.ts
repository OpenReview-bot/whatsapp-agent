import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #294: the turn's stated state reaches the decision, the next prompt, and the policy floor.

function stub(answer: Record<string, unknown>, captured: { prompt: string; system: string }) {
  const client = new GeminiClient({ apiKey: 'test-key' });
  client.generateContent = async (contents, opts) => {
    captured.system = opts?.systemInstruction ?? '';
    captured.prompt = JSON.stringify(contents);
    return { text: JSON.stringify(answer) };
  };
  return client;
}

const message = (id: string, text: string, chatId = 'state_contact@s.whatsapp.net'): ChatMessage => ({
  id, chatId, sender: chatId, senderName: 'سامي', text, timestamp: 1_700_000_000_000, isFromMe: false, type: 'text'
});

describe('customer state across turns (#294)', () => {
  it('records the stated state on the decision and floors a cooling price objection to a draft', async () => {
    const captured = { prompt: '', system: '' };
    const memory = new MemoryStore({ dataDir: testDataDir('memory-customer-state') });
    const gemini = stub({
      action: 'reply', intent: 'general_faq', replyText: 'تمام يا فندم، هبعتلك التفاصيل', confidence: 0.95,
      customerState: { pragmaticIntent: 'price_objection', affect: 'negative', intensity: 0, desire: 'خصم' }
    }, captured);
    const agent = new ModeratorAgent(gemini, memory, {});

    const first = await agent.processInboundMessage(message('m1', 'غالي اوي'));
    // One turn is not a direction yet: nothing is held.
    expect(first.decision.customerState?.pragmaticIntent).toBe('price_objection');
    expect(first.decision.action).toBe('reply');

    const second = await agent.processInboundMessage(message('m2', 'طيب هشوف'));
    expect(second.decision.action).toBe('draft');
    expect(second.decision.reasoning).toContain('cooling');
  });

  it('carries the state line into the next turn’s prompt', async () => {
    const captured = { prompt: '', system: '' };
    const memory = new MemoryStore({ dataDir: testDataDir('memory-customer-state-prompt') });
    const gemini = stub({
      action: 'reply', intent: 'general_faq', replyText: 'تمام', confidence: 0.95,
      customerState: { pragmaticIntent: 'complaint', affect: 'negative', intensity: 2, evidence: ['وحش'] }
    }, captured);
    const agent = new ModeratorAgent(gemini, memory, {});

    const before = captured.prompt;
    await agent.processInboundMessage(message('m1', 'الخدمة وحشة'));
    expect(before).not.toContain('حالة العميل');

    await agent.processInboundMessage(message('m2', 'لسه مستني'));
    expect(captured.prompt).toContain('حالة العميل');
    expect(captured.prompt).toContain('complaint');
  });
});

it('runs a simulation without changing the live conversation history', async () => {
  const captured = { prompt: '', system: '' };
  const memory = new MemoryStore({ dataDir: testDataDir('memory-customer-state-preview') });
  try {
    const gemini = stub({
      action: 'reply', intent: 'general_faq', replyText: 'تمام', confidence: 0.95,
      customerState: { pragmaticIntent: 'price_objection', affect: 'negative', intensity: 1 }
    }, captured);
    const agent = new ModeratorAgent(gemini, memory);
    await agent.processInboundMessage(message('preview', 'محتاج أعرف التفاصيل'), { dryRun: true });
    const live = await agent.processInboundMessage(message('live', 'ممكن توضح؟'));
    expect(live.decision.action).toBe('reply');
    expect(captured.prompt).not.toContain('[حالة العميل (Customer state');
  } finally {
    memory.close();
  }
});
