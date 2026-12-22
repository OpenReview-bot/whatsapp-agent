import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { WAMessage } from '@whiskeysockets/baileys';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import { SSEBroadcaster } from '../src/server/sse';
import { createApiServer } from '../src/server/api';
import { oggPageCrc } from '../src/media/ogg-opus';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const chatId = '201111111111@s.whatsapp.net';
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function oggPage(payload: Buffer, granule: bigint, sequence: number, headerType = 0): Buffer {
  const header = Buffer.alloc(28);
  header.write('OggS', 0, 'latin1');
  header[5] = headerType;
  header.writeBigInt64LE(granule, 6);
  header.writeUInt32LE(7, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = 1;
  header[27] = payload.length;
  const full = Buffer.concat([header, payload]);
  full.writeUInt32LE(oggPageCrc(full), 22);
  return full;
}

function oggFixture(seconds: number): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  head.writeUInt32LE(48000, 12);
  return Buffer.concat([oggPage(head, 0n, 0, 2), oggPage(Buffer.alloc(30, 1), BigInt(seconds * 48000 + 312), 1, 4)]);
}

function jsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-584-surfaces-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'media-outbox'), { recursive: true });
  return dir;
}

async function connectClient(server: ReturnType<typeof createWhatsAppMcpServer>): Promise<Client> {
  const client = new Client({ name: 'mcp-584-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const item = response.content[0];
  if (item?.type !== 'text') throw new Error('Expected MCP text content');
  const parsed: unknown = JSON.parse(item.text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Expected JSON object');
  return Object.fromEntries(Object.entries(parsed));
}

describe('MCP file/voice sends (#584)', () => {
  it('send_file and send_voice_note ride the ledger; traversal refuses typed', async () => {
    const dataDir = makeDataDir();
    writeFileSync(join(dataDir, 'media-outbox', 'prices.pdf'), Buffer.from('%PDF-1.7 prices'));
    writeFileSync(join(dataDir, 'media-outbox', 'note.ogg'), oggFixture(3));
    const memory = new MemoryStore({ dataDir: ':memory:' });
    cleanups.push(() => memory.close());
    const client = new WhatsAppSocketClient();
    const sentDocs: string[] = [];
    const sentVoices: Array<{ seconds?: number; waveform?: number }> = [];
    client.sendRichMedia = async (_chatId, media) => {
      sentDocs.push(media.kind);
      return { messageId: 'mcp-doc' };
    };
    client.sendVoiceNote = async (_chatId, _audio, options) => {
      sentVoices.push({ seconds: options?.seconds, waveform: options?.waveform?.length });
      return { messageId: 'mcp-voice' };
    };
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: ['test', 'key'].join('-') })), memory),
      whatsappClient: client,
      dataDir,
    });
    const mcp = await connectClient(server);
    try {
      const tools = await mcp.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toContain('whatsapp_send_file');
      expect(names).toContain('whatsapp_send_voice_note');

      const file = await callTool(mcp, 'whatsapp_send_file', {
        chatId, mediaRef: 'prices.pdf', caption: 'الأسعار', mutationId: 'mcp-file-1',
      });
      expect(file.state).toBe('accepted');
      expect(file.mediaKind).toBe('document');
      const replay = await callTool(mcp, 'whatsapp_send_file', {
        chatId, mediaRef: 'prices.pdf', caption: 'الأسعار', mutationId: 'mcp-file-1',
      });
      expect(replay.intentId).toBe(file.intentId);
      expect(sentDocs).toEqual(['document']);

      const voice = await callTool(mcp, 'whatsapp_send_voice_note', {
        chatId, mediaRef: 'note.ogg', mutationId: 'mcp-voice-1',
      });
      expect(voice.state).toBe('accepted');
      expect(voice.durationSeconds).toBeCloseTo(3, 5);
      expect(sentVoices[0]?.seconds).toBe(3);

      const traversal = await mcp.callTool({
        name: 'whatsapp_send_file', arguments: { chatId, mediaRef: '../prices.pdf' },
      }).then(() => undefined, (error: unknown) => error);
      expect(traversal).toMatchObject({ message: expect.stringContaining('invalid_ref') });

      const both = await mcp.callTool({
        name: 'whatsapp_send_voice_note', arguments: { chatId, mediaRef: 'note.ogg', text: 'hi' },
      }).then(() => undefined, (error: unknown) => error);
      expect(both).toMatchObject({ message: expect.stringContaining('exactly one') });
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it('read-only sessions never list the mutating media tools', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    cleanups.push(() => memory.close());
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: ['test', 'key'].join('-') })), memory),
      whatsappClient: new WhatsAppSocketClient(),
      readOnly: true,
    });
    const mcp = await connectClient(server);
    try {
      const names = (await mcp.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain('whatsapp_send_file');
      expect(names).not.toContain('whatsapp_send_voice_note');
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});

describe('REST media parity (#584)', () => {
  it('uploads to the outbox, sends the file, and sends a media voice note', async () => {
    const dataDir = makeDataDir();
    const memory = new MemoryStore({ dataDir });
    cleanups.push(() => memory.close());
    const client = new WhatsAppSocketClient();
    const sent: string[] = [];
    client.sendRichMedia = async (_chatId, media) => {
      sent.push(media.kind);
      return { messageId: `rest-${media.kind}` };
    };
    client.sendVoiceNote = async (_chatId, _audio, options) => {
      sent.push(`voice:${options?.seconds ?? 'none'}`);
      return { messageId: 'rest-voice' };
    };
    const app = createApiServer({
      memoryStore: memory, whatsappClient: client, sse: new SSEBroadcaster(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: ['test', 'key'].join('-') })), memory),
    });

    const upload = await app.request('/api/media/outbox?name=prices.pdf', {
      method: 'POST', body: Buffer.from('%PDF-1.7 prices'),
    });
    expect(upload.status).toBe(201);
    const uploaded = jsonRecord(await upload.json());
    expect(uploaded.mediaRef).toBe('prices.pdf');

    const badUpload = await app.request('/api/media/outbox?name=evil.exe', {
      method: 'POST', body: Buffer.from([0x4d, 0x5a, 0x90]),
    });
    expect(badUpload.status).toBe(400);

    const send = await app.request(`/api/chats/${encodeURIComponent(chatId)}/media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaRef: uploaded.mediaRef, caption: 'الأسعار', clientMutationId: 'rest-file-1' }),
    });
    expect(send.status).toBe(200);
    const sendBody = jsonRecord(await send.json());
    expect(sendBody.state).toBe('accepted');
    expect(jsonRecord(sendBody.media).mediaKind).toBe('document');

    writeFileSync(join(dataDir, 'media-outbox', 'note.ogg'), oggFixture(2));
    const voice = await app.request(`/api/chats/${encodeURIComponent(chatId)}/voice`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaRef: 'note.ogg', clientMutationId: 'rest-voice-1' }),
    });
    expect(voice.status).toBe(200);
    expect(sent).toContain('voice:2');

    const traversal = await app.request(`/api/chats/${encodeURIComponent(chatId)}/media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaRef: '../../etc/passwd' }),
    });
    expect(traversal.status).toBe(400);
    const traversalBody = jsonRecord(await traversal.json());
    expect(traversalBody.code).toBe('invalid_ref');
  });
});

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  sent: Array<{ jid: string; content: Record<string, unknown> }> = [];
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  ended = false;
  constructor() {
    this.authState = { creds: { registered: true } };
  }
  async sendMessage(jid: string, content: unknown): Promise<WAMessage> {
    const record = typeof content === 'object' && content !== null ? Object.fromEntries(Object.entries(content)) : {};
    this.sent.push({ jid, content: record });
    return { key: { id: `out-${this.sent.length}` }, message: record };
  }
  async requestPairingCode(): Promise<string> { throw new Error('Unexpected pairing request'); }
  async sendPresenceUpdate(): Promise<void> {}
  async end(): Promise<void> { this.ended = true; }
}

describe('Baileys voice-note wire shape (#584)', () => {
  it('carries seconds and a 64-byte waveform on the PTT content', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'wa-584-sock-'));
    cleanups.push(() => rmSync(sessionDir, { recursive: true, force: true }));
    const sockets: FakeSocket[] = [];
    const client = new WhatsAppSocketClient({
      sessionDir,
      socketFactory: () => {
        const sock = new FakeSocket();
        sockets.push(sock);
        return sock;
      },
      authStateFactory: async () => ({
        state: { creds: { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } }, keys: { get: async () => ({}) } },
        saveCreds: async () => {},
      }),
      versionProvider: async () => ({ version: [2, 3000, 0] }),
      reconnectDelays: { baseMs: 5, maxMs: 20 },
    });
    await client.start();
    const sock = sockets[0];
    if (!sock) throw new Error('Expected socket');
    await sock.ev.emit('connection.update', { connection: 'open' });
    const waveform = new Uint8Array(64).fill(50);
    await client.sendVoiceNote(chatId, oggFixture(8), { seconds: 8, waveform, simulatedRecordingDurationMs: 0 });
    const content = sock.sent[0]?.content;
    if (!content) throw new Error('expected a sent message');
    expect(content.ptt).toBe(true);
    expect(content.seconds).toBe(8);
    const sentWaveform = content.waveform;
    expect(Buffer.isBuffer(sentWaveform)).toBe(true);
    if (!Buffer.isBuffer(sentWaveform)) throw new Error('expected a waveform buffer');
    expect(sentWaveform.length).toBe(64);

    await client.sendRichMedia(chatId, { kind: 'audio', buffer: Buffer.from('mp3'), mimetype: 'audio/mpeg' });
    expect(sock.sent[1]?.content.ptt).toBe(false);
    await client.disconnect();
  });
});
