import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { ReplyTargetNotFoundError } from '../src/domain/send-target';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201111111111@s.whatsapp.net';
const OTHER = '201222222222@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup() {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  memory.addMessage({ id: 'in-1', chatId: CHAT, sender: CHAT, text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
  memory.addMessage({ id: 'other-1', chatId: OTHER, sender: OTHER, text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
  const sent: Array<{ chatId: string; replyTo?: string }> = [];
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, _text, options) => { sent.push({ chatId, replyTo: options?.replyToMessageId }); return { messageId: `native-${sent.length}` }; },
  });
  return { memory, service, sent };
}

const text = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui', sourceId: 'm-1', sourceRevision: 1, actionKind: 'text', chatId: CHAT, text: 'Hello', policyRevision: 1, ...overrides,
});

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

describe('fail-closed reply targeting (#962)', () => {
  it('refuses an owner send that quotes a message this chat does not hold, and records nothing', async () => {
    const { memory, service, sent } = setup();
    const error = await refusal(service.sendText(text({ replyToMessageId: 'missing-1' })));
    expect(error).toBeInstanceOf(ReplyTargetNotFoundError);
    expect(sent).toEqual([]);
    expect(memory.getSendLedger().getBySource({ sourceKind: 'ui', sourceId: 'm-1', sourceRevision: 1, actionKind: 'text' })).toBeUndefined();
  });

  it('refuses a tool send that quotes a message from another chat', async () => {
    const { service, sent } = setup();
    const error = await refusal(service.sendText(text({ sourceKind: 'mcp', replyToMessageId: 'other-1' })));
    expect(error).toBeInstanceOf(ReplyTargetNotFoundError);
    expect(sent).toEqual([]);
  });

  it('sends a reply that quotes a message the chat holds, quoted', async () => {
    const { service, sent } = setup();
    const result = await service.sendText(text({ replyToMessageId: 'in-1' }));
    expect(result.intent.state).toBe('accepted');
    expect(sent).toEqual([{ chatId: CHAT, replyTo: 'in-1' }]);
  });

  it('leaves replies the runtime builds itself unchecked', async () => {
    const { memory, service, sent } = setup();
    memory.setChatMode(CHAT, 'autopilot');
    const result = await service.sendText(text({ sourceKind: 'autopilot', sourceId: 'turn-1', replyToMessageId: 'not-stored-yet' }));
    expect(result.intent.state).toBe('accepted');
    expect(sent).toHaveLength(1);
  });

  it('answers the dashboard send route with 422 and a typed code', async () => {
    const { memory } = setup();
    const sent: string[] = [];
    const whatsappClient = new WhatsAppSocketClient();
    whatsappClient.sendMessage = async (chatId) => { sent.push(chatId); return { messageId: 'native-x' }; };
    whatsappClient.canonicalizeJid = async (chatId) => chatId;
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub({
      generateContent: async () => { throw new Error('the model must not run during a send'); },
    }), memory);
    const app = createApiServer({ memoryStore: memory, whatsappClient, moderatorAgent, sse: new SSEBroadcaster() });
    const response = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', replyToMessageId: 'missing-1' }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'reply_target_not_found' });
    expect(sent).toEqual([]);
  });

  it('answers the dashboard reaction route with 422 for a message the chat does not hold', async () => {
    const { memory } = setup();
    const whatsappClient = new WhatsAppSocketClient();
    whatsappClient.canonicalizeJid = async (chatId) => chatId;
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub({
      generateContent: async () => { throw new Error('the model must not run during a send'); },
    }), memory);
    const app = createApiServer({ memoryStore: memory, whatsappClient, moderatorAgent, sse: new SSEBroadcaster() });
    const response = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/reaction`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: 'missing-1', emoji: '👍' }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'reply_target_not_found' });
  });
});
