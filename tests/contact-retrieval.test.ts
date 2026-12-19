import { describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import {
  contactRetrievalDepsFromMemoryStore,
  createContactRetrieval,
} from '../src/crm/contact-retrieval';
import type { ChatMessage } from '../src/domain/types';
import type { ContactMergeAudit } from '../src/crm/types';

const AHMED = '201001234567@s.whatsapp.net';
const AHMED_LID = '777001234567@lid';
const SARA = '201112223334@s.whatsapp.net';
const AHMED2 = '201055566677@s.whatsapp.net';
const GROUP_A = '120363000000000001@g.us';
const GROUP_B = '120363000000000002@g.us';
const GROUP_C = '120363000000000003@g.us';

let seq = 0;
function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'chatId' | 'sender' | 'timestamp'>): ChatMessage {
  seq += 1;
  return {
    id: `m${seq}`,
    text: `text ${seq}`,
    isFromMe: false,
    type: 'text',
    ...partial,
  };
}

function seed() {
  const store = new MemoryStore({ dbPath: ':memory:' });
  store.saveDossier({ chatId: AHMED, name: 'أحمد سمير', phone: '+201001234567', stage: 'customer', facts: [], commitments: [], updatedAt: 100 });
  store.saveDossier({ chatId: AHMED2, name: 'أحمد سمير', phone: '+201055566677', stage: 'lead', facts: [], commitments: [], updatedAt: 100 });
  store.saveDossier({ chatId: SARA, name: 'Sara Nour', phone: '+201112223334', stage: 'vip', facts: [], commitments: [], updatedAt: 100 });
  store.saveChat({ id: AHMED, name: 'أحمد سمير', unreadCount: 2, isGroup: false, agentMode: 'autopilot', lastTimestamp: 1000 });
  store.saveChat({ id: GROUP_A, name: 'عملاء VIP', unreadCount: 5, isGroup: true, agentMode: 'autopilot', lastTimestamp: 5000 });
  store.saveChat({ id: GROUP_B, name: 'Support', unreadCount: 0, isGroup: true, agentMode: 'autopilot', lastTimestamp: 4000 });
  store.saveChat({ id: GROUP_C, name: 'Silent Group', unreadCount: 1, isGroup: true, agentMode: 'autopilot', lastTimestamp: 6000 });

  store.addMessage(msg({ chatId: AHMED, sender: AHMED, senderName: 'Ahmed Samir', timestamp: 1000, text: 'direct hello' }));
  store.addMessage(msg({ chatId: AHMED, sender: 'me', timestamp: 1100, isFromMe: true, text: 'owner reply' }));
  store.addMessage(msg({ chatId: GROUP_A, sender: AHMED, senderName: 'Ahmed Samir', timestamp: 5000, text: 'group a latest' }));
  store.addMessage(msg({ chatId: GROUP_A, sender: SARA, senderName: 'Sara Nour', timestamp: 4500, text: 'sara in group a' }));
  store.addMessage(msg({ chatId: GROUP_B, sender: AHMED_LID, senderName: 'Ahmed S.', timestamp: 4000, text: 'lid in group b' }));
  store.addMessage(msg({ chatId: GROUP_C, sender: SARA, senderName: 'Sara Nour', timestamp: 6000, text: 'sara only group' }));
  return store;
}

function retrieval(store: MemoryStore, extra: Partial<Parameters<typeof contactRetrievalDepsFromMemoryStore>[1]> = {}) {
  return createContactRetrieval(contactRetrievalDepsFromMemoryStore(store, extra));
}

describe('#582 contact resolution', () => {
  test('resolves Arabic-Indic and formatted phone variants to the canonical contact', async () => {
    const r = retrieval(seed());
    for (const q of ['٠١٠٠١٢٣٤٥٦٧', '+20 100 123 4567', '0100-123-4567', AHMED]) {
      const res = await r.resolveContact(q);
      expect(res.candidates[0]?.chatId).toBe(AHMED);
      expect(res.candidates[0]?.matchReason).toBe(q === AHMED ? 'jid' : 'phone');
      expect(res.candidates[0]?.confidence).toBe(1);
      expect(res.ambiguous).toBe(false);
    }
  });

  test('partial Arabic and Latin names match; ambiguous names return ranked candidates, never a guess', async () => {
    const r = retrieval(seed());
    const arabic = await r.resolveContact('احمد');
    expect(arabic.candidates.map((c) => c.chatId)).toContain(AHMED);
    expect(arabic.candidates.map((c) => c.chatId)).toContain(AHMED2);
    expect(arabic.ambiguous).toBe(true);

    const latin = await r.resolveContact('sara');
    expect(latin.candidates[0]?.chatId).toBe(SARA);
    expect(latin.ambiguous).toBe(false);
  });

  test('unknown and group queries return typed empty reasons', async () => {
    const r = retrieval(seed());
    expect((await r.resolveContact('nobody-here')).reason).toBe('no_match');
    expect((await r.resolveContact('  ')).reason).toBe('empty_query');
    expect((await r.resolveContact(GROUP_A)).reason).toBe('group_jid');
  });

  test('LID-only sender resolves by LID and by push name without a dossier', async () => {
    const r = retrieval(seed());
    const byLid = await r.resolveContact(AHMED_LID);
    expect(byLid.candidates[0]?.chatId).toBe(AHMED_LID);
    expect(byLid.candidates[0]?.matchReason).toBe('lid');
    expect(byLid.candidates[0]?.hasDossier).toBe(false);
    expect(byLid.candidates[0]?.nameSource).toBe('push_name');

    const byName = await r.resolveContact('Ahmed S.');
    expect(byName.candidates.map((c) => c.chatId)).toContain(AHMED_LID);
  });

  test('directory component unifies LID and phone aliases into one identity', async () => {
    const store = seed();
    const directory = new ContactIdentityDirectory({
      verifyEvidence: () => true,
    });
    directory.observeAlias({ brandId: 'default', jid: AHMED });
    directory.observeAlias({ brandId: 'default', jid: AHMED_LID });
    directory.verifyAliasRelationship({
      brandId: 'default', primaryJid: AHMED, relatedJid: AHMED_LID,
      source: 'owner_verified', evidenceRef: 'owner-check-582',
    });
    const r = retrieval(store, { directory, brandId: 'default' });
    const res = await r.resolveContact(AHMED_LID);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]?.chatId).toBe(AHMED);
    expect(res.candidates[0]?.aliases).toContain(AHMED_LID);
    const chats = await r.getContactChats(AHMED_LID);
    expect(chats.ok).toBe(true);
    if (chats.ok) {
      expect(chats.chats.map((c) => c.chatId)).toContain(GROUP_B);
    }
    directory.close();
  });

  test('merged source resolves to the #424 survivor', async () => {
    const store = seed();
    const merges: ContactMergeAudit[] = [{
      id: 'merge-1', survivorChatId: AHMED, sourceChatId: AHMED2,
      canonicalDigits: '201001234567', actor: 'owner', fieldDecisions: [],
      counts: {}, sourceSnapshot: {}, createdAt: 200,
    }];
    const deps = contactRetrievalDepsFromMemoryStore(store, {});
    deps.listContactMerges = () => merges;
    const r = createContactRetrieval(deps);
    const res = await r.resolveContact(AHMED2);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]?.chatId).toBe(AHMED);
    expect(res.candidates[0]?.aliases).toContain(AHMED2);
  });
});

describe('#582 contact chats and last interaction', () => {
  test('contact chats include direct + groups sent in, exclude silent membership', async () => {
    const r = retrieval(seed());
    const res = await r.getContactChats(AHMED);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ids = res.chats.map((c) => c.chatId);
    expect(ids).toContain(AHMED);
    expect(ids).toContain(GROUP_A);
    expect(ids).not.toContain(GROUP_C);
    const group = res.chats.find((c) => c.chatId === GROUP_A);
    expect(group?.isGroup).toBe(true);
    expect(group?.contactMessageCount).toBe(1);
    expect(group?.unreadCount).toBeGreaterThan(0);
    expect(group?.conversationStatus).toBe('open');
    expect(group?.lastMessage?.textProvenance).toBe('customer');
  });

  test('keyset pagination is stable: pages union to the full set without duplicates', async () => {
    const store = seed();
    store.saveChat({ id: '120363000000000004@g.us', name: 'G4', unreadCount: 0, isGroup: true, agentMode: 'autopilot', lastTimestamp: 3000 });
    store.addMessage(msg({ chatId: '120363000000000004@g.us', sender: AHMED, timestamp: 3000, text: 'g4' }));
    const r = retrieval(store);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await r.getContactChats(AHMED, { limit: 2, cursor });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      seen.push(...res.chats.map((c) => c.chatId));
      cursor = res.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.toSorted()).toEqual([AHMED, GROUP_A, '120363000000000004@g.us'].toSorted());

    const bad = await r.getContactChats(AHMED, { cursor: 'not-a-cursor' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('invalid_cursor');
  });

  test('last interaction picks the newer group message, then the newer outbound direct reply', async () => {
    const store = seed();
    const r = retrieval(store);
    const first = await r.getLastInteraction(AHMED);
    expect(first.ok).toBe(true);
    if (first.ok && first.interaction) {
      expect(first.interaction.chatId).toBe(GROUP_A);
      expect(first.interaction.direction).toBe('inbound');
      expect(first.interaction.contextRef).toEqual({ chatId: GROUP_A, messageId: first.interaction.messageId });
    } else {
      throw new Error('expected a last interaction');
    }
    store.addMessage(msg({ chatId: AHMED, sender: 'me', timestamp: 9000, isFromMe: true, text: 'newer owner reply' }));
    const second = await r.getLastInteraction(AHMED);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.interaction?.chatId).toBe(AHMED);
      expect(second.interaction?.direction).toBe('outbound');
      expect(second.interaction?.textProvenance).toBe('owner');
    }
  });

  test('ambiguous contact reference is refused with candidates; unknown is typed not-found', async () => {
    const r = retrieval(seed());
    const ambiguous = await r.getContactChats('أحمد سمير');
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe('ambiguous_contact');
      expect(ambiguous.candidates?.length).toBe(2);
    }
    const missing = await r.getLastInteraction('201999999999@s.whatsapp.net');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('contact_not_found');
  });

  test('sender index migration v11 is applied and the index exists', () => {
    const store = seed();
    const sqlite = store.getSqliteStore();
    const activity = sqlite.listSenderChatActivity([AHMED]);
    expect(activity.map((a) => a.chatId)).toContain(GROUP_A);
    const latest = sqlite.getLatestMessageForContact([AHMED], [AHMED]);
    expect(latest?.chatId).toBe(GROUP_A);
  });
});
