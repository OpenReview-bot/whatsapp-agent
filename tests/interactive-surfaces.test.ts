import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { InteractivePayload } from '../src/domain/interactive-message';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const buttons: InteractivePayload = {
  kind: 'buttons', body: 'Confirm your order?',
  buttons: [{ id: 'confirm', title: 'Confirm' }, { id: 'cancel', title: 'Cancel' }]
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setupApi() {
  const memory = makeStore();
  const recipientBinding = {
    brandId: 'default',
    jid: chatId,
    aliasId: 'alias',
    contactId: 'contact',
    rawContactId: 'raw',
    identityVersion: 1,
  };
  const sent: InteractivePayload[] = [];
  const sendIntents = new SendIntentService({
    memoryStore: memory,
    brandId: 'default',
    recipientDirectory: {
      bindRecipient: () => recipientBinding,
      revalidateRecipient: () => chatId,
    },
    sendText: async () => ({ messageId: 'unused' }),
    interactiveTransport: {
      accountId: '100200300',
      send: async (_chatId, payload) => { sent.push(payload); return { messageId: 'wamid.API1' }; },
    },
  });
  const app = createApiServer({
    memoryStore: memory,
    dashboardToken: 'test-owner-token',
    transportMode: 'meta-cloud',
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
    sse: new SSEBroadcaster(),
    sendIntents
  });
  return { app, sent, memory };
}

async function connectMcp(server: ReturnType<typeof createWhatsAppMcpServer>): Promise<Client> {
  const client = new Client({ name: 'mcp-test-418', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callMcpTool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const item = response.content[0];
  if (item?.type !== 'text') throw new Error('Expected MCP text content');
  return item.text;
}

function setupMcp(readOnly = false) {
  const memory = makeStore();
  const texts: string[] = [];
  const mockClient = new WhatsAppSocketClient();
  mockClient.sendMessage = async (_chatId, text) => { texts.push(text); return { messageId: `baileys-${texts.length}` }; };
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    whatsappClient: mockClient,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
    readOnly
  });
  return { server, texts, memory };
}

describe('#418 dashboard API interactive route', () => {

  it('sends a validated prompt and reports the delivery mode', async () => {
    const { app, sent } = setupApi();
    const response = await app.request(`/api/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-418-1' },
      body: JSON.stringify({ payload: buttons })
    });
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ success: true, state: 'accepted' });
    if (!isRecord(body) || !isRecord(body.message)) throw new Error('Expected a message in the response');
    expect(body.message.text).toContain(buttons.body);
    expect(sent).toEqual([buttons]);
  });

  it('rejects an invalid payload with field errors and sends nothing', async () => {
    const { app, sent } = setupApi();
    const response = await app.request(`/api/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-418-2' },
      body: JSON.stringify({
        payload: { kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 't'.repeat(21) }] }
      })
    });
    expect(response.status).toBe(400);
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.fields)) throw new Error('Expected field errors in the response');
    expect(body.fields.map((f: { message?: string }) => f.message ?? '').join(' ')).toMatch(/20/);
    expect(sent).toHaveLength(0);
  });

  it('the same mutation id replays to one send', async () => {
    const { app, sent } = setupApi();
    const request = () => app.request(`/api/chats/${encodeURIComponent(chatId)}/interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token', 'Idempotency-Key': 'api-418-3' },
      body: JSON.stringify({ payload: buttons })
    });
    await request();
    await request();
    expect(sent).toHaveLength(1);
  });
});

describe('#418 MCP whatsapp_send_interactive', () => {
  it('is listed and sends numbered-text fallback through the ledger on Baileys', async () => {
    const { server, texts, memory } = setupMcp();
    const client = await connectMcp(server);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('whatsapp_send_interactive');
      const result: unknown = JSON.parse(await callMcpTool(client, 'whatsapp_send_interactive', {
        chatId, interactive: buttons, mutationId: 'mcp-418-1'
      }));
      expect(result).toMatchObject({ state: 'accepted', deliveryMode: 'text_fallback' });
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('1. Confirm');
      expect(memory.getSendLedger().recentNetworkStarts(chatId, 0).map((e) => e.intent))
        .toMatchObject([{ sourceKind: 'mcp', actionKind: 'text' }]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects an invalid payload with field errors', async () => {
    const { server, texts } = setupMcp();
    const client = await connectMcp(server);
    try {
      const failure: unknown = await client.callTool({
        name: 'whatsapp_send_interactive',
        arguments: { chatId, interactive: { kind: 'list', body: 'x', buttonLabel: 'Go', sections: [] } }
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({ message: expect.stringContaining('sections') });
      expect(texts).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('is unavailable in read-only MCP mode', async () => {
    const { server } = setupMcp(true);
    const client = await connectMcp(server);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).not.toContain('whatsapp_send_interactive');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
