import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { validateCatalogData, type CatalogEventName } from '../src/domain/event-catalog';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';

/**
 * #504 remainder (contact cards + live location): a customer's shared
 * contact card mirrors into Chatwoot as a structured incoming message
 * (parsed fields only — never the raw vCard) with a regenerated .vcf
 * attachment agents can save. A card that fails validation mirrors an
 * honest note, never invented fields. Live-location shares mirror as a
 * bounded sequence (start / moved-or-heartbeat updates / end
 * settlement) with honest staleness; out-of-order updates drop as
 * stale. Card fields and coordinates never ride the catalog — the
 * exact payloads stage at ingest and the catalog carries only the
 * hasContactCard / hasLiveLocation facts.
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

interface FakeMessage {
  id: number; conversationId: number; content: string; messageType: string; isPrivate: boolean;
  attachmentName?: string; attachmentText?: string;
}

function makeFakeChatwoot(opts: { refuseAttachments?: boolean } = {}) {
  const messages: FakeMessage[] = [];
  const toggles: { conversationId: number; status: string }[] = [];
  let nextMessage = 4000;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = init?.body;
    const bodyText = typeof rawBody === 'string'
      ? rawBody
      : rawBody instanceof Uint8Array ? Buffer.from(rawBody).toString('utf8') : '';
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(bodyText);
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
      const isMultipart = bodyText.includes('Content-Disposition: form-data');
      if (isMultipart && opts.refuseAttachments) {
        return jsonResponse({ error: 'file type not allowed' }, 422);
      }
      let content = typeof body.content === 'string' ? body.content : '';
      let messageType = typeof body.message_type === 'string' ? body.message_type : '';
      let attachmentName: string | undefined;
      let attachmentText: string | undefined;
      if (isMultipart) {
        const contentField = bodyText.match(/name="content"\r\n\r\n([\s\S]*?)\r\n--/);
        content = contentField?.[1] ?? '';
        const typeField = bodyText.match(/name="message_type"\r\n\r\n([^\r\n]*)/);
        messageType = typeField?.[1] ?? '';
        const fileField = bodyText.match(/name="attachments\[\]"; filename="([^"]*)"[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/);
        attachmentName = fileField?.[1];
        attachmentText = fileField?.[2];
      }
      const msg: FakeMessage = {
        id: nextMessage++, conversationId: Number(msgCreate[1]),
        content, messageType,
        isPrivate: body.private === true,
        ...(attachmentName ? { attachmentName } : {}),
        ...(attachmentText ? { attachmentText } : {}),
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

function makeBridge(opts: { refuseAttachments?: boolean; mediaMirror?: boolean } = {}) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const fake = makeFakeChatwoot(opts);
  const store = memory.getChatwootStore();
  store.saveSettings({
    enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
    defaultAgentId: 42, agentMap: { owner: 42 }, groupMirror: true,
    ...(opts.mediaMirror === undefined ? {} : { mediaMirror: opts.mediaMirror }),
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

const CARD = {
  displayName: 'Ahmed Samy',
  organization: 'Acme Trading',
  title: 'Sales Manager',
  phones: [{ phone: '+201112223334', waId: '201112223334', type: 'CELL' as const }],
  emails: ['ahmed@acme.example'],
  url: 'https://acme.example/team',
  address: { street: '12 Nile St', city: 'Cairo', country: 'Egypt' },
};

describe('chatwoot inbound contact cards', () => {
  test('a staged card mirrors structured fields with a regenerated vcf attachment', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card1', contacts: [CARD],
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.card1', text: '[Contact: Ahmed Samy · +201112223334]',
      messageType: 'contact', hasContactCard: true, contactCardCount: 1, timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(mirrored[0]?.content).toContain('Phone (CELL): +201112223334');
    expect(mirrored[0]?.content).toContain('Organization: Acme Trading');
    expect(mirrored[0]?.content).toContain('Title: Sales Manager');
    expect(mirrored[0]?.content).toContain('Email: ahmed@acme.example');
    expect(mirrored[0]?.content).toContain('Website: https://acme.example/team');
    expect(mirrored[0]?.content).toContain('Cairo');
    expect(mirrored[0]?.attachmentName).toBe('contact-card.vcf');
    expect(mirrored[0]?.attachmentText).toContain('BEGIN:VCARD');
    expect(mirrored[0]?.attachmentText).toContain('FN:Ahmed Samy');
    expect(mirrored[0]?.attachmentText).toContain('waid=201112223334');
    expect(store.syncCounts().inboundContactCardsMirrored).toBe(1);
    expect(store.syncCounts().inboundContactCardsBlocked).toBe(0);
    expect(store.listAudit(10).some((a) => a.kind === 'contact' && a.origin === 'whatsapp' && a.detail === 'mirrored:inbound_contact_card')).toBe(true);
  });

  test('several cards mirror as one message carrying every card', async () => {
    const { bridge, fake } = makeBridge();
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card2',
      contacts: [CARD, { displayName: 'Mona', phones: [{ phone: '+201009998887', waId: '201009998887' }] }],
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(mirrored[0]?.content).toContain('Mona');
    expect(mirrored[0]?.content).toContain('+201009998887');
    expect((mirrored[0]?.attachmentText?.match(/BEGIN:VCARD/g) ?? []).length).toBe(2);
  });

  test('staging fails closed when no card validates, and notes dropped cards', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card-bad',
      contacts: [{ displayName: 'Broken', phones: [{ phone: '12', waId: '12' }] }],
    }, T0)).toBe(false);
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card3',
      contacts: [CARD, { displayName: 'Broken', phones: [{ phone: '12', waId: '12' }] }],
      droppedCount: 1,
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(mirrored[0]?.content).not.toContain('Broken');
    expect(mirrored[0]?.content).toContain('2 shared card(s) could not be validated');
    expect(store.syncCounts().inboundContactCardsMirrored).toBe(1);
  });

  test('a card that failed validation mirrors an honest note, never invented fields', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.card4', text: '👤 [بطاقة تواصل]', messageType: 'contact', timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content.toLowerCase()).toContain('contact card');
    expect(mirrored[0]?.content).toContain('could not be validated');
    expect(mirrored[0]?.content).not.toContain('Phone');
    expect(mirrored[0]?.attachmentName).toBeUndefined();
    expect(store.listAudit(10).some((a) => a.kind === 'contact' && a.origin === 'whatsapp' && a.detail === 'blocked:invalid_contact_card')).toBe(true);
    expect(store.syncCounts().inboundContactCardsBlocked).toBe(1);
    expect(store.syncCounts().inboundContactCardsMirrored).toBe(0);
  });

  test('a valid card that was never staged still mirrors its summary text', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.card5', text: '[Contact: Ahmed Samy · +201112223334]',
      messageType: 'contact', hasContactCard: true, contactCardCount: 1, timestamp: T0,
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(store.syncCounts().inboundContactCardsMirrored).toBe(1);
  });

  test('a card already mapped by reply-back never mirrors again (loop prevention)', async () => {
    const { bridge, fake, store } = makeBridge();
    store.recordMessageMapping('wamid.card6', 7002, CHAT, 'chatwoot', T0);
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card6', contacts: [CARD],
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.length).toBe(0);
  });

  test('a group card attributes its sender and reopens a resolved conversation', async () => {
    const { bridge, fake, store } = makeBridge();
    store.upsertMapping(GROUP, { lastStatus: 'resolved' }, T0);
    expect(bridge.stageInboundContactCards({
      chatId: GROUP, waMessageId: 'wamid.card7', contacts: [CARD], senderName: 'Mona',
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('[Mona]');
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(fake.toggles.some((t) => t.conversationId === 101 && t.status === 'open')).toBe(true);
  });

  test('with media mirroring off the structured fields still mirror, without the file', async () => {
    const { bridge, fake } = makeBridge({ mediaMirror: false });
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card8', contacts: [CARD],
    }, T0)).toBe(true);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Phone (CELL): +201112223334');
    expect(mirrored[0]?.attachmentName).toBeUndefined();
    expect(mirrored[0]?.content).toContain('media mirroring is off');
  });

  test('a refused vcf upload degrades to structured text with an explicit note', async () => {
    const { bridge, fake, store } = makeBridge({ refuseAttachments: true });
    expect(bridge.stageInboundContactCards({
      chatId: CHAT, waMessageId: 'wamid.card9', contacts: [CARD],
    }, T0)).toBe(true);
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Ahmed Samy');
    expect(mirrored[0]?.content).toContain('refused');
    expect(store.syncCounts().inboundContactCardsMirrored).toBe(1);
  });

  test('message.received carries metadata-only card and live facts and validates', () => {
    expect(validateCatalogData('message.received', {
      chatId: CHAT, messageId: 'wamid.card10', text: '[Contact: Ahmed Samy · +201112223334]',
      messageType: 'contact', hasContactCard: true, contactCardCount: 2, timestamp: T0,
    }).ok).toBe(true);
    expect(validateCatalogData('message.received', {
      chatId: CHAT, messageId: 'wamid.live0', text: '[Live location shared]',
      messageType: 'live-location', hasLiveLocation: true, timestamp: T0,
    }).ok).toBe(true);
  });
});

function liveUpdate(over: Partial<{ latitude: number; longitude: number; sequenceNumber: number; durationSeconds: number; final: boolean; accuracyInMeters: number; caption: string }> = {}) {
  return {
    latitude: 30.0444, longitude: 31.2357, sequenceNumber: 1, ...over,
  };
}

describe('chatwoot live location mirroring', () => {
  test('a live share start mirrors coordinates, a maps link, and the sharing window', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live1', senderId: CHAT,
      live: liveUpdate({ durationSeconds: 900, accuracyInMeters: 12 }),
      updatedAt: T0,
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.live1', text: '[Live location shared]',
      messageType: 'live-location', hasLiveLocation: true, timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('Live location');
    expect(mirrored[0]?.content).toContain('30.0444');
    expect(mirrored[0]?.content).toContain('https://maps.google.com/?q=30.0444,31.2357');
    expect(mirrored[0]?.content).toContain('15 min');
    expect(mirrored[0]?.content).toContain('±12');
    expect(store.syncCounts().liveUpdatesMirrored).toBe(1);
    expect(store.listAudit(10).some((a) => a.kind === 'live-location' && a.detail === 'mirrored:live_start')).toBe(true);
  });

  test('updates coalesce inside the rate bound and mirror after moving', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live2', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    // 10s later, moved ~10m: inside the 60s bound → coalesced, no message.
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live2', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2, latitude: 30.04449 }), updatedAt: T0 + 10_000,
    }, T0 + 10_000);
    await bridge.drain({ now: T0 + 11_000, random: noJitter });
    expect(fake.messages.length).toBe(1);
    expect(store.syncCounts().liveUpdatesCoalesced).toBe(1);
    // 70s after start, moved ~110m: mirrors an update.
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live2', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 3, latitude: 30.0454 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    await bridge.drain({ now: T0 + 71_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.messages[1]?.content).toContain('update');
    expect(fake.messages[1]?.content).toContain('30.0454');
    expect(store.syncCounts().liveUpdatesMirrored).toBe(2);
  });

  test('a stationary share mirrors a heartbeat after the heartbeat bound', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live3', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live3', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    await bridge.drain({ now: T0 + 71_000, random: noJitter });
    expect(fake.messages.length).toBe(1);
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live3', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 3 }), updatedAt: T0 + 310_000,
    }, T0 + 310_000);
    await bridge.drain({ now: T0 + 311_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(store.syncCounts().liveUpdatesCoalesced).toBe(1);
    expect(store.syncCounts().liveUpdatesMirrored).toBe(2);
  });

  test('out-of-order updates drop as stale and never move the pin backwards', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live4', senderId: CHAT, live: liveUpdate({ sequenceNumber: 5 }), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live4', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 3, latitude: 29.0 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live4', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 5, latitude: 29.0 }), updatedAt: T0 + 80_000,
    }, T0 + 80_000);
    await bridge.drain({ now: T0 + 81_000, random: noJitter });
    expect(fake.messages.length).toBe(1);
    expect(store.syncCounts().liveUpdatesStale).toBe(2);
    expect(store.listAudit(10).some((a) => a.kind === 'live-location' && a.detail === 'stale:live_update')).toBe(true);
  });

  test('a final update settles the share; a duplicate final is stale; a new share starts fresh', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live5', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live5', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2, latitude: 30.05, final: true }), updatedAt: T0 + 30_000,
    }, T0 + 30_000);
    await bridge.drain({ now: T0 + 31_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.messages[1]?.content).toContain('ended');
    expect(fake.messages[1]?.content).toContain('Last known');
    expect(fake.messages[1]?.content).toContain('30.05');
    expect(store.syncCounts().liveLocationsEnded).toBe(1);
    // Duplicate final: stale, no second settlement.
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live5', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2, final: true }), updatedAt: T0 + 40_000,
    }, T0 + 40_000);
    await bridge.drain({ now: T0 + 41_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(store.syncCounts().liveUpdatesStale).toBe(1);
    // A new share restarts the sequence and mirrors as a start.
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live6', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 1, latitude: 31.0 }), updatedAt: T0 + 50_000,
    }, T0 + 50_000);
    await bridge.drain({ now: T0 + 51_000, random: noJitter });
    expect(fake.messages.length).toBe(3);
    expect(fake.messages[2]?.content).toContain('Live location');
    expect(fake.messages[2]?.content).toContain('31');
  });

  test('the drain sweep settles a share whose window elapsed', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live7', senderId: CHAT,
      live: liveUpdate({ durationSeconds: 60 }), updatedAt: T0,
    }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.length).toBe(1);
    await bridge.drain({ now: T0 + 120_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.messages[1]?.content).toContain('ended');
    expect(fake.messages[1]?.content).toContain('sharing window');
    expect(store.syncCounts().liveLocationsEnded).toBe(1);
  });

  test('the drain sweep settles a silent share after the inactivity bound', async () => {
    const { bridge, fake, store } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live8', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    await bridge.drain({ now: T0 + 31 * 60_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.messages[1]?.content).toContain('ended');
    expect(fake.messages[1]?.content).toContain('stale');
    expect(store.syncCounts().liveLocationsEnded).toBe(1);
  });

  test('invalid live coordinates never stage; the fallback mirrors an honest note', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live9', senderId: CHAT,
      live: liveUpdate({ latitude: 91 }), updatedAt: T0,
    }, T0)).toBe(false);
    catalogEvent(bridge, 'message.received', CHAT, {
      messageId: 'wamid.live9', text: '📍 [موقع مباشر]', messageType: 'live-location', timestamp: T0,
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.filter((m) => m.messageType === 'incoming');
    expect(mirrored.length).toBe(1);
    expect(mirrored[0]?.content).toContain('could not be validated');
    expect(mirrored[0]?.content).not.toContain('maps.google.com');
    expect(store.syncCounts().inboundLiveBlocked).toBe(1);
    expect(store.listAudit(10).some((a) => a.kind === 'live-location' && a.detail === 'blocked:invalid_live_location')).toBe(true);
  });

  test('a start already mapped settles without a duplicate; updates still mirror', async () => {
    const { bridge, fake, store } = makeBridge();
    store.recordMessageMapping('wamid.live10', 7003, CHAT, 'mirror', T0);
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live10', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.length).toBe(0);
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live10', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2, latitude: 30.0454 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    await bridge.drain({ now: T0 + 71_000, random: noJitter });
    expect(fake.messages.length).toBe(1);
    expect(fake.messages[0]?.content).toContain('update');
  });

  test('a group live start attributes its sender and reopens; updates do not reopen', async () => {
    const { bridge, fake, store } = makeBridge();
    store.upsertMapping(GROUP, { lastStatus: 'resolved' }, T0);
    bridge.stageLiveLocationUpdate({
      chatId: GROUP, waMessageId: 'wamid.live11', senderId: '201009998887@s.whatsapp.net', senderName: 'Mona',
      live: liveUpdate(), updatedAt: T0,
    }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages[0]?.content).toContain('[Mona]');
    expect(fake.toggles.filter((t) => t.conversationId === 101).length).toBe(1);
    store.upsertMapping(GROUP, { lastStatus: 'resolved' }, T0 + 2_000);
    bridge.stageLiveLocationUpdate({
      chatId: GROUP, waMessageId: 'wamid.live11', senderId: '201009998887@s.whatsapp.net', senderName: 'Mona',
      live: liveUpdate({ sequenceNumber: 2, latitude: 30.0454 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    await bridge.drain({ now: T0 + 71_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.toggles.filter((t) => t.conversationId === 101).length).toBe(1);
  });

  test('a delayed update says how old its position is', async () => {
    const { bridge, fake } = makeBridge();
    bridge.stageLiveLocationUpdate({ chatId: CHAT, waMessageId: 'wamid.live12', senderId: CHAT, live: liveUpdate(), updatedAt: T0 }, T0);
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    bridge.stageLiveLocationUpdate({
      chatId: CHAT, waMessageId: 'wamid.live12', senderId: CHAT,
      live: liveUpdate({ sequenceNumber: 2, latitude: 30.0454 }), updatedAt: T0 + 70_000,
    }, T0 + 70_000);
    // Drain 10 minutes late: the mirrored position is honestly aged.
    await bridge.drain({ now: T0 + 670_000, random: noJitter });
    expect(fake.messages.length).toBe(2);
    expect(fake.messages[1]?.content).toContain('10 min ago');
    expect(fake.messages[1]?.content).toContain('stale');
  });
});
