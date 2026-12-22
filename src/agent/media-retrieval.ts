/**
 * #579: lazy media retrieval service — the one path every surface
 * (MCP tool, REST endpoints, dashboard viewer) uses to turn a message
 * reference into bytes.
 *
 * Semantics:
 * - Cache-hit dedupe: bytes are content-hash keyed; a cached descriptor
 *   never re-fetches, and concurrent requests for one message share a
 *   single in-flight fetch.
 * - Bounded: per-kind streaming caps enforced during transfer, the
 *   shared WA-017 media concurrency budget, SHA-256 integrity against
 *   the descriptor before anything is served.
 * - Honest: typed failures (`not_media`, `expired`, `too_large`,
 *   `transport_unavailable`, `revoked`, `view_once`,
 *   `integrity_failed`). An expired descriptor stops refetching; a
 *   transport outage never burns the descriptor.
 * - Retention: cached bytes prune by age and total size; descriptors
 *   outlive their bytes so re-download stays possible (#452 alignment:
 *   descriptors are contact data owned by erasure, bytes are cache).
 *
 * Fetchers are injected per transport: Baileys re-downloads through
 * the #494 fetchAgent egress, Meta retrieves by media id. Caller input
 * is only ever (chatId, messageId) — no URL ever reaches a fetcher, so
 * there is no SSRF surface to guard beyond the transports' own hosts.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { logEvent } from '../observability/safe-log';
import { MediaCache } from '../domain/media-cache';
import {
  MEDIA_CAPS,
  MediaRetrievalError,
  issueMediaReference,
  mediaAffordance,
  type MediaAffordance,
  type MediaDescriptor,
  type MediaTransport,
} from '../domain/media-descriptor';
import type { MediaDescriptorStore } from '../domain/media-descriptor-store';
import { sharedMediaLimiter, type MediaLimiter } from './media-bounds';
import type { MediaObjectStore } from '../domain/media-object-store';

export type MediaTransportFetcher = (descriptor: MediaDescriptor, capBytes: number) => Promise<Readable>;

/** #506: signed download URLs live five minutes. */
export const MEDIA_SIGNED_URL_TTL_SECONDS = 300;

export interface MediaDownloadResult {
  descriptor: MediaDescriptor;
  affordance: MediaAffordance;
  sha256: string;
  bytes: number;
  /** Internal cache path; surfaces serve it through the download endpoint, never raw. */
  path: string;
  fromCache: boolean;
  /**
   * #506: a short-lived signed URL, set only when the caller asked for one
   * and the bytes live in the durable tier but not the local cache.
   */
  remoteUrl?: string;
}

export interface MediaCacheSweepResult {
  removedFiles: number;
  removedBytes: number;
  prunedDescriptors: number;
  orphanedFiles: number;
}

const DEFAULT_CACHE_TTL_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_CACHE_MAX_BYTES = 512 * 1024 * 1024;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Reference-signing secret: explicit injection wins (tests), then
 * WA_MEDIA_REF_SECRET, then a per-install secret persisted 0600 in the
 * data directory beside the session keys it is as sensitive as.
 */
export function resolveMediaReferenceSecret(dataDir: string | undefined, injected?: string): string {
  if (injected) return injected;
  const fromEnv = process.env.WA_MEDIA_REF_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (!dataDir || dataDir === ':memory:') return randomBytes(32).toString('hex');
  const path = join(dataDir, 'media-ref-secret');
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    // First boot: create below.
  }
  const secret = randomBytes(32).toString('hex');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path, secret, { mode: 0o600 });
  return secret;
}

export class MediaRetrievalService {
  readonly cache: MediaCache;
  private readonly store: MediaDescriptorStore;
  private readonly fetchers: Partial<Record<MediaTransport, MediaTransportFetcher>>;
  private readonly limiter: MediaLimiter;
  private readonly referenceSecret: string;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxBytes: number;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<MediaDownloadResult>>();

  constructor(opts: {
    store: MediaDescriptorStore;
    cacheDir: string;
    fetchers?: Partial<Record<MediaTransport, MediaTransportFetcher>>;
    limiter?: MediaLimiter;
    referenceSecret?: string;
    cacheTtlMs?: number;
    cacheMaxBytes?: number;
    now?: () => number;
    /** #506: durable tier; undefined reads MEDIA_S3_*, null forces local-only. */
    remote?: MediaObjectStore | null;
  }) {
    this.store = opts.store;
    this.cache = new MediaCache(opts.cacheDir, opts.remote);
    this.fetchers = opts.fetchers ?? {};
    this.limiter = opts.limiter ?? sharedMediaLimiter;
    this.referenceSecret = opts.referenceSecret ?? resolveMediaReferenceSecret(undefined);
    this.cacheTtlMs = opts.cacheTtlMs ?? envPositiveInt('WA_MEDIA_CACHE_TTL_DAYS', 30) * 24 * 60 * 60_000;
    this.cacheMaxBytes = opts.cacheMaxBytes ?? envPositiveInt('WA_MEDIA_CACHE_MAX_MB', 512) * 1024 * 1024;
    this.now = opts.now ?? Date.now;
  }

  get descriptorStore(): MediaDescriptorStore {
    return this.store;
  }

  /** #506: waits for durable-tier uploads and deletions in flight (shutdown and tests). */
  flushRemote(): Promise<void> {
    return this.cache.flushUploads();
  }

  /** Issues the scoped, expiring reference MCP/REST hand to owner channels. */
  issueReference(chatId: string, messageId: string): { ref: string; expiresAt: number; path: string } {
    const { ref, expiresAt } = issueMediaReference(this.referenceSecret, { chatId, messageId }, this.now());
    return { ref, expiresAt, path: `/api/media/download?ref=${encodeURIComponent(ref)}` };
  }

  getReferenceSecret(): string {
    return this.referenceSecret;
  }

  /**
   * Resolves (chatId, messageId) to servable bytes, fetching lazily on
   * a cache miss. Throws MediaRetrievalError with a typed code.
   */
  async downloadMessageMedia(chatId: string, messageId: string, options: { allowRemoteUrl?: boolean } = {}): Promise<MediaDownloadResult> {
    const key = `${chatId}::${messageId}::${options.allowRemoteUrl ? 'url' : 'bytes'}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const pending = this.downloadOnce(chatId, messageId, options.allowRemoteUrl === true).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  private async downloadOnce(chatId: string, messageId: string, allowRemoteUrl: boolean): Promise<MediaDownloadResult> {
    const descriptor = this.store.get(chatId, messageId);
    if (!descriptor) {
      throw new MediaRetrievalError('not_media', 'This message carries no downloadable media');
    }
    if (descriptor.viewOnce || descriptor.unavailableReason === 'view_once') {
      throw new MediaRetrievalError('view_once', 'View-once media is not re-downloadable');
    }
    if (descriptor.state === 'revoked' || descriptor.unavailableReason === 'deleted') {
      throw new MediaRetrievalError('revoked', 'This message was deleted; its media is no longer retrievable');
    }
    if (descriptor.unavailableReason === 'missing_key') {
      throw new MediaRetrievalError('expired', 'This media can no longer be retrieved (its retrieval key was not retained)');
    }
    if (descriptor.state === 'expired') {
      throw new MediaRetrievalError('expired', 'WhatsApp no longer serves this media');
    }
    const capBytes = MEDIA_CAPS[descriptor.kind];
    if (descriptor.state === 'too_large' || (descriptor.sizeBytes !== undefined && descriptor.sizeBytes > capBytes)) {
      if (descriptor.state !== 'too_large') this.store.setState(chatId, messageId, 'too_large', this.now());
      throw new MediaRetrievalError('too_large', `Media exceeds the ${capBytes} byte cap for ${descriptor.kind}`);
    }
    if (descriptor.state === 'cached' && descriptor.cachedSha256 && this.cache.has(descriptor.cachedSha256)) {
      this.store.touchAccess(chatId, messageId, this.now());
      return {
        descriptor, affordance: mediaAffordance(descriptor),
        sha256: descriptor.cachedSha256, bytes: descriptor.cachedBytes ?? 0,
        path: this.cache.pathFor(descriptor.cachedSha256), fromCache: true,
      };
    }
    if (descriptor.state === 'cached' && descriptor.cachedSha256 && this.cache.remote) {
      // #506: the local copy was evicted; the durable tier still holds it.
      const sha256 = descriptor.cachedSha256;
      if (allowRemoteUrl) {
        const remoteUrl = await this.cache.remoteUrl(sha256, {
          expiresInSeconds: MEDIA_SIGNED_URL_TTL_SECONDS,
          contentType: descriptor.mimetype?.split(';')[0],
        });
        if (remoteUrl) {
          this.store.touchAccess(chatId, messageId, this.now());
          return {
            descriptor, affordance: mediaAffordance(descriptor),
            sha256, bytes: descriptor.cachedBytes ?? 0, path: '', fromCache: true, remoteUrl,
          };
        }
      }
      const restored = await this.cache.restore(sha256, capBytes);
      if (restored) {
        this.store.touchAccess(chatId, messageId, this.now());
        return {
          descriptor, affordance: mediaAffordance(descriptor),
          sha256, bytes: restored.bytes, path: restored.path, fromCache: true,
        };
      }
    }
    if (descriptor.state === 'cached') {
      // Bytes were pruned under a live descriptor: fall through to re-download.
      this.store.clearCached(chatId, messageId, this.now());
    }
    const fetcher = this.fetchers[descriptor.transport];
    if (!fetcher) {
      throw new MediaRetrievalError('transport_unavailable', `No media fetcher is configured for the ${descriptor.transport} transport`);
    }
    return this.limiter.run(async () => {
      let stream: Readable;
      try {
        stream = await fetcher(descriptor, capBytes);
      } catch (error) {
        throw this.mapFetchFailure(descriptor, error);
      }
      let cached;
      try {
        cached = await this.cache.putStream(stream, capBytes, descriptor.sha256);
      } catch (error) {
        throw this.mapFetchFailure(descriptor, error);
      }
      this.store.markCached(chatId, messageId, cached.sha256, cached.bytes, this.now());
      const refreshed = this.store.get(chatId, messageId) ?? descriptor;
      logEvent('info', 'media_downloaded', { kind: descriptor.kind, transport: descriptor.transport, bytes: cached.bytes });
      return {
        descriptor: refreshed, affordance: mediaAffordance(refreshed),
        sha256: cached.sha256, bytes: cached.bytes, path: cached.path, fromCache: false,
      };
    });
  }

  private mapFetchFailure(descriptor: MediaDescriptor, error: unknown): MediaRetrievalError {
    if (error instanceof MediaRetrievalError) {
      if (error.code === 'expired') this.store.setState(descriptor.chatId, descriptor.messageId, 'expired', this.now());
      if (error.code === 'too_large') this.store.setState(descriptor.chatId, descriptor.messageId, 'too_large', this.now());
      return error;
    }
    logEvent('warn', 'media_download_failed', {
      kind: descriptor.kind, transport: descriptor.transport,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return new MediaRetrievalError('transport_unavailable', 'The transport could not fetch this media right now');
  }

  /** Thumbnail bytes for the dashboard viewer, when the provider supplied one. */
  readThumbnail(chatId: string, messageId: string): Buffer | undefined {
    const descriptor = this.store.get(chatId, messageId);
    if (!descriptor?.thumbnailSha256) return undefined;
    return this.cache.readSync(descriptor.thumbnailSha256);
  }

  /**
   * Retention sweep: removes orphaned cache files (their descriptors
   * were erased or deleted), prunes cached bytes past the TTL or over
   * the size budget least-recently-accessed first, and clears stale
   * temp files. Descriptors themselves are never age-deleted here —
   * they are contact data owned by erasure (#452/#249).
   */
  async sweepCache(now = this.now()): Promise<MediaCacheSweepResult> {
    const result: MediaCacheSweepResult = { removedFiles: 0, removedBytes: 0, prunedDescriptors: 0, orphanedFiles: 0 };
    this.cache.sweepTempFiles(60 * 60_000, now);
    const referenced = this.store.referencedShas();
    for (const file of this.cache.list()) {
      if (!referenced.has(file.sha256)) {
        if (this.cache.remove(file.sha256)) {
          result.removedFiles++;
          result.removedBytes += file.bytes;
          result.orphanedFiles++;
        }
      }
    }
    let totalBytes = this.cache.list().reduce((sum, f) => sum + f.bytes, 0);
    for (const descriptor of this.store.cachedByAccess()) {
      if (!descriptor.cachedSha256) continue;
      const lastAccess = descriptor.lastAccessAt ?? descriptor.updatedAt;
      const expiredByAge = now - lastAccess > this.cacheTtlMs;
      const overBudget = totalBytes > this.cacheMaxBytes;
      if (!expiredByAge && !overBudget) continue;
      const bytes = descriptor.cachedBytes ?? 0;
      if (this.cache.remote) {
        // #506: with a durable tier the descriptor stays cached and only the
        // local copy goes; a later read restores it from the bucket.
        if (!this.cache.has(descriptor.cachedSha256)) continue;
        if (this.cache.evictLocal(descriptor.cachedSha256)) {
          result.removedFiles++;
          result.removedBytes += bytes;
          totalBytes -= bytes;
        }
        continue;
      }
      this.store.clearCached(descriptor.chatId, descriptor.messageId, now);
      result.prunedDescriptors++;
      if (!this.store.isReferenced(descriptor.cachedSha256) && this.cache.remove(descriptor.cachedSha256)) {
        result.removedFiles++;
        result.removedBytes += bytes;
        totalBytes -= bytes;
      }
    }
    if (result.removedFiles > 0 || result.prunedDescriptors > 0) {
      logEvent('info', 'media_cache_swept', {
        removedFiles: result.removedFiles, removedBytes: result.removedBytes,
        prunedDescriptors: result.prunedDescriptors, orphanedFiles: result.orphanedFiles,
      });
    }
    return result;
  }

  stats(): { descriptors: ReturnType<MediaDescriptorStore['countByState']>; cacheFiles: number; cacheBytes: number } {
    const files = existsSync(this.cache.dir) ? this.cache.list() : [];
    return {
      descriptors: this.store.countByState(),
      cacheFiles: files.length,
      cacheBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    };
  }
}

export { DEFAULT_CACHE_MAX_BYTES, DEFAULT_CACHE_TTL_MS };
