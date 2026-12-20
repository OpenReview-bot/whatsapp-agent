import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { mapMessageReaction, mapMessageSent, validateCatalogData, type CatalogEventName } from '../src/domain/event-catalog';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { parseChatwootWebhook } from '../src/integrations/chatwoot/chatwoot-types';

/**
 * #504 remainder: Chatwoot location reply-back (composing the #498/#621
 * location send surface), outbound location mirroring parity, and
 * reaction-removal mirroring in both directions with honest semantics
 * (Chatwoot has no reaction surface to retract, so a removal mirrors as
 * a private note — never as silence).
 */

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';
const SECRET = ['cw', 'hook', 'secret'].join('-');
const noJitter = () => 0.5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sign(body: string, timestamp: number): string {
  return `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')}`;
}

function headers(body: string, now = T0, delivery = `d-${Math.random()}`): Record<string, string> {
  const ts = Math.floor(now / 1000);
  return {
    'x-chatwoot-signature': sign(body, ts),
    'x-chatwoot-timestamp': String(ts),
    'x-chatwoot-delivery': delivery,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function makeFakeChatwoot() {
  const messages: { id: number; conversationId: number; content: string; messageType: string; isPrivate: boolean }[] = [];
  let nextMessage = 3000;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (isRecord(parsed)) body = parsed;
    } catch { body = {}; }
    const path = url.pathname;
    if (method === 'GET' && path.endsWith('/contacts/search')) {
      return jsonResponse({ payload: [{ id: 7, identifier: CHAT, phone_number: '+201001234567' }] });
    }
    const contactConvs = path.match(/\/contacts\/(\d+)\/conversations$/);
    if (method === 'GET' && contactConvs) {
      return jsonResponse({ payload: [{ id: 100, source_id: CHAT, status: 'open' }] });
    }
    const msgCreate = path.match(/\/conversations\/(\d+)\/messages$/);
    if (method === 'POST' && msgCreate) {
      const msg = {
        id: nextMessage++, conversationId: Number(msgCreate[1]),
        content: typeof body.content === 'string' ? body.content : '',
        messageType: typeof body.message_type === 'string' ? body.message_type : '',
        isPrivate: body.private === true,
      };
      messages.push(msg);
      return jsonResponse({ id: msg.id, sender: { id: 99, type: 'user' } });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;
  return { fetchImpl, messages };
}

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeBridge() {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const fake = makeFakeChatwoot();
  const store = memory.getChatwootStore();
  store.saveSettings({
    enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
    defaultAgentId: 42, agentMap: { owner: 42 },
  }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100, inboxId: 2 }, T0);

  const sent: { kind: string; chatId: string; text?: string; location?: unknown }[] = [];
  let n = 0;
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, text) => { sent.push({ kind: 'text', chatId, text }); return { messageId: `wamid.out${++n}` }; },
    sendLocation: async (chatId, payload) => {
      sent.push({ kind: 'location', chatId, location: payload });
      return { messageId: `wamid.loc${++n}` };
    },
    sendReaction: async (chatId, targetMessageId, emoji) => {
      sent.push({ kind: 'reaction', chatId, text: `${emoji}->${targetMessageId}` });
      return { messageId: `wamid.rea${++n}` };
    },
  });

  const bridge = new ChatwootBridge({
    store,
    apiToken: ['cw', 'token', 'test'].join('-'),
    webhookSecret: SECRET,
    fetchImpl: fake.fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'Test Customer',
    getDelivery: () => delivery,
    setChatMode: (chatId, mode) => memory.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => memory.expireHeldDraftsForChat(chatId),
  });
  return { bridge, fake, store, sent, delivery, memory };
}

function catalogEvent(bridge: ChatwootBridge, event: CatalogEventName, chatId: string, data: Record<string, unknown>, now = T0) {
  bridge.enqueueCatalogEvent({
    event, version: 1, occurredAt: new Date(now).toISOString(), source: 'crm', chatId,
    data: { chatId, ...data },
  }, now);
}

function replyWebhook(attachments: Record<string, unknown>[], content: string, id = 7001): string {
  return JSON.stringify({
    event: 'message_created', id, content, message_type: 'outgoing', private: false,
    sender: { id: 42, type: 'user' }, conversation: { id: 100, inbox_id: 2 }, account: { id: 1 },
    attachments,
  });
}

describe('chatwoot location: webhook parsing', () => {
  test('parseChatwootWebhook carries location coordinates and title', () => {
    const event = parseChatwootWebhook(JSON.parse(replyWebhook([{
      id: 5, file_type: 'location', file_size: 0,
      coordinates_lat: 30.0444, coordinates_long: 31.2357, fallback_title: 'Tahrir Square',
    }], '')));
    expect(event?.attachments[0]?.coordinatesLat).toBe(30.0444);
    expect(event?.attachments[0]?.coordinatesLong).toBe(31.2357);
    expect(event?.attachments[0]?.locationTitle).toBe('Tahrir Square');
  });

  test('numeric-string coordinates parse; non-numeric strings drop', () => {
    const event = parseChatwootWebhook(JSON.parse(replyWebhook([{
      id: 5, file_type: 'location', coordinates_lat: '30.0444', coordinates_long: 'east',
    }], '')));
    expect(event?.attachments[0]?.coordinatesLat).toBe(30.0444);
    expect(event?.attachments[0]?.coordinatesLong).toBeUndefined();
  });
});

describe('chatwoot location: reply-back', () => {
  test('a valid location attachment sends a WhatsApp location pin and the text still delivers', async () => {
    const { bridge, sent, store } = makeBridge();
    const body = replyWebhook([{
      id: 5, file_type: 'location', file_size: 0,
      coordinates_lat: 30.0444, coordinates_long: 31.2357, fallback_title: 'Tahrir Square',
    }], 'meet here');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    const location = sent.find((s) => s.kind === 'location');
    expect(location?.location).toEqual({ latitude: 30.0444, longitude: 31.2357, name: 'Tahrir Square' });
    expect(sent.some((s) => s.kind === 'text' && s.text === 'meet here')).toBe(true);
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.detail === 'mirrored:location')).toBe(true);
  });

  test('out-of-range coordinates fail closed: no pin, text delivers, agent is told', async () => {
    const { bridge, sent, fake, store } = makeBridge();
    const body = replyWebhook([{
      id: 5, file_type: 'location', file_size: 0, coordinates_lat: 91, coordinates_long: 31.2357,
    }], 'meet here');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent.some((s) => s.kind === 'location')).toBe(false);
    expect(sent.some((s) => s.kind === 'text' && s.text === 'meet here')).toBe(true);
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('location');
    expect(note?.content).not.toContain('#621');
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.detail.startsWith('blocked:'))).toBe(true);
  });

  test('missing coordinates fail closed the same way', async () => {
    const { bridge, sent, store } = makeBridge();
    const body = replyWebhook([{ id: 5, file_type: 'location', file_size: 0 }], 'meet here');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent.some((s) => s.kind === 'location')).toBe(false);
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.detail.startsWith('blocked:'))).toBe(true);
  });

  test('a location-only reply with invalid coordinates reports failure, never fake delivery', async () => {
    const { bridge, sent } = makeBridge();
    const body = replyWebhook([{
      id: 5, file_type: 'location', file_size: 0, coordinates_lat: Number.NaN, coordinates_long: 31.2357,
    }], '');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('failed');
    expect(sent).toEqual([]);
  });

  test('control characters in the location title fail closed', async () => {
    const { bridge, sent } = makeBridge();
    const body = replyWebhook([{
      id: 5, file_type: 'location', file_size: 0,
      coordinates_lat: 30.0444, coordinates_long: 31.2357, fallback_title: 'Shop\nInjected: line',
    }], 'here');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent.some((s) => s.kind === 'location')).toBe(false);
  });
});

describe('chatwoot location: outbound mirroring parity', () => {
  test('a staged outbound location mirrors with coordinates and a maps link', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageOutboundLocation({
      chatId: CHAT, waMessageId: 'wamid.loc1', sourceId: 'owner-1',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: '1 Tahrir St' },
    }, T0)).toBe(true);
    catalogEvent(bridge, 'location.sent', CHAT, {
      intentId: 'i1', messageId: 'wamid.loc1', hasName: true, hasAddress: true, state: 'accepted',
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.find((m) => m.messageType === 'outgoing');
    expect(mirrored?.content).toContain('Shop');
    expect(mirrored?.content).toContain('1 Tahrir St');
    expect(mirrored?.content).toContain('30.0444');
    expect(mirrored?.content).toContain('31.2357');
    expect(store.syncCounts().locationsMirrored).toBe(1);
  });

  test('a catalog-only location mirror carries no coordinates it never received', async () => {
    const { bridge, fake } = makeBridge();
    catalogEvent(bridge, 'location.sent', CHAT, {
      intentId: 'i2', messageId: 'wamid.loc2', hasName: false, hasAddress: false, state: 'accepted',
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.find((m) => m.messageType === 'outgoing');
    expect(mirrored?.content.toLowerCase()).toContain('location');
    expect(mirrored?.content).not.toContain('maps');
  });

  test('a Chatwoot-originated location never mirrors back (loop prevention)', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageOutboundLocation({
      chatId: CHAT, waMessageId: 'wamid.loc3', sourceId: 'chatwoot:100:7001:att0',
      location: { latitude: 30.0444, longitude: 31.2357 },
    }, T0)).toBe(false);
    // The reply-back recorded the message mapping; the catalog mirror
    // dedupes against it at drain and creates nothing in Chatwoot.
    store.recordMessageMapping('wamid.loc3', 7001, CHAT, 'chatwoot', T0);
    catalogEvent(bridge, 'location.sent', CHAT, {
      intentId: 'i3', messageId: 'wamid.loc3', hasName: false, hasAddress: false, state: 'accepted',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.filter((m) => m.messageType === 'outgoing').length).toBe(0);
  });

  test('message.sent for a location action does not double-mirror beside location.sent', async () => {
    const { bridge, fake } = makeBridge();
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.loc4', text: 'Location: Shop', actionKind: 'location', sourceKind: 'ui', sourceId: 'owner-2',
    });
    catalogEvent(bridge, 'location.sent', CHAT, {
      intentId: 'i4', messageId: 'wamid.loc4', hasName: true, hasAddress: false, state: 'accepted',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.filter((m) => m.messageType === 'outgoing').length).toBe(1);
  });
});

describe('chatwoot reaction removals', () => {
  test('an inbound reaction removal mirrors as a private note, not silence', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.reaction', CHAT, {
      messageId: 'wamid.target1', reactionRemoved: true,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('removed their reaction');
    expect(store.syncCounts().reactionRemovalsMirrored).toBe(1);
    expect(store.syncCounts().reactionsMirrored).toBe(0);
  });

  test('an outbound reaction removal mirrors as a private note', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.rea9', actionKind: 'reaction', reactionRemoved: true,
      reactionTargetMessageId: 'wamid.target2', sourceKind: 'ui', sourceId: 'owner-3',
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('removed your reaction');
    expect(store.syncCounts().reactionRemovalsMirrored).toBe(1);
  });

  test('a reaction add still mirrors as before', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.reaction', CHAT, {
      messageId: 'wamid.target3', reactionEmoji: '👍',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('👍');
    expect(store.syncCounts().reactionsMirrored).toBe(1);
    expect(store.syncCounts().reactionRemovalsMirrored).toBe(0);
  });

  test('catalog mappers carry removals explicitly and validate', () => {
    const inbound = mapMessageReaction({ chatId: CHAT, messageId: 'wamid.t', reactionEmoji: '', reactionRemoved: true });
    expect(inbound.data.reactionRemoved).toBe(true);
    expect(validateCatalogData('message.reaction', inbound.data).ok).toBe(true);
    const outbound = mapMessageSent({
      chatId: CHAT, text: '', status: 'accepted', sourceKind: 'ui', sourceId: 'r1',
      actionKind: 'reaction', reactionRemoved: true, reactionTargetMessageId: 'wamid.t',
    });
    expect(outbound.data.reactionRemoved).toBe(true);
    expect(validateCatalogData('message.sent', outbound.data).ok).toBe(true);
  });
});
