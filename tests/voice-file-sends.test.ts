import { afterEach, describe, expect, it } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { admitMedia, prepareMediaForSend, type PreparedMediaSend } from '../src/media/media-store';
import { AudioPrepService } from '../src/media/audio-prep';
import { oggPageCrc } from '../src/media/ogg-opus';
import { mapMediaMessageSent, validateCatalogData } from '../src/domain/event-catalog';
import { MetaCloudApi, type MetaCloudApiConfig } from '../src/transport/meta-cloud-api';

const chatId = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function oggPage(payload: Buffer, granule: bigint, sequence: number, headerType = 0): Buffer {
  const header = Buffer.alloc(28);
  header.write('OggS', 0, 'latin1');
  header[5] = headerType;
  header.writeBigInt64LE(granule, 6);
  header.writeUInt32LE(7, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = 1;
  header[27] = payload.length;
  const page = Buffer.concat([header, payload]);
  page.writeUInt32LE(oggPageCrc(page), 22);
  return page;
}

function oggFixture(seconds: number): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  head.writeUInt32LE(48000, 12);
  return Buffer.concat([
    oggPage(head, 0n, 0, 2),
    oggPage(Buffer.alloc(30, 1), BigInt(seconds * 48000 + 312), 1, 4),
  ]);
}

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-584-'));
  dirs.push(dir);
  return dir;
}

function makeService(root: string, sent: Array<{ kind: string; seconds?: number; waveform?: number; caption?: string }>) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  const prep = new AudioPrepService({
    runner: async () => {
      const pcm = Buffer.alloc(1280);
      for (let i = 0; i < 640; i++) pcm.writeInt16LE(i < 320 ? 18000 : 200, i * 2);
      return { exitCode: 0, stdout: pcm };
    },
  });
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'text-1' }),
    prepareMedia: (media) => prepareMediaForSend(media, [root], prep),
    sendVoice: async (_chatId, _audio, options) => {
      sent.push({ kind: 'voice', seconds: options?.seconds, waveform: options?.waveform?.length });
      return { messageId: 'voice-1' };
    },
    sendDocument: async (_chatId, prepared: PreparedMediaSend, options) => {
      sent.push({ kind: 'document', caption: options?.caption });
      expect(prepared.mimetype).toBe('application/pdf');
      return { messageId: 'doc-1' };
    },
    sendAudioFile: async () => {
      sent.push({ kind: 'audio' });
      return { messageId: 'audio-1' };
    },
    sendImage: async () => {
      sent.push({ kind: 'image' });
      return { messageId: 'img-1' };
    },
  });
  return { memory, service };
}

describe('ledgered file/voice sends (#584)', () => {
  it('dispatches one document send per mutation and records media metadata', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'price-list.pdf'), Buffer.from('%PDF-1.7 prices'));
    const sent: Array<{ kind: string }> = [];
    const { memory, service } = makeService(root, sent);
    const media = await admitMedia('price-list.pdf', [root]);
    const input = {
      sourceKind: 'mcp' as const, sourceId: 'file-1', sourceRevision: 1,
      actionKind: 'document' as const, chatId, text: 'قائمة الأسعار', media, policyRevision: 1,
    };
    const result = await service.sendDocument(input);
    expect(result.intent.state).toBe('accepted');
    expect(result.media?.mediaKind).toBe('document');
    expect(result.message?.type).toBe('document');
    expect(result.message?.mediaFileName).toBe('price-list.pdf');
    const replay = await service.sendDocument(input);
    expect(replay.intent.id).toBe(result.intent.id);
    expect(sent).toHaveLength(1);
    const persisted = memory.getMessage(chatId, 'doc-1');
    expect(persisted?.mediaKind).toBe('document');
    expect(persisted?.mediaMimetype).toBe('application/pdf');
  });

  it('media-backed voice sends carry real seconds and a 64-bucket waveform', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'note.ogg'), oggFixture(6));
    const sent: Array<{ kind: string; seconds?: number; waveform?: number }> = [];
    const { service } = makeService(root, sent);
    const media = await admitMedia('note.ogg', [root], { forVoice: true });
    const result = await service.sendVoice({
      sourceKind: 'mcp', sourceId: 'voice-1', sourceRevision: 1,
      actionKind: 'voice', chatId, text: '', media, policyRevision: 1,
    });
    expect(result.intent.state).toBe('accepted');
    expect(sent).toEqual([{ kind: 'voice', seconds: 6, waveform: 64 }]);
    expect(result.media?.durationSeconds).toBeCloseTo(6, 5);
    expect(result.media?.waveformPresent).toBe(true);
    expect(result.message?.durationSeconds).toBeCloseTo(6, 5);
    expect(result.message?.waveformPresent).toBe(true);
  });

  it('synthesized voice gains parsed duration even without a waveform runner', async () => {
    const sent: Array<{ kind: string; seconds?: number; waveform?: number }> = [];
    const memory = new MemoryStore({ dataDir: ':memory:' });
    stores.push(memory);
    const withSynth = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 't' }),
      prepareVoice: async () => oggFixture(4),
      sendVoice: async (_chatId, _audio, options) => {
        sent.push({ kind: 'voice', seconds: options?.seconds, waveform: options?.waveform?.length });
        return { messageId: 'voice-synth' };
      },
    });
    const result = await withSynth.sendVoice({
      sourceKind: 'mcp', sourceId: 'voice-synth-1', sourceRevision: 1,
      actionKind: 'voice', chatId, text: 'أهلاً', policyRevision: 1,
    });
    expect(result.intent.state).toBe('accepted');
    expect(sent[0]?.seconds).toBe(4);
    expect(result.media?.waveformPresent).toBe(false);
  });

  it('a file changed after admission fails pre-network and never sends', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'list.pdf'), Buffer.from('%PDF-1.7 original'));
    const sent: Array<{ kind: string }> = [];
    const { service } = makeService(root, sent);
    const media = await admitMedia('list.pdf', [root]);
    writeFileSync(join(root, 'list.pdf'), Buffer.from('%PDF-1.7 swapped!'));
    const result = await service.sendDocument({
      sourceKind: 'mcp', sourceId: 'file-swap', sourceRevision: 1,
      actionKind: 'document', chatId, text: '', media, policyRevision: 1,
    });
    expect(sent).toHaveLength(0);
    expect(result.intent.state).not.toBe('accepted');
  });

  it('the same file re-sent inside the automated duplicate window is suppressed', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'list.pdf'), Buffer.from('%PDF-1.7 same'));
    const sent: Array<{ kind: string }> = [];
    const { service } = makeService(root, sent);
    const media = await admitMedia('list.pdf', [root]);
    const first = await service.sendDocument({
      sourceKind: 'mcp', sourceId: 'dup-1', sourceRevision: 1,
      actionKind: 'document', chatId, text: '', media, policyRevision: 1,
    });
    const second = await service.sendDocument({
      sourceKind: 'mcp', sourceId: 'dup-2', sourceRevision: 1,
      actionKind: 'document', chatId, text: '', media, policyRevision: 1,
    });
    expect(first.intent.state).toBe('accepted');
    expect(second.intent.state).toBe('failed');
    expect(sent).toHaveLength(1);
  });

  it('catalog media emission validates against message.sent with metadata only', () => {
    const emission = mapMediaMessageSent({
      chatId, messageId: 'doc-1', mediaKind: 'document',
      mimetype: 'application/pdf', sizeBytes: 1234, waveformPresent: false,
    });
    expect(validateCatalogData('message.sent', emission.data)).toEqual({ ok: true });
    expect(JSON.stringify(emission.data)).not.toContain('bytes');
  });
});

describe('Meta media upload sends (#584)', () => {
  const config: MetaCloudApiConfig = {
    graphVersion: 'v24.0', phoneNumberId: '12345098765',
    accessToken: ['test', 'cloud', 'access'].join('-'),
    appSecret: ['test', 'webhook', 'secret'].join('-'),
    webhookVerifyToken: ['test', 'verify', 'code'].join('-'),
  };
  const fixedNow = 1_785_000_000_000;

  it('uploads a document then sends it by media ID with filename and caption', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push({ url, init });
      if (url.endsWith('/media')) return Response.json({ id: '555000111' });
      return Response.json({ messages: [{ id: 'wamid.DOC1' }] });
    };
    const api = new MetaCloudApi({ config, fetch: fetcher, now: () => fixedNow });
    const sent = await api.sendMediaByUpload({
      to: chatId, kind: 'document', bytes: Buffer.from('%PDF-1.7 x'), mimeType: 'application/pdf',
      fileName: 'price-list.pdf', caption: 'الأسعار', lastInboundAtMs: fixedNow - 60_000,
    });
    expect(sent.messageId).toBe('wamid.DOC1');
    const form = calls[0]?.init?.body;
    expect(form).toBeInstanceOf(FormData);
    if (!(form instanceof FormData)) throw new Error('upload body is not multipart');
    expect(form.get('type')).toBe('application/pdf');
    const rawBody = calls[1]?.init?.body;
    if (typeof rawBody !== 'string') throw new Error('expected a JSON request body');
    const body: unknown = JSON.parse(rawBody);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('expected a JSON object');
    const record = Object.fromEntries(Object.entries(body));
    expect(record.type).toBe('document');
    expect(record.document).toEqual({ id: '555000111', caption: 'الأسعار', filename: 'price-list.pdf' });
  });

  it('refuses unsupported Meta types and oversize images before any call', async () => {
    const calls: string[] = [];
    const fetcher = async (input: string | URL | Request): Promise<Response> => {
      calls.push(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
      return Response.json({ id: '1' });
    };
    const api = new MetaCloudApi({ config, fetch: fetcher, now: () => fixedNow });
    await rejects(api.sendMediaByUpload({
      to: chatId, kind: 'image', bytes: Buffer.from('x'), mimeType: 'image/gif', lastInboundAtMs: fixedNow - 1000,
    }), /Unsupported Meta image type/);
    await rejects(api.sendMediaByUpload({
      to: chatId, kind: 'image', bytes: Buffer.alloc(5 * 1024 * 1024 + 1), mimeType: 'image/png', lastInboundAtMs: fixedNow - 1000,
    }), /Meta image must be between/);
    expect(calls).toHaveLength(0);
  });
});
