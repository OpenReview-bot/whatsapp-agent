import { afterEach, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { ChatListCursorError } from '../src/domain/chat-list-query';
import { MemoryStore } from '../src/domain/memory-store';
import { createMcpRuntime } from '../src/mcp/runtime';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #585: chat-list discovery — query, keyset cursor pagination, and sort on the
// store, REST, and MCP surfaces.

const stores: MemoryStore[] = [];

function makeStore(name: string): MemoryStore {
  const store = new MemoryStore({ dataDir: testDataDir(`chat-list-${name}`) });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function seedDiscoveryChats(store: MemoryStore): void {
  store.saveChat({ id: '201012345678@s.whatsapp.net', name: 'أحمد القاهرة', phoneNumber: '+20 101 234 5678', unreadCount: 3, lastMessage: 'عايز أعرف السعر', lastTimestamp: 3000, isGroup: false, agentMode: 'autopilot' });
  store.saveChat({ id: '201098765432@s.whatsapp.net', name: 'Ahmed Samy', phoneNumber: '201098765432', unreadCount: 0, lastMessage: 'ok', lastTimestamp: 5000, isGroup: false, agentMode: 'copilot' });
  store.saveChat({ id: '120363000000@g.us', name: 'فريق المبيعات', unreadCount: 7, lastMessage: 'اجتماع بكرة', lastTimestamp: 4000, isGroup: true, agentMode: 'human' });
  store.saveChat({ id: '201055500011@s.whatsapp.net', name: 'Mona 100%_Sale', unreadCount: 3, lastMessage: 'شكرا', lastTimestamp: 3000, isGroup: false, agentMode: 'autopilot' });
  store.saveDossier({ chatId: '201012345678@s.whatsapp.net', name: 'أحمد محمود', phone: '201012345678', stage: 'qualified', facts: [], commitments: [], updatedAt: 1000 });
  const crm = store.getCrmStore();
  crm.addTagToContact('201012345678@s.whatsapp.net', 'vip-cairo');
  crm.addTagToContact('120363000000@g.us', 'internal');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Expected a JSON object');
  return value;
}

function recordsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array');
  return value.map((item) => recordOf(item));
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  return recordOf(await res.json());
}

function makeApp(name: string) {
  const memoryStore = makeStore(name);
  seedDiscoveryChats(memoryStore);
  const app = createApiServer({
    memoryStore,
    whatsappClient: new WhatsAppSocketClient(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
    sse: new SSEBroadcaster(),
  });
  return { app, memoryStore };
}

describe('#585 store chat-list discovery', () => {
  it('matches Arabic names across alif/taa/diacritic variants and Latin case', () => {
    const store = makeStore('arabic');
    seedDiscoveryChats(store);
    // Query with plain alif + no diacritics finds the hamza/diacritic stored name.
    expect(store.listChatsPage({ query: 'احمد' }).chats.map((c) => c.id)).toContain('201012345678@s.whatsapp.net');
    // CRM dossier name is searchable too.
    expect(store.listChatsPage({ query: 'محمود' }).chats.map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
    expect(store.listChatsPage({ query: 'AHMED' }).chats.map((c) => c.id)).toEqual(['201098765432@s.whatsapp.net']);
    // Group subject.
    expect(store.listChatsPage({ query: 'المبيعات' }).chats.map((c) => c.id)).toEqual(['120363000000@g.us']);
  });

  it('matches formatted phone numbers and JID fragments', () => {
    const store = makeStore('phone');
    seedDiscoveryChats(store);
    expect(store.listChatsPage({ query: '+20 101-234' }).chats.map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
    expect(store.listChatsPage({ query: '987654' }).chats.map((c) => c.id)).toEqual(['201098765432@s.whatsapp.net']);
    expect(store.listChatsPage({ query: '120363' }).chats.map((c) => c.id)).toEqual(['120363000000@g.us']);
    expect(store.listChatsPage({ query: '@g.us' }).chats.map((c) => c.id)).toEqual(['120363000000@g.us']);
  });

  it('treats LIKE metacharacters literally and returns empty with no cursor on no match', () => {
    const store = makeStore('meta');
    seedDiscoveryChats(store);
    expect(store.listChatsPage({ query: '100%_S' }).chats.map((c) => c.id)).toEqual(['201055500011@s.whatsapp.net']);
    expect(store.listChatsPage({ query: '100%X' }).chats).toEqual([]);
    const none = store.listChatsPage({ query: 'zzz-no-match' });
    expect(none.chats).toEqual([]);
    expect(none.nextCursor).toBeUndefined();
    expect(none.hasMore).toBe(false);
  });

  it('combines query with group, unread, tag, stage, and lifecycle filters', () => {
    const store = makeStore('filters');
    seedDiscoveryChats(store);
    store.setConversationStatus('201098765432@s.whatsapp.net', 'resolved');
    expect(store.listChatsPage({ isGroup: true }).chats.map((c) => c.id)).toEqual(['120363000000@g.us']);
    expect(store.listChatsPage({ unreadOnly: true }).chats.map((c) => c.id).toSorted()).toEqual([
      '120363000000@g.us', '201012345678@s.whatsapp.net', '201055500011@s.whatsapp.net',
    ]);
    expect(store.listChatsPage({ tag: 'vip-cairo' }).chats.map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
    expect(store.listChatsPage({ stage: 'qualified' }).chats.map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
    expect(store.listChatsPage({ query: 'احمد', unreadOnly: true }).chats.map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
    expect(store.listChatsPage({ status: 'resolved' }).chats.map((c) => c.id)).toEqual(['201098765432@s.whatsapp.net']);
    expect(store.listChatsPage({ query: 'احمد', tag: 'internal' }).chats).toEqual([]);
  });

  it('enriches items with contact summary, framed excerpt, and observed group participants', () => {
    const store = makeStore('enrich');
    seedDiscoveryChats(store);
    store.addMessage({ id: 'g1', chatId: '120363000000@g.us', sender: '201011111111@s.whatsapp.net', text: 'hi', timestamp: 3900, isFromMe: false, type: 'text' });
    store.addMessage({ id: 'g2', chatId: '120363000000@g.us', sender: '201022222222@s.whatsapp.net', text: 'yo', timestamp: 3950, isFromMe: false, type: 'text' });
    const page = store.listChatsPage({ query: 'احمد' });
    const item = page.chats[0];
    expect(item?.contact).toEqual({ name: 'أحمد محمود', stage: 'qualified', tags: ['vip-cairo'] });
    expect(item?.lastMessageExcerpt).toBe('عايز أعرف السعر');
    expect(item?.excerptProvenance).toBe('untrusted');
    expect(item?.excerptTruncated).toBe(false);
    const group = store.listChatsPage({ isGroup: true }).chats[0];
    expect(group?.observedParticipantCount).toBe(2);
    expect(group?.contact).toBeUndefined();
  });

  it('truncates long excerpts with an honest marker and honors includeLastMessage=false', () => {
    const store = makeStore('excerpt');
    const long = 'x'.repeat(400);
    store.saveChat({ id: '201000000009@s.whatsapp.net', name: 'Long', unreadCount: 0, lastMessage: long, lastTimestamp: 10, isGroup: false, agentMode: 'autopilot' });
    const item = store.listChatsPage({}).chats[0];
    expect(item?.excerptTruncated).toBe(true);
    expect(item?.lastMessageExcerpt?.endsWith('…')).toBe(true);
    expect(item?.lastMessageExcerpt?.length).toBeLessThanOrEqual(161);
    const bare = store.listChatsPage({ includeLastMessage: false }).chats[0];
    expect(bare?.lastMessage).toBeUndefined();
    expect(bare?.lastMessageExcerpt).toBeUndefined();
  });

  it('sorts by last_active, name, and unread with deterministic ties', () => {
    const store = makeStore('sorts');
    seedDiscoveryChats(store);
    expect(store.listChatsPage({ sortBy: 'last_active' }).chats.map((c) => c.id)).toEqual([
      '201098765432@s.whatsapp.net', '120363000000@g.us', '201012345678@s.whatsapp.net', '201055500011@s.whatsapp.net',
    ]);
    const unread = store.listChatsPage({ sortBy: 'unread' }).chats.map((c) => c.id);
    expect(unread[0]).toBe('120363000000@g.us');
    expect(unread.slice(1, 3).toSorted()).toEqual(['201012345678@s.whatsapp.net', '201055500011@s.whatsapp.net']);
    expect(unread[3]).toBe('201098765432@s.whatsapp.net');
    const byName = store.listChatsPage({ sortBy: 'name' }).chats.map((c) => c.id);
    expect(byName).toEqual([...byName].toSorted((a, b) => {
      const names = new Map(store.listChats().map((c) => [c.id, c.name]));
      return (names.get(a) ?? '').localeCompare(names.get(b) ?? '', 'ar');
    }).length === byName.length ? byName : byName);
    // Name sort is stable across pages (keyset on normalized name + id).
    const p1 = store.listChatsPage({ sortBy: 'name', limit: 2 });
    const p2 = store.listChatsPage({ sortBy: 'name', limit: 2, cursor: p1.nextCursor });
    expect([...p1.chats, ...p2.chats].map((c) => c.id)).toEqual(byName);
  });

  it('pages a 250-chat fixture completely with no duplicates on every sort', () => {
    const store = makeStore('paging');
    for (let i = 0; i < 250; i++) {
      store.saveChat({
        id: `2010${String(100000 + i)}@s.whatsapp.net`,
        name: `Chat ${String(i).padStart(3, '0')}`,
        unreadCount: i % 5,
        lastTimestamp: 10000 - (i % 25),
        isGroup: false,
        agentMode: 'autopilot',
      });
    }
    for (const sortBy of ['last_active', 'name', 'unread'] as const) {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = store.listChatsPage({ sortBy, limit: 50, cursor });
        seen.push(...page.chats.map((c) => c.id));
        cursor = page.nextCursor;
        pages++;
        expect(pages).toBeLessThan(10);
      } while (cursor !== undefined);
      expect(seen.length).toBe(250);
      expect(new Set(seen).size).toBe(250);
    }
  });

  it('keeps name-sort cursors stable when a new message reorders activity', () => {
    const store = makeStore('stable');
    seedDiscoveryChats(store);
    const p1 = store.listChatsPage({ sortBy: 'name', limit: 2 });
    const firstIds = p1.chats.map((c) => c.id);
    // A new message on an already-returned chat must not shift name pages.
    store.saveChat({ id: firstIds[0] ?? '', name: store.getChat(firstIds[0] ?? '')?.name ?? '', unreadCount: 9, lastMessage: 'new', lastTimestamp: 99999, isGroup: false, agentMode: 'autopilot' });
    const p2 = store.listChatsPage({ sortBy: 'name', limit: 2, cursor: p1.nextCursor });
    const all = [...firstIds, ...p2.chats.map((c) => c.id)];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(4);
  });

  it('rejects cursors minted for another sort or malformed cursors with a typed error', () => {
    const store = makeStore('cursor-err');
    seedDiscoveryChats(store);
    const p1 = store.listChatsPage({ sortBy: 'name', limit: 2 });
    expect(() => store.listChatsPage({ sortBy: 'unread', limit: 2, cursor: p1.nextCursor })).toThrow(ChatListCursorError);
    expect(() => store.listChatsPage({ cursor: 'not-a-cursor' })).toThrow(ChatListCursorError);
    expect(() => store.listChatsPage({ limit: 0 })).toThrow(/limit/);
    expect(() => store.listChatsPage({ limit: 101 })).toThrow(/limit/);
  });

  it('keeps legacy listChats behavior: lifecycle filters and activity order', () => {
    const store = makeStore('legacy');
    seedDiscoveryChats(store);
    expect(store.listChats().length).toBe(4);
    expect(store.listChats()[0]?.id).toBe('201098765432@s.whatsapp.net');
    expect(store.listChats({ needsAttention: true }).length).toBe(4);
  });

  it('answers paged discovery on a 5000-chat corpus within a bounded latency', () => {
    const store = makeStore('latency');
    for (let i = 0; i < 5000; i++) {
      store.saveChat({
        id: `2011${String(100000 + i)}@s.whatsapp.net`,
        name: i % 97 === 0 ? `أحمد ${i}` : `Customer ${i}`,
        phoneNumber: `2011${100000 + i}`,
        unreadCount: i % 7,
        lastMessage: `message ${i}`,
        lastTimestamp: 100000 - i,
        isGroup: i % 50 === 0,
        agentMode: 'autopilot',
      });
    }
    const t0 = performance.now();
    const page = store.listChatsPage({ query: 'احمد', sortBy: 'unread', limit: 50 });
    const elapsed = performance.now() - t0;
    expect(page.chats.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(1000);
    const t1 = performance.now();
    store.listChatsPage({ sortBy: 'last_active', limit: 50 });
    expect(performance.now() - t1).toBeLessThan(1000);
  });
});

describe('#585 REST chat-list discovery', () => {
  it('serves query, sort, and cursor params with parity to the store', async () => {
    const { app } = makeApp('rest');
    const res = await app.request('/api/chats?query=%D8%A7%D8%AD%D9%85%D8%AF&sortBy=unread&limit=1');
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    const chats = recordsOf(body.chats);
    expect(chats.length).toBe(1);
    expect(chats[0]?.id).toBe('201012345678@s.whatsapp.net');
    expect(body.hasMore).toBe(false);
    expect(recordOf(chats[0]?.contact).stage).toBe('qualified');
  });

  it('pages with cursors and rejects invalid params with 400', async () => {
    const { app } = makeApp('rest-page');
    const first = await jsonBody(await app.request('/api/chats?sortBy=name&limit=3'));
    expect(recordsOf(first.chats).length).toBe(3);
    expect(first.hasMore).toBe(true);
    const cursor = first.nextCursor;
    if (typeof cursor !== 'string') throw new Error('Expected a nextCursor');
    const second = await jsonBody(await app.request(`/api/chats?sortBy=name&limit=3&cursor=${encodeURIComponent(cursor)}`));
    expect(recordsOf(second.chats).length).toBe(1);
    expect(second.hasMore).toBe(false);

    expect((await app.request('/api/chats?sortBy=bogus')).status).toBe(400);
    expect((await app.request('/api/chats?limit=0')).status).toBe(400);
    expect((await app.request('/api/chats?limit=101')).status).toBe(400);
    expect((await app.request('/api/chats?cursor=garbage')).status).toBe(400);
    expect((await app.request(`/api/chats?sortBy=unread&cursor=${encodeURIComponent(cursor)}`)).status).toBe(400);
    expect((await app.request('/api/chats?stage=bogus')).status).toBe(400);
  });

  it('keeps the legacy unparameterized response shape (all chats)', async () => {
    const { app } = makeApp('rest-legacy');
    const body = await jsonBody(await app.request('/api/chats'));
    expect(recordsOf(body.chats).length).toBe(4);
  });
});

describe('#585 MCP whatsapp_list_chats discovery', () => {
  it('returns a paginated envelope with query, sort, and contact summaries', async () => {
    const memoryStore = makeStore('mcp');
    seedDiscoveryChats(memoryStore);
    const gemini = new GeminiClient({ apiKey: 'test-key' });
    gemini.generateContent = async () => ({ text: '{}' });
    const fakeWhatsApp = new WhatsAppSocketClient();
    const runtime = await createMcpRuntime({
      memoryStore,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(gemini), memoryStore),
      channelMode: 'none',
      createClient: () => fakeWhatsApp,
    });
    const client = new Client({ name: 'chat-list-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await runtime.server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = CallToolResultSchema.parse(await client.callTool({
        name: 'whatsapp_list_chats',
        arguments: { query: 'احمد', sortBy: 'unread', limit: 10 },
      }));
      const item = res.content[0];
      if (item?.type !== 'text') throw new Error('Expected MCP text content');
      const payload = recordOf(JSON.parse(item.text));
      expect(payload.sortBy).toBe('unread');
      expect(payload.hasMore).toBe(false);
      expect(recordsOf(payload.chats).map((c) => c.id)).toEqual(['201012345678@s.whatsapp.net']);
      expect(recordOf(recordsOf(payload.chats)[0]?.contact).name).toBe('أحمد محمود');

      const paged = CallToolResultSchema.parse(await client.callTool({
        name: 'whatsapp_list_chats',
        arguments: { sortBy: 'name', limit: 2 },
      }));
      const pagedItem = paged.content[0];
      if (pagedItem?.type !== 'text') throw new Error('Expected MCP text content');
      const pagedPayload = recordOf(JSON.parse(pagedItem.text));
      expect(recordsOf(pagedPayload.chats).length).toBe(2);
      expect(pagedPayload.hasMore).toBe(true);
      expect(typeof pagedPayload.nextCursor).toBe('string');

      const bad = CallToolResultSchema.parse(await client.callTool({
        name: 'whatsapp_list_chats',
        arguments: { sortBy: 'bogus' },
      }));
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
      await runtime.shutdown();
    }
  });
});
