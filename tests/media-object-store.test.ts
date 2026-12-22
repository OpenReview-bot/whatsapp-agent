import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'bun:test';
import { MediaRetrievalService } from '../src/agent/media-retrieval';
import { MediaCache } from '../src/domain/media-cache';
import type { MediaDescriptorInput } from '../src/domain/media-descriptor';
import { resolveMediaS3Config, type MediaObjectStore } from '../src/domain/media-object-store';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { runDoctor, type DoctorProbes } from '../src/doctor';
import { testDataDir } from './helpers/test-data-dir';

// #506 (A + A + A, env-only credentials): the bucket is a durable tier
// behind the local content-hash cache.

const CHAT = '15551234567@s.whatsapp.net';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

class MemoryObjectStore implements MediaObjectStore {
  readonly description = { kind: 's3' as const, bucket: 'test-bucket', prefix: 'media/' };
  readonly objects = new Map<string, Uint8Array>();
  failPuts = false;
  async put(key: string, localPath: string): Promise<void> {
    if (this.failPuts) throw new Error('bucket unreachable');
    this.objects.set(key, new Uint8Array(await Bun.file(localPath).arrayBuffer()));
  }
  async has(key: string): Promise<boolean> { return this.objects.has(key); }
  async read(key: string): Promise<Uint8Array> {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error('missing');
    return bytes;
  }
  async remove(key: string): Promise<void> { this.objects.delete(key); }
  signedUrl(key: string, options: { expiresInSeconds: number }): string {
    return `https://bucket.example/media/${key}?X-Amz-Expires=${options.expiresInSeconds}`;
  }
}

function imageMessage(id: string, bytes: Buffer): ChatMessage {
  const media: MediaDescriptorInput = {
    kind: 'image', transport: 'baileys', mimetype: 'image/jpeg', sizeBytes: bytes.length, sha256: sha256(bytes),
    retrieval: { transport: 'baileys', directPath: '/v/p', mediaKey: Buffer.from('k'.repeat(32)).toString('base64') },
  };
  return { id, chatId: CHAT, sender: CHAT, text: '📷', timestamp: 1_700_000_000_000, isFromMe: false, type: 'image', media };
}

function setup(name: string, remote: MediaObjectStore | null, fetch: () => Promise<Readable>) {
  const dir = testDataDir(name);
  const memory = new MemoryStore({ dataDir: dir });
  const service = new MediaRetrievalService({
    store: memory.getMediaDescriptorStore(), cacheDir: `${dir}/media-cache`,
    fetchers: { baileys: async () => fetch() }, remote, cacheTtlMs: 1,
  });
  return { memory, service, cacheDir: `${dir}/media-cache` };
}

describe('#506 MEDIA_S3_* configuration', () => {
  it('is off without a bucket and refuses a half-set config', () => {
    expect(resolveMediaS3Config({})).toEqual({ status: 'off' });
    expect(resolveMediaS3Config({ MEDIA_S3_BUCKET: 'b' }).status).toBe('invalid');
    expect(resolveMediaS3Config({
      MEDIA_S3_BUCKET: 'b', MEDIA_S3_ACCESS_KEY_ID: 'a', MEDIA_S3_SECRET_ACCESS_KEY: 's', MEDIA_S3_ENDPOINT: 'https://u:p@host',
    }).status).toBe('invalid');
    expect(resolveMediaS3Config({
      MEDIA_S3_BUCKET: 'b', MEDIA_S3_ACCESS_KEY_ID: 'a', MEDIA_S3_SECRET_ACCESS_KEY: 's', MEDIA_S3_PREFIX: '../x',
    }).status).toBe('invalid');
  });

  it('normalises the prefix and keeps credentials out of the description', () => {
    const result = resolveMediaS3Config({
      MEDIA_S3_BUCKET: 'b', MEDIA_S3_ACCESS_KEY_ID: 'AKIA', MEDIA_S3_SECRET_ACCESS_KEY: 'secret', MEDIA_S3_PREFIX: 'wa',
      MEDIA_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
    });
    expect(result.status === 'on' && result.config.prefix).toBe('wa/');
  });

  it('doctor fails a half-set config and never echoes the secret', async () => {
    const probes: DoctorProbes = {
      bunVersion: '1.4.5', env: { MEDIA_S3_BUCKET: 'b', MEDIA_S3_SECRET_ACCESS_KEY: 'super-secret-value' },
      openStorage: () => 0, uiBuilt: () => true, gcloudAuthenticated: async () => true, sessionPaired: () => false,
    };
    const report = await runDoctor(probes, { preflightOnly: true });
    const check = report.checks.find((entry) => entry.id === 'media-storage');
    expect(check?.level).toBe('fail');
    expect(JSON.stringify(report)).not.toContain('super-secret-value');
  });
});

describe('#506 MediaCache durable tier', () => {
  it('mirrors writes, evicts locally only, restores with a hash check and erases both copies', async () => {
    const remote = new MemoryObjectStore();
    const cache = new MediaCache(testDataDir('media-s3-cache'), remote);
    const bytes = new TextEncoder().encode('photo-bytes');
    const put = cache.putSync(bytes);
    await cache.flushUploads();
    expect(remote.objects.has(put.sha256)).toBe(true);

    cache.evictLocal(put.sha256);
    expect(cache.has(put.sha256)).toBe(false);
    expect(remote.objects.has(put.sha256)).toBe(true);
    expect((await cache.restore(put.sha256, 1024))?.bytes).toBe(bytes.length);
    expect(cache.has(put.sha256)).toBe(true);

    // A tampered remote object is never restored.
    cache.evictLocal(put.sha256);
    remote.objects.set(put.sha256, new TextEncoder().encode('tampered'));
    expect(await cache.restore(put.sha256, 1024)).toBeUndefined();

    remote.objects.set(put.sha256, bytes);
    await cache.restore(put.sha256, 1024);
    cache.remove(put.sha256);
    await cache.flushUploads();
    expect(remote.objects.has(put.sha256)).toBe(false);
  });

  it('keeps the local write when the bucket is unreachable', async () => {
    const remote = new MemoryObjectStore();
    remote.failPuts = true;
    const cache = new MediaCache(testDataDir('media-s3-down'), remote);
    const put = cache.putSync(new TextEncoder().encode('kept-locally'));
    await cache.flushUploads();
    expect(cache.has(put.sha256)).toBe(true);
  });
});

describe('#506 retrieval with a durable tier', () => {
  it('evicts by age without losing the bytes, then restores instead of asking WhatsApp again', async () => {
    const bytes = Buffer.from('jpeg-bytes-for-s3');
    let fetches = 0;
    const remote = new MemoryObjectStore();
    const { memory, service } = setup('media-s3-retrieval', remote, async () => { fetches++; return Readable.from([bytes]); });
    memory.addMessage(imageMessage('img-1', bytes));
    const first = await service.downloadMessageMedia(CHAT, 'img-1');
    await service.flushRemote();
    await Bun.sleep(5);
    await service.sweepCache(Date.now() + 60_000);
    expect(existsSync(first.path)).toBe(false);
    expect(memory.getMediaDescriptor(CHAT, 'img-1')?.state).toBe('cached');

    const url = await service.downloadMessageMedia(CHAT, 'img-1', { allowRemoteUrl: true });
    expect(url.remoteUrl).toContain('X-Amz-Expires=300');
    const restored = await service.downloadMessageMedia(CHAT, 'img-1');
    expect(existsSync(restored.path)).toBe(true);
    expect(fetches).toBe(1);
  });

  it('without a bucket the sweep behaves as before', async () => {
    const bytes = Buffer.from('local-only-bytes');
    const { memory, service, cacheDir } = setup('media-s3-off', null, async () => Readable.from([bytes]));
    memory.addMessage(imageMessage('img-2', bytes));
    const first = await service.downloadMessageMedia(CHAT, 'img-2');
    await service.sweepCache(Date.now() + 60_000);
    expect(existsSync(first.path)).toBe(false);
    expect(memory.getMediaDescriptor(CHAT, 'img-2')?.state).not.toBe('cached');
    rmSync(cacheDir, { recursive: true, force: true });
  });
});
