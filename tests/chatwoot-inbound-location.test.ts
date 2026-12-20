import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { validateCatalogData, type CatalogEventName } from '../src/domain/event-catalog';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';

/**
 * #504 remainder (inbound pins): a customer's WhatsApp location pin
 * mirrors into Chatwoot as an incoming message carrying the validated
 * coordinates, name/address, and a maps link. Coordinates never ride
 * the catalog — the exact payload stages at ingest (the inbound twin
 * of stageOutboundLocation) and the catalog carries only the
 * metadata-only `hasLocation` fact. A pin whose coordinates failed
 * validation mirrors as an honest note, never as silence and never
 * with invented coordinates.
 */

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';
const GROUP = '120207000000000000@g.us';
const noJitter = () => 0.5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function makeFakeChatwoot() {
  const messages: { id: number; conversationId: number; content: string; messageType: string; isPrivate: boolean }[] = [];
  const toggles: { conversationId: number; status: string }[] = [];
  let nextMessage = 4000;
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
    const toggle = path.match(/\/conversations\/(\d+)\/toggle_status$/);
    if (method === 'POST' && toggle) {
      toggles.push({ conversationId: Number(toggle[1]), status: typeof body.status === 'string' ? body.status : '' });
      return jsonResponse({ payload: { success: true } });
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
  return { fetchImpl, messages, toggles };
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
    defaultAgentId: 42, agentMap: { owner: 42 }, groupMirror: true,
  }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100, inboxId: 2 }, T0);
  store.upsertMapping(GROUP, { contactId: 8, conversationId: 101, inboxId: 2 }, T0);
  const bridge = new ChatwootBridge({
    store,
    apiToken: ['cw', 'token', 'test'].join('-'),
    webhookSecret: ['cw', 'hook', 'secret'].join('-'),
    fetchImpl: fake.fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'Test Customer',
    getDelivery: () => undefined,
    setChatMode: () => {},
    expireHeldDrafts: () => [],
  });
  return { bridge, fake, store };
}

function catalogEvent(bridge: ChatwootBridge, event: CatalogEventName, chatId: string, data: Record<string, unknown>, now = T0) {
  bridge.enqueueCatalogEvent({
    event, version: 1, occurredAt: new Date(now).toISOString(), source: 'baileys', chatId,
    data: { chatId, ...data },
  }, now);
}

describe('chatwoot inbound location pins', () => {
  test('a staged inbound pin mirrors incoming with coordinates, name, address, and a maps link', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageInboundLocation({
      chatId: CHAT, waMessageId: 'wamid.pin1',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Tahrir Square', address: 'Cairo' },
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.pin1', text: '[Location: Tahrir Square — Cairo (30.0444, 31.2357)]',
      messageType: 'location', hasLocation: true, timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Tahrir Square');
    expect(mirrored[0]?.content).toContain('Cairo');
    expect(mirrored[0]?.content).toContain('30.0444');
    expect(mirrored[0]?.content).toContain('https://maps.google.com/?q=30.0444,31.2357');
    expect(store.syncCounts().inboundLocationsMirrored).toBe(1);
    expect(store.syncCounts().locationsMirrored).toBe(0);
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.origin === 'whatsapp' && a.detail === 'mirrored:inbound_location')).toBe(true);
  });

  test('staging rejects invalid coordinates instead of mirroring them', () => {
    const { bridge } = makeBridge();
    expect(bridge.stageInboundLocation({
      chatId: CHAT, waMessageId: 'wamid.pin-bad',
      location: { latitude: 91, longitude: 31.2357 },
    }, T0)).toBe(false);
    expect(bridge.stageInboundLocation({
      chatId: CHAT, waMessageId: 'wamid.pin-nan',
      location: { latitude: Number.NaN, longitude: 31.2357 },
    }, T0)).toBe(false);
  });

  test('a pin with invalid coordinates mirrors an honest note, never invented coordinates', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.pin2', text: '📍 [موقع]', messageType: 'location', timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content.toLowerCase()).toContain('location');
    expect(mirrored[0]?.content).not.toContain('maps.google.com');
    expect(mirrored[0]?.content).not.toContain('Coordinates:');
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.origin === 'whatsapp' && a.detail === 'blocked:invalid_location')).toBe(true);
    expect(store.syncCounts().inboundLocationsBlocked).toBe(1);
    expect(store.syncCounts().inboundLocationsMirrored).toBe(0);
  });

  test('a valid pin that was never staged still mirrors its summary text', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.pin3', text: '[Location: Shop (30.0444, 31.2357)]',
      messageType: 'location', hasLocation: true, timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Shop');
    expect(store.syncCounts().inboundLocationsMirrored).toBe(1);
  });

  test('a pin already mapped by reply-back never mirrors again (loop prevention)', async () => {
    const { bridge, fake, store } = makeBridge();
    store.recordMessageMapping('wamid.pin4', 7001, CHAT, 'chatwoot', T0);
    expect(bridge.stageInboundLocation({
      chatId: CHAT, waMessageId: 'wamid.pin4',
      location: { latitude: 30.0444, longitude: 31.2357 },
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.pin4', text: '[Location: (30.0444, 31.2357)]',
      messageType: 'location', hasLocation: true, timestamp: T0,
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.length).toBe(0);
  });

  test('a group pin attributes its sender like group text mirrors do', async () => {
    const { bridge, fake } = makeBridge();
    expect(bridge.stageInboundLocation({
      chatId: GROUP, waMessageId: 'wamid.pin5', senderName: 'Mona',
      location: { latitude: 30.0444, longitude: 31.2357, name: 'Office' },
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.received', GROUP, {
      messageId: 'wamid.pin5', text: '[Location: Office (30.0444, 31.2357)]',
      messageType: 'location', hasLocation: true, senderName: 'Mona', timestamp: T0,
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('[Mona]');
    expect(mirrored[0]?.content).toContain('Office');
  });

  test('an inbound pin reopens a resolved conversation like inbound text does', async () => {
    const { bridge, fake, store } = makeBridge();
    store.upsertMapping(CHAT, { lastStatus: 'resolved' }, T0);
    expect(bridge.stageInboundLocation({
      chatId: CHAT, waMessageId: 'wamid.pin6',
      location: { latitude: 30.0444, longitude: 31.2357 },
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.toggles.some((t) => t.conversationId === 100 && t.status === 'open')).toBe(true);
    expect(store.getMapping(CHAT)?.lastStatus).toBe('open');
  });

  test('message.received carries the metadata-only hasLocation fact and validates', () => {
    expect(validateCatalogData('message.received', {
      chatId: CHAT, messageId: 'wamid.pin7', text: '[Location: (30.0444, 31.2357)]',
      messageType: 'location', hasLocation: true, timestamp: T0,
    }).ok).toBe(true);
  });
});
