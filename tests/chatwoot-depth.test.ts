import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { EVENT_CATALOG, type CatalogEventName } from '../src/domain/event-catalog';
import { decodeImageBase64 } from '../src/agent/media-bounds';
import { ChatwootStore } from '../src/integrations/chatwoot/chatwoot-store';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { validateChatwootSettings } from '../src/integrations/chatwoot/chatwoot-types';

/**
 * #504 depth: media mirroring both ways, labels/tags sync, assignment and
 * inbound status sync, sync audit + health. Contract tests against a fake
 * Chatwoot API (no live Chatwoot in CI).
 */

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const SECRET = ['cw', 'hook', 'secret'].join('-');
const noJitter = () => 0.5;

// 1x1 transparent PNG.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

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

interface FakeCall { method: string; path: string; body: Record<string, unknown>; rawBody: string }

function makeFakeChatwoot() {
  const calls: FakeCall[] = [];
  const labelsByConversation = new Map<number, string[]>();
  const assigneeByConversation = new Map<number, number | null>();
  const statusByConversation = new Map<number, string>();
  const messages: { id: number; conversationId: number; content: string; messageType: string; isPrivate: boolean; attachmentName?: string; attachmentBytes?: number }[] = [];
  let nextMessage = 2000;

  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const rawBody = typeof init?.body === 'string'
      ? init.body
      : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : '';
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (isRecord(parsed)) body = parsed;
    } catch { body = {}; }
    calls.push({ method, path: url.pathname, body, rawBody });
    const path = url.pathname;

    if (method === 'GET' && path.endsWith('/inboxes')) return jsonResponse({ payload: [{ id: 2, name: 'WhatsApp' }] });
    if (method === 'GET' && path.endsWith('/contacts/search')) {
      return jsonResponse({ payload: [{ id: 7, identifier: CHAT, phone_number: '+201001234567' }] });
    }
    const contactConvs = path.match(/\/contacts\/(\d+)\/conversations$/);
    if (method === 'GET' && contactConvs) return jsonResponse({ payload: [{ id: 100, source_id: CHAT, status: 'open' }] });

    const msgCreate = path.match(/\/conversations\/(\d+)\/messages$/);
    if (method === 'POST' && msgCreate) {
      const conversationId = Number(msgCreate[1]);
      const isMultipart = rawBody.includes('attachments[]');
      const nameMatch = /filename="([^"]+)"/.exec(rawBody);
      const msg = {
        id: nextMessage++, conversationId,
        content: typeof body.content === 'string' ? body.content : (/name="content"\r\n\r\n([^\r]*)/.exec(rawBody)?.[1] ?? ''),
        messageType: typeof body.message_type === 'string' ? body.message_type : (/name="message_type"\r\n\r\n([^\r]*)/.exec(rawBody)?.[1] ?? ''),
        isPrivate: body.private === true || /name="private"\r\n\r\ntrue/.test(rawBody),
        ...(isMultipart ? { attachmentName: nameMatch?.[1], attachmentBytes: rawBody.length } : {}),
      };
      messages.push(msg);
      return jsonResponse({ id: msg.id, sender: { id: 99, type: 'user' } });
    }
    const labels = path.match(/\/conversations\/(\d+)\/labels$/);
    if (method === 'POST' && labels) {
      const set = Array.isArray(body.labels) ? body.labels.filter((l): l is string => typeof l === 'string') : [];
      labelsByConversation.set(Number(labels[1]), set);
      return jsonResponse({ payload: set });
    }
    const assignments = path.match(/\/conversations\/(\d+)\/assignments$/);
    if (method === 'POST' && assignments) {
      assigneeByConversation.set(Number(assignments[1]), typeof body.assignee_id === 'number' ? body.assignee_id : null);
      return jsonResponse({ id: Number(assignments[1]) });
    }
    const toggle = path.match(/\/conversations\/(\d+)\/toggle_status$/);
    if (method === 'POST' && toggle) {
      const status = typeof body.status === 'string' ? body.status : 'open';
      statusByConversation.set(Number(toggle[1]), status);
      return jsonResponse({ payload: { current_status: status } });
    }
    // Attachment download (Chatwoot ActiveStorage-style URL on the same origin).
    if (method === 'GET' && path.includes('/rails/active_storage/')) {
      return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;

  return { fetchImpl, calls, messages, labelsByConversation, assigneeByConversation, statusByConversation };
}

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeBridge(opts: { withDelivery?: boolean } = {}) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const fake = makeFakeChatwoot();
  const store = memory.getChatwootStore();
  store.saveSettings({
    enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
    defaultAgentId: 42, agentMap: { owner: 42 },
  }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100 }, T0);

  const sentTexts: { chatId: string; text: string }[] = [];
  const sentImages: { chatId: string; bytes: number; caption?: string }[] = [];
  let n = 0;
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, text) => { sentTexts.push({ chatId, text }); return { messageId: `wamid.out${++n}` }; },
    prepareImage: async () => ({ bytes: PNG_BYTES, mimetype: 'image/png' }),
    sendImage: async (chatId, bytes, options) => {
      sentImages.push({ chatId, bytes: bytes.byteLength, caption: options?.caption });
      return { messageId: `wamid.img${++n}` };
    },
  });

  const tagSets = new Map<string, string[]>();
  const assignments: { chatId: string; assignee: string | null; actor: string }[] = [];
  const statusChanges: { chatId: string; status: string; actor: string }[] = [];
  let localStatus = 'open';

  const bridge = new ChatwootBridge({
    store,
    apiToken: ['cw', 'token', 'test'].join('-'),
    webhookSecret: SECRET,
    fetchImpl: fake.fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: () => 'Test Customer',
    getDelivery: () => (opts.withDelivery === false ? undefined : delivery),
    setChatMode: (chatId, mode) => memory.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => memory.expireHeldDraftsForChat(chatId),
    getContactTags: (chatId) => tagSets.get(chatId) ?? [],
    setContactTags: (chatId, names) => { tagSets.set(chatId, [...names]); },
    assignConversation: (chatId, assignee, actor) => {
      assignments.push({ chatId, assignee, actor });
      return { ok: true as const, changed: true };
    },
    setConversationStatus: (chatId, status, actor) => {
      // Mirror the #419 transition matrix: resolved -> pending is invalid.
      if (localStatus === 'resolved' && status === 'pending') {
        return { ok: false as const, reason: 'invalid_transition' as const };
      }
      const changed = localStatus !== status;
      localStatus = status;
      statusChanges.push({ chatId, status, actor });
      return { ok: true as const, changed };
    },
  });
  return { memory, store, fake, bridge, sentTexts, sentImages, tagSets, assignments, statusChanges, setLocalStatus: (s: string) => { localStatus = s; } };
}

function catalog(bridge: ChatwootBridge, event: CatalogEventName, data: Record<string, unknown>, now = T0) {
  bridge.enqueueCatalogEvent({
    event, version: 1, occurredAt: new Date(now).toISOString(), source: 'crm', chatId: CHAT, data: { chatId: CHAT, ...data },
  }, now);
}

describe('chatwoot depth: media mirror WA -> Chatwoot', () => {
  test('staged inbound image mirrors as a multipart attachment and staged bytes are deleted after delivery', async () => {
    const { bridge, fake, store } = makeBridge();
    const staged = bridge.stageInboundMedia({
      chatId: CHAT, waMessageId: 'wamid.img1', kind: 'image', mimeType: 'image/png', fileName: 'photo.png', bytes: PNG_BYTES,
    }, T0);
    expect(staged).toBe(true);
    catalog(bridge, 'message.received', {
      messageId: 'wamid.img1', text: 'look at this', messageType: 'image',
      mediaKind: 'image', mediaMimeType: 'image/png', mediaFileName: 'photo.png',
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]?.attachmentName).toBe('photo.png');
    expect(fake.messages[0]?.content).toContain('look at this');
    // Staged bytes never outlive delivery.
    expect(store.health(T0 + 2_000).stagedMedia).toBe(0);
    const audit = store.listAudit(10);
    expect(audit.some((a) => a.kind === 'media' && a.origin === 'whatsapp')).toBe(true);
  });

  test('media message without staged bytes mirrors the caption with an explicit unavailable note', async () => {
    const { bridge, fake } = makeBridge();
    catalog(bridge, 'message.received', {
      messageId: 'wamid.vid1', text: 'clip', messageType: 'video', mediaKind: 'video', mediaMimeType: 'video/mp4',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]?.attachmentName).toBeUndefined();
    expect(fake.messages[0]?.content).toContain('attachment unavailable');
  });

  test('staged media expires and oversized staging is refused', () => {
    const { bridge, store } = makeBridge();
    expect(bridge.stageInboundMedia({
      chatId: CHAT, waMessageId: 'wamid.big', kind: 'document', mimeType: 'application/pdf',
      fileName: 'big.pdf', bytes: Buffer.alloc(17 * 1024 * 1024),
    }, T0)).toBe(false);
    expect(bridge.stageInboundMedia({
      chatId: CHAT, waMessageId: 'wamid.old', kind: 'image', mimeType: 'image/png', fileName: 'old.png', bytes: PNG_BYTES,
    }, T0)).toBe(true);
    expect(store.health(T0).stagedMedia).toBe(1);
    store.expireStagedMedia(T0 + 25 * 3_600_000);
    expect(store.health(T0 + 25 * 3_600_000).stagedMedia).toBe(0);
  });
});

describe('chatwoot depth: labels sync', () => {
  test('CRM tag change pushes the full label set to Chatwoot once; echo of the same set is a no-op', async () => {
    const { bridge, fake, tagSets } = makeBridge();
    tagSets.set(CHAT, ['vip', 'lead']);
    catalog(bridge, 'contact.tagged', { tag: 'vip', tags: ['vip', 'lead'] });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.labelsByConversation.get(100)).toEqual(['lead', 'vip']);
    const labelCalls = fake.calls.filter((c) => c.path.endsWith('/labels')).length;
    // Same set again (e.g. the echo of an inbound apply) must not call Chatwoot.
    catalog(bridge, 'contact.tagged', { tags: ['vip', 'lead'] }, T0 + 2_000);
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.calls.filter((c) => c.path.endsWith('/labels')).length).toBe(labelCalls);
  });

  test('Chatwoot label change applies to CRM tags with audit, and the resulting tag event does not echo back', async () => {
    const { bridge, fake, tagSets, store } = makeBridge();
    const body = JSON.stringify({
      event: 'conversation_updated', id: 100, status: 'open', inbox_id: 2,
      labels: ['billing', 'urgent'],
      changed_attributes: [{ labels: [[], ['billing', 'urgent']] }],
      account: { id: 1 },
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.status).toBe(200);
    expect(tagSets.get(CHAT)).toEqual(['billing', 'urgent']);
    expect(store.listAudit(10).some((a) => a.kind === 'labels' && a.origin === 'chatwoot')).toBe(true);
    // The CRM write fires contact.tagged; the bridge must recognize its own sync state.
    catalog(bridge, 'contact.tagged', { tags: ['billing', 'urgent'] }, T0 + 1_000);
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    expect(fake.calls.filter((c) => c.path.endsWith('/labels'))).toHaveLength(0);
  });

  test('untag event exists in the catalog and shrinks the Chatwoot label set', async () => {
    expect(EVENT_CATALOG.some((e) => e.name === 'contact.untagged')).toBe(true);
    const { bridge, fake, tagSets } = makeBridge();
    tagSets.set(CHAT, ['vip']);
    catalog(bridge, 'contact.tagged', { tags: ['vip'] });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    tagSets.set(CHAT, []);
    catalog(bridge, 'contact.untagged', { tag: 'vip', tags: [] }, T0 + 2_000);
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.labelsByConversation.get(100)).toEqual([]);
  });
});

describe('chatwoot depth: assignment + inbound status', () => {
  test('WhatsApp assignment maps owner to the configured Chatwoot agent; unassign clears it', async () => {
    const { bridge, fake } = makeBridge();
    catalog(bridge, 'conversation.assigned', { assignee: 'owner' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.assigneeByConversation.get(100)).toBe(42);
    catalog(bridge, 'conversation.assigned', { assignee: null }, T0 + 2_000);
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.assigneeByConversation.get(100)).toBeNull();
  });

  test('unmapped roster assignee dead-letters with an auditable reason instead of guessing an agent', async () => {
    const { bridge, fake, store } = makeBridge();
    catalog(bridge, 'conversation.assigned', { assignee: '123e4567-e89b-42d3-a456-426614174000' });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.dead).toBe(1);
    expect(fake.calls.filter((c) => c.path.endsWith('/assignments'))).toHaveLength(0);
    expect(store.listDeliveries(5).find((d) => d.state === 'dead')?.lastError).toContain('unmapped_assignee');
    expect(store.listAudit(10).some((a) => a.kind === 'assignment' && a.detail.includes('unmapped'))).toBe(true);
  });

  test('Chatwoot assignee change applies locally as helpdesk actor; unknown agent is ignored with audit', async () => {
    const { bridge, assignments, store } = makeBridge();
    const body = JSON.stringify({
      event: 'conversation_updated', id: 100, inbox_id: 2,
      changed_attributes: [{ assignee_id: [null, 42] }],
      meta: { assignee: { id: 42 } },
      account: { id: 1 },
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.status).toBe(200);
    expect(assignments).toEqual([{ chatId: CHAT, assignee: 'owner', actor: 'helpdesk' }]);

    const unknown = JSON.stringify({
      event: 'conversation_updated', id: 100, inbox_id: 2,
      changed_attributes: [{ assignee_id: [42, 777] }],
      account: { id: 1 },
    });
    await bridge.handleWebhook(unknown, headers(unknown), T0 + 1_000);
    expect(assignments).toHaveLength(1);
    expect(store.listAudit(10).some((a) => a.kind === 'assignment' && a.detail.includes('unknown_agent'))).toBe(true);
  });

  test('Chatwoot resolve/reopen/snooze drive the local lifecycle; resolved->pending routes via open', async () => {
    const { bridge, statusChanges, setLocalStatus } = makeBridge();
    const resolve = JSON.stringify({
      event: 'conversation_updated', id: 100, inbox_id: 2, status: 'resolved',
      changed_attributes: [{ status: ['open', 'resolved'] }], account: { id: 1 },
    });
    await bridge.handleWebhook(resolve, headers(resolve), T0);
    expect(statusChanges.at(-1)).toEqual({ chatId: CHAT, status: 'resolved', actor: 'helpdesk' });

    const snooze = JSON.stringify({
      event: 'conversation_updated', id: 100, inbox_id: 2, status: 'snoozed',
      changed_attributes: [{ status: ['resolved', 'snoozed'] }], account: { id: 1 },
    });
    await bridge.handleWebhook(snooze, headers(snooze), T0 + 1_000);
    // resolved -> pending is invalid locally, so the bridge reopens first.
    expect(statusChanges.slice(-2).map((c) => c.status)).toEqual(['open', 'pending']);
    setLocalStatus('pending');
  });

  test('inbound status apply does not echo a toggle back to Chatwoot', async () => {
    const { bridge, fake } = makeBridge();
    const resolve = JSON.stringify({
      event: 'conversation_updated', id: 100, inbox_id: 2, status: 'resolved',
      changed_attributes: [{ status: ['open', 'resolved'] }], account: { id: 1 },
    });
    await bridge.handleWebhook(resolve, headers(resolve), T0);
    // Local lifecycle write emits conversation.status_changed; drain must no-op the toggle.
    catalog(bridge, 'conversation.status_changed', { status: 'resolved' }, T0 + 1_000);
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    expect(fake.calls.filter((c) => c.path.endsWith('/toggle_status'))).toHaveLength(0);
  });
});

describe('chatwoot depth: attachment reply-back', () => {
  test('agent image attachment is fetched from Chatwoot and sent to WhatsApp as an image with caption', async () => {
    const { bridge, sentImages, sentTexts } = makeBridge();
    const body = JSON.stringify({
      event: 'message_created', id: 6001, content: 'here is the invoice photo', message_type: 'outgoing', private: false,
      sender: { id: 42, type: 'user' }, conversation: { id: 100, inbox_id: 2 }, account: { id: 1 },
      attachments: [{
        id: 1, file_type: 'image', file_size: PNG_BYTES.length,
        data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/abc/photo.png',
      }],
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sentImages).toHaveLength(1);
    expect(sentImages[0]?.bytes).toBe(PNG_BYTES.length);
    expect(sentImages[0]?.caption).toContain('invoice photo');
    expect(sentTexts).toHaveLength(0);
  });

  test('unsupported attachment kind sends the text, posts a private note to Chatwoot, and records the gap', async () => {
    // #504 remainder: location attachments deliver as pins now; a pin
    // with no coordinates blocks fail-closed and records the gap.
    const { bridge, fake, sentTexts, store } = makeBridge();
    const body = JSON.stringify({
      event: 'message_created', id: 6002, content: 'see attached report', message_type: 'outgoing', private: false,
      sender: { id: 42, type: 'user' }, conversation: { id: 100, inbox_id: 2 }, account: { id: 1 },
      attachments: [{
        id: 2, file_type: 'location', file_size: 1234,
        data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/def/pin',
      }],
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sentTexts).toEqual([{ chatId: CHAT, text: 'see attached report' }]);
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('could not be delivered');
    expect(store.listAudit(10).some((a) => a.kind === 'location' && a.detail === 'blocked:invalid_location')).toBe(true);
  });

  test('attachment URL pointing at a metadata endpoint is blocked by the SSRF guard and nothing is sent', async () => {
    const { bridge, sentImages, sentTexts } = makeBridge();
    const body = JSON.stringify({
      event: 'message_created', id: 6003, content: '', message_type: 'outgoing', private: false,
      sender: { id: 42, type: 'user' }, conversation: { id: 100, inbox_id: 2 }, account: { id: 1 },
      attachments: [{
        id: 3, file_type: 'image', file_size: 100,
        data_url: 'http://169.254.169.254/latest/meta-data/',
      }],
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).not.toBe('sent');
    expect(sentImages).toHaveLength(0);
    expect(sentTexts).toHaveLength(0);
  });
});

describe('chatwoot depth: settings + send-path primitives', () => {
  test('settings validation accepts an agent map and rejects malformed entries', () => {
    const ok = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      defaultAgentId: 42, agentMap: { owner: 42, '123e4567-e89b-42d3-a456-426614174000': 7 },
    });
    expect(ok.ok).toBe(true);
    const badKey = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      agentMap: { 'not-a-roster-id': 7 },
    });
    expect(badKey.ok).toBe(false);
    const badValue = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      agentMap: { owner: -3 },
    });
    expect(badValue.ok).toBe(false);
  });

  test('decodeImageBase64 accepts a canonical PNG and rejects non-image or oversized payloads', () => {
    expect(decodeImageBase64(PNG_BASE64)?.byteLength).toBe(PNG_BYTES.length);
    expect(decodeImageBase64(Buffer.from('not an image').toString('base64'))).toBeNull();
    expect(decodeImageBase64('!!!not-base64!!!')).toBeNull();
    expect(decodeImageBase64(undefined)).toBeNull();
  });

  test('status surfaces sync counters and staged media health', async () => {
    const { bridge } = makeBridge();
    catalog(bridge, 'conversation.assigned', { assignee: 'owner' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const status = bridge.status(T0 + 2_000);
    expect(status.sync.assignmentsSynced).toBe(1);
    expect(status.health.stagedMedia).toBe(0);
  });

  test('store migration v2 is idempotent across reopen', () => {
    const db = new Database(':memory:');
    const first = new ChatwootStore(db);
    first.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2, defaultAgentId: 5 }, T0);
    const second = new ChatwootStore(db);
    expect(second.getSettings().defaultAgentId).toBe(5);
  });
});
