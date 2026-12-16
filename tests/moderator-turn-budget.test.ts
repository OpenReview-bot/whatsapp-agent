import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #334: the budget is given to the model as numbers and checked on the finished reply. A reply over
// budget gets one shortening retry; a reply still over is sent as written, with the overage recorded.

const LONG_REPLY = 'الباقة الشهرية فيها كل المميزات اللي محتاجها وكمان الضمان والتركيب والتوصيل مجاني لكل المحافظات والمدن في مصر';
const SHORT_REPLY = 'الباقة 5000 جنيه، تحب أبعتلك التفاصيل؟';

function makeAgent(replies: string[]) {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-budget') });
  const client = new GeminiClient({ apiKey: 'test-key' });
  const prompts: string[] = [];
  const systemInstructions: string[] = [];
  let call = 0;
  client.generateContent = async (contents: unknown, options?: { systemInstruction?: string }) => {
    prompts.push(JSON.stringify(contents));
    systemInstructions.push(options?.systemInstruction ?? '');
    const reply = replies[Math.min(call, replies.length - 1)] ?? replies[0] ?? '';
    call += 1;
    return {
      text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: reply, reasoning: 'answer', confidence: 0.95 })
    };
  };
  const agent = new ModeratorAgent(client, memory);
  memory.saveChat({ id: 'contact-budget@s.whatsapp.net', name: 'Customer', unreadCount: 0, lastTimestamp: Date.now(), isGroup: false, agentMode: 'autopilot' });
  // A customer who writes three words: the budget for this chat is one bubble and twelve words.
  const history: ChatMessage[] = ['بكام', 'الباقة كام', 'السعر'].map((text, index) => ({
    id: `h-${index}`,
    chatId: 'contact-budget@s.whatsapp.net',
    sender: 'contact-budget@s.whatsapp.net',
    text,
    timestamp: Date.now() - 60_000 + index,
    isFromMe: false,
    type: 'text'
  }));
  const incoming: ChatMessage = {
    id: 'msg-budget',
    chatId: 'contact-budget@s.whatsapp.net',
    sender: 'contact-budget@s.whatsapp.net',
    text: 'السعر كام',
    timestamp: Date.now(),
    isFromMe: false,
    type: 'text'
  };
  for (const entry of history) memory.addMessage(entry);
  return { agent, incoming, prompts, systemInstructions, calls: () => call };
}

describe('turn budget in the moderator (#334)', () => {
  it('gives the model the budget as numbers', async () => {
    const { agent, incoming, systemInstructions } = makeAgent([SHORT_REPLY]);
    await agent.processInboundMessage(incoming);
    const instruction = systemInstructions[0] ?? '';
    expect(instruction).toContain('12 كلمة بالكتير');
    expect(instruction).toContain('1 فقاعة');
    expect(instruction).toContain('من غير');
  });

  it('retries once when the reply is over budget, and sends the shorter answer', async () => {
    const { agent, incoming, calls } = makeAgent([LONG_REPLY, SHORT_REPLY]);
    const result = await agent.processInboundMessage(incoming);
    expect(calls()).toBe(2);
    expect(result.decision.replyText).toBe(SHORT_REPLY);
  });

  it('keeps the first answer when the retry is still over budget, and records the overage', async () => {
    const { agent, incoming, calls } = makeAgent([LONG_REPLY, LONG_REPLY]);
    const result = await agent.processInboundMessage(incoming);
    expect(calls()).toBe(2);
    expect(result.decision.replyText).toBe(LONG_REPLY);
    expect(result.decision.reasoning).toContain('[Turn budget:');
  });

  it('opens a second bubble when the transport fused a burst of messages', async () => {
    const single = makeAgent([SHORT_REPLY]);
    await single.agent.processInboundMessage(single.incoming);
    expect(single.systemInstructions[0]).toContain('1 فقاعة');

    const burst = makeAgent([SHORT_REPLY]);
    await burst.agent.processInboundMessage(burst.incoming, { burstSize: 3 });
    expect(burst.systemInstructions[0]).toContain('2 فقاعة');
  });

  it('does not ask the playful style for emoji, which the budget owns', async () => {
    const { agent, incoming, systemInstructions } = makeAgent([SHORT_REPLY]);
    await agent.processInboundMessage(incoming);
    expect(systemInstructions[0] ?? '').not.toContain('Include playful emojis');
  });

  it('records the overage on an answer that came back through the tool loop, without a second loop', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('memory-budget-tools') });
    const chatId = 'contact-tools@s.whatsapp.net';
    memory.saveChat({ id: chatId, name: 'Customer', unreadCount: 0, lastTimestamp: Date.now(), isGroup: false, agentMode: 'autopilot' });
    for (const [index, text] of ['بكام', 'الباقة كام', 'السعر'].entries()) {
      memory.addMessage({ id: `h-${index}`, chatId, sender: chatId, text, timestamp: Date.now() - 60_000 + index, isFromMe: false, type: 'text' });
    }
    const client = new GeminiClient({ apiKey: 'test-key' });
    let call = 0;
    client.generateContent = async () => {
      call += 1;
      if (call === 1) {
        return { text: '', functionCalls: [{ name: 'catalog_lookup', args: { sku: 'gold' } }] };
      }
      return {
        text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: LONG_REPLY, reasoning: 'answer', confidence: 0.95 })
      };
    };
    const journal = new ActionJournal({ dbPath: ':memory:' });
    const registry = new ToolRegistry(journal);
    registry.register('default', {
      name: 'catalog_lookup',
      kind: 'read',
      customerLane: 'public_catalog',
      scope: 'catalog',
      description: 'Look up a catalog item',
      trust: 'official',
      validate: (value): value is { sku: string } => typeof value === 'object' && value !== null,
      execute: async () => ({ sku: 'gold', price_cents: 500_000, currency: 'EGP' })
    });
    const agent = new ModeratorAgent(client, memory, { toolRegistry: registry });
    const result = await agent.processInboundMessage({
      id: 'msg-tools', chatId, sender: chatId, text: 'السعر كام', timestamp: Date.now(), isFromMe: false, type: 'text'
    });

    expect(result.decision.replyText).toBe(LONG_REPLY);
    expect(result.decision.reasoning).toContain('[Turn budget:');
  });

  it('does not retry a reply that already fits', async () => {
    const { agent, incoming, calls } = makeAgent([SHORT_REPLY]);
    await agent.processInboundMessage(incoming);
    expect(calls()).toBe(1);
  });
});
