/**
 * Baileys media and raw-message helpers, moved out of whatsapp-socket.ts (#270) with no behavior
 * change: the durable media descriptor captured at ingest (#579), the minimal message Baileys needs
 * to re-download from it, and the archive-safe copy of a raw message.
 */
import { proto, type WAMessage } from '@whiskeysockets/baileys';
import { MediaRetrievalError, type MediaDescriptor, type MediaDescriptorInput, type MediaKind } from '../domain/media-descriptor';
import { isRecord } from '../domain/sqlite-values';

// #497: messageSecret is a poll/event decryption key; like mediaKey it must
// never reach the on-disk inbound archive.
const STRIPPED_RAW_KEYS = new Set(['jpegThumbnail', 'mediaKey', 'messageSecret']);

/**
 * #579: extracts the durable media descriptor from an unwrapped Baileys
 * message — everything a later on-demand download needs, captured at
 * ingest without fetching bytes. A message whose media key is absent
 * (an archived replay: keys never reach the archive) yields a
 * descriptor honestly marked `missing_key` instead of a false promise.
 */
function longToNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null && 'low' in value && 'high' in value) {
    const low = (value as { low: unknown }).low;
    const high = (value as { high: unknown }).high;
    if (typeof low === 'number' && typeof high === 'number') return (low >>> 0) + high * 4_294_967_296;
  }
  return undefined;
}

function bytesToHex(value: unknown): string | undefined {
  return value instanceof Uint8Array && value.length > 0 ? Buffer.from(value).toString('hex') : undefined;
}

function bytesToBase64(value: unknown): string | undefined {
  return value instanceof Uint8Array && value.length > 0 ? Buffer.from(value).toString('base64') : undefined;
}

interface BaileysMediaFields {
  url?: unknown; directPath?: unknown; mediaKey?: unknown; fileEncSha256?: unknown;
  fileSha256?: unknown; fileLength?: unknown; mimetype?: unknown; fileName?: unknown;
  width?: unknown; height?: unknown; seconds?: unknown; jpegThumbnail?: unknown;
}

export function extractBaileysMediaDescriptor(
  message: proto.IMessage | null | undefined,
  opts: { viewOnce?: boolean } = {}
): MediaDescriptorInput | undefined {
  if (!message) return undefined;
  const candidates: Array<{ kind: MediaKind; fields: BaileysMediaFields | null | undefined }> = [
    { kind: 'image', fields: message.imageMessage },
    { kind: 'video', fields: message.videoMessage },
    { kind: 'audio', fields: message.audioMessage },
    { kind: 'document', fields: message.documentMessage },
    { kind: 'sticker', fields: message.stickerMessage },
  ];
  const found = candidates.find((c) => c.fields);
  if (!found?.fields) return undefined;
  const f = found.fields;
  const mediaKey = bytesToBase64(f.mediaKey);
  const directPath = typeof f.directPath === 'string' && f.directPath ? f.directPath : undefined;
  const url = typeof f.url === 'string' && f.url ? f.url : undefined;
  const viewOnce = opts.viewOnce === true;
  return {
    kind: found.kind,
    transport: 'baileys',
    ...(typeof f.mimetype === 'string' && f.mimetype ? { mimetype: f.mimetype } : {}),
    ...(typeof f.fileName === 'string' && f.fileName ? { fileName: f.fileName } : {}),
    ...(longToNumber(f.fileLength) !== undefined ? { sizeBytes: longToNumber(f.fileLength) } : {}),
    ...(typeof f.width === 'number' ? { width: f.width } : {}),
    ...(typeof f.height === 'number' ? { height: f.height } : {}),
    ...(typeof f.seconds === 'number' ? { durationSeconds: f.seconds } : {}),
    ...(bytesToHex(f.fileSha256) ? { sha256: bytesToHex(f.fileSha256) } : {}),
    ...(viewOnce ? { viewOnce: true } : {}),
    ...(!mediaKey || (!directPath && !url) ? { unavailableReason: 'missing_key' as const } : {}),
    ...(f.jpegThumbnail instanceof Uint8Array && f.jpegThumbnail.length > 0 ? { thumbnail: f.jpegThumbnail } : {}),
    retrieval: {
      transport: 'baileys',
      ...(directPath ? { directPath } : {}),
      ...(url ? { url } : {}),
      ...(mediaKey ? { mediaKey } : {}),
      ...(bytesToHex(f.fileEncSha256) ? { fileEncSha256: bytesToHex(f.fileEncSha256) } : {}),
    },
  };
}

/** Rebuilds the minimal WAMessage Baileys needs to re-download from a descriptor. */
export function baileysMessageFromDescriptor(descriptor: MediaDescriptor): WAMessage {
  if (descriptor.retrieval.transport !== 'baileys') {
    throw new MediaRetrievalError('transport_unavailable', 'Descriptor does not carry Baileys retrieval material');
  }
  const r = descriptor.retrieval;
  const media = {
    ...(r.url ? { url: r.url } : {}),
    ...(r.directPath ? { directPath: r.directPath } : {}),
    ...(r.mediaKey ? { mediaKey: Buffer.from(r.mediaKey, 'base64') } : {}),
    ...(r.fileEncSha256 ? { fileEncSha256: Buffer.from(r.fileEncSha256, 'hex') } : {}),
    ...(descriptor.sha256 ? { fileSha256: Buffer.from(descriptor.sha256, 'hex') } : {}),
    ...(descriptor.sizeBytes !== undefined ? { fileLength: descriptor.sizeBytes } : {}),
    ...(descriptor.mimetype ? { mimetype: descriptor.mimetype } : {}),
    ...(descriptor.fileName ? { fileName: descriptor.fileName } : {}),
  };
  const message: proto.IMessage =
    descriptor.kind === 'image' ? { imageMessage: media } :
    descriptor.kind === 'video' ? { videoMessage: media } :
    descriptor.kind === 'audio' ? { audioMessage: media } :
    descriptor.kind === 'sticker' ? { stickerMessage: media } :
    { documentMessage: media };
  return {
    key: { remoteJid: descriptor.chatId, id: descriptor.messageId, fromMe: false },
    message,
  };
}

/**
 * JSON-safe copy of a raw WAMessage for the inbound archive: media bytes
 * and decryption keys never reach disk, media metadata (mimetype, caption,
 * file name) is kept, and protobuf Long timestamps become numbers.
 */
export function readOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function readStubType(value: unknown): proto.WebMessageInfo.StubType | undefined {
  if (typeof value !== 'number') return undefined;
  const candidates: proto.WebMessageInfo.StubType[] = Object.values(proto.WebMessageInfo.StubType)
    .filter((stub): stub is proto.WebMessageInfo.StubType => typeof stub === 'number');
  return candidates.find(stub => (stub as number) === value);
}

export function sanitizeBaileysRawMessage(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw;
  if (raw instanceof Uint8Array) return undefined;
  if (Array.isArray(raw)) return raw.map(item => sanitizeBaileysRawMessage(item));
  if (!isRecord(raw)) return raw;
  const record = raw;
  if (typeof record.low === 'number' && typeof record.high === 'number' &&
      Object.keys(record).every(key => ['low', 'high', 'unsigned'].includes(key))) {
    return (record.low >>> 0) + record.high * 4_294_967_296;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (STRIPPED_RAW_KEYS.has(key)) continue;
    const sanitized = sanitizeBaileysRawMessage(value);
    if (sanitized !== undefined) clean[key] = sanitized;
  }
  return clean;
}
