import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CrmStore } from '../src/crm/crm-store';
import { ChatwootStore } from '../src/integrations/chatwoot/chatwoot-store';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';

const T0 = 1_700_000_000_000;
const noJitter = () => 0.5;
const CHAT = '201001234567@s.whatsapp.net';

interface FakeMessage { id: number; conversationId: number; content: string; messageType: string; senderId: number }
interface FakeConversation { id: number; contactId: number; inboxId: number; sourceId: string; status: string }
interface FakeContact { id: number; name: string; phone: string; identifier: string }

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function strField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value : '';
}

function makeFakeChatwoot() {
  const contacts: FakeContact[] = [];
  const conversations: FakeConversation[] = [];
  const messages: FakeMessage[] = [];
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let nextContact = 1;
  let nextConversation = 100;
  let nextMessage = 1000;
  let failMode: { status: number; times: number } | undefined;

  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body: Record<string, unknown> = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    calls.push({ method, path: url.pathname, body });
    if (failMode && failMode.times > 0) {
      failMode.times -= 1;
      return new Response('boom', { status: failMode.status, headers: failMode.status === 429 ? { 'retry-after': '120' } : {} });
    }
    const path = url.pathname;
    if (method === 'GET' && path.endsWith('/inboxes')) return jsonResponse({ payload: [{ id: 2, name: 'WhatsApp' }] });
    if (method === 'GET' && path.endsWith('/contacts/search')) {
      const q = url.searchParams.get('q') ?? '';
      return jsonResponse({ payload: contacts.filter((c) => c.phone.includes(q) || c.identifier.includes(q)) });
    }
    if (method === 'POST' && path.endsWith('/contacts')) {
      const contact: FakeContact = { id: nextContact++, name: strField(body, 'name'), phone: strField(body, 'phone_number'), identifier: strField(body, 'identifier') };
      contacts.push(contact);
      return jsonResponse({ payload: { contact: { id: contact.id } } });
    }
    const contactConvs = path.match(/\/contacts\/(\d+)\/conversations$/);
    if (method === 'GET' && contactConvs) {
      return jsonResponse({ payload: conversations.filter((c) => c.contactId === Number(contactConvs[1])) });
    }
    if (method === 'POST' && path.endsWith('/conversations')) {
      const conv: FakeConversation = { id: nextConversation++, contactId: Number(body.contact_id), inboxId: Number(body.inbox_id), sourceId: strField(body, 'source_id'), status: 'open' };
      conversations.push(conv);
      return jsonResponse({ id: conv.id });
    }
    const msgCreate = path.match(/\/conversations\/(\d+)\/messages$/);
    if (method === 'POST' && msgCreate) {
      const msg: FakeMessage = { id: nextMessage++, conversationId: Number(msgCreate[1]), content: strField(body, 'content'), messageType: strField(body, 'message_type'), senderId: 99 };
      messages.push(msg);
      return jsonResponse({ id: msg.id, sender: { id: 99, type: 'user' } });
    }
    const toggle = path.match(/\/conversations\/(\d+)\/toggle_status$/);
    if (method === 'POST' && toggle) {
      const conv = conversations.find((c) => c.id === Number(toggle[1]));
      if (conv) conv.status = strField(body, 'status') || 'open';
      return jsonResponse({ payload: { current_status: conv?.status } });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;

  return {
    fetchImpl, contacts, conversations, messages, calls,
    failNext(status: number, times: number) { failMode = { status, times }; },
    clearFail() { failMode = undefined; },
  };
}

function makeBridge(overrides: { token?: string } = {}) {
  const db = new Database(':memory:');
  const store = new ChatwootStore(db);
  const fake = makeFakeChatwoot();
  store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 }, T0);
  const bridge = new ChatwootBridge({
    store,
    apiToken: overrides.token ?? ['cw', 'token', 'test'].join('-'),
    webhookSecret: ['cw', 'hook', 'secret'].join('-'),
    fetchImpl: fake.fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'Test Customer',
    getDelivery: () => undefined,
    setChatMode: () => undefined,
    expireHeldDrafts: () => [],
  });
  return { db, store, fake, bridge };
}

function received(bridge: ChatwootBridge, data: Record<string, unknown>, now = T0) {
  bridge.enqueueCatalogEvent({
    event: 'message.received', version: 1, occurredAt: new Date(now).toISOString(), source: 'baileys',
    chatId: CHAT, data: { chatId: CHAT, messageId: 'wamid.1', text: 'Hello there', messageType: 'text', timestamp: now, ...data },
  }, now);
}

describe('chatwoot mirror (slice 1)', () => {
  test('customer message mirrors to exactly one incoming Chatwoot message with contact + conversation created', async () => {
    const { bridge, fake } = makeBridge();
    received(bridge, {});
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.contacts[0]?.phone).toBe('+201001234567');
    expect(fake.contacts[0]?.identifier).toBe(CHAT);
    expect(fake.conversations).toHaveLength(1);
    expect(fake.conversations[0]?.inboxId).toBe(2);
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]?.messageType).toBe('incoming');
    expect(fake.messages[0]?.content).toBe('Hello there');
  });

  test('duplicate catalog emission is deduped by idempotency key', async () => {
    const { bridge, fake, store } = makeBridge();
    received(bridge, {});
    received(bridge, {});
    expect(store.health(T0).pending).toBe(1);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    expect(fake.messages).toHaveLength(1);
  });

  test('second message reuses the mapped contact and conversation (no duplicates after restart)', async () => {
    const { bridge, fake, db, store } = makeBridge();
    received(bridge, {});
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    // Restart: fresh store + bridge over the same database.
    const store2 = new ChatwootStore(db);
    const bridge2 = new ChatwootBridge({
      store: store2, apiToken: 'x', webhookSecret: 'y', fetchImpl: fake.fetchImpl,
      lookupImpl: async () => ['93.184.216.34'], contactName: () => 'Test Customer',
      getDelivery: () => undefined, setChatMode: () => undefined, expireHeldDrafts: () => [],
    });
    received(bridge2, { messageId: 'wamid.2', text: 'Second' }, T0 + 5_000);
    await bridge2.drain({ now: T0 + 6_000, random: noJitter });
    expect(fake.contacts).toHaveLength(1);
    expect(fake.conversations).toHaveLength(1);
    expect(fake.messages).toHaveLength(2);
    expect(store.getMapping(CHAT)?.conversationId).toBe(fake.conversations[0]?.id ?? -1);
  });

  test('agent reply mirrors as outgoing; chatwoot-originated sends never re-mirror (loop prevention)', async () => {
    const { bridge, fake } = makeBridge();
    received(bridge, {});
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.enqueueCatalogEvent({
      event: 'message.sent', version: 1, occurredAt: new Date(T0 + 2_000).toISOString(), source: 'crm',
      chatId: CHAT, data: { chatId: CHAT, text: 'Agent reply', status: 'accepted', messageId: 'wamid.out1', sourceKind: 'autopilot', sourceId: 'draft-1' },
    }, T0 + 2_000);
    // A send that originated in Chatwoot (reply-back) must not mirror back.
    bridge.enqueueCatalogEvent({
      event: 'message.sent', version: 1, occurredAt: new Date(T0 + 3_000).toISOString(), source: 'crm',
      chatId: CHAT, data: { chatId: CHAT, text: 'From Chatwoot', status: 'accepted', messageId: 'wamid.out2', sourceKind: 'ui', sourceId: 'chatwoot:100:1005' },
    }, T0 + 3_000);
    await bridge.drain({ now: T0 + 4_000, random: noJitter });
    const outgoing = fake.messages.filter((m) => m.messageType === 'outgoing');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.content).toBe('Agent reply');
  });

  test('Chatwoot 5xx retries on the ladder and lands once; 4xx permanent goes dead with reason', async () => {
    const { bridge, fake, store } = makeBridge();
    received(bridge, {});
    fake.failNext(503, 1);
    const first = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(first.failed).toBe(1);
    expect(fake.messages).toHaveLength(0);
    const second = await bridge.drain({ now: T0 + 1_000 + 60_000, random: noJitter });
    expect(second.delivered).toBe(1);
    expect(fake.messages).toHaveLength(1);

    received(bridge, { messageId: 'wamid.bad', text: 'Will die' }, T0 + 100_000);
    fake.failNext(422, 1);
    const dead = await bridge.drain({ now: T0 + 101_000, random: noJitter });
    expect(dead.dead).toBe(1);
    const health = store.health(T0 + 101_000);
    expect(health.dead).toBe(1);
    expect(store.listDeliveries(5).find((d) => d.state === 'dead')?.lastError).toContain('422');
  });

  test('auth failure pauses the bridge without dead-lettering; a successful test resumes it', async () => {
    const { bridge, fake, store } = makeBridge();
    received(bridge, {});
    fake.failNext(401, 1);
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.dead).toBe(0);
    const heldHealth = store.health(T0 + 1_000);
    expect(heldHealth.pending + heldHealth.failed).toBe(1);
    expect(heldHealth.dead).toBe(0);
    expect(bridge.status(T0 + 1_000).pausedReason).toBe('auth_failed');
    // While paused, drains make no network calls.
    const callsBefore = fake.calls.length;
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    expect(fake.calls.length).toBe(callsBefore);
    const probe = await bridge.testConnection(T0 + 3_000);
    expect(probe.ok).toBe(true);
    expect(bridge.status(T0 + 3_000).pausedReason).toBeUndefined();
    await bridge.drain({ now: T0 + 4_000, random: noJitter });
    expect(fake.messages).toHaveLength(1);
  });

  test('resolved conversation mirrors status; reopen on inbound reopens in Chatwoot', async () => {
    const { bridge, fake } = makeBridge();
    received(bridge, {});
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.enqueueCatalogEvent({
      event: 'conversation.status_changed', version: 1, occurredAt: new Date(T0 + 2_000).toISOString(), source: 'crm',
      chatId: CHAT, data: { chatId: CHAT, status: 'resolved' },
    }, T0 + 2_000);
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.conversations[0]?.status).toBe('resolved');
    received(bridge, { messageId: 'wamid.3', text: 'Back again' }, T0 + 4_000);
    await bridge.drain({ now: T0 + 5_000, random: noJitter });
    expect(fake.conversations[0]?.status).toBe('open');
    expect(fake.messages.at(-1)?.content).toBe('Back again');
  });

  test('disabled bridge enqueues nothing and makes zero outbound calls', async () => {
    const { bridge, fake, store } = makeBridge();
    store.saveSettings({ enabled: false, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 }, T0);
    received(bridge, {});
    expect(store.health(T0).pending).toBe(0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.calls).toHaveLength(0);
  });

  test('group and LID chats are skipped, never mirrored', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.enqueueCatalogEvent({
      event: 'message.received', version: 1, occurredAt: new Date(T0).toISOString(), source: 'baileys',
      chatId: '120363@g.us', data: { chatId: '120363@g.us', messageId: 'wamid.g1', text: 'group hi', messageType: 'text' },
    }, T0);
    expect(store.health(T0).pending).toBe(0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.calls).toHaveLength(0);
  });

  test('non-text inbound mirrors a placeholder so conversation continuity holds', async () => {
    const { bridge, fake } = makeBridge();
    received(bridge, { messageId: 'wamid.img', text: undefined, messageType: 'image' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]?.content).toContain('image');
  });

  test('mirror rides the CrmStore durable sink: enqueue is atomic with the catalog emission', () => {
    const db = new Database(':memory:');
    const crm = new CrmStore(db);
    const store = new ChatwootStore(db);
    store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 }, T0);
    const bridge = new ChatwootBridge({
      store, apiToken: 'x', webhookSecret: 'y', fetchImpl: makeFakeChatwoot().fetchImpl,
      lookupImpl: async () => ['93.184.216.34'], contactName: () => 'N',
      getDelivery: () => undefined, setChatMode: () => undefined, expireHeldDrafts: () => [],
    });
    crm.onCatalogEventDurable = (envelope) => bridge.enqueueCatalogEvent(envelope, T0);
    crm.enqueueWebhookEvent('message.received', { chatId: CHAT, messageId: 'wamid.atomic', text: 'hi', messageType: 'text' }, { now: T0, source: 'baileys' });
    expect(store.health(T0).pending).toBe(1);
  });

  test('per-chat FIFO: a retrying message is never overtaken by its successor', async () => {
    const { bridge, fake } = makeBridge();
    received(bridge, { messageId: 'wamid.first', text: 'First' });
    received(bridge, { messageId: 'wamid.second', text: 'Second' }, T0 + 1_000);
    fake.failNext(503, 1);
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    // First failed transiently; second must wait behind it.
    expect(fake.messages).toHaveLength(0);
    await bridge.drain({ now: T0 + 2_000 + 60_000, random: noJitter });
    expect(fake.messages.map((m) => m.content)).toEqual(['First', 'Second']);
  });

  test('redrive revives a dead delivery under the same id', async () => {
    const { bridge, fake, store } = makeBridge();
    received(bridge, {});
    fake.failNext(422, 1);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const dead = store.listDeliveries(5).find((d) => d.state === 'dead');
    expect(dead).toBeDefined();
    const revived = store.redrive(dead?.id ?? '', T0 + 2_000);
    expect(revived?.state).toBe('pending');
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.messages).toHaveLength(1);
  });
});
