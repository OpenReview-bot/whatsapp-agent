import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { proto, type WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import {
  WhatsAppSocketClient,
  type WhatsAppMessageDeleteEvent,
  type WhatsAppMessageEditEvent,
  type WhatsAppSocketPort,
} from '../src/transport/whatsapp-socket';
import { SqliteStore } from '../src/domain/db';
import type { ChatMessage } from '../src/domain/types';
import { catalogEntry, mapMessageDeleted, mapMessageEdited, validateCatalogData } from '../src/domain/event-catalog';
import { supportsFeature, transportCapabilities } from '../src/transport/capabilities';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #495: a customer who edits or deletes a message must not leave the agent
// reasoning over retracted text. Transport parses MESSAGE_EDIT / REVOKE,
// the store keeps corrected history with an audit trail, and the catalog
// carries message.edited / message.deleted.

interface FakeCreds { registered: boolean; me: { id: string } }

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  constructor(creds: FakeCreds) { this.authState = { creds }; }
  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };
const PHONE = '201000000001@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const MEMBER = '201000000002@s.whatsapp.net';
const T0 = 1_700_000_000_000;

function makeClient() {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-edit-'));
  const edits: Array<{ event: WhatsAppMessageEditEvent; historical?: boolean }> = [];
  const deletes: Array<{ event: WhatsAppMessageDeleteEvent; historical?: boolean }> = [];
  const messages: ChatMessage[] = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onMessage: (message) => { messages.push(message); },
    onMessageEdit: (event, metadata) => { edits.push({ event, historical: metadata?.historical }); },
    onMessageDelete: (event, metadata) => { deletes.push({ event, historical: metadata?.historical }); },
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {},
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 },
  });
  return { client, sockets, edits, deletes, messages, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started() {
  const ctx = makeClient();
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

function inbound(id: string, text: string, extra: Partial<WAMessage> = {}): WAMessage {
  return {
    key: { id, remoteJid: PHONE, fromMe: false },
    message: { conversation: text },
    messageTimestamp: Math.floor(T0 / 1000),
    pushName: 'Customer',
    ...extra,
  };
}

describe('Baileys edit/delete transport (#495)', () => {
  it('delivers MESSAGE_EDIT from messages.update with the corrected text', async () => {
    const { sock, edits, messages, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.update', [{
        key: { id: 'm-1', remoteJid: PHONE, fromMe: false },
        update: {
          message: { editedMessage: { message: { conversation: 'corrected text' } } },
          messageTimestamp: Math.floor(T0 / 1000) + 60,
        },
      }]);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.event).toMatchObject({
        chatId: PHONE, messageId: 'm-1', text: 'corrected text', editedAt: T0 + 60_000, fromMe: false,
      });
      expect(messages).toHaveLength(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('delivers REVOKE from messages.update as a delete, not a status', async () => {
    const { sock, deletes, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.update', [{
        key: { id: 'm-2', remoteJid: PHONE, fromMe: false },
        update: {
          message: null,
          messageStubType: proto.WebMessageInfo.StubType.REVOKE,
          key: { id: 'proto-1', remoteJid: PHONE, fromMe: false },
        },
      }]);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.event).toMatchObject({ chatId: PHONE, messageId: 'm-2', fromMe: false });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('treats an editedMessage upsert as an edit of the original, never a new bubble', async () => {
    const { sock, edits, messages, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'm-3', remoteJid: PHONE, fromMe: false },
          message: {
            editedMessage: {
              message: {
                protocolMessage: {
                  type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                  key: { id: 'm-3', remoteJid: PHONE, fromMe: false },
                  editedMessage: { extendedTextMessage: { text: 'edited via upsert' } },
                  timestampMs: T0 + 30_000,
                },
              },
            },
          },
          messageTimestamp: Math.floor(T0 / 1000) + 30,
        }],
      });
      expect(messages).toHaveLength(0);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.event).toMatchObject({ messageId: 'm-3', text: 'edited via upsert', editedAt: T0 + 30_000 });
      // The edit carries a materializable fallback for history-only originals.
      expect(edits[0]?.event.fallbackMessage?.text).toBe('edited via upsert');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('treats a raw REVOKE protocolMessage upsert as a delete', async () => {
    const { sock, deletes, messages, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'proto-9', remoteJid: PHONE, fromMe: false },
          message: {
            protocolMessage: {
              type: proto.Message.ProtocolMessage.Type.REVOKE,
              key: { id: 'm-4', remoteJid: PHONE, fromMe: false },
            },
          },
          messageTimestamp: Math.floor(T0 / 1000) + 10,
        }],
      });
      expect(messages).toHaveLength(0);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.event).toMatchObject({ messageId: 'm-4', deletedAt: T0 + 10_000 });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('attributes a group edit to its participant', async () => {
    const { sock, edits, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.update', [{
        key: { id: 'g-1', remoteJid: GROUP, fromMe: false, participant: MEMBER },
        update: {
          message: { editedMessage: { message: { conversation: 'group corrected' } } },
          messageTimestamp: Math.floor(T0 / 1000) + 5,
        },
      }]);
      // Group attribution canonicalizes the participant asynchronously.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(edits[0]?.event).toMatchObject({ chatId: GROUP, messageId: 'g-1', sender: MEMBER, text: 'group corrected' });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('applies edits the owner made from their own phone', async () => {
    const { sock, edits, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.update', [{
        key: { id: 'own-1', remoteJid: PHONE, fromMe: true },
        update: {
          message: { editedMessage: { message: { conversation: 'owner corrected' } } },
          messageTimestamp: Math.floor(T0 / 1000) + 5,
        },
      }]);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.event.fromMe).toBe(true);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('still delivers normal messages and own-message statuses unchanged', async () => {
    const { sock, messages, edits, deletes, client, cleanup } = await started();
    try {
      await sock.ev.emit('messages.upsert', { type: 'notify', messages: [inbound('m-5', 'hello')] });
      expect(messages).toHaveLength(1);
      expect(messages[0]?.text).toBe('hello');
      expect(edits).toHaveLength(0);
      expect(deletes).toHaveLength(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

function storedMessage(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, chatId: PHONE, sender: PHONE, senderName: 'Customer', text,
    timestamp: T0, isFromMe: false, type: 'text', status: 'delivered', ...extra,
  };
}

describe('message edit/delete store (#495)', () => {
  it('corrects the stored text and keeps the prior text in the audit trail only', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'original price 100'));
    const result = store.applyMessageEdit(PHONE, 'm-1', { text: 'corrected price 90', editedAt: T0 + 1000, actor: PHONE });
    expect(result.applied).toBe(true);
    const message = store.getMessage(PHONE, 'm-1');
    expect(message?.text).toBe('corrected price 90');
    expect(message?.editedAt).toBe(T0 + 1000);
    expect(message?.editCount).toBe(1);
    const history = store.getMessageEditHistory(PHONE, 'm-1');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: 'edit', previousText: 'original price 100', newText: 'corrected price 90' });
  });

  it('chains edit-of-edit through the audit trail', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'v1'));
    store.applyMessageEdit(PHONE, 'm-1', { text: 'v2', editedAt: T0 + 1000, actor: PHONE });
    store.applyMessageEdit(PHONE, 'm-1', { text: 'v3', editedAt: T0 + 2000, actor: PHONE });
    const message = store.getMessage(PHONE, 'm-1');
    expect(message?.text).toBe('v3');
    expect(message?.editCount).toBe(2);
    expect(store.getMessageEditHistory(PHONE, 'm-1').map((row) => row.previousText)).toEqual(['v1', 'v2']);
  });

  it('tombstones a deleted message: text emptied, original retained in audit', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'retracted secret'));
    const result = store.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 1000, actor: PHONE });
    expect(result.applied).toBe(true);
    const message = store.getMessage(PHONE, 'm-1');
    expect(message?.text).toBe('');
    expect(message?.deletedAt).toBe(T0 + 1000);
    const history = store.getMessageEditHistory(PHONE, 'm-1');
    expect(history[0]).toMatchObject({ kind: 'delete', previousText: 'retracted secret' });
    // Idempotent: a second revoke changes nothing.
    expect(store.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 2000, actor: PHONE }).applied).toBe(false);
    expect(store.getMessageEditHistory(PHONE, 'm-1')).toHaveLength(1);
  });

  it('ignores an edit that arrives after the delete', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'gone soon'));
    store.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 1000, actor: PHONE });
    expect(store.applyMessageEdit(PHONE, 'm-1', { text: 'zombie', editedAt: T0 + 2000, actor: PHONE }).applied).toBe(false);
    expect(store.getMessage(PHONE, 'm-1')?.text).toBe('');
  });

  it('refuses a correction from someone other than the original sender', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'mine'));
    const result = store.applyMessageEdit(PHONE, 'm-1', { text: 'spoofed', editedAt: T0 + 1000, actor: MEMBER });
    expect(result.applied).toBe(false);
    expect(store.getMessage(PHONE, 'm-1')?.text).toBe('mine');
    expect(store.getMessageEditHistory(PHONE, 'm-1')).toHaveLength(0);
  });

  it('buffers a correction for an unknown id and applies it when the original lands', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const early = store.applyMessageEdit(PHONE, 'm-9', { text: 'corrected early', editedAt: T0 + 1000, actor: PHONE });
    expect(early.applied).toBe(false);
    expect(early.buffered).toBe(true);
    const saved = store.saveMessage(storedMessage('m-9', 'stale original'));
    expect(saved.correction?.kind).toBe('edit');
    expect(store.getMessage(PHONE, 'm-9')?.text).toBe('corrected early');
    expect(store.getMessage(PHONE, 'm-9')?.editedAt).toBe(T0 + 1000);
  });

  it('buffers a delete for an unknown id and tombstones on arrival', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.applyMessageDelete(PHONE, 'm-10', { deletedAt: T0 + 1000, actor: PHONE });
    const saved = store.saveMessage(storedMessage('m-10', 'never seen live'));
    expect(saved.correction?.kind).toBe('delete');
    expect(store.getMessage(PHONE, 'm-10')?.deletedAt).toBe(T0 + 1000);
    expect(store.getMessage(PHONE, 'm-10')?.text).toBe('');
  });

  it('updates the chat preview when the latest message is edited or deleted', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'first'));
    store.saveMessage(storedMessage('m-2', 'latest words', { timestamp: T0 + 500 }));
    expect(store.getChat(PHONE)?.lastMessage).toBe('latest words');
    store.applyMessageEdit(PHONE, 'm-2', { text: 'latest corrected', editedAt: T0 + 1000, actor: PHONE });
    expect(store.getChat(PHONE)?.lastMessage).toBe('latest corrected');
    store.applyMessageDelete(PHONE, 'm-2', { deletedAt: T0 + 2000, actor: PHONE });
    expect(store.getChat(PHONE)?.lastMessage).not.toContain('latest');
  });

  it('reconstructs history as of a timestamp from the audit trail', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'as first sent'));
    store.applyMessageEdit(PHONE, 'm-1', { text: 'as corrected', editedAt: T0 + 1000, actor: PHONE });
    store.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 2000, actor: PHONE });
    const beforeEdit = store.getMessages(PHONE, 10, T0 + 500);
    expect(beforeEdit[0]?.text).toBe('as first sent');
    expect(beforeEdit[0]?.deletedAt).toBeUndefined();
    const afterEdit = store.getMessages(PHONE, 10, T0 + 1500);
    expect(afterEdit[0]?.text).toBe('as corrected');
    expect(afterEdit[0]?.deletedAt).toBeUndefined();
    const afterDelete = store.getMessages(PHONE, 10, T0 + 2500);
    expect(afterDelete[0]?.text).toBe('');
    expect(afterDelete[0]?.deletedAt).toBe(T0 + 2000);
    // Live reads always show current truth.
    expect(store.getMessages(PHONE, 10)[0]?.deletedAt).toBe(T0 + 2000);
  });

  it('expires pending drafts that answer or quote the corrected message', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    store.saveMessage(storedMessage('m-1', 'question'));
    store.saveMessage(storedMessage('m-2', 'quoting the question', {
      timestamp: T0 + 100, replyToId: 'm-1',
      quotedMessage: { id: 'm-1', sender: PHONE, text: 'question' },
    }));
    const draft = (id: string, incoming: string) => store.saveDraft({
      id, chatId: PHONE, incomingMessageId: incoming, incomingText: 'x',
      proposedReply: 'answer', reasoning: 'r', confidence: 1, status: 'pending', createdAt: T0 + 200,
    });
    draft('d-1', 'm-1');
    draft('d-2', 'm-2');
    draft('d-3', 'unrelated');
    const expired = store.expireDraftsForAnsweredMessage(PHONE, 'm-1');
    expect(expired.toSorted()).toEqual(['d-1', 'd-2']);
    expect(store.getDraft('d-1')?.status).toBe('expired');
    expect(store.getDraft('d-3')?.status).toBe('pending');
  });
});

describe('edit/delete catalog and capability (#495)', () => {
  it('defines message.edited with corrected text only and message.deleted without any text', () => {
    const edited = catalogEntry('message.edited');
    expect(edited.sources).toEqual(['baileys']);
    expect(validateCatalogData('message.edited', {
      chatId: PHONE, messageId: 'm-1', text: 'corrected', editedAt: T0, editCount: 1,
    }).ok).toBe(true);
    const deleted = catalogEntry('message.deleted');
    expect(deleted.fields.some((field) => field.name === 'text')).toBe(false);
    expect(mapMessageDeleted({ chatId: PHONE, messageId: 'm-1', deletedAt: T0 }).data)
      .toEqual({ chatId: PHONE, messageId: 'm-1', deletedAt: T0 });
    expect(mapMessageEdited({ chatId: PHONE, messageId: 'm-1', text: 'corrected', editedAt: T0, editCount: 2 }).data)
      .toMatchObject({ text: 'corrected', editCount: 2 });
  });

  it('declares message-edit-awareness honestly per transport', () => {
    expect(supportsFeature(transportCapabilities('baileys'), 'message-edit-awareness')).toBe(true);
    expect(supportsFeature(transportCapabilities('meta-cloud'), 'message-edit-awareness')).toBe(false);
  });
});

function extractPromptText(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    const first: unknown = contents[0];
    if (typeof first === 'object' && first !== null && 'parts' in first && Array.isArray(first.parts)) {
      const part: unknown = first.parts[0];
      if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') {
        return part.text;
      }
    }
  }
  return JSON.stringify(contents);
}

function promptCapturingAgent(memory: MemoryStore): { agent: ModeratorAgent; prompt: () => string } {
  let captured = '';
  const client = new GeminiClient({ apiKey: 'test-key' });
  client.generateContent = async (contents) => {
    captured = extractPromptText(contents);
    return {
      text: JSON.stringify({
        action: 'reply', intent: 'general', replyText: 'ok', reasoning: 'r', confidence: 0.9,
      }),
    };
  };
  return { agent: new ModeratorAgent(llmProviderFromGeminiStub(client), memory), prompt: () => captured };
}

describe('model context after edit/delete (#495)', () => {
  it('shows corrected text with an edited marker and never the superseded text', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-context-1') });
    memory.addMessage(storedMessage('m-1', 'the price is 100'));
    memory.applyMessageEdit(PHONE, 'm-1', { text: 'the price is 90', editedAt: T0 + 1000, actor: PHONE });
    const { agent, prompt } = promptCapturingAgent(memory);
    await agent.processInboundMessage(storedMessage('m-2', 'so how much?', { timestamp: T0 + 2000 }));
    expect(prompt()).toContain('the price is 90');
    expect(prompt()).toContain('(معدّلة)');
    expect(prompt()).not.toContain('the price is 100');
  });

  it('shows a deleted message as a marker with no content', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-context-2') });
    memory.addMessage(storedMessage('m-1', 'retracted secret words'));
    memory.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 1000, actor: PHONE });
    const { agent, prompt } = promptCapturingAgent(memory);
    await agent.processInboundMessage(storedMessage('m-2', 'did you see it?', { timestamp: T0 + 2000 }));
    expect(prompt()).toContain('[رسالة محذوفة]');
    expect(prompt()).not.toContain('retracted secret words');
  });

  it('resolves a quoted deleted message fresh: marker only, no retracted content', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-context-3') });
    memory.addMessage(storedMessage('m-1', 'quoted then retracted'));
    memory.applyMessageDelete(PHONE, 'm-1', { deletedAt: T0 + 1000, actor: PHONE });
    const { agent, prompt } = promptCapturingAgent(memory);
    await agent.processInboundMessage(storedMessage('m-2', 'about that one', {
      timestamp: T0 + 2000, replyToId: 'm-1',
      // The embedded copy still carries the stale text; the store wins.
      quotedMessage: { id: 'm-1', sender: PHONE, text: 'quoted then retracted' },
    }));
    expect(prompt()).toContain('[رسالة محذوفة]');
    expect(prompt()).not.toContain('quoted then retracted');
  });

  it('resolves a quoted edited message to its corrected text', async () => {
    const memory = new MemoryStore({ dataDir: testDataDir('edit-context-4') });
    memory.addMessage(storedMessage('m-1', 'meet at 5'));
    memory.applyMessageEdit(PHONE, 'm-1', { text: 'meet at 6', editedAt: T0 + 1000, actor: PHONE });
    const { agent, prompt } = promptCapturingAgent(memory);
    await agent.processInboundMessage(storedMessage('m-2', 'confirmed', {
      timestamp: T0 + 2000, replyToId: 'm-1',
      quotedMessage: { id: 'm-1', sender: PHONE, text: 'meet at 5' },
    }));
    expect(prompt()).toContain('meet at 6');
    expect(prompt()).not.toContain('meet at 5');
  });
});
