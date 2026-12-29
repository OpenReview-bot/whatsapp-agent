/**
 * WA-017: media resource boundaries. Streaming byte caps enforced DURING transfer (never
 * trust declared sizes), image MIME sniffing from magic bytes, and a bounded concurrency
 * budget shared by every media pipeline (audio download, sticker conversion, document
 * extraction) so concurrent requests cannot exhaust RAM/CPU.
 */

import type { Readable } from 'node:stream';
import { guardedFetch, readBodyCapped } from '../security/ssrf-guard';

export const MEDIA_LIMITS = {
  /** Audio attachments: hard cap enforced while streaming, independent of declared fileLength. */
  maxAudioBytes: 16 * 1024 * 1024,
  /** Decoded sticker input image cap. */
  maxStickerDecodedBytes: 10 * 1024 * 1024,
  /** Raw sticker request body cap (JSON + base64 overhead), checked before JSON parsing. */
  maxStickerRequestBytes: 16 * 1024 * 1024,
  /** cwebp subprocess deadline; killed and cleaned up past it. */
  stickerSubprocessTimeoutMs: 20_000,
  /** Global concurrent media operations across all pipelines. */
  maxConcurrentMedia: 4,
  /** How long a media operation may wait for a concurrency slot. */
  mediaWaitMs: 30_000,
  /** Untrusted webhook bodies: rejected before full buffering past this cap. */
  maxWebhookBodyBytes: 1_048_576
} as const;

export class MediaTooLargeError extends Error {
  readonly capBytes: number;
  constructor(capBytes: number) {
    super(`Media payload too large: exceeds the ${capBytes} byte cap`);
    this.name = 'MediaTooLargeError';
    this.capBytes = capBytes;
  }
}

/**
 * Reads a stream into a Buffer, aborting the moment the cap is crossed. The buffer never
 * holds more than capBytes, so a false declared size cannot cause unbounded allocation.
 */
export async function readStreamWithCap(stream: Readable, capBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > capBytes) {
      stream.destroy();
      throw new MediaTooLargeError(capBytes);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * WA-022: reads a web Request body with a hard byte cap during streaming. Combined with
 * the Content-Length pre-check, an untrusted oversized body is rejected before full
 * buffering whether it arrives with a declared length or chunked.
 */
export async function readRequestBodyTextWithCap(req: Pick<Request, 'body'>, capBytes: number): Promise<string> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > capBytes) {
        throw new MediaTooLargeError(capBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (total > capBytes) {
      try { await reader.cancel(); } catch { /* best effort */ }
    }
    reader.releaseLock();
  }
}

/** #584: byte-body variant of the capped reader for bounded media uploads. */
export async function readRequestBodyBytesWithCap(req: Request, capBytes: number): Promise<Buffer> {
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > capBytes) throw new MediaTooLargeError(capBytes);
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    if (total > capBytes) {
      try { await reader.cancel(); } catch { /* best effort */ }
    }
    reader.releaseLock();
  }
}

/** Magic-byte image sniffing; never trust a declared mimetype or file extension. */
export function sniffImageMime(buf: Buffer): 'png' | 'jpeg' | 'gif' | 'webp' | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('latin1') === 'GIF89a') return 'gif';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('latin1') === 'GIF87a') return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Product photos: WhatsApp's image ceiling, enforced during transfer. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * #464: fetches a product photo for an image send — SSRF-guarded (pinned,
 * redirect-checked), size-capped during transfer, and accepted only when the
 * magic bytes say it really is a PNG/JPEG/WebP image.
 */
export async function fetchGuardedImage(mediaUrl: string): Promise<{ bytes: Buffer; mimetype: string }> {
  const result = await guardedFetch(mediaUrl, { method: 'GET', headers: { accept: 'image/png, image/jpeg, image/webp' } }, {
    surface: 'catalog-product-image',
    allowPrivate: false,
    redirectPolicy: 'media',
    timeoutMs: 15_000,
  });
  if (!result.ok) throw new Error(`Product image fetch blocked: ${result.message}`);
  if (result.status < 200 || result.status >= 300) throw new Error(`Product image fetch failed with HTTP ${result.status}`);
  const bytes = await readBodyCapped(result.body, MAX_IMAGE_BYTES);
  const sniffed = sniffImageMime(bytes);
  if (!sniffed || sniffed === 'gif') throw new Error('Product image URL did not return a PNG, JPEG, or WebP image');
  return { bytes, mimetype: `image/${sniffed}` };
}

/** Status videos: WhatsApp's 16 MB status ceiling, enforced during transfer. */
export const MAX_STATUS_VIDEO_BYTES = 16 * 1024 * 1024;

/** Magic-byte video sniff for status posts: ISO-BMFF (mp4/mov) and WebM only. */
export function sniffVideoMime(buf: Buffer): 'video/mp4' | 'video/quicktime' | 'video/webm' | null {
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1');
    return brand.startsWith('qt') ? 'video/quicktime' : 'video/mp4';
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'video/webm';
  }
  return null;
}

/**
 * #499: fetches a status video under the same SSRF guard as product
 * images — pinned, redirect-checked, size-capped during transfer, and
 * accepted only when the magic bytes say it really is an mp4/mov/webm.
 */
export async function fetchGuardedStatusVideo(mediaUrl: string): Promise<{ bytes: Buffer; mimetype: string }> {
  const result = await guardedFetch(mediaUrl, { method: 'GET', headers: { accept: 'video/mp4, video/quicktime, video/webm' } }, {
    surface: 'status-post-video',
    allowPrivate: false,
    redirectPolicy: 'media',
    timeoutMs: 30_000,
  });
  if (!result.ok) throw new Error(`Status video fetch blocked: ${result.message}`);
  if (result.status < 200 || result.status >= 300) throw new Error(`Status video fetch failed with HTTP ${result.status}`);
  const bytes = await readBodyCapped(result.body, MAX_STATUS_VIDEO_BYTES);
  const sniffed = sniffVideoMime(bytes);
  if (!sniffed) throw new Error('Status video URL did not return an MP4, MOV, or WebM video');
  return { bytes, mimetype: sniffed };
}

/**
 * #504: bounded, canonical base64 carrying a PNG/JPEG/WebP image (magic-byte
 * sniffed, never GIF). The bytes-in-intent path for image sends whose bytes
 * were already fetched under guard (e.g. a Chatwoot attachment download), so
 * the send pipeline never re-fetches an untrusted URL at dispatch time.
 */
export function decodeImageBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !value || value.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 8 || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== value) return null;
  const sniffed = sniffImageMime(bytes);
  if (!sniffed || sniffed === 'gif') return null;
  return bytes;
}

/** Bounded, canonical base64 containing a complete RIFF WebP container. */
export function decodeStickerBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !value || value.length > 4 * Math.ceil(101888 / 3)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 20 || bytes.length > 101888 || bytes.toString('base64') !== value ||
      sniffImageMime(bytes) !== 'webp' || bytes.readUInt32LE(4) !== bytes.length - 8) return null;
  if (!['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) return null;
  return bytes;
}

export interface MediaLimiter {
  run<T>(fn: () => Promise<T>, opts?: { waitMs?: number }): Promise<T>;
  activeCount(): number;
  queuedCount(): number;
}

/**
 * Bounded FIFO concurrency for media work. Waiters past their wait deadline are rejected
 * instead of queueing unboundedly.
 */
export function createMediaLimiter(opts: { maxConcurrent?: number } = {}): MediaLimiter {
  const max = Math.max(1, opts.maxConcurrent ?? MEDIA_LIMITS.maxConcurrentMedia);
  let active = 0;
  const queue: Array<{ wake: () => void; timer: ReturnType<typeof setTimeout> }> = [];

  const acquire = async (waitMs: number): Promise<void> => {
    if (active < max) {
      active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        wake: () => {
          clearTimeout(entry.timer);
          resolve();
        },
        timer: setTimeout(() => {
          const i = queue.findIndex((e) => e.wake === entry.wake);
          if (i >= 0) queue.splice(i, 1);
          reject(new Error(`Media pipeline at capacity (${max}); wait exceeded the ${waitMs}ms deadline`));
        }, waitMs)
      };
      queue.push(entry);
    });
    active++;
  };

  const release = () => {
    active--;
    const next = queue.shift();
    if (next) next.wake();
  };

  return {
    run: async (fn, o) => {
      await acquire(o?.waitMs ?? MEDIA_LIMITS.mediaWaitMs);
      try {
        return await fn();
      } finally {
        release();
      }
    },
    activeCount: () => active,
    queuedCount: () => queue.length
  };
}

/** Process-wide shared media budget: audio downloads, sticker conversion, doc extraction. */
export const sharedMediaLimiter = createMediaLimiter();
