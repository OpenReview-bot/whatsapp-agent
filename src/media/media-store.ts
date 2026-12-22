/**
 * #584: allowlisted media references for file/voice sends. A mediaRef is a
 * relative path resolved only inside owner-configured roots (the data-dir
 * media outbox plus WHATSAPP_MEDIA_ROOTS); canonicalization rejects `../`
 * traversal, absolute host paths, and symlink escapes fail-closed. Content
 * is sniffed from magic bytes (never the extension alone), size-capped per
 * WhatsApp kind limits, and hashed at admission so dispatch can prove the
 * bytes it sends are the bytes that were admitted.
 */
import { createHash } from 'node:crypto';
import { link, mkdir, open, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, delimiter, extname, isAbsolute, join, sep } from 'node:path';
import { sniffImageMime } from '../agent/media-bounds';
import { sharedAudioPrep, type AudioPrepService, type PreparedVoiceNote } from './audio-prep';
import { isRecord } from '../domain/sqlite-values';
import { isOggOpusBytes } from './ogg-opus';

export type MediaKind = 'voice' | 'audio' | 'image' | 'document' | 'video';

export interface MediaDescriptor {
  ref: string;
  kind: MediaKind;
  mimetype: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

export type MediaRefusalCode =
  | 'invalid_ref'
  | 'not_found'
  | 'escapes_root'
  | 'not_regular_file'
  | 'empty_file'
  | 'too_large'
  | 'unsupported_type'
  | 'hash_mismatch'
  | 'invalid_name';

export class MediaRefusalError extends Error {
  readonly code: MediaRefusalCode;
  constructor(code: MediaRefusalCode, message: string) {
    super(message);
    this.name = 'MediaRefusalError';
    this.code = code;
  }
}

/** WhatsApp per-kind ceilings, enforced on the sniffed kind. */
export const MEDIA_KIND_CAPS: Record<MediaKind, number> = {
  image: 5 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  voice: 16 * 1024 * 1024,
  document: 100 * 1024 * 1024,
  // #504 final: WhatsApp video sends cap at 16 MiB on both transports
  // (Meta media upload and Baileys rich media), so admission refuses
  // larger video instead of failing at the transport.
  video: 16 * 1024 * 1024,
};
const ABSOLUTE_CAP = MEDIA_KIND_CAPS.document;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isValidMediaRef(ref: unknown): ref is string {
  if (typeof ref !== 'string' || ref.length < 1 || ref.length > 512) return false;
  if (hasControlChars(ref) || ref.includes('\\') || ref.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(ref)) return false;
  const segments = ref.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '..' && segment !== '.');
}

export function isValidMediaDescriptor(value: unknown): value is MediaDescriptor {
  if (!isRecord(value)) return false;
  const record = value;
  return isValidMediaRef(record.ref) &&
    (record.kind === 'voice' || record.kind === 'audio' || record.kind === 'image' || record.kind === 'document' || record.kind === 'video') &&
    typeof record.mimetype === 'string' && record.mimetype.length <= 128 &&
    /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/i.test(record.mimetype) &&
    typeof record.fileName === 'string' && record.fileName.length >= 1 && record.fileName.length <= 240 &&
    !hasControlChars(record.fileName) && !record.fileName.includes('/') && !record.fileName.includes('\\') &&
    typeof record.sizeBytes === 'number' && Number.isSafeInteger(record.sizeBytes) &&
    record.sizeBytes >= 1 && record.sizeBytes <= ABSOLUTE_CAP &&
    typeof record.sha256 === 'string' && /^[0-9a-f]{64}$/.test(record.sha256);
}

/**
 * Owner-configured roots: `<dataDir>/media-outbox` (the upload target) plus
 * absolute directories from WHATSAPP_MEDIA_ROOTS (path-delimited). A
 * non-absolute configured root is a config error, never silently widened.
 */
export function resolveMediaRoots(dataDir: string | undefined, env: Record<string, string | undefined> = process.env): string[] {
  const roots: string[] = [];
  if (dataDir && dataDir !== ':memory:') roots.push(join(dataDir, 'media-outbox'));
  const configured = env.WHATSAPP_MEDIA_ROOTS?.trim();
  if (configured) {
    for (const entry of configured.split(delimiter).map((part) => part.trim()).filter(Boolean)) {
      if (!isAbsolute(entry)) {
        throw new MediaRefusalError('invalid_ref', 'WHATSAPP_MEDIA_ROOTS entries must be absolute paths');
      }
      if (!roots.includes(entry)) roots.push(entry);
    }
  }
  return roots;
}

export function mediaOutboxDir(dataDir: string | undefined): string | undefined {
  return dataDir && dataDir !== ':memory:' ? join(dataDir, 'media-outbox') : undefined;
}

async function canonicalRoot(root: string): Promise<string | undefined> {
  try {
    return await realpath(root);
  } catch {
    return undefined;
  }
}

/**
 * Resolves a ref inside the allowlisted roots. An existing candidate that
 * canonicalizes outside its root (symlink escape) refuses immediately —
 * later roots never get to launder an escape.
 */
export async function resolveMediaPath(ref: string, roots: readonly string[]): Promise<{ path: string; root: string }> {
  if (!isValidMediaRef(ref)) {
    throw new MediaRefusalError('invalid_ref', 'mediaRef must be a relative path inside an allowlisted media root');
  }
  for (const root of roots) {
    const canonical = await canonicalRoot(root);
    if (!canonical) continue;
    let resolved: string;
    try {
      resolved = await realpath(join(canonical, ref));
    } catch {
      continue;
    }
    if (resolved !== canonical && !resolved.startsWith(canonical + sep)) {
      throw new MediaRefusalError('escapes_root', 'mediaRef resolves outside its allowlisted media root');
    }
    const info = await stat(resolved);
    if (!info.isFile()) throw new MediaRefusalError('not_regular_file', 'mediaRef does not name a regular file');
    return { path: resolved, root: canonical };
  }
  throw new MediaRefusalError('not_found', 'mediaRef was not found in any allowlisted media root');
}

export interface SniffedMedia {
  kind: Exclude<MediaKind, 'voice'>;
  mimetype: string;
}

const ZIP_DOCUMENT_TYPES: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
};
const OLE_DOCUMENT_TYPES: Record<string, string> = {
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
};
const TEXT_DOCUMENT_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.json': 'application/json',
};

function isTextBytes(bytes: Uint8Array): boolean {
  const prefix = bytes.subarray(0, Math.min(bytes.byteLength, 8192));
  if (prefix.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** Magic-byte content sniffing; the extension only disambiguates containers. */
export function sniffMedia(bytes: Uint8Array, fileName: string): SniffedMedia | undefined {
  const ext = extname(fileName).toLowerCase();
  const image = sniffImageMime(Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 64))));
  if (image === 'png') return { kind: 'image', mimetype: 'image/png' };
  if (image === 'jpeg') return { kind: 'image', mimetype: 'image/jpeg' };
  if (image === 'webp') return { kind: 'image', mimetype: 'image/webp' };
  if (image === 'gif') return undefined;

  const latin = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));

  if (bytes.byteLength >= 5 && latin(0, 5) === '%PDF-') return { kind: 'document', mimetype: 'application/pdf' };
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const mimetype = ZIP_DOCUMENT_TYPES[ext];
    return mimetype ? { kind: 'document', mimetype } : undefined;
  }
  if (bytes.byteLength >= 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    const mimetype = OLE_DOCUMENT_TYPES[ext];
    return mimetype ? { kind: 'document', mimetype } : undefined;
  }
  if (isOggOpusBytes(bytes)) return { kind: 'audio', mimetype: 'audio/ogg' };
  if (bytes.byteLength >= 4 && latin(0, 4) === 'OggS') return { kind: 'audio', mimetype: 'audio/ogg' };
  if (bytes.byteLength >= 3 && latin(0, 3) === 'ID3') return { kind: 'audio', mimetype: 'audio/mpeg' };
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) {
    const layerBits = ((bytes[1] ?? 0) >> 1) & 0x03;
    return layerBits === 0 ? { kind: 'audio', mimetype: 'audio/aac' } : { kind: 'audio', mimetype: 'audio/mpeg' };
  }
  if (bytes.byteLength >= 12 && latin(0, 4) === 'RIFF' && latin(8, 4) === 'WAVE') {
    return { kind: 'audio', mimetype: 'audio/wav' };
  }
  if (bytes.byteLength >= 12 && latin(4, 4) === 'ftyp') {
    const brand = latin(8, 4);
    if (brand.startsWith('M4A') || brand.startsWith('M4B') || (ext === '.m4a' && brand.startsWith('mp4'))) {
      return { kind: 'audio', mimetype: 'audio/mp4' };
    }
    // #504 final: ISO-BMFF video brands both transports accept. QuickTime
    // keeps its own mimetype; 3GPP rides as video/3gpp on Meta.
    if (brand.startsWith('qt')) return { kind: 'video', mimetype: 'video/quicktime' };
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return { kind: 'video', mimetype: 'video/3gpp' };
    if (['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash'].some((b) => brand.startsWith(b))) {
      return { kind: 'video', mimetype: 'video/mp4' };
    }
    return undefined;
  }
  // EBML container: WebM video only (Matroska .mkv is not a WhatsApp
  // video type, so the extension must agree).
  if (bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ext === '.webm') {
    return { kind: 'video', mimetype: 'video/webm' };
  }
  const textType = TEXT_DOCUMENT_TYPES[ext];
  if (textType && isTextBytes(bytes)) return { kind: 'document', mimetype: textType };
  return undefined;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function readBounded(path: string): Promise<Buffer> {
  // One open handle binds the checks and the read to the same inode, so the
  // file cannot be swapped between stat and read (no check-then-use race).
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new MediaRefusalError('not_regular_file', 'mediaRef does not name a regular file');
    if (info.size === 0) throw new MediaRefusalError('empty_file', 'mediaRef names an empty file');
    if (info.size > ABSOLUTE_CAP) throw new MediaRefusalError('too_large', 'mediaRef exceeds the 100 MB media cap');
    const pathInfo = await stat(path);
    if (pathInfo.dev !== info.dev || pathInfo.ino !== info.ino) {
      throw new MediaRefusalError('hash_mismatch', 'mediaRef changed while being read; refusing to use swapped bytes');
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength === 0) throw new MediaRefusalError('empty_file', 'mediaRef names an empty file');
    if (bytes.byteLength > ABSOLUTE_CAP) throw new MediaRefusalError('too_large', 'mediaRef exceeds the 100 MB media cap');
    return bytes;
  } finally {
    await handle.close();
  }
}

function describe(ref: string, path: string, bytes: Buffer, forVoice: boolean): MediaDescriptor {
  const fileName = basename(path);
  const sniffed = sniffMedia(bytes, fileName);
  if (!sniffed) {
    throw new MediaRefusalError('unsupported_type', 'mediaRef content is not a supported WhatsApp image, audio, or document type');
  }
  if (forVoice && sniffed.kind !== 'audio') {
    throw new MediaRefusalError('unsupported_type', 'A voice note mediaRef must name audio content');
  }
  const kind: MediaKind = forVoice ? 'voice' : sniffed.kind;
  if (bytes.byteLength > MEDIA_KIND_CAPS[kind]) {
    throw new MediaRefusalError('too_large', `mediaRef exceeds the ${MEDIA_KIND_CAPS[kind]} byte cap for ${kind} sends`);
  }
  return {
    ref,
    kind,
    mimetype: sniffed.mimetype,
    fileName,
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  };
}

/** Admission: resolve + sniff + cap + hash. Throws MediaRefusalError with a typed code. */
export async function admitMedia(ref: string, roots: readonly string[], options: { forVoice?: boolean } = {}): Promise<MediaDescriptor> {
  const { path } = await resolveMediaPath(ref, roots);
  const bytes = await readBounded(path);
  return describe(ref, path, bytes, options.forVoice === true);
}

export interface PreparedMediaSend {
  bytes: Buffer;
  kind: MediaKind;
  mimetype: string;
  fileName: string;
  sizeBytes: number;
  durationSeconds?: number;
  seconds?: number;
  waveform?: Uint8Array;
  waveformPresent: boolean;
}

/**
 * Dispatch-time preparation: re-resolves the ref, re-sniffs, and proves the
 * bytes still hash to the admitted digest before any network attempt. Voice
 * media rides the shared audio-prep service into PTT form here.
 */
export async function prepareMediaForSend(
  descriptor: MediaDescriptor,
  roots: readonly string[],
  audioPrep: AudioPrepService = sharedAudioPrep,
): Promise<PreparedMediaSend> {
  const { path } = await resolveMediaPath(descriptor.ref, roots);
  const bytes = await readBounded(path);
  if (sha256Hex(bytes) !== descriptor.sha256) {
    throw new MediaRefusalError('hash_mismatch', 'mediaRef content changed after admission; refusing to send different bytes');
  }
  const current = describe(descriptor.ref, path, bytes, descriptor.kind === 'voice');
  if (current.kind !== descriptor.kind || current.mimetype !== descriptor.mimetype) {
    throw new MediaRefusalError('unsupported_type', 'mediaRef content type changed after admission');
  }
  if (descriptor.kind === 'voice') {
    const voice: PreparedVoiceNote = await audioPrep.prepareVoiceNote(bytes);
    return {
      bytes: voice.bytes,
      kind: 'voice',
      mimetype: voice.mimetype,
      fileName: descriptor.fileName,
      sizeBytes: voice.bytes.byteLength,
      durationSeconds: voice.durationSeconds,
      seconds: voice.seconds,
      waveform: voice.waveform,
      waveformPresent: voice.waveformPresent,
    };
  }
  return {
    bytes,
    kind: descriptor.kind,
    mimetype: descriptor.mimetype,
    fileName: descriptor.fileName,
    sizeBytes: bytes.byteLength,
    waveformPresent: false,
  };
}

const SAFE_OUTBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Bounded upload-to-outbox write: the name is a single safe segment, the
 * content must sniff as a supported type within its kind cap, and the write
 * lands via a temp file + rename so a partial upload is never sendable.
 */
export async function writeOutboxFile(outboxDir: string, name: string, bytes: Uint8Array): Promise<MediaDescriptor> {
  const fileName = basename(name);
  if (fileName !== name || !SAFE_OUTBOX_NAME.test(fileName) || fileName.includes('..')) {
    throw new MediaRefusalError('invalid_name', 'Outbox file name must be one safe path segment');
  }
  if (bytes.byteLength === 0) throw new MediaRefusalError('empty_file', 'Uploaded media is empty');
  if (bytes.byteLength > ABSOLUTE_CAP) throw new MediaRefusalError('too_large', 'Uploaded media exceeds the 100 MB media cap');
  const buffer = Buffer.from(bytes);
  const descriptor = describe(fileName, fileName, buffer, false);
  await mkdir(outboxDir, { recursive: true });
  let candidate = fileName;
  for (let attempt = 0; ; attempt++) {
    const target = join(outboxDir, candidate);
    const temp = join(outboxDir, `.upload-${process.pid}-${attempt}-${candidate}`);
    await writeFile(temp, buffer, { flag: 'wx' });
    try {
      // link() publishes atomically and fails EEXIST instead of overwriting,
      // so a name claimed between probe and publish is never clobbered.
      await link(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (!isRecord(error) || error.code !== 'EEXIST') throw error;
      const ext = extname(fileName);
      candidate = `${fileName.slice(0, fileName.length - ext.length)}-${attempt + 1}${ext}`;
      continue;
    }
    await unlink(temp).catch(() => undefined);
    return { ...descriptor, ref: candidate, fileName: candidate };
  }
}
