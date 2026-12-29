/**
 * #579: content-hash keyed media byte cache.
 *
 * Bytes live under `<dataDir>/media-cache/<sha256>` — the file name is
 * the content hash and nothing else, so no caller-supplied name or
 * reference can traverse outside the cache directory. Writes are
 * atomic (temp file + rename) and a stream that crosses its cap or
 * fails its integrity check leaves no servable file behind. The cache
 * is storage-agnostic behind this class: #506 (S3 offload) adds an
 * optional durable tier. Every committed object is mirrored to it; the
 * budget sweep can then evict the local copy only, a miss restores from
 * it with the hash re-verified, and an erasure removes both copies.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { MediaRetrievalError } from './media-descriptor';
import { mediaObjectStoreFromEnv, type MediaObjectStore } from './media-object-store';
import { logEvent } from '../observability/safe-log';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface CachedMediaFile {
  sha256: string;
  path: string;
  bytes: number;
  modifiedAt: number;
}

export class MediaCache {
  readonly dir: string;
  /** #506: durable tier, or undefined for local-only installs. */
  readonly remote: MediaObjectStore | undefined;
  private readonly uploads = new Set<Promise<void>>();

  /** `remote` undefined reads MEDIA_S3_* from the environment; null forces local-only. */
  constructor(dir: string, remote?: MediaObjectStore | null) {
    this.dir = dir;
    this.remote = remote === null ? undefined : (remote ?? mediaObjectStoreFromEnv());
  }

  /** #506: write-through to the durable tier. A failed upload never fails the local write. */
  private mirror(sha256: string): void {
    const remote = this.remote;
    if (!remote) return;
    const upload = (async () => {
      try {
        if (!(await remote.has(sha256))) await remote.put(sha256, this.pathFor(sha256));
      } catch (error) {
        logEvent('warn', 'media_remote_upload_failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
    })();
    this.uploads.add(upload);
    void upload.finally(() => this.uploads.delete(upload));
  }

  /** Waits for in-flight durable-tier uploads (shutdown and tests). */
  async flushUploads(): Promise<void> {
    await Promise.all(this.uploads);
  }

  /**
   * #506: brings an object back from the durable tier into the local
   * cache. The bytes are re-hashed; a mismatch is never served.
   */
  async restore(sha256: string, capBytes: number): Promise<CachedMediaFile | undefined> {
    const remote = this.remote;
    if (!remote || !SHA256_HEX.test(sha256)) return undefined;
    try {
      if (!(await remote.has(sha256))) return undefined;
      const bytes = await remote.read(sha256);
      if (bytes.length > capBytes) return undefined;
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
        logEvent('warn', 'media_remote_integrity_failed', { bytes: bytes.length });
        return undefined;
      }
      this.ensureDir();
      const path = this.pathFor(sha256);
      if (!this.has(sha256)) {
        const temp = `${path}.part-${process.pid}-${Date.now()}`;
        writeFileSync(temp, bytes);
        renameSync(temp, path);
      }
      return { sha256, path, bytes: bytes.length, modifiedAt: Date.now() };
    } catch (error) {
      logEvent('warn', 'media_remote_restore_failed', { error: error instanceof Error ? error.name : 'unknown' });
      return undefined;
    }
  }

  /** #506: a short-lived signed GET for an object held by the durable tier. */
  async remoteUrl(sha256: string, options: { expiresInSeconds: number; contentType?: string }): Promise<string | undefined> {
    const remote = this.remote;
    if (!remote || !SHA256_HEX.test(sha256)) return undefined;
    try {
      return (await remote.has(sha256)) ? remote.signedUrl(sha256, options) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Cache path for a content hash; anything but a bare sha256 hex is refused. */
  pathFor(sha256: string): string {
    if (!SHA256_HEX.test(sha256)) throw new Error('Invalid media cache key');
    return join(this.dir, sha256);
  }

  has(sha256: string): boolean {
    if (!SHA256_HEX.test(sha256)) return false;
    try {
      return statSync(this.pathFor(sha256)).isFile();
    } catch {
      return false;
    }
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true });
  }

  /** Synchronous atomic put for already-buffered bytes (eager audio seeding). */
  putSync(bytes: Uint8Array): CachedMediaFile {
    this.ensureDir();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const path = this.pathFor(sha256);
    if (!this.has(sha256)) {
      const temp = `${path}.part-${randomUUID()}`;
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
    }
    this.mirror(sha256);
    return { sha256, path, bytes: bytes.length, modifiedAt: Date.now() };
  }

  /**
   * Streams bytes into the cache with the cap enforced during transfer.
   * The running SHA-256 is verified against `expectedSha256` when the
   * descriptor declares one; a mismatch or an oversize stream removes
   * the temp file and throws a typed failure — no partial file is ever
   * served.
   */
  async putStream(stream: Readable, capBytes: number, expectedSha256?: string): Promise<CachedMediaFile> {
    this.ensureDir();
    const temp = join(this.dir, `.incoming-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}.part`);
    const hash = createHash('sha256');
    let total = 0;
    const sink = createWriteStream(temp, { flags: 'wx' });
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > capBytes) {
          stream.destroy();
          throw new MediaRetrievalError('too_large', `Media payload exceeds the ${capBytes} byte cap`);
        }
        hash.update(chunk);
        await new Promise<void>((resolve, reject) => {
          sink.write(chunk, (error) => (error ? reject(error) : resolve()));
        });
      }
      await new Promise<void>((resolve, reject) => {
        sink.end((error?: Error | null) => (error ? reject(error) : resolve()));
      });
    } catch (error) {
      sink.destroy();
      rmSync(temp, { force: true });
      throw error;
    }
    const sha256 = hash.digest('hex');
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) {
      rmSync(temp, { force: true });
      throw new MediaRetrievalError('integrity_failed', 'Downloaded media failed its SHA-256 integrity check');
    }
    const path = this.pathFor(sha256);
    if (this.has(sha256)) {
      rmSync(temp, { force: true });
    } else {
      renameSync(temp, path);
    }
    this.mirror(sha256);
    return { sha256, path, bytes: total, modifiedAt: Date.now() };
  }

  openReadStream(sha256: string): Readable {
    return createReadStream(this.pathFor(sha256));
  }

  readSync(sha256: string): Buffer | undefined {
    if (!this.has(sha256)) return undefined;
    return readFileSync(this.pathFor(sha256));
  }

  /** #506: drops the local copy only; the durable tier keeps the bytes. */
  evictLocal(sha256: string): boolean {
    if (!SHA256_HEX.test(sha256)) return false;
    try {
      rmSync(this.pathFor(sha256), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** Erases an object everywhere: the local copy and, with #506, the durable copy. */
  remove(sha256: string): boolean {
    const removed = this.evictLocal(sha256);
    const remote = this.remote;
    if (removed && remote) {
      const deletion = remote.remove(sha256).catch((error: unknown) => {
        logEvent('warn', 'media_remote_delete_failed', { error: error instanceof Error ? error.name : 'unknown' });
      });
      this.uploads.add(deletion);
      void deletion.finally(() => this.uploads.delete(deletion));
    }
    return removed;
  }

  /** Every servable cache file (temp `.part` files are never listed). */
  list(): CachedMediaFile[] {
    if (!existsSync(this.dir)) return [];
    const files: CachedMediaFile[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!SHA256_HEX.test(name)) continue;
      try {
        const stat = statSync(join(this.dir, name));
        if (stat.isFile()) files.push({ sha256: name, path: join(this.dir, name), bytes: stat.size, modifiedAt: stat.mtimeMs });
      } catch {
        // A file removed mid-listing is simply absent.
      }
    }
    return files;
  }

  /** Removes stale temp files from interrupted transfers. */
  sweepTempFiles(maxAgeMs: number, now = Date.now()): number {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.part') && !name.includes('.part-')) continue;
      try {
        const path = join(this.dir, name);
        if (now - statSync(path).mtimeMs > maxAgeMs) {
          rmSync(path, { force: true });
          removed++;
        }
      } catch {
        // Already gone.
      }
    }
    return removed;
  }
}
