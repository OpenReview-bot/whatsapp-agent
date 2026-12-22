import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import {
  MEDIA_CAPS,
  MediaRetrievalError,
  issueMediaReference,
  mediaAffordance,
  verifyMediaReference,
  type MediaDescriptorInput,
} from '../src/domain/media-descriptor';
import { MediaRetrievalService } from '../src/agent/media-retrieval';
import { extractBaileysMediaDescriptor } from '../src/transport/whatsapp-socket';
import { metaInboundMediaMessage } from '../src/transport/meta-inbound-media';
import { transportCapabilities, supportsFeature } from '../src/transport/capabilities';
import { testDataDir } from './helpers/test-data-dir';

const CHAT = '15551234567@s.whatsapp.net';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function imageInput(bytes: Buffer, overrides: Partial<MediaDescriptorInput> = {}): MediaDescriptorInput {
  return {
    kind: 'image',
    transport: 'baileys',
    mimetype: 'image/jpeg',
    sizeBytes: bytes.length,
    width: 640,
    height: 480,
    sha256: sha256(bytes),
    retrieval: {
      transport: 'baileys',
      directPath: '/v/test-direct-path',
      mediaKey: Buffer.from('test-media-key-0123456789abcdef').toString('base64'),
    },
    ...overrides,
  };
}

function mediaMessage(id: string, input: MediaDescriptorInput): ChatMessage {
  return {
    id, chatId: CHAT, sender: CHAT, text: '📷 [صورة]', timestamp: 1_700_000_000_000,
    isFromMe: false, type: 'image', media: input,
  };
}

function codeOf(error: unknown): string {
  return error instanceof MediaRetrievalError ? error.code : `unexpected:${String(error)}`;
}

async function failureCode(promise: Promise<unknown>): Promise<string> {
  return codeOf(await promise.catch((error: unknown) => error));
}

describe('#579 media descriptor persistence', () => {
  it('persists a durable descriptor at ingest without downloading bytes', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('media-descriptor-persist') });
    const bytes = Buffer.from('fake-jpeg-bytes');
    memory.addMessage(mediaMessage('img-1', imageInput(bytes)));
    const descriptor = memory.getMediaDescriptor(CHAT, 'img-1');
    expect(descriptor).toMatchObject({
      kind: 'image', state: 'available', mimetype: 'image/jpeg', sizeBytes: bytes.length,
      width: 640, height: 480, sha256: sha256(bytes),
    });
    const [stored] = memory.getMessages(CHAT, 5);
    expect(stored?.mediaAffordance).toMatchObject({
      available: true, kind: 'image', state: 'available', mimetype: 'image/jpeg',
      sizeBytes: bytes.length, messageId: 'img-1', chatId: CHAT,
    });
  });

  it('keeps the descriptor retrievable when the eager audio download failed', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('media-descriptor-audio-fail') });
    const input = imageInput(Buffer.from('voice'), {
      kind: 'audio', mimetype: 'audio/ogg; codecs=opus', durationSeconds: 7,
    });
    memory.addMessage({ ...mediaMessage('aud-1', input), type: 'audio', text: '🎵 [رسالة صوتية]' });
    expect(memory.getMediaDescriptor(CHAT, 'aud-1')).toMatchObject({ kind: 'audio', state: 'available', durationSeconds: 7 });
  });

  it('builds descriptors for every Baileys media kind from the wire message', () => {
    const key = Buffer.from('k'.repeat(32));
    const base = { url: 'https://mmg.whatsapp.net/v/test', directPath: '/v/test', mediaKey: key, fileLength: 1234 };
    const image = extractBaileysMediaDescriptor({ imageMessage: { ...base, mimetype: 'image/png', width: 10, height: 20, fileSha256: Buffer.from('a'.repeat(32)) } });
    expect(image).toMatchObject({ kind: 'image', mimetype: 'image/png', width: 10, height: 20, sizeBytes: 1234 });
    const video = extractBaileysMediaDescriptor({ videoMessage: { ...base, mimetype: 'video/mp4', seconds: 9 } });
    expect(video).toMatchObject({ kind: 'video', durationSeconds: 9 });
    const audio = extractBaileysMediaDescriptor({ audioMessage: { ...base, mimetype: 'audio/ogg', seconds: 3 } });
    expect(audio).toMatchObject({ kind: 'audio', durationSeconds: 3 });
    const doc = extractBaileysMediaDescriptor({ documentMessage: { ...base, mimetype: 'application/pdf', fileName: 'invoice.pdf' } });
    expect(doc).toMatchObject({ kind: 'document', fileName: 'invoice.pdf' });
    const sticker = extractBaileysMediaDescriptor({ stickerMessage: { ...base, mimetype: 'image/webp' } });
    expect(sticker).toMatchObject({ kind: 'sticker' });
    expect(extractBaileysMediaDescriptor({ conversation: 'hello' })).toBeUndefined();
  });

  it('marks a descriptor without its decryption key honestly unavailable', () => {
    const descriptor = extractBaileysMediaDescriptor({ imageMessage: { directPath: '/v/test', mimetype: 'image/jpeg' } });
    expect(descriptor?.unavailableReason).toBe('missing_key');
  });

  it('persists Meta descriptors from the media id without an eager download', async () => {
    let downloads = 0;
    const { message } = await metaInboundMediaMessage(
      { chatId: CHAT, nativeMessageId: 'wamid.1', timestampMs: 1_700_000_000_000, media: { kind: 'image', mediaId: '123456789', mimeType: 'image/jpeg', caption: 'damaged item' } },
      { download: async () => { downloads++; throw new Error('must not download'); } }
    );
    expect(downloads).toBe(0);
    expect(message.media).toMatchObject({ kind: 'image', transport: 'meta-cloud', retrieval: { transport: 'meta-cloud', mediaId: '123456789' } });
  });

  it('seeds the cache from eagerly downloaded audio bytes so lazy fetch is a hit', async () => {
    const dir = testDataDir('media-seed-cache');
    const memory = new MemoryStore({ dataDir: dir });
    const bytes = Buffer.from('voice-note-bytes');
    const input = imageInput(bytes, { kind: 'audio', mimetype: 'audio/ogg; codecs=opus' });
    memory.addMessage({ ...mediaMessage('aud-2', input), type: 'audio', text: '🎵 [رسالة صوتية]', mediaBuffer: bytes });
    let fetches = 0;
    const service = new MediaRetrievalService({
      store: memory.getMediaDescriptorStore(), cacheDir: `${dir}/media-cache`,
      fetchers: { baileys: async () => { fetches++; return Readable.from([Buffer.from('other')]); } },
    });
    const result = await service.downloadMessageMedia(CHAT, 'aud-2');
    expect(fetches).toBe(0);
    expect(result.fromCache).toBe(true);
    expect(result.sha256).toBe(sha256(bytes));
  });
});

function setup(name: string, fetcher: (cap: number) => Promise<Readable>) {
  const dir = testDataDir(name);
  const memory = new MemoryStore({ dataDir: dir });
  const service = new MediaRetrievalService({
    store: memory.getMediaDescriptorStore(), cacheDir: `${dir}/media-cache`,
    fetchers: { baileys: async (_descriptor, cap) => fetcher(cap) },
  });
  return { dir, memory, service };
}

describe('#579 lazy retrieval service', () => {
  it('fetches on demand once, then serves the content-hash cache', async () => {
    const bytes = Buffer.from('photo-bytes-here');
    let fetches = 0;
    const { memory, service } = setup('media-lazy-fetch', async () => { fetches++; return Readable.from([bytes]); });
    memory.addMessage(mediaMessage('img-2', imageInput(bytes)));
    const first = await service.downloadMessageMedia(CHAT, 'img-2');
    expect(first).toMatchObject({ fromCache: false, sha256: sha256(bytes), bytes: bytes.length });
    expect(memory.getMediaDescriptor(CHAT, 'img-2')?.state).toBe('cached');
    const second = await service.downloadMessageMedia(CHAT, 'img-2');
    expect(second.fromCache).toBe(true);
    expect(fetches).toBe(1);
  });

  it('deduplicates concurrent fetches of the same message', async () => {
    const bytes = Buffer.from('concurrent-photo');
    let fetches = 0;
    const { memory, service } = setup('media-lazy-dedupe', async () => {
      fetches++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return Readable.from([bytes]);
    });
    memory.addMessage(mediaMessage('img-3', imageInput(bytes)));
    const [a, b] = await Promise.all([service.downloadMessageMedia(CHAT, 'img-3'), service.downloadMessageMedia(CHAT, 'img-3')]);
    expect(a.sha256).toBe(b.sha256);
    expect(fetches).toBe(1);
  });

  it('rejects a sha256 mismatch without serving or caching partial bytes', async () => {
    const { dir, memory, service } = setup('media-lazy-integrity', async () => Readable.from([Buffer.from('tampered-bytes')]));
    memory.addMessage(mediaMessage('img-4', imageInput(Buffer.from('expected-bytes'))));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-4'))).toBe('integrity_failed');
    expect(memory.getMediaDescriptor(CHAT, 'img-4')?.state).toBe('available');
    const cacheFiles = existsSync(`${dir}/media-cache`) ? readdirSync(`${dir}/media-cache`) : [];
    expect(cacheFiles.filter((f) => !f.endsWith('.part'))).toEqual([]);
  });

  it('caps oversize streams during transfer and remembers the verdict', async () => {
    const big = Buffer.alloc(MEDIA_CAPS.image + 1, 7);
    const { memory, service } = setup('media-lazy-oversize', async () => Readable.from([big]));
    memory.addMessage(mediaMessage('img-5', imageInput(big, { sha256: undefined, sizeBytes: undefined })));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-5'))).toBe('too_large');
    expect(memory.getMediaDescriptor(CHAT, 'img-5')?.state).toBe('too_large');
  });

  it('refuses a declared oversize descriptor without fetching', async () => {
    let fetches = 0;
    const { memory, service } = setup('media-lazy-declared-oversize', async () => { fetches++; return Readable.from([Buffer.from('x')]); });
    memory.addMessage(mediaMessage('img-6', imageInput(Buffer.from('x'), { sizeBytes: MEDIA_CAPS.image + 1 })));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-6'))).toBe('too_large');
    expect(fetches).toBe(0);
  });

  it('reports expired media honestly and stops refetching it', async () => {
    let fetches = 0;
    const { memory, service } = setup('media-lazy-expired', async () => {
      fetches++;
      throw new MediaRetrievalError('expired', 'WhatsApp no longer serves this media');
    });
    memory.addMessage(mediaMessage('img-7', imageInput(Buffer.from('gone'))));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-7'))).toBe('expired');
    expect(memory.getMediaDescriptor(CHAT, 'img-7')?.state).toBe('expired');
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-7'))).toBe('expired');
    expect(fetches).toBe(1);
    const expiredDescriptor = memory.getMediaDescriptor(CHAT, 'img-7');
    if (!expiredDescriptor) throw new Error('descriptor missing');
    expect(mediaAffordance(expiredDescriptor)).toMatchObject({ available: false, state: 'expired' });
  });

  it('distinguishes not_media, revoked and view-once refusals', async () => {
    const { memory, service } = setup('media-lazy-typed', async () => Readable.from([Buffer.from('x')]));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'no-such'))).toBe('not_media');
    memory.addMessage(mediaMessage('img-8', imageInput(Buffer.from('x'))));
    memory.getMediaDescriptorStore().revoke(CHAT, 'img-8', Date.now());
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-8'))).toBe('revoked');
    memory.addMessage(mediaMessage('img-9', imageInput(Buffer.from('x'), { viewOnce: true })));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-9'))).toBe('view_once');
  });

  it('maps a transport outage to transport_unavailable without burning the descriptor', async () => {
    const { memory, service } = setup('media-lazy-outage', async () => { throw new Error('socket closed'); });
    memory.addMessage(mediaMessage('img-10', imageInput(Buffer.from('x'))));
    expect(await failureCode(service.downloadMessageMedia(CHAT, 'img-10'))).toBe('transport_unavailable');
    expect(memory.getMediaDescriptor(CHAT, 'img-10')?.state).toBe('available');
  });

  it('sweeps orphaned cache bytes and prunes past the retention window', async () => {
    const bytes = Buffer.from('sweep-me');
    const { dir, memory, service } = setup('media-lazy-sweep', async () => Readable.from([bytes]));
    memory.addMessage(mediaMessage('img-11', imageInput(bytes)));
    const fetched = await service.downloadMessageMedia(CHAT, 'img-11');
    expect(existsSync(fetched.path)).toBe(true);
    memory.getMediaDescriptorStore().deleteForChat(CHAT);
    const swept = await service.sweepCache(Date.now());
    expect(swept.removedFiles).toBeGreaterThanOrEqual(1);
    expect(existsSync(fetched.path)).toBe(false);
    expect(dir).toBeTruthy();
  });
});

describe('#579 scoped download references', () => {
  const secret = 'test-reference-secret';

  it('issues a short-lived reference bound to one message', () => {
    const now = 1_700_000_000_000;
    const { ref, expiresAt } = issueMediaReference(secret, { chatId: CHAT, messageId: 'img-1' }, now);
    expect(expiresAt).toBeGreaterThan(now);
    expect(expiresAt - now).toBeLessThanOrEqual(10 * 60_000);
    expect(verifyMediaReference(secret, ref, now + 1000)).toMatchObject({ chatId: CHAT, messageId: 'img-1' });
    expect(ref).not.toContain('..');
    expect(ref).not.toContain('/');
  });

  it('rejects expired, forged and wrong-secret references', () => {
    const now = 1_700_000_000_000;
    const { ref, expiresAt } = issueMediaReference(secret, { chatId: CHAT, messageId: 'img-1' }, now);
    expect(() => verifyMediaReference(secret, ref, expiresAt + 1)).toThrow(/expired/i);
    const forged = `${ref.slice(0, -2)}xx`;
    expect(() => verifyMediaReference(secret, forged, now)).toThrow(/invalid|forged|signature/i);
    expect(() => verifyMediaReference('other-secret', ref, now)).toThrow(/invalid|forged|signature/i);
    expect(() => verifyMediaReference(secret, '../../etc/passwd', now)).toThrow();
    expect(() => verifyMediaReference(secret, 'm1.not-base64!!.sig', now)).toThrow();
  });
});

describe('#579 transport parity and capability honesty', () => {
  it('declares lazy media retrieval on both transports with honest limits', () => {
    for (const mode of ['baileys', 'meta-cloud'] as const) {
      const rows = transportCapabilities(mode);
      expect(supportsFeature(rows, 'lazy-media-retrieval')).toBe(true);
      const row = rows.find((r) => r.feature === 'lazy-media-retrieval');
      expect(row?.reason.length).toBeGreaterThan(20);
    }
  });

  it('retrieves Meta media through the same service and cache', async () => {
    const dir = testDataDir('media-meta-parity');
    const memory = new MemoryStore({ dataDir: dir });
    const bytes = Buffer.from('meta-photo-bytes');
    memory.addMessage({
      id: 'wamid.9', chatId: CHAT, sender: CHAT, text: '📷 [صورة]', timestamp: 1_700_000_000_000,
      isFromMe: false, type: 'image',
      media: { kind: 'image', transport: 'meta-cloud', mimetype: 'image/jpeg', sha256: sha256(bytes), retrieval: { transport: 'meta-cloud', mediaId: '987654321' } },
    });
    let seenMediaId = '';
    const service = new MediaRetrievalService({
      store: memory.getMediaDescriptorStore(), cacheDir: `${dir}/media-cache`,
      fetchers: {
        'meta-cloud': async (descriptor) => {
          seenMediaId = descriptor.retrieval.transport === 'meta-cloud' ? descriptor.retrieval.mediaId : '';
          return Readable.from([bytes]);
        },
      },
    });
    const result = await service.downloadMessageMedia(CHAT, 'wamid.9');
    expect(seenMediaId).toBe('987654321');
    expect(result.sha256).toBe(sha256(bytes));
  });
});
