import { afterEach, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createCapabilities } from '../src/agent/capabilities-api';
import { registerShareableSourceTools } from '../src/agent/harness-tools';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { shareSourceMetadata } from '../src/domain/shareable-sources';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #622: agent-facing share tools select by configured id only — raw
// coordinates or card fields in the input are rejected, never sent.
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const persona = {
  businessLocations: [{
    id: 'cairo-main', label: 'Cairo branch', enabled: true,
    location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
  }],
  shareableContactCards: [{
    id: 'support-card', label: 'Support', enabled: true,
    card: { displayName: 'Shop Support', phones: [{ phone: '+201001234567', waId: '201001234567' }] },
  }],
};

describe('#622 harness share tools', () => {
  it('lists metadata only and sends by id', async () => {
    const caps = createCapabilities(':memory:');
    const sent: Array<{ chatId: string; kind: string; sourceId: string }> = [];
    registerShareableSourceTools(caps.registry, 'default', {
      listSources: () => shareSourceMetadata(persona),
      sendShare: async (target, selection) => {
        sent.push({ chatId: target, kind: selection.kind, sourceId: selection.sourceId });
        return { ok: true };
      },
    });
    try {
      const listed = await caps.registry.run({
        brandId: 'default', toolName: 'shareable.list_sources',
        workflowId: 'wf-622', idempotencyKey: 'list-1', input: {},
      });
      expect(listed.status).toBe('confirmed');
      expect(JSON.stringify(listed)).not.toContain('30.0444');
      expect(JSON.stringify(listed)).not.toContain('201001234567');

      const sentLocation = await caps.registry.run({
        brandId: 'default', toolName: 'whatsapp.send_shareable_location',
        workflowId: 'wf-622', idempotencyKey: 'send-1', input: { chatId, sourceId: 'cairo-main' },
      });
      expect(sentLocation.status).toBe('confirmed');
      expect(sent).toEqual([{ chatId, kind: 'location', sourceId: 'cairo-main' }]);
    } finally {
      caps.close();
    }
  });

  it('rejects model-invented coordinates and card fields', async () => {
    const caps = createCapabilities(':memory:');
    let sendCalls = 0;
    registerShareableSourceTools(caps.registry, 'default', {
      listSources: () => shareSourceMetadata(persona),
      sendShare: async () => { sendCalls += 1; return { ok: true }; },
    });
    try {
      const smuggled: unknown = await caps.registry.run({
        brandId: 'default', toolName: 'whatsapp.send_shareable_location',
        workflowId: 'wf-622', idempotencyKey: 'send-2',
        input: { chatId, sourceId: 'cairo-main', latitude: 1, longitude: 2 },
      }).then(() => undefined, (error: unknown) => error);
      expect(smuggled).toBeInstanceOf(Error);
      const cardSmuggled: unknown = await caps.registry.run({
        brandId: 'default', toolName: 'whatsapp.send_shareable_contact',
        workflowId: 'wf-622', idempotencyKey: 'send-3',
        input: { chatId, sourceId: 'support-card', phones: [{ phone: '+201009998887' }] },
      }).then(() => undefined, (error: unknown) => error);
      expect(cardSmuggled).toBeInstanceOf(Error);
      expect(sendCalls).toBe(0);
    } finally {
      caps.close();
    }
  });
});

async function connectMcp(readOnly = false) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const mockClient = new WhatsAppSocketClient();
  mockClient.sendMessage = async () => ({ messageId: 'baileys-text' });
  mockClient.sendLocation = async () => ({ messageId: 'baileys-location' });
  mockClient.sendContact = async () => ({ messageId: 'baileys-contact' });
  const server = createWhatsAppMcpServer({
    memoryStore: memory,
    whatsappClient: mockClient,
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory, { persona }),
    readOnly,
  });
  const client = new Client({ name: 'mcp-test-622', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('#622 MCP share tools', () => {

  it('lists sources and sends a configured location by id', async () => {
    const client = await connectMcp();
    const listed = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_list_shareable_sources', arguments: {},
    }));
    const item = listed.content[0];
    expect(item?.type).toBe('text');
    if (item?.type === 'text') {
      expect(item.text).toContain('cairo-main');
      expect(item.text).not.toContain('30.0444');
    }
    const sent = CallToolResultSchema.parse(await client.callTool({
      name: 'whatsapp_send_shareable_location',
      arguments: { chatId, sourceId: 'cairo-main', mutationId: 'mcp-share-1' },
    }));
    const sentItem = sent.content[0];
    expect(sentItem?.type).toBe('text');
    if (sentItem?.type === 'text') expect(JSON.parse(sentItem.text).state).toBe('accepted');
  });

  it('refuses payload keys and unconfigured ids', async () => {
    const client = await connectMcp();
    const smuggled: unknown = await client.callTool({
      name: 'whatsapp_send_shareable_location',
      arguments: { chatId, sourceId: 'cairo-main', latitude: 1, longitude: 2 },
    }).then(() => undefined, (error: unknown) => error);
    expect(smuggled).toMatchObject({ message: expect.stringContaining('configured source id') });
    const unknown: unknown = await client.callTool({
      name: 'whatsapp_send_shareable_contact',
      arguments: { chatId, sourceId: 'invented-card' },
    }).then(() => undefined, (error: unknown) => error);
    expect(unknown).toMatchObject({ message: expect.stringContaining('not configured') });
  });

  it('keeps sends out of read-only mode but keeps the list', async () => {
    const client = await connectMcp(true);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('whatsapp_list_shareable_sources');
    expect(names).not.toContain('whatsapp_send_shareable_location');
    expect(names).not.toContain('whatsapp_send_shareable_contact');
  });
});
