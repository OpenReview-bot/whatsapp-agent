import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConversationInitiator } from '../src/agent/conversation-initiator';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// WA-AUDIT-07 (#246): proactive outreach from MCP goes through the send ledger like every other
// send: a recorded intent, the per-chat cap, idempotent retries and receipt reconciliation.
const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(options: { offline?: boolean; ambiguous?: boolean } = {}) {
  const dir = testDataDir('mcp-initiate');
  dirs.push(dir);
  const memory = new MemoryStore({ dataDir: dir });
  const sent: Array<{ chatId: string; text: string }> = [];
  const socket = new WhatsAppSocketClient();
  socket.sendMessage = async (chatId, text) => {
    if (options.offline) throw Object.assign(new Error('offline'), { code: 'WHATSAPP_NOT_CONNECTED' });
    if (options.ambiguous) throw new Error('connection dropped after the send started');
    sent.push({ chatId, text });
    return { messageId: `native-${sent.length}` };
  };
  const agent = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory);
  const server = createWhatsAppMcpServer({ memoryStore: memory, whatsappClient: socket, moderatorAgent: agent, dataDir: dir });
  const client = new Client({ name: 'initiate-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => { await client.close(); memory.close(); });
  const initiations = new ConversationInitiator({ dbPath: join(dir, 'initiated-conversations.sqlite'), sendDirectMessage: async () => 'sent' });
  cleanups.push(() => initiations.close());
  const initiate = async (args: Record<string, unknown>) => {
    let raw: unknown;
    try {
      raw = await client.callTool({ name: 'whatsapp_chat_initiate', arguments: args });
    } catch (error) {
      return { isError: true, body: error instanceof Error ? error.message : String(error) };
    }
    const response = CallToolResultSchema.parse(raw);
    const item = response.content[0];
    if (item?.type !== 'text') throw new Error('Expected text content');
    return { isError: response.isError === true, body: item.text };
  };
  return { memory, sent, initiate, initiations };
}

const args = {
  chatId: '201000000246@s.whatsapp.net', purpose: 'follow_up', goal: 'Confirm the delivery slot', initialMessage: 'أهلاً، حابب أأكد معاك ميعاد التوصيل',
};

describe('whatsapp_chat_initiate sends through the ledger (#246)', () => {
  it('records an MCP intent keyed by the initiation and sends once', async () => {
    const { memory, sent, initiate } = await setup();

    const first = await initiate(args);
    const record: unknown = JSON.parse(first.body);
    const second: unknown = JSON.parse((await initiate(args)).body);

    expect(record).toMatchObject({ status: 'sent' });
    expect(second).toMatchObject({ status: 'skipped_cooldown' });
    expect(sent).toEqual([{ chatId: args.chatId, text: args.initialMessage }]);
    const intents = memory.getSendLedger().recentNetworkStarts(args.chatId, 0).map((entry) => entry.intent);
    expect(intents).toHaveLength(1);
    const id = typeof record === 'object' && record !== null && 'id' in record ? record.id : undefined;
    expect(intents[0]).toMatchObject({ sourceKind: 'mcp', sourceId: `initiate:${String(id)}`, state: 'accepted' });
  });

  it('accepts a phone number and sends to its WhatsApp chat', async () => {
    const { sent, initiate } = await setup();
    await initiate({ ...args, chatId: '+20 100 000 0246' });
    expect(sent.map((s) => s.chatId)).toEqual(['201000000246@s.whatsapp.net']);
  });

  it('refuses a local number with no country code', async () => {
    const { sent, initiate } = await setup();
    const result = await initiate({ ...args, chatId: '01001234567' });
    expect(result.isError).toBe(true);
    expect(result.body).toContain('country code');
    expect(sent).toHaveLength(0);
  });

  it('fails an initiation the transport could not start, and leaves nothing queued to send later', async () => {
    const { memory, sent, initiate } = await setup({ offline: true });
    const result = await initiate(args);
    expect(result.isError).toBe(true);
    expect(memory.getSendLedger().due(Date.now() + 3_600_000)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('keeps an initiation whose send may have gone out, and links the reply to it', async () => {
    const { initiate, initiations } = await setup({ ambiguous: true });
    const record: unknown = JSON.parse((await initiate(args)).body);
    const again: unknown = JSON.parse((await initiate(args)).body);
    expect(record).toMatchObject({ status: 'queued' });
    expect(again).toMatchObject({ status: 'skipped_cooldown' });
    expect(initiations.correlateInboundReply(args.chatId, 'تمام الساعة 5')).toMatchObject({ status: 'replied' });
  });
});

describe('MCP tools cannot reach the raw send API (#246)', () => {
  it('no file under src/mcp/tools calls a transport send method', () => {
    const dir = join(import.meta.dir, '..', 'src', 'mcp', 'tools');
    const offenders = readdirSync(dir)
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /whatsappClient\??\.(sendMessage|sendReaction|sendSticker|sendVoiceNote)\b/.test(readFileSync(join(dir, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
