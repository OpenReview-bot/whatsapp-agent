import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import type { CatalogEnvelope, CatalogEventName } from '../src/domain/event-catalog';
import { MEDIA_KIND_CAPS, sniffMedia, writeOutboxFile, type MediaDescriptor, type MediaKind } from '../src/media/media-store';
import { ChatwootBridge } from '../src/integrations/chatwoot/chatwoot-bridge';
import { parseChatwootWebhook, validateChatwootSettings } from '../src/integrations/chatwoot/chatwoot-types';
import { getAllMigrationStatements } from '../src/persistence/postgres/migrate';

/**
 * #504 final remainders: document/voice/video reply-back composing the
 * #584 send surfaces, outbound voice/document/sticker mirroring from
 * staged send bytes, reaction + template mirroring, Chatwoot snooze
 * timing, group/LID mirroring, and multi-inbox routing.
 */

const T0 = 1_700_000_000_000;
const CHAT = '201001234567@s.whatsapp.net';
const GROUP = '120363012345678901@g.us';
const LID = '987654321098765@lid';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const SECRET = ['cw', 'hook', 'secret'].join('-');
const noJitter = () => 0.5;

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const OGG_BYTES = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(64, 7)]);
const MP4_BYTES = Buffer.concat([
  Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'ascii'), Buffer.from([0, 0, 0, 0]),
  Buffer.from('isomiso2', 'ascii'), Buffer.alloc(32, 3),
]);

function stickerWebpBytes(): Buffer {
  // Minimal VP8L WebP satisfying decodeStickerBase64's structural checks.
  const payload = Buffer.alloc(9, 0x2f);
  const body = Buffer.concat([Buffer.from('WEBPVP8L', 'ascii'), Buffer.from([payload.length, 0, 0, 0]), payload]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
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

interface FakeCall { method: string; path: string; body: Record<string, unknown>; rawBody: string }

function makeFakeChatwoot() {
  const calls: FakeCall[] = [];
  const messages: { id: number; conversationId: number; content: string; messageType: string; isPrivate: boolean; attachmentName?: string }[] = [];
  const createdContacts: Record<string, unknown>[] = [];
  const createdConversations: Record<string, unknown>[] = [];
  const toggles: { conversationId: number; status: string }[] = [];
  let nextMessage = 3000;
  let nextContact = 50;
  let nextConversation = 500;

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

    if (method === 'GET' && path.endsWith('/inboxes')) {
      return jsonResponse({ payload: [{ id: 2, name: 'WhatsApp' }, { id: 5, name: 'VIP' }, { id: 6, name: 'Egypt' }] });
    }
    if (method === 'GET' && path.endsWith('/contacts/search')) {
      const q = url.searchParams.get('q') ?? '';
      if (q.includes('201001234567')) return jsonResponse({ payload: [{ id: 7, identifier: CHAT, phone_number: '+201001234567' }] });
      return jsonResponse({ payload: [] });
    }
    if (method === 'POST' && path.endsWith('/contacts')) {
      createdContacts.push(body);
      return jsonResponse({ payload: { contact: { id: nextContact++ } } });
    }
    const contactConvs = path.match(/\/contacts\/(\d+)\/conversations$/);
    if (method === 'GET' && contactConvs) {
      if (contactConvs[1] === '7') return jsonResponse({ payload: [{ id: 100, source_id: CHAT, status: 'open' }] });
      return jsonResponse({ payload: [] });
    }
    if (method === 'POST' && path.endsWith('/conversations')) {
      createdConversations.push(body);
      return jsonResponse({ id: nextConversation++ });
    }
    const msgCreate = path.match(/\/conversations\/(\d+)\/messages$/);
    if (method === 'POST' && msgCreate) {
      const isMultipart = rawBody.includes('attachments[]');
      const nameMatch = /filename="([^"]+)"/.exec(rawBody);
      const msg = {
        id: nextMessage++, conversationId: Number(msgCreate[1]),
        content: typeof body.content === 'string' ? body.content : (/name="content"\r\n\r\n([^\r]*)/.exec(rawBody)?.[1] ?? ''),
        messageType: typeof body.message_type === 'string' ? body.message_type : (/name="message_type"\r\n\r\n([^\r]*)/.exec(rawBody)?.[1] ?? ''),
        isPrivate: body.private === true || /name="private"\r\n\r\ntrue/.test(rawBody),
        ...(isMultipart ? { attachmentName: nameMatch?.[1] } : {}),
      };
      messages.push(msg);
      return jsonResponse({ id: msg.id, sender: { id: 99, type: 'user' } });
    }
    const toggle = path.match(/\/conversations\/(\d+)\/toggle_status$/);
    if (method === 'POST' && toggle) {
      const status = typeof body.status === 'string' ? body.status : 'open';
      toggles.push({ conversationId: Number(toggle[1]), status });
      return jsonResponse({ payload: { current_status: status } });
    }
    if (method === 'GET' && path.includes('/rails/active_storage/')) {
      if (path.endsWith('.pdf')) return new Response(new Uint8Array(PDF_BYTES), { status: 200, headers: { 'content-type': 'application/pdf' } });
      if (path.endsWith('.ogg')) return new Response(new Uint8Array(OGG_BYTES), { status: 200, headers: { 'content-type': 'audio/ogg' } });
      if (path.endsWith('.mp4')) return new Response(new Uint8Array(MP4_BYTES), { status: 200, headers: { 'content-type': 'video/mp4' } });
      if (path.endsWith('.webp')) return new Response(new Uint8Array(stickerWebpBytes()), { status: 200, headers: { 'content-type': 'image/webp' } });
      return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;

  return { fetchImpl, calls, messages, createdContacts, createdConversations, toggles };
}

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeBridge(settingsPatch: Record<string, unknown> = {}) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const fake = makeFakeChatwoot();
  const store = memory.getChatwootStore();
  store.saveSettings({
    enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
    defaultAgentId: 42, agentMap: { owner: 42 },
    ...settingsPatch,
  }, T0);
  store.upsertMapping(CHAT, { contactId: 7, conversationId: 100, inboxId: 2 }, T0);

  const admitted = new Map<string, { bytes: Buffer; kind: string; mimetype: string; fileName: string }>();
  const sent: { kind: string; chatId: string; text?: string; caption?: string; bytes?: number; fileName?: string }[] = [];
  let n = 0;
  const delivery = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, text) => { sent.push({ kind: 'text', chatId, text }); return { messageId: `wamid.out${++n}` }; },
    prepareImage: async () => ({ bytes: PNG_BYTES, mimetype: 'image/png' }),
    sendImage: async (chatId, bytes, options) => {
      sent.push({ kind: 'image', chatId, bytes: bytes.byteLength, caption: options?.caption });
      return { messageId: `wamid.img${++n}` };
    },
    prepareMedia: async (media) => {
      const found = admitted.get(media.ref);
      if (!found) throw new Error('media ref not admitted in test');
      return {
        bytes: found.bytes, kind: media.kind, mimetype: found.mimetype, fileName: found.fileName,
        sizeBytes: found.bytes.byteLength, waveformPresent: media.kind === 'voice',
        ...(media.kind === 'voice' ? { seconds: 3, durationSeconds: 3 } : {}),
      };
    },
    sendDocument: async (chatId, prepared, options) => {
      sent.push({ kind: 'document', chatId, bytes: prepared.bytes.byteLength, caption: options?.caption, fileName: prepared.fileName });
      return { messageId: `wamid.doc${++n}` };
    },
    sendAudioFile: async (chatId, prepared, options) => {
      sent.push({ kind: 'audio', chatId, bytes: prepared.bytes.byteLength, caption: options?.caption, fileName: prepared.fileName });
      return { messageId: `wamid.aud${++n}` };
    },
    sendVideoFile: async (chatId, prepared, options) => {
      sent.push({ kind: 'video', chatId, bytes: prepared.bytes.byteLength, caption: options?.caption, fileName: prepared.fileName });
      return { messageId: `wamid.vid${++n}` };
    },
    sendVoice: async (chatId, bytes) => {
      sent.push({ kind: 'voice', chatId, bytes: bytes.byteLength });
      return { messageId: `wamid.voi${++n}` };
    },
    sendSticker: async (chatId, bytes) => {
      sent.push({ kind: 'sticker', chatId, bytes: bytes.byteLength });
      return { messageId: `wamid.stk${++n}` };
    },
    sendReaction: async (chatId, targetMessageId, emoji) => {
      sent.push({ kind: 'reaction', chatId, text: `${emoji}->${targetMessageId}` });
      return { messageId: `wamid.rea${++n}` };
    },
  });

  const tagSets = new Map<string, string[]>();
  const statusChanges: { chatId: string; status: string; actor: string }[] = [];
  let localStatus = 'open';

  const bridge = new ChatwootBridge({
    store,
    apiToken: ['cw', 'token', 'test'].join('-'),
    webhookSecret: SECRET,
    fetchImpl: fake.fetchImpl,
    lookupImpl: async () => ['93.184.216.34'],
    contactName: (chatId) => (chatId === GROUP ? 'Family Group' : 'Test Customer'),
    getDelivery: () => delivery,
    setChatMode: (chatId, mode) => memory.setChatMode(chatId, mode),
    expireHeldDrafts: (chatId) => memory.expireHeldDraftsForChat(chatId),
    getContactTags: (chatId) => tagSets.get(chatId) ?? [],
    setContactTags: (chatId, names) => { tagSets.set(chatId, [...names]); },
    assignConversation: () => ({ ok: true as const, changed: true }),
    setConversationStatus: (chatId, status, actor) => {
      if (localStatus === 'resolved' && status === 'pending') {
        return { ok: false as const, reason: 'invalid_transition' as const };
      }
      const changed = localStatus !== status;
      localStatus = status;
      statusChanges.push({ chatId, status, actor });
      return { ok: true as const, changed };
    },
    admitReplyMedia: async ({ fileName, bytes, forVoice }) => {
      const ref = `cw-${admitted.size + 1}-${fileName}`;
      const sniffed = sniffMedia(bytes, fileName);
      if (!sniffed) throw Object.assign(new Error('unsupported'), { code: 'unsupported_type' });
      if (forVoice && sniffed.kind !== 'audio') throw Object.assign(new Error('not audio'), { code: 'unsupported_type' });
      const kind: MediaKind = forVoice ? 'voice' : sniffed.kind;
      admitted.set(ref, { bytes: Buffer.from(bytes), kind, mimetype: sniffed.mimetype, fileName });
      const descriptor: MediaDescriptor = {
        ref, kind, mimetype: sniffed.mimetype, fileName,
        sizeBytes: bytes.byteLength, sha256: 'a'.repeat(64),
      };
      return descriptor;
    },
  });
  return { memory, store, fake, bridge, sent, tagSets, statusChanges, delivery };
}

function catalogEvent(bridge: ChatwootBridge, event: CatalogEventName, chatId: string, data: Record<string, unknown>, now = T0) {
  bridge.enqueueCatalogEvent({
    event, version: 1, occurredAt: new Date(now).toISOString(), source: 'crm', chatId,
    data: { chatId, ...data },
  }, now);
}

function replyWebhook(attachments: Record<string, unknown>[], content: string, id = 7001, conversationId = 100, inboxId = 2): string {
  return JSON.stringify({
    event: 'message_created', id, content, message_type: 'outgoing', private: false,
    sender: { id: 42, type: 'user' }, conversation: { id: conversationId, inbox_id: inboxId }, account: { id: 1 },
    attachments,
  });
}

describe('media core: video send kind (#584 composition)', () => {
  test('sniffMedia recognizes mp4/mov/webm video and keeps m4a audio', () => {
    expect(sniffMedia(MP4_BYTES, 'clip.mp4')).toEqual({ kind: 'video', mimetype: 'video/mp4' });
    const mov = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypqt  ', 'ascii'), Buffer.alloc(16, 1)]);
    expect(sniffMedia(mov, 'clip.mov')).toEqual({ kind: 'video', mimetype: 'video/quicktime' });
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24, 2)]);
    expect(sniffMedia(webm, 'clip.webm')).toEqual({ kind: 'video', mimetype: 'video/webm' });
    const m4a = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A ', 'ascii'), Buffer.alloc(16, 1)]);
    expect(sniffMedia(m4a, 'note.m4a')).toEqual({ kind: 'audio', mimetype: 'audio/mp4' });
    expect(MEDIA_KIND_CAPS.video).toBe(16 * 1024 * 1024);
  });

  test('writeOutboxFile admits video and refuses video over the 16 MiB cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wa-video-'));
    try {
      const descriptor = await writeOutboxFile(dir, 'clip.mp4', MP4_BYTES);
      expect(descriptor.kind).toBe('video');
      const oversized = Buffer.concat([MP4_BYTES, Buffer.alloc(16 * 1024 * 1024, 0)]);
      expect(writeOutboxFile(dir, 'big.mp4', oversized)).rejects.toMatchObject({ code: 'too_large' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a document intent carrying video dispatches through sendVideoFile with video metadata', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const seen: CatalogEnvelope[] = [];
    memory.getCrmStore().onCatalogEvent = (envelope) => seen.push(envelope);
    const videoSends: { chatId: string; caption?: string }[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'wamid.t' }),
      prepareMedia: async (media) => ({
        bytes: MP4_BYTES, kind: media.kind, mimetype: media.mimetype, fileName: media.fileName,
        sizeBytes: MP4_BYTES.byteLength, waveformPresent: false,
      }),
      sendDocument: async () => { throw new Error('document adapter must not receive video'); },
      sendVideoFile: async (chatId, _prepared, options) => {
        videoSends.push({ chatId, caption: options?.caption });
        return { messageId: 'wamid.vid1' };
      },
    });
    const result = await service.sendDocument({
      sourceKind: 'ui', sourceId: 'vid-1', sourceRevision: 1, actionKind: 'document',
      chatId: CHAT, text: 'watch this', policyRevision: 1,
      media: { ref: 'clip.mp4', kind: 'video', mimetype: 'video/mp4', fileName: 'clip.mp4', sizeBytes: MP4_BYTES.byteLength, sha256: 'b'.repeat(64) },
    });
    expect(result.intent.state).toBe('accepted');
    expect(result.media?.mediaKind).toBe('video');
    expect(videoSends).toEqual([{ chatId: CHAT, caption: 'watch this' }]);
    const sentEvent = seen.find((e) => e.event === 'message.sent');
    expect(sentEvent?.data).toMatchObject({ mediaKind: 'video', mediaFileName: 'clip.mp4', actionKind: 'document' });
  });
});

describe('send-path staging + emission widening (#504)', () => {
  test('stageSentMedia receives the exact sent bytes for voice, document, image and sticker sends', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const staged: { mediaKind: string; waMessageId: string; bytes: number; fileName?: string }[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'wamid.t' }),
      prepareVoice: async () => ({ bytes: OGG_BYTES, seconds: 3, durationSeconds: 3, waveformPresent: false }),
      sendVoice: async () => ({ messageId: 'wamid.voice1' }),
      prepareMedia: async (media) => ({
        bytes: PDF_BYTES, kind: media.kind, mimetype: media.mimetype, fileName: media.fileName,
        sizeBytes: PDF_BYTES.byteLength, waveformPresent: false,
      }),
      sendDocument: async () => ({ messageId: 'wamid.doc1' }),
      sendImage: async () => ({ messageId: 'wamid.img1' }),
      sendSticker: async () => ({ messageId: 'wamid.stk1' }),
      stageSentMedia: (input) => {
        staged.push({ mediaKind: input.mediaKind, waMessageId: input.waMessageId, bytes: input.bytes.byteLength, fileName: input.fileName });
      },
    });
    await service.sendVoice({
      sourceKind: 'ui', sourceId: 'v-1', sourceRevision: 1, actionKind: 'voice',
      chatId: CHAT, text: 'hello', policyRevision: 1,
    });
    await service.sendDocument({
      sourceKind: 'ui', sourceId: 'd-1', sourceRevision: 1, actionKind: 'document',
      chatId: CHAT, text: 'report', policyRevision: 1,
      media: { ref: 'report.pdf', kind: 'document', mimetype: 'application/pdf', fileName: 'report.pdf', sizeBytes: PDF_BYTES.byteLength, sha256: 'c'.repeat(64) },
    });
    await service.sendImage({
      sourceKind: 'ui', sourceId: 'i-1', sourceRevision: 1, actionKind: 'image',
      chatId: CHAT, text: 'photo', policyRevision: 1, imageBase64: PNG_BASE64,
    });
    await service.sendSticker({
      sourceKind: 'ui', sourceId: 's-1', sourceRevision: 1, actionKind: 'sticker',
      chatId: CHAT, text: '[Sticker]', policyRevision: 1, stickerBase64: stickerWebpBytes().toString('base64'),
    });
    expect(staged).toEqual([
      { mediaKind: 'voice', waMessageId: 'wamid.voice1', bytes: OGG_BYTES.byteLength, fileName: 'voice-note.ogg' },
      { mediaKind: 'document', waMessageId: 'wamid.doc1', bytes: PDF_BYTES.byteLength, fileName: 'report.pdf' },
      { mediaKind: 'image', waMessageId: 'wamid.img1', bytes: PNG_BYTES.byteLength, fileName: 'image.png' },
      { mediaKind: 'sticker', waMessageId: 'wamid.stk1', bytes: stickerWebpBytes().byteLength, fileName: 'sticker.webp' },
    ]);
  });

  test('sticker and reaction sends emit message.sent with mirrorable fields', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const seen: CatalogEnvelope[] = [];
    memory.getCrmStore().onCatalogEvent = (envelope) => seen.push(envelope);
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'wamid.t' }),
      sendSticker: async () => ({ messageId: 'wamid.stk2' }),
      sendReaction: async () => ({ messageId: 'wamid.rea2' }),
    });
    await service.sendSticker({
      sourceKind: 'ui', sourceId: 's-2', sourceRevision: 1, actionKind: 'sticker',
      chatId: CHAT, text: '[Sticker]', policyRevision: 1, stickerBase64: stickerWebpBytes().toString('base64'),
    });
    // #962: a reaction must target a message the chat holds.
    memory.addMessage({ id: 'wamid.target1', chatId: CHAT, sender: CHAT, text: 'hi', timestamp: 1, isFromMe: false, type: 'text' });
    await service.sendReaction({
      sourceKind: 'ui', sourceId: 'r-2', sourceRevision: 1, actionKind: 'reaction',
      chatId: CHAT, text: '👍', policyRevision: 1, replyToMessageId: 'wamid.target1',
    });
    const stickerEvent = seen.find((e) => e.event === 'message.sent' && e.data.actionKind === 'sticker');
    expect(stickerEvent?.data).toMatchObject({ messageId: 'wamid.stk2', mediaKind: 'sticker' });
    const reactionEvent = seen.find((e) => e.event === 'message.sent' && e.data.actionKind === 'reaction');
    expect(reactionEvent?.data).toMatchObject({
      messageId: 'wamid.rea2', reactionEmoji: '👍', reactionTargetMessageId: 'wamid.target1',
    });
  });

  test('an accepted template send emits message.sent naming the template and its parameters', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const seen: CatalogEnvelope[] = [];
    memory.getCrmStore().onCatalogEvent = (envelope) => seen.push(envelope);
    const directory = new ContactIdentityDirectory();
    const now = Date.now();
    try {
      directory.observeAlias({ brandId: 'brand-alpha', jid: CHAT });
      const service = new SendIntentService({
        memoryStore: memory,
        brandId: 'brand-alpha',
        recipientDirectory: directory,
        verifyTemplateEligibility: async () => ({
          consentRef: 'consent-1', optedInAtMs: now - 86_400_000,
          approvedTemplate: { name: 'delivery_update', languageCode: 'en_US' },
          sourceWorkflowId: 'wf-1', relevant: true, relevanceVerifiedAtMs: now,
          relevanceExpiresAtMs: now + 30_000, quietHours: { from: 0, to: 0, timeZone: 'UTC' },
        }),
        sendText: async () => { throw new Error('freeform forbidden'); },
        sendTemplate: async () => ({ messageId: 'wamid.tpl1' }),
      });
      await service.sendTemplate({
        sourceKind: 'autopilot', sourceId: 'tpl-1', sourceRevision: 1, actionKind: 'template',
        chatId: CHAT, text: '', policyRevision: 1, expiresAt: now + 60_000,
        template: {
          name: 'delivery_update', languageCode: 'en_US',
          components: [{ type: 'body', parameters: [{ type: 'text', text: 'Order 42' }, { type: 'text', text: 'tomorrow' }] }],
        },
        templateEligibility: {
          consentRef: 'consent-1', optedInAtMs: now - 86_400_000, sourceWorkflowId: 'wf-1',
          relevanceVerifiedAtMs: now - 1_000, quietHours: { from: 0, to: 0, timeZone: 'UTC' },
        },
      });
      const event = seen.find((e) => e.event === 'message.sent' && e.data.actionKind === 'template');
      expect(event?.data).toMatchObject({ messageId: 'wamid.tpl1', templateName: 'delivery_update', templateLanguage: 'en_US' });
      expect(String(event?.data.text)).toContain('delivery_update');
      expect(String(event?.data.text)).toContain('Order 42');
    } finally {
      directory.close();
    }
  });
});

describe('chatwoot final: media reply-back (Chatwoot -> WhatsApp)', () => {
  test('a file attachment downloads, admits and sends as a document with the caption', async () => {
    const { bridge, sent, store } = makeBridge();
    const body = replyWebhook([{
      id: 1, file_type: 'file', file_size: PDF_BYTES.length,
      data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/x/report.pdf',
    }], 'here is the report');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent).toEqual([{ kind: 'document', chatId: CHAT, bytes: PDF_BYTES.length, caption: 'here is the report', fileName: 'report.pdf' }]);
    expect(store.listAudit(10).some((a) => a.kind === 'media' && a.detail === 'mirrored:document')).toBe(true);
  });

  test('an audio attachment sends as a voice note and the caption text still goes as its own message', async () => {
    const { bridge, sent, store } = makeBridge();
    const body = replyWebhook([{
      id: 2, file_type: 'audio', file_size: OGG_BYTES.length,
      data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/x/note.ogg',
    }], 'listen to this');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent).toContainEqual({ kind: 'voice', chatId: CHAT, bytes: OGG_BYTES.length });
    expect(sent).toContainEqual({ kind: 'text', chatId: CHAT, text: 'listen to this' });
    expect(store.listAudit(10).some((a) => a.kind === 'media' && a.detail === 'mirrored:voice')).toBe(true);
  });

  test('a video attachment sends as a video with the caption', async () => {
    const { bridge, sent } = makeBridge();
    const body = replyWebhook([{
      id: 3, file_type: 'video', file_size: MP4_BYTES.length,
      data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/x/clip.mp4',
    }], 'watch');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent).toEqual([{ kind: 'video', chatId: CHAT, bytes: MP4_BYTES.length, caption: 'watch', fileName: 'clip.mp4' }]);
  });

  test('a sticker-shaped webp attachment sends as a sticker, not an image', async () => {
    const { bridge, sent } = makeBridge();
    const body = replyWebhook([{
      id: 4, file_type: 'image', file_size: stickerWebpBytes().length,
      data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/x/sticker.webp',
    }], '');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent).toEqual([{ kind: 'sticker', chatId: CHAT, bytes: stickerWebpBytes().length }]);
  });

  test('a location attachment without coordinates fails closed while the text delivers', async () => {
    // #504 remainder: location reply-back ships through the #498 send
    // surface; a pin with no coordinates blocks honestly instead of
    // faking delivery (valid pins are covered in chatwoot-location).
    const { bridge, sent, fake } = makeBridge();
    const body = replyWebhook([{
      id: 5, file_type: 'location', file_size: 0,
      data_url: 'https://chatwoot.example.com/rails/active_storage/blobs/x/pin',
    }], 'meet here');
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('sent');
    expect(sent).toEqual([{ kind: 'text', chatId: CHAT, text: 'meet here' }]);
    const note = fake.messages.find((m) => m.isPrivate);
    expect(note?.content).toContain('location');
    expect(note?.content).not.toContain('#621');
  });
});

describe('chatwoot final: outbound mirroring from staged send bytes', () => {
  test('an outbound voice send mirrors its staged bytes as a Chatwoot attachment', async () => {
    const { bridge, fake, store } = makeBridge();
    expect(bridge.stageOutboundMedia({
      chatId: CHAT, waMessageId: 'wamid.v1', kind: 'voice', mimeType: 'audio/ogg; codecs=opus', fileName: 'voice-note.ogg', bytes: OGG_BYTES,
    }, T0)).toBe(true);
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.v1', text: '', actionKind: 'voice', mediaKind: 'voice', mediaFileName: 'voice-note.ogg', sourceKind: 'ui', sourceId: 'v-1',
    });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.delivered).toBe(1);
    const mirrored = fake.messages.find((m) => m.attachmentName === 'voice-note.ogg');
    expect(mirrored?.messageType).toBe('outgoing');
    expect(store.getStagedMedia('wamid.v1')).toBeUndefined();
    expect(store.listAudit(10).some((a) => a.kind === 'media' && a.detail === 'mirrored:voice')).toBe(true);
  });

  test('an outbound document send mirrors with its real file name', async () => {
    const { bridge, fake } = makeBridge();
    bridge.stageOutboundMedia({
      chatId: CHAT, waMessageId: 'wamid.d1', kind: 'document', mimeType: 'application/pdf', fileName: 'invoice.pdf', bytes: PDF_BYTES,
    }, T0);
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.d1', text: 'invoice', actionKind: 'document', mediaKind: 'document', mediaFileName: 'invoice.pdf', sourceKind: 'ui', sourceId: 'd-1',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.some((m) => m.attachmentName === 'invoice.pdf')).toBe(true);
  });

  test('an outbound sticker send mirrors the webp as an attachment', async () => {
    const { bridge, fake } = makeBridge();
    bridge.stageOutboundMedia({
      chatId: CHAT, waMessageId: 'wamid.s1', kind: 'sticker', mimeType: 'image/webp', fileName: 'sticker.webp', bytes: stickerWebpBytes(),
    }, T0);
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.s1', text: '', actionKind: 'sticker', mediaKind: 'sticker', sourceKind: 'ui', sourceId: 's-1',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.messages.some((m) => m.attachmentName === 'sticker.webp')).toBe(true);
  });

  test('outbound and inbound reactions mirror as private notes naming the emoji', async () => {
    const { bridge, fake, store } = makeBridge();
    store.recordMessageMapping('wamid.target1', 4242, CHAT, 'mirror', T0);
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.r1', text: '', actionKind: 'reaction', reactionEmoji: '👍', reactionTargetMessageId: 'wamid.target1', sourceKind: 'ui', sourceId: 'r-1',
    });
    catalogEvent(bridge, 'message.reaction', CHAT, {
      messageId: 'wamid.target1', reactionEmoji: '❤️', reactionTargetMessageId: 'wamid.target1',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const notes = fake.messages.filter((m) => m.isPrivate);
    expect(notes.some((m) => m.content.includes('👍'))).toBe(true);
    expect(notes.some((m) => m.content.includes('❤️'))).toBe(true);
    expect(store.listAudit(10).filter((a) => a.kind === 'reaction' && a.detail === 'mirrored:reaction')).toHaveLength(2);
  });

  test('a template send mirrors as an outgoing message naming the template and parameters', async () => {
    const { bridge, fake, store } = makeBridge();
    catalogEvent(bridge, 'message.sent', CHAT, {
      messageId: 'wamid.tpl9', text: '📋 Template "delivery_update" (en_US): Order 42, tomorrow',
      actionKind: 'template', templateName: 'delivery_update', templateLanguage: 'en_US', sourceKind: 'autopilot', sourceId: 'tpl-9',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    const mirrored = fake.messages.find((m) => m.content.includes('delivery_update'));
    expect(mirrored?.messageType).toBe('outgoing');
    expect(store.listAudit(10).some((a) => a.kind === 'template' && a.detail === 'mirrored:template')).toBe(true);
  });
});

describe('chatwoot final: snooze timing', () => {
  test('webhook parsing reads snoozed_until from changed attributes and top-level fields', () => {
    const untilIso = new Date(T0 + 3_600_000).toISOString();
    const fromChanged = parseChatwootWebhook({
      event: 'conversation_updated', id: 100, status: 'snoozed',
      changed_attributes: [{ status: ['open', 'snoozed'] }, { snoozed_until: [null, untilIso] }],
    });
    expect(fromChanged?.snoozedUntil).toBe(T0 + 3_600_000);
    const fromTop = parseChatwootWebhook({
      event: 'conversation_updated', id: 100, status: 'snoozed', snoozed_until: untilIso,
    });
    expect(fromTop?.snoozedUntil).toBe(T0 + 3_600_000);
  });

  test('a snoozed conversation parks locally as pending and reopens at expiry during drain', async () => {
    const { bridge, store, fake, statusChanges } = makeBridge();
    const until = T0 + 3_600_000;
    const body = JSON.stringify({
      event: 'conversation_updated', id: 100, status: 'snoozed', inbox_id: 2, account: { id: 1 },
      changed_attributes: [{ status: ['open', 'snoozed'] }, { snoozed_until: [null, new Date(until).toISOString()] }],
    });
    const result = await bridge.handleWebhook(body, headers(body), T0);
    expect(result.outcome).toBe('synced');
    expect(statusChanges).toContainEqual({ chatId: CHAT, status: 'pending', actor: 'helpdesk' });
    expect(store.getMapping(CHAT)?.snoozeUntil).toBe(until);
    expect(bridge.status(T0).health.snoozed).toBe(1);

    await bridge.drain({ now: until + 1_000, random: noJitter });
    expect(statusChanges).toContainEqual({ chatId: CHAT, status: 'open', actor: 'helpdesk' });
    expect(fake.toggles).toContainEqual({ conversationId: 100, status: 'open' });
    expect(store.getMapping(CHAT)?.snoozeUntil).toBeUndefined();
    expect(store.listAudit(10).some((a) => a.kind === 'snooze' && a.detail === 'snooze_expired')).toBe(true);
    expect(bridge.status(until + 2_000).sync.snoozesExpired).toBe(1);
  });

  test('an inbound message during snooze reopens the Chatwoot conversation and clears the snooze', async () => {
    const { bridge, store, fake } = makeBridge();
    store.upsertMapping(CHAT, { lastStatus: 'pending', statusOrigin: 'chatwoot', snoozeUntil: T0 + 3_600_000 }, T0);
    catalogEvent(bridge, 'message.received', CHAT, { messageId: 'wamid.in9', text: 'are you there?', messageType: 'text' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.toggles).toContainEqual({ conversationId: 100, status: 'open' });
    expect(store.getMapping(CHAT)?.snoozeUntil).toBeUndefined();
  });

  test('a local pending status mirrors to Chatwoot as pending, not open', async () => {
    const { bridge, fake } = makeBridge();
    catalogEvent(bridge, 'conversation.status_changed', CHAT, { status: 'pending' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.toggles).toContainEqual({ conversationId: 100, status: 'pending' });
  });
});

describe('chatwoot final: group and LID mirroring', () => {
  test('with group mirroring on, a group message mirrors with sender attribution and reply-back reaches the group', async () => {
    const { bridge, fake, sent } = makeBridge({ groupMirror: true });
    catalogEvent(bridge, 'message.received', GROUP, {
      messageId: 'wamid.g1', text: 'hello everyone', messageType: 'text', senderName: 'Sara', senderId: '201009999999@s.whatsapp.net',
    });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.createdContacts).toHaveLength(1);
    expect(fake.createdContacts[0]).toMatchObject({ identifier: GROUP, name: 'Family Group' });
    expect(fake.createdContacts[0]?.phone_number).toBeUndefined();
    const mirrored = fake.messages.find((m) => m.content.includes('hello everyone'));
    expect(mirrored?.content).toContain('[Sara]');
    expect(mirrored?.messageType).toBe('incoming');

    const conversationId = Number(fake.createdConversations[0] && 500);
    const body = replyWebhook([], 'reply to the group', 7002, conversationId, 2);
    const result = await bridge.handleWebhook(body, headers(body, T0 + 2_000), T0 + 2_000);
    expect(result.outcome).toBe('sent');
    expect(sent).toContainEqual({ kind: 'text', chatId: GROUP, text: 'reply to the group' });
  });

  test('group mirroring defaults off: group events enqueue nothing until the owner opts in', async () => {
    const { bridge, fake } = makeBridge();
    catalogEvent(bridge, 'message.received', GROUP, { messageId: 'wamid.g2', text: 'quiet', messageType: 'text' });
    const summary = await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(summary.attempted).toBe(0);
    expect(fake.messages).toHaveLength(0);
  });

  test('an @lid chat mirrors through an identifier contact with no phone number', async () => {
    const { bridge, fake } = makeBridge();
    catalogEvent(bridge, 'message.received', LID, { messageId: 'wamid.l1', text: 'hi from a hidden number', messageType: 'text' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.createdContacts).toHaveLength(1);
    expect(fake.createdContacts[0]).toMatchObject({ identifier: LID });
    expect(fake.createdContacts[0]?.phone_number).toBeUndefined();
    expect(fake.messages.some((m) => m.content.includes('hidden number'))).toBe(true);
  });
});

describe('chatwoot final: multi-inbox routing', () => {
  const routes = [
    { inboxId: 5, match: { tag: 'vip' } },
    { inboxId: 6, match: { phonePrefix: '20' } },
  ];

  test('first matching route wins: tag route, then phone prefix, then the default inbox', async () => {
    const { bridge, fake, tagSets } = makeBridge({ inboxRoutes: routes });
    tagSets.set(CHAT, ['VIP']);
    // CHAT already mapped to conversation 100 in inbox 2; use a fresh chat for routing.
    const vipChat = '201555000111@s.whatsapp.net';
    tagSets.set(vipChat, ['vip']);
    catalogEvent(bridge, 'message.received', vipChat, { messageId: 'wamid.r1', text: 'vip hello', messageType: 'text' });
    await bridge.drain({ now: T0 + 1_000, random: noJitter });
    expect(fake.createdConversations.at(-1)).toMatchObject({ inbox_id: 5 });

    const plainChat = '201555000222@s.whatsapp.net';
    catalogEvent(bridge, 'message.received', plainChat, { messageId: 'wamid.r2', text: 'plain hello', messageType: 'text' });
    await bridge.drain({ now: T0 + 2_000, random: noJitter });
    expect(fake.createdConversations.at(-1)).toMatchObject({ inbox_id: 6 });

    const foreignChat = '447555000333@s.whatsapp.net';
    catalogEvent(bridge, 'message.received', foreignChat, { messageId: 'wamid.r3', text: 'foreign hello', messageType: 'text' });
    await bridge.drain({ now: T0 + 3_000, random: noJitter });
    expect(fake.createdConversations.at(-1)).toMatchObject({ inbox_id: 2 });
  });

  test('webhooks from routed inboxes are accepted and unknown inboxes ignored', async () => {
    const { bridge, store } = makeBridge({ inboxRoutes: routes });
    store.upsertMapping(CHAT, { inboxId: 5 }, T0);
    const routed = replyWebhook([], 'from vip inbox', 7003, 100, 5);
    expect((await bridge.handleWebhook(routed, headers(routed), T0)).outcome).toBe('sent');
    const foreign = replyWebhook([], 'from elsewhere', 7004, 100, 9);
    expect((await bridge.handleWebhook(foreign, headers(foreign), T0)).detail).toBe('inbox_mismatch');
  });

  test('the connection test verifies every routed inbox exists', async () => {
    const { bridge } = makeBridge({ inboxRoutes: [{ inboxId: 77, match: { tag: 'vip' } }] });
    const result = await bridge.testConnection(T0);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('77');
  });

  test('settings validation bounds inbox routes and defaults the new toggles', () => {
    const ok = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2, inboxRoutes: routes,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.groupMirror).toBe(false);
      expect(ok.value.lidMirror).toBe(true);
      expect(ok.value.snoozeSync).toBe(true);
      expect(ok.value.inboxRoutes).toHaveLength(2);
    }
    const emptyMatch = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      inboxRoutes: [{ inboxId: 5, match: {} }],
    });
    expect(emptyMatch.ok).toBe(false);
    const badInbox = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      inboxRoutes: [{ inboxId: 0, match: { tag: 'vip' } }],
    });
    expect(badInbox.ok).toBe(false);
    const tooMany = validateChatwootSettings({
      enabled: true, baseUrl: 'https://chatwoot.example.com', accountId: 1, inboxId: 2,
      inboxRoutes: Array.from({ length: 21 }, (_, i) => ({ inboxId: i + 1, match: { tag: `t${i}` } })),
    });
    expect(tooMany.ok).toBe(false);
  });
});

describe('chatwoot final: persistence contract', () => {
  test('Postgres migration v15 carries the final columns and the SQLite store round-trips them', () => {
    const statements = getAllMigrationStatements().join('\n');
    expect(statements).toContain('inbox_routes_json');
    expect(statements).toContain('snooze_until');
    expect(statements).toContain('group_mirror');
    const { store } = makeBridge({ inboxRoutes: [{ inboxId: 5, match: { tag: 'vip' } }], groupMirror: true });
    const settings = store.getSettings();
    expect(settings.inboxRoutes).toEqual([{ inboxId: 5, match: { tag: 'vip' } }]);
    expect(settings.groupMirror).toBe(true);
  });
});
