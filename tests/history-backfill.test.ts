import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { WAMessage } from '@whiskeysockets/baileys';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { runDoctor, type DoctorProbes } from '../src/doctor';
import { EVENT_CATALOG, mapHistoryCoverageUpdated, validateCatalogData } from '../src/domain/event-catalog';
import { HistoryBackfillService } from '../src/domain/history-backfill';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { extendedMcpToolMap } from '../src/mcp/tools/index';
import { createApiServer } from '../src/server/api';
import { runtimeAttachAllowedTools } from '../src/server/runtime-attach';
import { SSEBroadcaster } from '../src/server/sse';
import { supportsFeature, transportCapabilities } from '../src/transport/capabilities';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #580: history backfill must be side-effect-free, watermarked, resumable,
// and honest about what each transport can actually fetch.

const CHAT = '201000000001@s.whatsapp.net';
const GROUP = '120207000000000001@g.us';
const stores: MemoryStore[] = [];

function makeStore(): MemoryStore {
  const store = new MemoryStore({ dataDir: ':memory:' });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function msg(id: string, timestamp: number, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, chatId: CHAT, sender: CHAT, senderName: 'Customer', text: `text ${id}`,
    timestamp, isFromMe: false, type: 'text', ...over,
  };
}

function seededStore(): MemoryStore {
  const store = makeStore();
  store.ingestHistoricalMessage(msg('seed-2', 2000), 'history');
  store.ingestHistoricalMessage(msg('seed-3', 3000), 'history');
  return store;
}

function historyMessage(id: string, timestampSec: number) {
  return {
    key: { id, remoteJid: CHAT, fromMe: false },
    message: { conversation: `history ${id}` },
    messageTimestamp: timestampSec,
    pushName: 'Customer',
  };
}

function createApp(withService: boolean) {
  const memoryStore = makeStore();
  const whatsappClient = new WhatsAppSocketClient();
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const historyBackfill = withService ? new HistoryBackfillService({
    store: memoryStore, transportMode: 'meta-cloud', paceMs: 0,
  }) : undefined;
  const app = createApiServer({
    memoryStore, whatsappClient, moderatorAgent, sse: new SSEBroadcaster(), historyBackfill,
  });
  return { app, memoryStore };
}

function doctorBase(over: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    bunVersion: '1.4.5', env: { GEMINI_API_KEY: 'k' }, openStorage: () => 1,
    uiBuilt: () => true, gcloudAuthenticated: async () => false, sessionPaired: () => true, ...over,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('Expected a JSON object');
  return parsed;
}

function recordField(value: Record<string, unknown>, field: string): Record<string, unknown> {
  const fieldValue = value[field];
  if (!isRecord(fieldValue)) throw new Error(`Expected ${field} to be an object`);
  return fieldValue;
}

async function jsonRecord(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('Expected a JSON object response');
  return body;
}

describe('#580 historical ingest is side-effect-free', () => {
  it('backfilled messages never bump unread, move last-message backwards, create jobs, or touch lifecycle', () => {
    const store = makeStore();
    store.saveInboundMessageWithJob(msg('live-2', 2000), { createJob: true, trackLifecycle: true });
    const before = store.getChat(CHAT);
    expect(before?.unreadCount).toBe(1);
    expect(before?.lastTimestamp).toBe(2000);
    store.setConversationStatus(CHAT, 'resolved');

    const older = store.ingestHistoricalMessage(msg('old-1', 1000), 'history');
    expect(older.isNew).toBe(true);
    const after = store.getChat(CHAT);
    expect(after?.unreadCount).toBe(1);
    expect(after?.lastTimestamp).toBe(2000);
    expect(after?.lastMessage).toContain('live-2');
    expect(after?.conversationStatus).toBe('resolved');
    expect(after?.reopenCount ?? 0).toBe(0);
    expect(store.getInboundJobLedger().listByState('pending', 10)).toHaveLength(1);
    expect(store.getMessages(CHAT, 10).map((m) => m.id)).toEqual(['old-1', 'live-2']);
  });

  it('a newer historical message advances the last-message preview without an unread bump', () => {
    const store = makeStore();
    store.ingestHistoricalMessage(msg('h-1', 1000), 'history');
    store.ingestHistoricalMessage(msg('h-2', 3000), 'history');
    const chat = store.getChat(CHAT);
    expect(chat?.lastTimestamp).toBe(3000);
    expect(chat?.unreadCount).toBe(0);
  });

  it('the same message via live and history paths stays one row with merged provenance', () => {
    const store = makeStore();
    store.ingestHistoricalMessage(msg('dup-1', 1000), 'history');
    const live = store.saveInboundMessageWithJob(msg('dup-1', 1000), { createJob: true, trackLifecycle: true });
    expect(live.isNew).toBe(false);
    expect(store.getMessages(CHAT, 10)).toHaveLength(1);
    expect(store.getMessage(CHAT, 'dup-1')?.ingestProvenance).toBe('live');
    // A live-first row re-seen in history keeps its live provenance and unread.
    store.saveInboundMessageWithJob(msg('dup-2', 2000), { createJob: true });
    const unreadBefore = store.getChat(CHAT)?.unreadCount ?? -1;
    const again = store.ingestHistoricalMessage(msg('dup-2', 2000), 'fetch');
    expect(again.isNew).toBe(false);
    expect(store.getMessage(CHAT, 'dup-2')?.ingestProvenance).toBe('live');
    expect(store.getChat(CHAT)?.unreadCount).toBe(unreadBefore);
    expect(store.getHistoryCoverage(CHAT)?.messageCount).toBe(2);
  });

  it('saveInboundMessageWithJob routes historical deliveries to the side-effect-free ingest', () => {
    const store = makeStore();
    const persisted = store.saveInboundMessageWithJob(msg('hist-1', 1000), {
      createJob: true, trackLifecycle: true, historical: 'history',
    });
    expect(persisted.isNew).toBe(true);
    expect(persisted.created).toBe(false);
    expect(persisted.job).toBeUndefined();
    expect(store.getChat(CHAT)?.unreadCount).toBe(0);
    expect(persisted.coverage?.messageCount).toBe(1);
    expect(persisted.coverage?.lastSource).toBe('history');
  });

  it('names history-only chats without overwriting owner-set names', () => {
    const store = makeStore();
    store.ingestHistoricalMessage(msg('n-1', 1000, { senderName: 'Push Name' }), 'history');
    expect(store.getChat(CHAT)?.name).toBe('Push Name');
    store.saveChat({ id: CHAT, name: 'Owner Name', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    store.ingestHistoricalMessage(msg('n-2', 900, { senderName: 'Other Push' }), 'history');
    expect(store.getChat(CHAT)?.name).toBe('Owner Name');

    const groupMsg = msg('g-1', 1000, {
      chatId: GROUP, sender: CHAT, senderName: 'Participant Push',
    });
    store.ingestHistoricalMessage(groupMsg, 'history', { nameHint: 'Family Group' });
    expect(store.getChat(GROUP)?.name).toBe('Family Group');
  });
});

describe('#580 coverage watermark', () => {
  it('advances on out-of-order batches and never regresses', () => {
    const store = makeStore();
    store.ingestHistoricalMessage(msg('b-3', 3000), 'history');
    store.ingestHistoricalMessage(msg('b-1', 1000), 'fetch');
    let coverage = store.getHistoryCoverage(CHAT);
    expect(coverage?.oldestMessageAt).toBe(1000);
    expect(coverage?.oldestMessageId).toBe('b-1');
    expect(coverage?.newestMessageAt).toBe(3000);
    expect(coverage?.messageCount).toBe(2);
    expect(coverage?.state).toBe('partial');
    expect(coverage?.lastSource).toBe('fetch');
    store.ingestHistoricalMessage(msg('b-2', 2000), 'history');
    coverage = store.getHistoryCoverage(CHAT);
    expect(coverage?.oldestMessageAt).toBe(1000);
    expect(coverage?.messageCount).toBe(3);
  });

  it('live ingest updates the watermark without claiming completeness', () => {
    const store = makeStore();
    store.saveInboundMessageWithJob(msg('live-1', 5000), { createJob: true });
    const coverage = store.getHistoryCoverage(CHAT);
    expect(coverage?.messageCount).toBe(1);
    expect(coverage?.oldestMessageAt).toBe(5000);
    expect(coverage?.state).toBe('unknown');
    expect(coverage?.lastSource).toBe('live');
  });

  it('rollup counts gaps honestly', () => {
    const store = makeStore();
    store.ingestHistoricalMessage(msg('r-1', 1000), 'history');
    store.saveChat({ id: '201000000009@s.whatsapp.net', name: 'Empty', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const rollup = store.getHistoryCoverageRollup();
    expect(rollup.totalChats).toBe(2);
    expect(rollup.partial).toBe(1);
    expect(rollup.unknown).toBe(1);
    expect(rollup.gapCount).toBe(2);
    expect(rollup.oldestCoverageAt).toBe(1000);
    expect(rollup.totalMessages).toBe(1);
  });

  it('unknown chats have no coverage; known empty chats report unknown', () => {
    const store = makeStore();
    expect(store.getHistoryCoverage('201999999999@s.whatsapp.net')).toBeUndefined();
    store.saveChat({ id: CHAT, name: 'Known', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    expect(store.getHistoryCoverage(CHAT)?.state).toBe('unknown');
    expect(store.getHistoryCoverage(CHAT)?.messageCount).toBe(0);
  });
});

describe('#580 backfill service', () => {
  it('anchors at the oldest stored message and completes when the batch is exhausted', async () => {
    const store = seededStore();
    const anchors: Array<{ id: string; timestamp: number }> = [];
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (chatId, count, anchor) => {
        anchors.push({ id: anchor.id, timestamp: anchor.timestamp });
        store.ingestHistoricalMessage(msg('seed-1', 1000, { chatId }), 'fetch');
        return { requested: count, received: 1, outcome: 'settled' as const };
      },
    });
    const result = await service.fetchOlderHistory(CHAT, 100);
    expect(anchors).toEqual([{ id: 'seed-2', timestamp: 2000 }]);
    expect(result.status).toBe('complete');
    expect(result.stored).toBe(1);
    expect(result.coverage?.state).toBe('complete');
    expect(result.coverage?.oldestMessageId).toBe('seed-1');
    expect(result.coverage?.backfill.status).toBe('complete');
  });

  it('a full batch leaves the chat partial and resumable from the new anchor', async () => {
    const store = seededStore();
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (chatId, count) => {
        store.ingestHistoricalMessage(msg('older-1', 1000, { chatId }), 'fetch');
        return { requested: count, received: count, outcome: 'settled' as const };
      },
    });
    const result = await service.fetchOlderHistory(CHAT, 1);
    expect(result.status).toBe('fetched');
    expect(result.coverage?.state).toBe('partial');
    expect(result.coverage?.backfill.anchorMessageId).toBe('older-1');
    expect(result.coverage?.backfill.batchesCompleted).toBe(1);
  });

  it('an interrupted fetch persists its resume anchor and the next call resumes from it', async () => {
    const store = seededStore();
    const seenAnchors: string[] = [];
    let calls = 0;
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (chatId, count, anchor) => {
        seenAnchors.push(anchor.id);
        calls += 1;
        if (calls === 1) {
          store.ingestHistoricalMessage(msg('mid-1', 1500, { chatId }), 'fetch');
          return { requested: count, received: 1, outcome: 'generation_changed' as const };
        }
        store.ingestHistoricalMessage(msg('mid-0', 500, { chatId }), 'fetch');
        return { requested: count, received: 1, outcome: 'settled' as const };
      },
    });
    const first = await service.fetchOlderHistory(CHAT, 100);
    expect(first.status).toBe('interrupted');
    expect(first.coverage?.backfill.status).toBe('interrupted');
    expect(first.coverage?.backfill.anchorMessageId).toBe('mid-1');
    const second = await service.fetchOlderHistory(CHAT, 100);
    expect(seenAnchors).toEqual(['seed-2', 'mid-1']);
    expect(second.status).toBe('complete');
    expect(second.coverage?.messageCount).toBe(4);
  });

  it('single-flights concurrent fetches per chat', async () => {
    const store = seededStore();
    let release: (() => void) | undefined;
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (_chatId, count) => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { requested: count, received: 0, outcome: 'settled' as const };
      },
    });
    const first = service.fetchOlderHistory(CHAT, 10);
    const second = await service.fetchOlderHistory(CHAT, 10);
    expect(second.status).toBe('already_running');
    release?.();
    expect((await first).status).toBe('complete');
  });

  it('reports no_anchor for a chat with no stored messages and unsupported on Meta', async () => {
    const store = makeStore();
    store.saveChat({ id: CHAT, name: 'Empty', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const baileys = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (_c, count) => ({ requested: count, received: 0, outcome: 'settled' as const }),
    });
    expect((await baileys.fetchOlderHistory(CHAT, 10)).status).toBe('no_anchor');
    const meta = new HistoryBackfillService({ store, transportMode: 'meta-cloud', paceMs: 0 });
    const unsupported = await meta.fetchOlderHistory(CHAT, 10);
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.reason).toContain('Meta');
  });

  it('clamps the batch to 100 and rejects invalid counts', async () => {
    const store = seededStore();
    let requested = 0;
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      fetcher: async (_c, count) => {
        requested = count;
        return { requested: count, received: 0, outcome: 'settled' as const };
      },
    });
    await service.fetchOlderHistory(CHAT, 500);
    expect(requested).toBe(100);
    const zeroError: unknown = await service.fetchOlderHistory(CHAT, 0).then(() => undefined, (err: unknown) => err);
    expect(zeroError).toBeInstanceOf(RangeError);
    const nanError: unknown = await service.fetchOlderHistory(CHAT, Number.NaN).then(() => undefined, (err: unknown) => err);
    expect(nanError).toBeInstanceOf(RangeError);
  });

  it('emits coverage updates through the callback', async () => {
    const store = seededStore();
    const events: string[] = [];
    const service = new HistoryBackfillService({
      store, transportMode: 'baileys', paceMs: 0,
      onCoverageUpdated: (coverage) => { events.push(coverage.state); },
      fetcher: async (_c, count) => ({ requested: count, received: 0, outcome: 'settled' as const }),
    });
    await service.fetchOlderHistory(CHAT, 10);
    expect(events).toContain('complete');
  });
});

describe('#580 transport capability honesty', () => {
  it('Baileys supports history backfill; Meta honestly does not', () => {
    expect(supportsFeature(transportCapabilities('baileys'), 'history-backfill')).toBe(true);
    const metaRow = transportCapabilities('meta-cloud').find((row) => row.feature === 'history-backfill');
    expect(metaRow?.supported).toBe(false);
    expect(metaRow?.reason).toContain('Meta');
  });

  it('catalog carries history.coverage_updated with a valid sample emission', () => {
    const entry = EVENT_CATALOG.find((item) => item.name === 'history.coverage_updated');
    expect(entry).toBeDefined();
    const emission = mapHistoryCoverageUpdated({
      chatId: CHAT, oldestMessageId: 'm-1', oldestMessageAt: 1000, newestMessageAt: 2000,
      messageCount: 2, state: 'partial', lastSyncAt: 3000, lastSource: 'fetch',
      backfill: { status: 'idle', batchesCompleted: 1, messagesFetched: 2 },
    }, 'fetch');
    expect(validateCatalogData('history.coverage_updated', emission.data)).toEqual({ ok: true });
  });
});

describe('#580 socket fetch', () => {
  interface FetchCall { count: number; key: { remoteJid: string; id: string; fromMe?: boolean }; timestamp: number }

  class FetchSocket implements WhatsAppSocketPort {
    readonly ev = new FakeSocketEvents();
    user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
    readonly authState = { creds: { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } } };
    readonly fetchCalls: FetchCall[] = [];
    fetchMessageHistory = async (count: number, key: { remoteJid: string; id: string; fromMe?: boolean }, timestamp: number): Promise<string> => {
      this.fetchCalls.push({ count, key, timestamp });
      return 'pdo-1';
    };
    async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
    async requestPairingCode(): Promise<string> { return 'code'; }
    async sendPresenceUpdate() {}
    async end() {}
  }

  async function startedClient(withFetch: boolean) {
    const sockets: FetchSocket[] = [];
    const sessionDir = mkdtempSync(join(tmpdir(), 'wa-hist-'));
    const received: Array<{ message: ChatMessage; historical?: boolean; historySource?: string }> = [];
    const client = new WhatsAppSocketClient({
      sessionDir,
      historyFetchTiming: { quietMs: 30, timeoutMs: 2000 },
      onMessage: (message, metadata) => {
        received.push({ message, historical: metadata?.historical, historySource: metadata?.historySource });
      },
      socketFactory: () => {
        const sock = new FetchSocket();
        if (!withFetch) Reflect.deleteProperty(sock, 'fetchMessageHistory');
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
    return { client, sock, received, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
  }

  it('requests older history anchored at the oldest key and tags results as fetch-sourced', async () => {
    const { client, sock, received, cleanup } = await startedClient(true);
    try {
      const batch = client.fetchOlderHistory(CHAT, 2, { id: 'seed-2', timestamp: 2000, fromMe: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sock.fetchCalls).toEqual([{
        count: 2, key: { remoteJid: CHAT, id: 'seed-2', fromMe: false }, timestamp: 2000,
      }]);
      await sock.ev.emit('messaging-history.set', {
        chats: [], contacts: [],
        messages: [historyMessage('old-1', 1), historyMessage('old-2', 2)],
      });
      const result = await batch;
      expect(result).toEqual({ requested: 2, received: 2, outcome: 'settled' });
      expect(received.map((r) => r.message.id)).toEqual(['old-1', 'old-2']);
      expect(received.every((r) => r.historical === true && r.historySource === 'fetch')).toBe(true);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('a generation change mid-fetch settles the batch as interrupted', async () => {
    const { client, sock, cleanup } = await startedClient(true);
    try {
      const batch = client.fetchOlderHistory(CHAT, 5, { id: 'seed-2', timestamp: 2000, fromMe: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [historyMessage('old-1', 1)] });
      await client.disconnect();
      const result = await batch;
      expect(result.outcome).toBe('generation_changed');
      expect(result.received).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('a history message parsed after its socket retires is not delivered (#887)', async () => {
    const { client, sock, received, cleanup } = await startedClient(true);
    try {
      const delivery = sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [historyMessage('late-1', 1)] });
      const closing = client.disconnect();
      await Promise.all([delivery, closing]);
      expect(received.map((r) => r.message.id)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('a socket without fetchMessageHistory fails honestly as unsupported', async () => {
    const { client, cleanup } = await startedClient(false);
    try {
      const failure: unknown = await client.fetchOlderHistory(CHAT, 5, { id: 'seed-2', timestamp: 2000, fromMe: false })
        .then(() => undefined, (err: unknown) => err);
      expect(failure).toMatchObject({ code: 'HISTORY_FETCH_UNSUPPORTED' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('#580 surfaces', () => {
  it('REST serves per-chat coverage, the rollup, and honest Meta backfill refusal', async () => {
    const { app, memoryStore } = createApp(true);
    memoryStore.ingestHistoricalMessage(msg('rest-1', 1000), 'history');
    const coverageRes = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/history-coverage`);
    expect(coverageRes.status).toBe(200);
    const coverage = recordField(await jsonRecord(coverageRes), 'coverage');
    expect(coverage.messageCount).toBe(1);
    expect(coverage.state).toBe('partial');

    const missing = await app.request(`/api/chats/${encodeURIComponent('201999999999@s.whatsapp.net')}/history-coverage`);
    expect(missing.status).toBe(404);

    const rollupRes = await app.request('/api/history-coverage');
    expect(rollupRes.status).toBe(200);
    const rollup = recordField(await jsonRecord(rollupRes), 'rollup');
    expect(rollup.gapCount).toBe(1);

    const backfill = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/history-backfill`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count: 10 }),
    });
    expect(backfill.status).toBe(501);
    const refused = await jsonRecord(backfill);
    expect(refused.status).toBe('unsupported');
    expect(String(refused.reason)).toContain('Meta');
  });

  it('REST backfill without a composed service refuses instead of pretending', async () => {
    const { app, memoryStore } = createApp(false);
    memoryStore.ingestHistoricalMessage(msg('rest-2', 1000), 'history');
    const res = await app.request(`/api/chats/${encodeURIComponent(CHAT)}/history-backfill`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(res.status).toBe(501);
  });

  it('MCP exposes a read-only coverage tool and a mutating fetch tool; status carries the rollup', async () => {
    expect(extendedMcpToolMap.get('whatsapp_get_chat_history_coverage')?.readOnly).toBe(true);
    expect(extendedMcpToolMap.get('whatsapp_fetch_older_history')?.readOnly).toBe(false);
    expect(runtimeAttachAllowedTools(false).has('whatsapp_get_chat_history_coverage')).toBe(true);
    expect(runtimeAttachAllowedTools(false).has('whatsapp_fetch_older_history')).toBe(false);

    const memoryStore = makeStore();
    memoryStore.ingestHistoricalMessage(msg('mcp-1', 1000), 'history');
    const server = createWhatsAppMcpServer({
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      whatsappClient: new WhatsAppSocketClient(),
      historyBackfill: new HistoryBackfillService({ store: memoryStore, transportMode: 'meta-cloud', paceMs: 0 }),
    });
    const client = new Client({ name: 'history-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
        const item = response.content[0];
        if (item?.type !== 'text') throw new Error('Expected MCP text content');
        return item.text;
      };
      const coverageBody = parseRecord(await call('whatsapp_get_chat_history_coverage', { chatId: CHAT }));
      expect(recordField(coverageBody, 'coverage').messageCount).toBe(1);
      expect(recordField(coverageBody, 'historyBackfill').supported).toBe(false);
      const fetched = parseRecord(await call('whatsapp_fetch_older_history', { chatId: CHAT, count: 5 }));
      expect(fetched.status).toBe('unsupported');
      const statusBody = parseRecord(await call('whatsapp_get_status', {}));
      const statusCoverage = recordField(statusBody, 'historyCoverage');
      expect(statusCoverage.gapCount).toBe(1);
      expect(statusCoverage.totalMessages).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('doctor warns on coverage gaps and passes when every chat is complete', async () => {
    const gaps = await runDoctor(doctorBase({
      historyCoverage: () => ({
        totalChats: 3, chatsWithMessages: 3, complete: 1, partial: 1, unknown: 1,
        totalMessages: 10, oldestCoverageAt: 1000, gapChatIds: [CHAT], gapCount: 2,
      }),
    }));
    const warn = gaps.checks.find((c) => c.id === 'history-coverage');
    expect(warn?.level).toBe('warn');
    expect(warn?.detail).toContain('history-backfill');
    const done = await runDoctor(doctorBase({
      historyCoverage: () => ({
        totalChats: 1, chatsWithMessages: 1, complete: 1, partial: 0, unknown: 0,
        totalMessages: 5, oldestCoverageAt: 1000, gapChatIds: [], gapCount: 0,
      }),
    }));
    expect(done.checks.find((c) => c.id === 'history-coverage')?.level).toBe('pass');
  });
});
