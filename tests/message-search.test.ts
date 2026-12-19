import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { SqliteStore } from '../src/domain/db';
import {
  MessageSearchError,
  resolveMessageAnchor,
  type MessageSearchFilters,
} from '../src/domain/message-search';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

const CHAT_A = '201000000001@s.whatsapp.net';
const CHAT_B = '201000000002@s.whatsapp.net';
const GROUP = '120207000000000001@g.us';
const BASE = 1_760_000_000_000;

const stores: Array<{ close(): void }> = [];

function must<T>(value: T | null | undefined, label = 'value'): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function memory(): MemoryStore {
  const store = new MemoryStore({ dataDir: ':memory:' });
  stores.push(store);
  return store;
}

let seq = 0;
function msg(partial: Partial<ChatMessage> & { chatId: string; text: string }): ChatMessage {
  seq += 1;
  return {
    id: `m-${seq}`,
    sender: partial.chatId,
    timestamp: BASE + seq * 60_000,
    isFromMe: false,
    type: 'text',
    ...partial,
  };
}

function seedCrossChat(store: MemoryStore): ChatMessage[] {
  const seeded = [
    msg({ chatId: CHAT_A, text: 'سعر المنتج الجديد كام؟', senderName: 'Ahmed' }),
    msg({ chatId: CHAT_B, text: 'المنتج وصل النهاردة', senderName: 'Sara' }),
    msg({ chatId: CHAT_A, text: 'تمام، المنتج هيوصل بكره', isFromMe: true, sender: 'me' }),
    msg({ chatId: GROUP, text: 'مين جرب المنتج ده؟', sender: '201000000003@s.whatsapp.net', senderName: 'Omar' }),
    msg({ chatId: CHAT_B, text: 'شكرا على المساعدة', senderName: 'Sara' }),
  ];
  for (const m of seeded) store.addMessage(m);
  return seeded;
}

describe('#578 cross-chat message search', () => {
  test('returns hits from multiple chats in deterministic newest-first order', () => {
    const store = memory();
    const seeded = seedCrossChat(store);
    const page = store.searchMessages({ query: 'المنتج' });
    expect(page.hits.map((h) => h.messageId)).toEqual([must(seeded[3]).id, must(seeded[2]).id, must(seeded[1]).id, must(seeded[0]).id]);
    expect(new Set(page.hits.map((h) => h.chatId)).size).toBe(3);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    const hit = must(page.hits[0]);
    expect(hit.id).toBe(hit.messageId);
    expect(hit.senderJid).toBe('201000000003@s.whatsapp.net');
    expect(hit.senderName).toBe('Omar');
    expect(hit.provenance).toEqual({ origin: 'customer', chatId: GROUP, messageId: must(seeded[3]).id });
    expect(hit.timestamp).toBe(new Date(must(seeded[3]).timestamp).toISOString());
    expect(hit.timestampMs).toBe(must(seeded[3]).timestamp);
    expect(hit.mediaAvailable).toBe(false);
    expect(must(page.hits[1]).provenance.origin).toBe('owner');
    expect(must(page.hits[1]).isFromMe).toBe(true);
  });

  test('composes chat, sender, date, direction, type and media filters', () => {
    const store = memory();
    const seeded = seedCrossChat(store);
    const image = msg({ chatId: CHAT_A, text: 'صورة المنتج', type: 'image', senderName: 'Ahmed' });
    store.addMessage(image);

    expect(store.searchMessages({ query: 'المنتج', chatId: CHAT_A }).hits.map((h) => h.messageId))
      .toEqual([image.id, must(seeded[2]).id, must(seeded[0]).id]);
    expect(store.searchMessages({ query: 'المنتج', senderJid: CHAT_B }).hits.map((h) => h.messageId))
      .toEqual([must(seeded[1]).id]);
    expect(store.searchMessages({ query: 'المنتج', senderPhone: '+20 100 000 0002' }).hits.map((h) => h.messageId))
      .toEqual([must(seeded[1]).id]);
    expect(store.searchMessages({ query: 'المنتج', isFromMe: true }).hits.map((h) => h.messageId))
      .toEqual([must(seeded[2]).id]);
    expect(store.searchMessages({ query: 'المنتج', isFromMe: false }).hits.map((h) => h.messageId))
      .toEqual([image.id, must(seeded[3]).id, must(seeded[1]).id, must(seeded[0]).id]);
    expect(store.searchMessages({ query: 'المنتج', type: 'image' }).hits.map((h) => h.messageId))
      .toEqual([image.id]);
    expect(store.searchMessages({ query: 'المنتج', hasMedia: true }).hits.map((h) => h.messageId))
      .toEqual([image.id]);
    expect(store.searchMessages({ query: 'المنتج', hasMedia: false }).hits.map((h) => h.messageId))
      .toEqual([must(seeded[3]).id, must(seeded[2]).id, must(seeded[1]).id, must(seeded[0]).id]);
    const after = must(seeded[1]).timestamp;
    const before = must(seeded[2]).timestamp;
    expect(store.searchMessages({ query: 'المنتج', after, before }).hits.map((h) => h.messageId))
      .toEqual([must(seeded[2]).id, must(seeded[1]).id]);
    const hit = must(store.searchMessages({ query: 'المنتج', type: 'image' }).hits[0]);
    expect(hit.mediaAvailable).toBe(true);
    expect(hit.media).toEqual({ kind: 'image', messageId: hit.messageId, chatId: CHAT_A });
  });

  test('filter-only listing works without a query and respects the limit bound', () => {
    const store = memory();
    seedCrossChat(store);
    const page = store.searchMessages({ chatId: CHAT_A, limit: 1 });
    expect(page.hits).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    expect(page.queryTokens).toEqual([]);
    const clamped = store.searchMessages({ limit: 5000 });
    expect(clamped.limit).toBe(100);
  });

  test('cursor pagination is stable under concurrent inserts', () => {
    const store = memory();
    const original: ChatMessage[] = [];
    for (let i = 0; i < 30; i++) {
      const m = msg({ chatId: i % 2 ? CHAT_A : CHAT_B, text: `تقرير المبيعات رقم ${i}` });
      original.push(m);
      store.addMessage(m);
    }
    const first = store.searchMessages({ query: 'المبيعات', limit: 10 });
    expect(first.hits).toHaveLength(10);
    expect(first.hasMore).toBe(true);
    // Newer matching messages arrive between pages; keyset pages must not shift.
    for (let i = 0; i < 5; i++) {
      store.addMessage(msg({ chatId: CHAT_A, text: `تقرير المبيعات الجديد ${i}`, timestamp: BASE + 10_000_000 + i * 1000 }));
    }
    const second = store.searchMessages({ query: 'المبيعات', limit: 10, cursor: must(first.nextCursor) });
    const third = store.searchMessages({ query: 'المبيعات', limit: 10, cursor: must(second.nextCursor) });
    expect(third.hasMore).toBe(false);
    const walked = [...first.hits, ...second.hits, ...third.hits].map((h) => h.messageId);
    expect(walked).toEqual(original.toReversed().map((m) => m.id));
    expect(new Set(walked).size).toBe(30);
  });

  test('rejects malformed cursors and cursors minted for other filters', () => {
    const store = memory();
    seedCrossChat(store);
    const page = store.searchMessages({ query: 'المنتج', limit: 2 });
    expect(() => store.searchMessages({ query: 'المنتج', cursor: 'not-a-cursor' }))
      .toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
    expect(() => store.searchMessages({ query: 'المساعدة', cursor: must(page.nextCursor) }))
      .toThrow(expect.objectContaining({ code: 'cursor_filter_mismatch' }));
    expect(() => store.searchMessages({ query: 'المنتج', chatId: CHAT_A, cursor: must(page.nextCursor) }))
      .toThrow(expect.objectContaining({ code: 'cursor_filter_mismatch' }));
  });

  test('validates filters with typed errors', () => {
    const store = memory();
    expect(() => store.searchMessages({ query: 'x'.repeat(201) }))
      .toThrow(expect.objectContaining({ code: 'invalid_query' }));
    expect(() => store.searchMessages({ after: 2000, before: 1000 }))
      .toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    expect(() => store.searchMessages({ senderPhone: '12' }))
      .toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    // An untyped caller (JSON over the wire) can still name a bogus type.
    const badFilters: MessageSearchFilters = JSON.parse('{"type":"sticker"}');
    expect(() => store.searchMessages(badFilters))
      .toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    expect(() => store.searchMessages({ query: 'المنتج' })).not.toThrow();
    expect(new MessageSearchError('invalid_query', 'x')).toBeInstanceOf(Error);
  });

  test('Arabic normalization matches enterprise-search behavior on fixture pairs', () => {
    const store = memory();
    const pairs: Array<[string, string]> = [
      ['إزيك عامل إيه النهاردة', 'ازيك'],
      ['روحت المدرسة بدري', 'المدرسه'],
      ['الكتاب على الترابيزة', 'علي'],
      ['مُحَمَّد وصل', 'محمد'],
      ['السعر ٣٠٠ جنيه', '300'],
      ['Hello World from Cairo', 'hello'],
    ];
    for (const [text] of pairs) store.addMessage(msg({ chatId: CHAT_A, text }));
    for (const [text, query] of pairs) {
      const page = store.searchMessages({ query });
      expect(page.hits.map((h) => h.text)).toContain(text);
    }
  });

  test('FTS and LIKE metacharacters in the query are literal, never operators', () => {
    const store = memory();
    store.addMessage(msg({ chatId: CHAT_A, text: 'خصم 100% على المنتج' }));
    store.addMessage(msg({ chatId: CHAT_A, text: 'منتج تاني خالص' }));
    // '%' alone tokenizes to nothing: an empty page, not every row and not an error.
    expect(store.searchMessages({ query: '%' }).hits).toEqual([]);
    expect(store.searchMessages({ query: '100%' }).hits).toHaveLength(1);
    // Operator-looking input degrades to literal tokens: OR is a stopword token, never an operator.
    const page = store.searchMessages({ query: 'منتج" OR "خصم' });
    expect(page.hits.map((h) => h.text)).toEqual(['خصم 100% على المنتج']);
    // NEAR(...) is not executed either: 'near' is a literal token no message carries.
    expect(store.searchMessages({ query: 'NEAR(منتج خصم)' }).hits).toEqual([]);
    expect(store.searchMessages({ query: 'NEAR(منتج خصم)', matchMode: 'any' }).hits).toHaveLength(2);
    // A trailing * is punctuation, not a prefix operator; stemming still finds both forms.
    expect(store.searchMessages({ query: 'منتج*' }).hits).toHaveLength(2);
    expect(store.searchMessages({ query: 'منتج', matchMode: 'any' }).hits).toHaveLength(2);
  });

  test('adversarial queries stay bounded and fast', () => {
    const store = memory();
    store.addMessage(msg({ chatId: CHAT_A, text: `${'a'.repeat(5000)} منتج` }));
    const started = performance.now();
    const page = store.searchMessages({ query: `${'اب '.repeat(60)}منتج` });
    const elapsed = performance.now() - started;
    expect(page.hits.length).toBeLessThanOrEqual(1);
    expect(elapsed).toBeLessThan(1000);
  });

  test('transcriptions are searchable text', () => {
    const store = memory();
    const voice = msg({ chatId: CHAT_A, text: '', type: 'audio', transcription: 'هبعتلك الفاتورة بكره' });
    store.addMessage(voice);
    const page = store.searchMessages({ query: 'الفاتورة' });
    expect(page.hits.map((h) => h.messageId)).toEqual([voice.id]);
    expect(must(page.hits[0]).transcription).toBe('هبعتلك الفاتورة بكره');
    expect(must(page.hits[0]).mediaAvailable).toBe(true);
  });

  test('empty results are an empty page, and search never marks chats read', () => {
    const store = memory();
    seedCrossChat(store);
    const unreadBefore = store.getChat(CHAT_B)?.unreadCount;
    expect(unreadBefore).toBe(2);
    expect(store.searchMessages({ query: 'كلمةمشموجودة' }).hits).toEqual([]);
    store.searchMessages({ query: 'المنتج' });
    store.getMessageContext(must(store.searchMessages({ query: 'المنتج' }).hits[0]).messageId);
    expect(store.getChat(CHAT_B)?.unreadCount).toBe(must(unreadBefore));
  });

  test('includeContext attaches a bounded window to each hit', () => {
    const store = memory();
    const seeded = seedCrossChat(store);
    const page = store.searchMessages({ query: 'المنتج', chatId: CHAT_A, includeContext: true, contextBefore: 1, contextAfter: 1 });
    const middle = must(page.hits.find((h) => h.messageId === must(seeded[2]).id));
    expect(middle.context?.messages.map((m) => m.messageId)).toEqual([must(seeded[0]).id, must(seeded[2]).id]);
    expect(middle.context?.messages.find((m) => m.messageId === must(seeded[2]).id)?.isAnchor).toBe(true);
    expect(middle.context?.hasMoreBefore).toBe(false);
    const clamped = store.searchMessages({ query: 'المنتج', includeContext: true, contextBefore: 99, contextAfter: 99 });
    expect(must(must(clamped.hits[0]).context).messages.length).toBeLessThanOrEqual(21);
  });

  test('sender resolution falls back dossier -> chat name -> phone -> jid with nameSource', () => {
    const store = memory();
    store.saveChat({ id: CHAT_A, name: 'Ahmed Chat', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    store.saveChat({ id: CHAT_B, name: 'Sara Chat', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    store.saveChat({ id: GROUP, name: 'Family Group', unreadCount: 0, isGroup: true, agentMode: 'autopilot' });
    store.saveDossier({ chatId: CHAT_B, name: 'Sara Dossier', stage: 'lead', facts: [], commitments: [], updatedAt: BASE });
    store.addMessage(msg({ chatId: CHAT_A, text: 'رسالة من غير اسم', sender: CHAT_A }));
    store.addMessage(msg({ chatId: CHAT_B, text: 'رسالة تانية', sender: CHAT_B }));
    store.addMessage(msg({ chatId: GROUP, text: 'رسالة جروب', sender: '201000000009@s.whatsapp.net' }));
    store.addMessage(msg({ chatId: GROUP, text: 'رسالة ليد', sender: '123456789@lid' }));
    const direct = must(store.searchMessages({ query: 'رسالة', chatId: CHAT_A }).hits[0]);
    expect(direct.senderName).toBe('Ahmed Chat');
    expect(direct.nameSource).toBe('chat');
    const dossier = must(store.searchMessages({ query: 'تانية' }).hits[0]);
    expect(dossier.senderName).toBe('Sara Dossier');
    expect(dossier.nameSource).toBe('dossier');
    const group = must(store.searchMessages({ query: 'جروب' }).hits[0]);
    expect(group.senderName).toBe('+201000000009');
    expect(group.nameSource).toBe('phone');
    expect(group.chatName).toBe('Family Group');
    const lid = must(store.searchMessages({ query: 'ليد' }).hits[0]);
    expect(lid.senderName).toBe('123456789@lid');
    expect(lid.nameSource).toBe('jid');
    // Push-name and owner levels use the #583 renderer's vocabulary, and the
    // hit carries the `from` alias that layer and the #618 serializer key on.
    store.addMessage(msg({ chatId: GROUP, text: 'رسالة باسم', sender: '201000000010@s.whatsapp.net', senderName: 'Pushy' }));
    store.addMessage(msg({ chatId: CHAT_A, text: 'رد مني', isFromMe: true }));
    const push = must(store.searchMessages({ query: 'باسم' }).hits[0]);
    expect(push.senderName).toBe('Pushy');
    expect(push.nameSource).toBe('push_name');
    expect(push.from).toBe('201000000010@s.whatsapp.net');
    const own = must(store.searchMessages({ query: 'مني' }).hits[0]);
    expect(own.nameSource).toBe('owner');
    expect(own.provenance.origin).toBe('owner');
  });
});

function seedChat(store: MemoryStore, count = 5): ChatMessage[] {
  const seeded: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const m = msg({ chatId: CHAT_A, text: `رسالة ${i}` });
    seeded.push(m);
    store.addMessage(m);
  }
  return seeded;
}

describe('#578 message-anchored context', () => {

  test('returns exact before/after counts in chronological order with the anchor marked', () => {
    const store = memory();
    const seeded = seedChat(store);
    const ctx = store.getMessageContext(must(seeded[2]).id, { before: 2, after: 1 });
    expect(ctx.messages.map((m) => m.messageId)).toEqual([must(seeded[0]).id, must(seeded[1]).id, must(seeded[2]).id, must(seeded[3]).id]);
    expect(ctx.anchor.messageId).toBe(must(seeded[2]).id);
    expect(ctx.messages.filter((m) => m.isAnchor)).toHaveLength(1);
    expect(ctx.hasMoreBefore).toBe(false);
    expect(ctx.hasMoreAfter).toBe(true);
  });

  test('handles anchors at the start and end of a chat', () => {
    const store = memory();
    const seeded = seedChat(store);
    const first = store.getMessageContext(must(seeded[0]).id, { before: 5, after: 5 });
    expect(first.messages.map((m) => m.messageId)).toEqual(seeded.map((m) => m.id));
    expect(first.hasMoreBefore).toBe(false);
    expect(first.hasMoreAfter).toBe(false);
    const last = store.getMessageContext(must(seeded[4]).id, { before: 5, after: 5 });
    expect(last.messages.map((m) => m.messageId)).toEqual(seeded.map((m) => m.id));
    const tight = store.getMessageContext(must(seeded[4]).id, { before: 1, after: 1 });
    expect(tight.messages.map((m) => m.messageId)).toEqual([must(seeded[3]).id, must(seeded[4]).id]);
    expect(tight.hasMoreBefore).toBe(true);
    expect(tight.hasMoreAfter).toBe(false);
  });

  test('clamps context windows to 50 per side', () => {
    const store = memory();
    const seeded = seedChat(store, 120);
    const ctx = store.getMessageContext(must(seeded[60]).id, { before: 500, after: 500 });
    expect(ctx.messages).toHaveLength(101);
    expect(ctx.hasMoreBefore).toBe(true);
    expect(ctx.hasMoreAfter).toBe(true);
  });

  test('unknown ids and hint mismatches are typed not-found errors', () => {
    const store = memory();
    const seeded = seedChat(store);
    expect(() => store.getMessageContext('missing-id'))
      .toThrow(expect.objectContaining({ code: 'message_not_found' }));
    expect(() => store.getMessageContext(must(seeded[0]).id, { chatId: CHAT_B }))
      .toThrow(expect.objectContaining({ code: 'message_not_found' }));
    expect(store.getMessageContext(must(seeded[0]).id, { chatId: CHAT_A }).anchor.messageId).toBe(must(seeded[0]).id);
  });

  test('anchor resolution lists candidate chats when an id is ambiguous', () => {
    const candidates = [
      { id: 'dup', chatId: CHAT_A },
      { id: 'dup', chatId: CHAT_B },
    ];
    expect(resolveMessageAnchor(candidates, CHAT_B)).toEqual({ id: 'dup', chatId: CHAT_B });
    expect(() => resolveMessageAnchor(candidates)).toThrow(expect.objectContaining({
      code: 'ambiguous_message_id',
      details: { candidateChats: [CHAT_A, CHAT_B] },
    }));
    expect(() => resolveMessageAnchor([], CHAT_A)).toThrow(expect.objectContaining({ code: 'message_not_found' }));
    expect(() => resolveMessageAnchor(candidates, GROUP)).toThrow(expect.objectContaining({ code: 'message_not_found' }));
  });

  test('same-timestamp neighbours order deterministically by id', () => {
    const store = memory();
    const ts = BASE + 5000;
    for (const id of ['b-id', 'a-id', 'c-id']) {
      store.addMessage(msg({ id, chatId: CHAT_A, text: `نفس الوقت ${id}`, timestamp: ts }));
    }
    const ctx = store.getMessageContext('b-id', { before: 5, after: 5 });
    expect(ctx.messages.map((m) => m.messageId)).toEqual(['a-id', 'b-id', 'c-id']);
    const page = store.searchMessages({ query: 'الوقت' });
    expect(page.hits.map((h) => h.messageId)).toEqual(['c-id', 'b-id', 'a-id']);
  });
});

describe('#578 search index maintenance', () => {
  test('messages written before the index existed are repaired on open', () => {
    const dir = testDataDir('message-search-repair');
    const dbPath = join(dir, 'main.db');
    const first = new SqliteStore({ dbPath });
    first.saveMessage(msg({ id: 'indexed-1', chatId: CHAT_A, text: 'رسالة مفهرسة' }));
    first.close();
    // Simulate a write from a release without the search index.
    const raw = new Database(dbPath);
    raw.run(
      `INSERT INTO messages (id, chat_id, sender, sender_name, text, timestamp, is_from_me, type, status)
       VALUES ('legacy-1', ?, ?, NULL, 'رسالة قديمة من غير فهرس', ?, 0, 'text', 'delivered')`,
      [CHAT_A, CHAT_A, BASE + 999_000],
    );
    raw.close();
    const reopened = new SqliteStore({ dbPath });
    stores.push(reopened);
    const page = reopened.searchMessages({ query: 'قديمة' });
    expect(page.hits.map((h) => h.messageId)).toEqual(['legacy-1']);
  });

  test('deleting a message removes it from search (delete trigger)', () => {
    const store = memory();
    const m = msg({ chatId: CHAT_A, text: 'رسالة هتتمسح' });
    store.addMessage(m);
    expect(store.searchMessages({ query: 'هتتمسح' }).hits).toHaveLength(1);
    expect(store.clearChatMessages(CHAT_A)).toBe(true);
    expect(store.searchMessages({ query: 'هتتمسح' }).hits).toEqual([]);
  });

  test('a sender edit re-indexes the corrected text and a delete tombstones it (#495 × #578)', () => {
    const store = memory();
    const m = msg({ id: 'edit-1', chatId: CHAT_A, text: 'السعر مية جنيه' });
    store.addMessage(m);
    expect(store.searchMessages({ query: 'مية' }).hits.map((h) => h.messageId)).toEqual(['edit-1']);
    const edited = store.applyMessageEdit(CHAT_A, 'edit-1', { text: 'السعر متين جنيه', editedAt: BASE + 60_000, actor: CHAT_A });
    expect(edited.applied).toBe(true);
    expect(store.searchMessages({ query: 'مية' }).hits).toEqual([]);
    expect(store.searchMessages({ query: 'متين' }).hits.map((h) => h.messageId)).toEqual(['edit-1']);
    const deleted = store.applyMessageDelete(CHAT_A, 'edit-1', { deletedAt: BASE + 120_000, actor: CHAT_A });
    expect(deleted.applied).toBe(true);
    expect(store.searchMessages({ query: 'متين' }).hits).toEqual([]);
    expect(store.searchMessages({ query: 'السعر' }).hits).toEqual([]);
  });

  test('a transcription arriving after the message becomes searchable', () => {
    const store = memory();
    const voice = msg({ id: 'voice-1', chatId: CHAT_A, text: '', type: 'audio' });
    store.addMessage(voice);
    expect(store.searchMessages({ query: 'الفاتورة' }).hits).toEqual([]);
    store.addMessage({ ...voice, transcription: 'ابعت الفاتورة' });
    expect(store.searchMessages({ query: 'الفاتورة' }).hits.map((h) => h.messageId)).toEqual(['voice-1']);
  });

  test('search latency on a seeded corpus stays inside the bound', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    stores.push(store);
    const words = ['منتج', 'سعر', 'توصيل', 'فاتورة', 'عميل', 'طلب', 'شحن', 'دفع'];
    for (let i = 0; i < 4000; i++) {
      store.saveMessage(msg({
        chatId: `2010000000${String(i % 30).padStart(2, '0')}@s.whatsapp.net`,
        text: `${words[i % words.length]} ${words[(i + 3) % words.length]} رقم ${i}`,
        timestamp: BASE + i * 1000,
      }));
    }
    const samples: number[] = [];
    for (let run = 0; run < 20; run++) {
      const started = performance.now();
      const page = store.searchMessages({ query: 'منتج فاتورة', limit: 25 });
      samples.push(performance.now() - started);
      expect(page.hits.length).toBeGreaterThan(0);
    }
    samples.sort((a, b) => a - b);
    const p95 = must(samples[Math.floor(samples.length * 0.95)]);
    console.log(`message-search latency over 4000 messages: p50=${must(samples[10]).toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${must(samples.at(-1)).toFixed(2)}ms`);
    expect(p95).toBeLessThan(250);
  }, 30000);
});
