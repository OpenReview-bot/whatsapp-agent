import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';
const SECRET = ['cw', 'hook', 'secret'].join('-');

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function sign(body: string, timestamp: number, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function makeBridge(opts: { sendText?: (chatId: string, text: string) => Promise<{ messageId: string }> } = {}) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const sent: { chatId: string; text: string }[] = [];
  let n = 0;
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: opts.sendText ?? (async (chatId, text) => {
      sent.push({ chatId, text });
      return { messageId: `wamid.reply${++n}` };
    }),
  });
  const modes: { chatId: string; mode: string }[] = [];
  const expired: string[] = [];
  const store = memory.getChatwootStore();
  store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100 }, T0);
  const bridge = new ChatwootBridge({
    store,
    apiToken: 'x',
    webhookSecret: SECRET,
    fetchImpl: async () => new Response('{}', { status: 200 }),
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'N',
    getDelivery: () => delivery,
    setChatMode: (chatId, mode) => { modes.push({ chatId, mode }); memory.setChatMode(chatId, mode); },
    expireHeldDrafts: (chatId) => { expired.push(chatId); return memory.expireHeldDraftsForChat(chatId); },
  });
  return { memory, bridge, store, sent, modes, expired, delivery };
}

function agentReplyBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'message_created',
    id: 5001,
    content: 'Human agent reply',
    message_type: 'outgoing',
    private: false,
    sender: { id: 42, type: 'user', name: 'Agent A' },
    conversation: { id: 100, inbox_id: 2 },
    account: { id: 1 },
    ...overrides,
  });
}

function headers(body: string, now = T0, delivery = 'delivery-1'): Record<string, string> {
  const ts = Math.floor(now / 1000);
  return {
    'x-chatwoot-signature': sign(body, ts),
    'x-chatwoot-timestamp': String(ts),
    'x-chatwoot-delivery': delivery,
  };
}

describe('chatwoot reply-back webhook', () => {
  test('valid agent reply is delivered to WhatsApp through the send ledger and stands the chat down to human', async () => {
    const { bridge, sent, modes, memory } = makeBridge();
    const body = agentReplyBody();
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.status).toBe(200);
    expect(result.outcome).toBe('sent');
    expect(sent).toEqual([{ chatId: CHAT, text: 'Human agent reply' }]);
    expect(modes).toEqual([{ chatId: CHAT, mode: 'human' }]);
    expect(memory.getChat(CHAT)?.agentMode ?? 'human').toBe('human');
  });

  test('bad signature fails closed: 401 and no WhatsApp send', async () => {
    const { bridge, sent } = makeBridge();
    const body = agentReplyBody();
    const bad = headers(body);
    bad['x-chatwoot-signature'] = sign(body, Math.floor(T0 / 1000), 'wrong-secret');
    const result = await bridge.handleWebhook(body, bad, T0);
    expect(result.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test('stale timestamp is rejected as a replay', async () => {
    const { bridge, sent } = makeBridge();
    const body = agentReplyBody();
    const result = await bridge.handleWebhook(body, headers(body, T0 - 600_000), T0);
    expect(result.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test('duplicate delivery id is deduped: the reply is sent once', async () => {
    const { bridge, sent } = makeBridge();
    const body = agentReplyBody();
    const first = await bridge.handleWebhook(body, headers(body), T0);
    const second = await bridge.handleWebhook(body, headers(body), T0);
    expect(first.outcome).toBe('sent');
    expect(second.outcome).toBe('duplicate');
    expect(sent).toHaveLength(1);
  });

  test('our own mirrored outgoing message coming back via webhook never loops', async () => {
    const { bridge, store, sent } = makeBridge();
    // Message 5001 was created by the mirror itself (recorded at mirror time).
    store.recordMessageMapping('wamid.ours', 5001, CHAT, 'mirror', T0);
    const body = agentReplyBody();
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('ignored');
    expect(sent).toHaveLength(0);
  });

  test('incoming (customer-side) and private-note events are ignored', async () => {
    const { bridge, sent } = makeBridge();
    const incoming = agentReplyBody({ message_type: 'incoming', sender: { id: 7, type: 'contact' } });
    expect((await bridge.handleWebhook(incoming, headers(incoming, T0, 'd-in'), T0)).outcome).toBe('ignored');
    const note = agentReplyBody({ private: true });
    expect((await bridge.handleWebhook(note, headers(note, T0, 'd-note'), T0)).outcome).toBe('ignored');
    expect(sent).toHaveLength(0);
  });

  test('unmapped conversation and wrong inbox are ignored, never guessed', async () => {
    const { bridge, sent } = makeBridge();
    const unmapped = agentReplyBody({ conversation: { id: 999, inbox_id: 2 } });
    expect((await bridge.handleWebhook(unmapped, headers(unmapped, T0, 'd-unmapped'), T0)).outcome).toBe('ignored');
    const wrongInbox = agentReplyBody({ conversation: { id: 100, inbox_id: 77 } });
    expect((await bridge.handleWebhook(wrongInbox, headers(wrongInbox, T0, 'd-inbox'), T0)).outcome).toBe('ignored');
    expect(sent).toHaveLength(0);
  });

  test('send-ledger rate limit guards reply-back: the 21st reply in a minute is refused without a transport call', async () => {
    let transportCalls = 0;
    const { bridge } = makeBridge({
      sendText: async () => { transportCalls += 1; return { messageId: `wamid.r${transportCalls}` }; },
    });
    let lastOutcome = '';
    for (let i = 0; i < 21; i += 1) {
      const body = agentReplyBody({ id: 6000 + i, content: `Reply number ${i}` });
      const result = await bridge.handleWebhook(body, headers(body, T0, `d-${i}`), T0);
      lastOutcome = result.outcome;
    }
    expect(transportCalls).toBe(20);
    expect(lastOutcome).toBe('failed');
  });

  test('reply-back records the message mapping so the mirror suppresses its own echo', async () => {
    const { bridge, store } = makeBridge();
    const body = agentReplyBody();
    await bridge.handleWebhook(body, headers(body), T0);
    expect(store.findByChatwootMessageId(5001)?.origin).toBe('chatwoot');
    // The message.sent catalog event for this send carries the chatwoot source id.
    bridge.enqueueCatalogEvent({
      event: 'message.sent', version: 1, occurredAt: new Date(T0).toISOString(), source: 'crm',
      chatId: CHAT, data: { chatId: CHAT, text: 'Human agent reply', status: 'accepted', messageId: 'wamid.reply1', sourceKind: 'ui', sourceId: 'chatwoot:100:5001' },
    }, T0);
    expect(store.health(T0).pending).toBe(0);
  });

  test('missing webhook secret disables reply-back (fail closed, mirror unaffected)', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const store = memory.getChatwootStore();
    store.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2 }, T0);
    const bridge = new ChatwootBridge({
      store, apiToken: 'x', webhookSecret: undefined,
      fetchImpl: async () => new Response('{}', { status: 200 }),
      lookupImpl: async () => ['93.184.216.34'], contactName: () => 'N',
      getDelivery: () => undefined, setChatMode: () => undefined, expireHeldDrafts: () => [],
    });
    const body = agentReplyBody();
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.status).toBe(503);
  });
});
