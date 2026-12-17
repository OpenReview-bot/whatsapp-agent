import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

const message = (id: string, text: string): ChatMessage => ({ id, chatId: 'soft@s.whatsapp.net', sender: 'soft@s.whatsapp.net', text, timestamp: 1_700_000_000_000, isFromMe: false, type: 'text' });

// #294: a cheerful reading of a soft exit is corrected before it can floor anything.
describe('a soft exit the model called positive (#294)', () => {
  it('is recorded as negative and held', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-cs-reconcile') });
    const client = new GeminiClient({ apiKey: 'k' });
    client.generateContent = async () => ({ text: JSON.stringify({
      action: 'reply', intent: 'general_faq', replyText: 'تمام يا فندم', confidence: 0.95,
      customerState: { pragmaticIntent: 'price_objection', affect: 'positive', intensity: 0 }
    }) });
    const agent = new ModeratorAgent(client, memory, {});
    const first = await agent.processInboundMessage(message('m1', 'طيب هشوف وأرد عليك بعدين'));
    expect(first.decision.customerState?.affect).toBe('negative');
    const second = await agent.processInboundMessage(message('m2', 'هشوف وأكلمك بعدين'));
    expect(second.decision.action).toBe('draft');
  });
});
