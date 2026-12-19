/**
 * #579: durable media descriptors and lazy retrieval contracts.
 *
 * A descriptor is everything needed to fetch a message's media later —
 * kind, mimetype, size, dimensions/duration, integrity hash and the
 * transport retrieval material — persisted at ingest WITHOUT downloading
 * the bytes. Bytes are fetched on demand through the retrieval service,
 * cached content-hash keyed, and pruned independently: the descriptor
 * survives byte pruning so re-download stays possible while the provider
 * still serves the media, and an honest `expired` state remains after.
 *
 * Retrieval material (Baileys media keys and CDN paths, Meta media ids)
 * is secret-adjacent: it never reaches logs, the event catalog, MCP
 * results or privacy exports. Only the affordance (metadata) is public
 * to owner surfaces.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { isRecord } from './sqlite-values';

export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';
export type MediaTransport = 'baileys' | 'meta-cloud';

/**
 * Descriptor lifecycle: `available` (fetchable, no cached bytes),
 * `cached` (bytes on disk), `expired` (the provider no longer serves
 * it), `revoked` (the message was deleted; #495), `too_large` (past
 * the per-kind streaming cap).
 */
export type MediaState = 'available' | 'cached' | 'expired' | 'revoked' | 'too_large';

/** Why a descriptor can never be fetched even though its state is not expired. */
export type MediaUnavailableReason = 'missing_key' | 'view_once' | 'deleted';

export type BaileysRetrieval = {
  transport: 'baileys';
  /** WhatsApp CDN path; resolved against WhatsApp media hosts by Baileys only. */
  directPath?: string;
  url?: string;
  /** Base64 decryption key. Secret: never logged, exported or rendered. */
  mediaKey?: string;
  fileEncSha256?: string;
};

export type MetaRetrieval = {
  transport: 'meta-cloud';
  mediaId: string;
};

export type MediaRetrievalMaterial = BaileysRetrieval | MetaRetrieval;

/** What a transport hands the store at ingest. Bytes are never part of it. */
export interface MediaDescriptorInput {
  kind: MediaKind;
  transport: MediaTransport;
  mimetype?: string;
  fileName?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  /** SHA-256 (hex) of the plaintext bytes, when the transport declares it. */
  sha256?: string;
  viewOnce?: boolean;
  unavailableReason?: MediaUnavailableReason;
  /** Provider-supplied thumbnail bytes (never generated here; #579 exclusion). */
  thumbnail?: Uint8Array;
  retrieval: MediaRetrievalMaterial;
}

/** A persisted descriptor. `retrieval` stays inside the store/service boundary. */
export interface MediaDescriptor {
  chatId: string;
  messageId: string;
  kind: MediaKind;
  transport: MediaTransport;
  state: MediaState;
  mimetype?: string;
  fileName?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  sha256?: string;
  viewOnce: boolean;
  unavailableReason?: MediaUnavailableReason;
  hasThumbnail: boolean;
  thumbnailSha256?: string;
  cachedSha256?: string;
  cachedBytes?: number;
  lastAccessAt?: number;
  createdAt: number;
  updatedAt: number;
  retrieval: MediaRetrievalMaterial;
}

/** The owner/agent-facing view of a descriptor: metadata only, no retrieval material. */
export interface MediaAffordance {
  available: boolean;
  kind: MediaKind;
  state: MediaState;
  messageId: string;
  chatId: string;
  mimetype?: string;
  fileName?: string;
  sizeBytes?: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  hasThumbnail?: boolean;
}

export function mediaAffordance(descriptor: MediaDescriptor): MediaAffordance {
  const available = (descriptor.state === 'available' || descriptor.state === 'cached') &&
    descriptor.unavailableReason === undefined && !descriptor.viewOnce;
  return {
    available,
    kind: descriptor.kind,
    state: descriptor.state,
    messageId: descriptor.messageId,
    chatId: descriptor.chatId,
    ...(descriptor.mimetype ? { mimetype: descriptor.mimetype } : {}),
    ...(descriptor.fileName ? { fileName: descriptor.fileName } : {}),
    ...(descriptor.sizeBytes !== undefined ? { sizeBytes: descriptor.sizeBytes } : {}),
    ...(descriptor.durationSeconds !== undefined ? { durationSeconds: descriptor.durationSeconds } : {}),
    ...(descriptor.width !== undefined ? { width: descriptor.width } : {}),
    ...(descriptor.height !== undefined ? { height: descriptor.height } : {}),
    ...(descriptor.hasThumbnail ? { hasThumbnail: true } : {}),
  };
}

/**
 * Per-kind streaming caps, enforced DURING transfer (WA-017 pattern).
 * Audio keeps the established 16 MB ceiling; video and documents get a
 * larger but still bounded budget so a hostile or corrupt stream can
 * never allocate without limit.
 */
export const MEDIA_CAPS: Readonly<Record<MediaKind, number>> = {
  audio: 16 * 1024 * 1024,
  image: 16 * 1024 * 1024,
  video: 64 * 1024 * 1024,
  document: 64 * 1024 * 1024,
  sticker: 2 * 1024 * 1024,
};

export type MediaRetrievalErrorCode =
  | 'not_media'
  | 'expired'
  | 'too_large'
  | 'transport_unavailable'
  | 'revoked'
  | 'integrity_failed'
  | 'view_once';

/** Typed retrieval failure: callers branch on `code`, never on message text. */
export class MediaRetrievalError extends Error {
  readonly code: MediaRetrievalErrorCode;
  constructor(code: MediaRetrievalErrorCode, message: string) {
    super(message);
    this.name = 'MediaRetrievalError';
    this.code = code;
  }
}

/** HTTP status for each typed failure on the REST surface. */
export const MEDIA_ERROR_HTTP_STATUS: Readonly<Record<MediaRetrievalErrorCode, 404 | 410 | 413 | 502 | 503>> = {
  not_media: 404,
  expired: 410,
  too_large: 413,
  transport_unavailable: 503,
  revoked: 410,
  integrity_failed: 502,
  view_once: 410,
};

/**
 * Scoped, expiring download references (#579). A reference is a signed
 * capability for exactly one (chatId, messageId): `m1.<payload>.<hmac>`,
 * both base64url. It carries no path, no URL and no retrieval material,
 * so it cannot traverse to arbitrary files; the server resolves it to
 * the descriptor and cache internally. References are issued only on
 * owner channels (the owner MCP server and the authenticated dashboard)
 * and live at most ten minutes.
 */
export const MEDIA_REFERENCE_TTL_MS = 10 * 60_000;
const REFERENCE_PREFIX = 'm1';

export interface MediaReferenceClaims {
  chatId: string;
  messageId: string;
  expiresAt: number;
}

export class MediaReferenceError extends Error {
  readonly reason: 'expired' | 'invalid';
  constructor(reason: 'expired' | 'invalid', message: string) {
    super(message);
    this.name = 'MediaReferenceError';
    this.reason = reason;
  }
}

function referenceMac(secret: string, payloadPart: string): Buffer {
  return createHmac('sha256', secret).update(`${REFERENCE_PREFIX}.${payloadPart}`).digest();
}

export function issueMediaReference(
  secret: string,
  target: { chatId: string; messageId: string },
  now = Date.now(),
  ttlMs = MEDIA_REFERENCE_TTL_MS
): { ref: string; expiresAt: number } {
  if (!secret) throw new Error('Media reference secret is not configured');
  const expiresAt = now + Math.min(ttlMs, MEDIA_REFERENCE_TTL_MS);
  const payload = Buffer.from(JSON.stringify({ c: target.chatId, m: target.messageId, e: expiresAt, s: 'owner' }), 'utf8')
    .toString('base64url');
  const mac = referenceMac(secret, payload).toString('base64url');
  return { ref: `${REFERENCE_PREFIX}.${payload}.${mac}`, expiresAt };
}

export function verifyMediaReference(secret: string, ref: string, now = Date.now()): MediaReferenceClaims {
  const invalid = (message: string): never => {
    throw new MediaReferenceError('invalid', message);
  };
  if (!secret) invalid('Media reference secret is not configured');
  if (typeof ref !== 'string' || ref.length > 2048) invalid('Invalid media reference');
  const parts = ref.split('.');
  if (parts.length !== 3 || parts[0] !== REFERENCE_PREFIX) invalid('Invalid media reference');
  const payloadPart = parts[1] ?? '';
  const macPart = parts[2] ?? '';
  if (!/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(macPart)) invalid('Invalid media reference');
  const expected = referenceMac(secret, payloadPart);
  const provided = Buffer.from(macPart, 'base64url');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    invalid('Invalid media reference signature');
  }
  const payload: unknown = (() => {
    try {
      return JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    } catch {
      return invalid('Invalid media reference payload');
    }
  })();
  if (!isRecord(payload)) throw new MediaReferenceError('invalid', 'Invalid media reference payload');
  const { c: chatId, m: messageId, e: expiresAt, s: scope } = payload;
  if (scope !== 'owner' || typeof chatId !== 'string' || !chatId || chatId.length > 256 ||
      typeof messageId !== 'string' || !messageId || messageId.length > 256 ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) {
    throw new MediaReferenceError('invalid', 'Invalid media reference payload');
  }
  if (now > expiresAt) throw new MediaReferenceError('expired', 'Media reference expired');
  return { chatId, messageId, expiresAt };
}

/** Sanitizes a provider file name for Content-Disposition: basename only, no separators or quotes. */
export function safeMediaFileName(fileName: string | undefined, kind: MediaKind, mimetype?: string): string {
  const fallbackExt = mimetype?.split('/')[1]?.split(';')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
  const fallback = `${kind}.${fallbackExt}`;
  if (!fileName) return fallback;
  const base = fileName.split(/[\\/]/).pop() ?? '';
  // Single-pass scan: drop control characters and quotes (no control regex).
  let cleaned = '';
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || ch === '"') continue;
    cleaned += ch;
  }
  cleaned = cleaned.trim().slice(0, 180);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}
