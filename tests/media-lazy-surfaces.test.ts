import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MediaRetrievalService } from '../src/agent/media-retrieval';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/domain/sqlite-values';
import type { ChatMessage } from '../src/domain/types';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { CONTACT_DATA_INVENTORY } from '../src/persistence/data-subject/inventory';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '15551234567@s.whatsapp.net';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function seed(name: string, bytes: Buffer) {
  const dir = testDataDir(name);
  const memory = new MemoryStore({ dataDir: dir });
  const message: ChatMessage = {
    id: 'img-1', chatId: CHAT, sender: CHAT, text: '📷 damaged item photo', timestamp: 1_700_000_000_000,
    isFromMe: false, type: 'image',
    media: {
      kind: 'image', transport: 'baileys', mimetype: 'image/jpeg', sizeBytes: bytes.length,
      sha256: sha256(bytes), fileName: 'damaged.jpg',
      retrieval: { transport: 'baileys', directPath: '/v/test', mediaKey: Buffer.from('k'.repeat(32)).toString('base64') },
    },
  };
  memory.addMessage(message);
  const service = new MediaRetrievalService({
    store: memory.getMediaDescriptorStore(), cacheDir: `${dir}/media-cache`,
    fetchers: { baileys: async () => Readable.from([bytes]) },
    referenceSecret: 'surface-test-secret',
  });
  return { dir, memory, service };
}

async function connectClient(server: ReturnType<typeof createWhatsAppMcpServer>): Promise<Client> {
  const client = new Client({ name: 'media-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const item = res.content[0];
  if (item?.type !== 'text') throw new Error(`Expected text response from ${name}`);
  const parsed: unknown = JSON.parse(item.text);
  if (!isRecord(parsed)) throw new Error(`Expected JSON object response from ${name}`);
  return parsed;
}

describe('#579 MCP whatsapp_download_media', () => {
  it('advertises the tool and returns a scoped expiring reference plus metadata', async () => {
    const bytes = Buffer.from('mcp-photo-bytes');
    const { memory, service } = seed('media-mcp-tool', bytes);
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      whatsappClient: new WhatsAppSocketClient(),
      mediaRetrieval: service,
    });
    const client = await connectClient(server);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === 'whatsapp_download_media');
      expect(tool).toBeDefined();
      expect(tool?.inputSchema).toMatchObject({ required: ['chatId', 'messageId'] });

      const result = await callJson(client, 'whatsapp_download_media', { chatId: CHAT, messageId: 'img-1' });
      expect(result.status).toBe('ready');
      expect(result).toMatchObject({ kind: 'image', mimetype: 'image/jpeg', sizeBytes: bytes.length, sha256: sha256(bytes) });
      const download = result.download;
      expect(isRecord(download)).toBe(true);
      if (isRecord(download)) {
        expect(typeof download.path).toBe('string');
        expect(String(download.path)).toContain('/api/media/download?ref=');
        expect(String(download.path)).not.toContain('media-cache');
        expect(Number(download.expiresAt)).toBeGreaterThan(Date.now());
      }
      // The decryption key and CDN location never reach the MCP surface.
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('mediaKey');
      expect(serialized).not.toContain('/v/test');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('permits download on the read-only channel and reports typed failures', async () => {
    const bytes = Buffer.from('readonly-photo');
    const { memory, service } = seed('media-mcp-readonly', bytes);
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      whatsappClient: new WhatsAppSocketClient(),
      mediaRetrieval: service,
      readOnly: true,
    });
    const client = await connectClient(server);
    try {
      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name === 'whatsapp_download_media')).toBe(true);
      const ready = await callJson(client, 'whatsapp_download_media', { chatId: CHAT, messageId: 'img-1' });
      expect(ready.status).toBe('ready');
      const missing = await callJson(client, 'whatsapp_download_media', { chatId: CHAT, messageId: 'nope' });
      expect(missing.status).toBe('not_media');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('carries the media affordance in whatsapp_get_messages output', async () => {
    const bytes = Buffer.from('affordance-photo');
    const { memory, service } = seed('media-mcp-affordance', bytes);
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
      whatsappClient: new WhatsAppSocketClient(),
      mediaRetrieval: service,
    });
    const client = await connectClient(server);
    try {
      const res = CallToolResultSchema.parse(await client.callTool({ name: 'whatsapp_get_messages', arguments: { chatId: CHAT, limit: 5 } }));
      const item = res.content[0];
      if (item?.type !== 'text') throw new Error('Expected text');
      const messages: unknown = JSON.parse(item.text);
      expect(Array.isArray(messages)).toBe(true);
      const first = Array.isArray(messages) ? messages[0] : undefined;
      expect(first).toMatchObject({
        id: 'img-1',
        media: { available: true, kind: 'image', mimetype: 'image/jpeg', sizeBytes: bytes.length, messageId: 'img-1', chatId: CHAT },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

function api(name: string, bytes: Buffer) {
  const { memory, service } = seed(name, bytes);
  const app = createApiServer({
    memoryStore: memory,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory),
    sse: new SSEBroadcaster(),
    mediaRetrieval: service,
  });
  return { app, memory, service };
}

describe('#579 REST media endpoints', () => {
  it('owner POST fetches lazily and the scoped reference streams the bytes', async () => {
    const bytes = Buffer.from('rest-photo-bytes');
    const { app } = api('media-rest-flow', bytes);
    const post = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages/img-1/media`, { method: 'POST' });
    expect(post.status).toBe(200);
    const body: unknown = await post.json();
    expect(body).toMatchObject({ status: 'ready', kind: 'image', sha256: sha256(bytes) });
    const path = isRecord(body) && isRecord(body.download) ? String(body.download.path) : '';
    expect(path).toContain('/api/media/download?ref=');
    const download = await app.request(path);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toContain('image/jpeg');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
  });

  it('rejects forged references and answers expired media with 410', async () => {
    const bytes = Buffer.from('rest-photo-2');
    const { app, memory } = api('media-rest-errors', bytes);
    const forged = await app.request('/api/media/download?ref=m1.forged.sig');
    expect([400, 403]).toContain(forged.status);
    const traversal = await app.request('/api/media/download?ref=..%2F..%2Fetc%2Fpasswd');
    expect([400, 403]).toContain(traversal.status);
    memory.getMediaDescriptorStore().setState(CHAT, 'img-1', 'expired', Date.now());
    const expired = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages/img-1/media`, { method: 'POST' });
    expect(expired.status).toBe(410);
    const missing = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages/nope/media`, { method: 'POST' });
    expect(missing.status).toBe(404);
  });

  it('exposes descriptor metadata on the owner media route without secrets', async () => {
    const bytes = Buffer.from('rest-photo-3');
    const { app } = api('media-rest-meta', bytes);
    const res = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/messages/img-1/media`);
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ kind: 'image', state: 'available', mimetype: 'image/jpeg', sizeBytes: bytes.length });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('mediaKey');
    expect(serialized).not.toContain('/v/test');
  });
});

describe('#579 erasure inventory classification', () => {
  it('classifies media descriptors as contact data with secret columns redacted from export', () => {
    const entry = CONTACT_DATA_INVENTORY.media_descriptors;
    expect(entry?.kind).toBe('contact');
    if (entry?.kind === 'contact') {
      expect(entry.columns?.map((c) => c.name)).toContain('chat_id');
      expect(entry.redactColumns).toContain('retrieval_json');
    }
  });
});
