import { describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import {
  contactRetrievalDepsFromMemoryStore,
  createContactRetrieval,
} from '../src/crm/contact-retrieval';
import type { ChatMessage } from '../src/domain/types';

const AHMED = '201001234567@s.whatsapp.net';
const PUSH_ONLY = '201099887766@s.whatsapp.net';
const UNKNOWN_LID = '998877665544@lid';
const GROUP_A = '120363000000000001@g.us';

let seq = 0;
function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'chatId' | 'sender' | 'timestamp'>): ChatMessage {
  seq += 1;
  return {
    id: `p${seq}`,
    text: `text ${seq}`,
    isFromMe: false,
    type: 'text',
    ...partial,
  };
}

function seed(): MemoryStore {
  const store = new MemoryStore({ dbPath: ':memory:' });
  // A dossier name outranks everything else.
  store.saveDossier({ chatId: AHMED, name: 'أحمد سمير', phone: '+201001234567', stage: 'customer', facts: [], commitments: [], updatedAt: 100 });
  store.saveChat({ id: AHMED, name: 'أحمد سمير', unreadCount: 0, isGroup: false, agentMode: 'autopilot', lastTimestamp: 1000 });
  store.addMessage(msg({ chatId: AHMED, sender: AHMED, senderName: 'Ahmed push', timestamp: 1000 }));
  // A chat whose name came from the address book, then a message with a different push name.
  store.saveChat({ id: PUSH_ONLY, name: 'Sara From Chat', unreadCount: 0, isGroup: false, agentMode: 'autopilot', lastTimestamp: 900 });
  store.addMessage(msg({ chatId: PUSH_ONLY, sender: PUSH_ONLY, senderName: 'Sara push', timestamp: 900 }));
  // A LID sender with nothing else known about it: no dossier, no chat record, no push name.
  store.saveChat({ id: GROUP_A, name: 'Support', unreadCount: 1, isGroup: true, agentMode: 'autopilot', lastTimestamp: 800 });
  store.addMessage(msg({ chatId: GROUP_A, sender: UNKNOWN_LID, timestamp: 800 }));
  return store;
}

function retrieval(store: MemoryStore) {
  return createContactRetrieval(contactRetrievalDepsFromMemoryStore(store));
}

/** #1187: a name is only worth showing if the reader can tell where it came from. */
describe('#1187 name provenance', () => {
  test('a dossier name reports its source', async () => {
    const res = await retrieval(seed()).resolveContact(AHMED);
    expect(res.candidates[0]?.name).toBe('أحمد سمير');
    expect(res.candidates[0]?.nameSource).toBe('dossier');
  });

  test('a later push name does not replace a saved chat name', async () => {
    const store = seed();
    expect(store.getChat(PUSH_ONLY)?.name).toBe('Sara From Chat');
    const res = await retrieval(store).resolveContact(PUSH_ONLY);
    expect(res.candidates[0]?.name).toBe('Sara From Chat');
    expect(res.candidates[0]?.nameSource).toBe('chat');
  });

  test('a chat named only by a push name reports push_name, not chat', async () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    const fresh = '201077766655@s.whatsapp.net';
    store.addMessage(msg({ chatId: fresh, sender: fresh, senderName: 'Nour', timestamp: 100 }));
    const res = await retrieval(store).resolveContact(fresh);
    expect(res.candidates[0]?.name).toBe('Nour');
    expect(res.candidates[0]?.nameSource).toBe('push_name');
  });

  test('a group is never named after a participant push name', () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    store.addMessage(msg({ chatId: GROUP_A, sender: AHMED, senderName: 'Ahmed push', timestamp: 100 }));
    expect(store.getChat(GROUP_A)?.name).not.toBe('Ahmed push');
  });

  test('an unmapped LID reports lid-unmapped and never renders as a phone number', async () => {
    const res = await retrieval(seed()).resolveContact(UNKNOWN_LID);
    const candidate = res.candidates[0];
    expect(candidate?.chatId).toBe(UNKNOWN_LID);
    expect(candidate?.nameSource).toBe('lid-unmapped');
    expect(candidate?.name).toBe(UNKNOWN_LID);
    expect(candidate?.name).not.toMatch(/^\+\d/);
    expect(candidate?.name).not.toBe('998877665544');
  });

  test('chat entries carry the source of their name', async () => {
    const res = await retrieval(seed()).getContactChats(AHMED);
    if (!res.ok) throw new Error(`expected chats, got ${res.code}`);
    const direct = res.chats.find((chat) => chat.chatId === AHMED);
    expect(direct?.nameSource).toBe('chat');
    expect(res.chats.every((chat) => chat.nameSource !== undefined)).toBe(true);
  });
});
