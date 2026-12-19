/**
 * #584: pure, bounded Ogg/Opus metadata parsing — real voice-note duration
 * from page granule positions, never from a declared value. No ffmpeg, no
 * regex over the bytes: a single linear page scan with hard bounds on input
 * size and page count, CRC-verified pages, and typed errors so callers can
 * fall back honestly (send without `seconds`) instead of faking metadata.
 */

export type OggOpusErrorCode =
  | 'not_ogg'
  | 'truncated_page'
  | 'bad_crc'
  | 'unsupported_version'
  | 'missing_opus_head'
  | 'malformed_opus_head'
  | 'multiple_streams'
  | 'no_granule'
  | 'granule_before_preskip'
  | 'input_too_large'
  | 'too_many_pages';

export class OggOpusParseError extends Error {
  readonly code: OggOpusErrorCode;
  constructor(code: OggOpusErrorCode, message: string) {
    super(message);
    this.name = 'OggOpusParseError';
    this.code = code;
  }
}

export interface OggOpusMetadata {
  /** Exact duration in seconds: (lastGranule - preSkip) / 48000. */
  durationSeconds: number;
  /** WhatsApp wire value: rounded and clamped to 1..300. */
  wireSeconds: number;
  /** True when the exact duration fell outside the 1..300 wire range. */
  clamped: boolean;
  channels: number;
  preSkip: number;
  /** Input sample rate declared in OpusHead (granules are always 48 kHz). */
  inputSampleRate: number;
  lastGranule: number;
  pageCount: number;
}

export const OGG_OPUS_MAX_BYTES = 16 * 1024 * 1024;
const MAX_PAGES = 200_000;
const GRANULE_RATE = 48_000;
const HEADER_BYTES = 27;

/** Ogg CRC-32: polynomial 0x04c11db7, initial 0, no final XOR, MSB-first. */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x8000_0000) !== 0 ? ((r << 1) ^ 0x04c1_1db7) >>> 0 : (r << 1) >>> 0;
    table[i] = r >>> 0;
  }
  return table;
})();

/** CRC of one Ogg page whose CRC field (bytes 22..26) is treated as zero. */
export function oggPageCrc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : (page[i] ?? 0);
    crc = (((crc << 8) >>> 0) ^ (CRC_TABLE[(((crc >>> 24) ^ byte) & 0xff)] ?? 0)) >>> 0;
  }
  return crc >>> 0;
}

function fail(code: OggOpusErrorCode, message: string): never {
  throw new OggOpusParseError(code, message);
}

export function parseOggOpus(input: Uint8Array, options: { maxBytes?: number } = {}): OggOpusMetadata {
  const maxBytes = options.maxBytes ?? OGG_OPUS_MAX_BYTES;
  if (input.byteLength > maxBytes) fail('input_too_large', `Ogg input exceeds the ${maxBytes} byte cap`);
  if (input.byteLength < HEADER_BYTES + 1) fail('not_ogg', 'Input is too short to be an Ogg stream');
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);

  let offset = 0;
  let pageCount = 0;
  let serial: number | undefined;
  let head: { channels: number; preSkip: number; inputSampleRate: number } | undefined;
  let lastGranule = -1n;
  let firstPacketChecked = false;

  while (offset < input.byteLength) {
    if (pageCount >= MAX_PAGES) fail('too_many_pages', `Ogg stream exceeds the ${MAX_PAGES} page bound`);
    if (offset + HEADER_BYTES > input.byteLength) fail('truncated_page', 'Ogg page header is truncated');
    if (input[offset] !== 0x4f || input[offset + 1] !== 0x67 || input[offset + 2] !== 0x67 || input[offset + 3] !== 0x53) {
      fail('not_ogg', 'Missing Ogg capture pattern');
    }
    if (input[offset + 4] !== 0) fail('unsupported_version', 'Unsupported Ogg stream version');
    const granule = view.getBigInt64(offset + 6, true);
    const pageSerial = view.getUint32(offset + 14, true);
    const storedCrc = view.getUint32(offset + 22, true);
    const segmentCount = input[offset + 26] ?? 0;
    const segmentTableEnd = offset + HEADER_BYTES + segmentCount;
    if (segmentTableEnd > input.byteLength) fail('truncated_page', 'Ogg segment table is truncated');
    let payloadBytes = 0;
    for (let i = 0; i < segmentCount; i++) payloadBytes += input[offset + HEADER_BYTES + i] ?? 0;
    const pageEnd = segmentTableEnd + payloadBytes;
    if (pageEnd > input.byteLength) fail('truncated_page', 'Ogg page payload is truncated');
    if (oggPageCrc(input.subarray(offset, pageEnd)) !== storedCrc) fail('bad_crc', 'Ogg page CRC mismatch');

    if (serial === undefined) serial = pageSerial;
    else if (pageSerial !== serial) fail('multiple_streams', 'Chained or multiplexed Ogg streams are not voice notes');

    if (!firstPacketChecked) {
      firstPacketChecked = true;
      const payloadStart = segmentTableEnd;
      const firstSegment = input[offset + HEADER_BYTES] ?? 0;
      // The OpusHead packet must be the first packet and fit its first page.
      if (payloadBytes < 19 || firstSegment < 19) fail('missing_opus_head', 'First Ogg packet is not an OpusHead');
      const magic = String.fromCharCode(...input.subarray(payloadStart, payloadStart + 8));
      if (magic !== 'OpusHead') fail('missing_opus_head', 'First Ogg packet is not an OpusHead');
      const channels = input[payloadStart + 9] ?? 0;
      const preSkip = view.getUint16(payloadStart + 10, true);
      const inputSampleRate = view.getUint32(payloadStart + 12, true);
      if (channels < 1 || channels > 8 || inputSampleRate === 0) {
        fail('malformed_opus_head', 'OpusHead declares an invalid channel count or sample rate');
      }
      head = { channels, preSkip, inputSampleRate };
    }

    if (granule >= 0n && granule > lastGranule) lastGranule = granule;
    pageCount++;
    offset = pageEnd;
  }

  if (!head) fail('missing_opus_head', 'Ogg stream carries no OpusHead');
  if (lastGranule < 0n) fail('no_granule', 'Ogg stream carries no granule position');
  const samples = lastGranule - BigInt(head.preSkip);
  if (samples < 0n) fail('granule_before_preskip', 'Ogg granule position precedes the Opus pre-skip');
  const durationSeconds = Number(samples) / GRANULE_RATE;
  const rounded = Math.round(durationSeconds);
  const wireSeconds = Math.min(300, Math.max(1, rounded));
  return {
    durationSeconds,
    wireSeconds,
    clamped: wireSeconds !== rounded,
    channels: head.channels,
    preSkip: head.preSkip,
    inputSampleRate: head.inputSampleRate,
    lastGranule: Number(lastGranule),
    pageCount,
  };
}

/** Honest fallback for senders: undefined when the bytes are not parseable Ogg/Opus. */
export function oggOpusDurationSeconds(input: Uint8Array): number | undefined {
  try {
    return parseOggOpus(input).durationSeconds;
  } catch {
    return undefined;
  }
}

/** Cheap container check: Ogg capture pattern plus an OpusHead first packet. */
export function isOggOpusBytes(input: Uint8Array): boolean {
  if (input.byteLength < HEADER_BYTES + 19) return false;
  if (input[0] !== 0x4f || input[1] !== 0x67 || input[2] !== 0x67 || input[3] !== 0x53) return false;
  const segmentCount = input[26] ?? 0;
  const payloadStart = HEADER_BYTES + segmentCount;
  if (payloadStart + 8 > input.byteLength) return false;
  return String.fromCharCode(...input.subarray(payloadStart, payloadStart + 8)) === 'OpusHead';
}

export const WAVEFORM_BUCKETS = 64;

/**
 * Real 64-bucket RMS waveform normalized to WhatsApp's 0..100 byte shape.
 * Silence yields zeros; the loudest bucket anchors 100 so loud/quiet
 * ordering survives. Never synthesizes a placeholder.
 */
export function computeWaveform(samples: Float32Array | Int16Array, buckets = WAVEFORM_BUCKETS): Uint8Array {
  const out = new Uint8Array(buckets);
  if (samples.length === 0 || buckets < 1) return out;
  const scale = samples instanceof Int16Array ? 1 / 32768 : 1;
  const rms = new Float64Array(buckets);
  let peak = 0;
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = Math.floor((bucket * samples.length) / buckets);
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * samples.length) / buckets));
    let sum = 0;
    const count = Math.min(end, samples.length) - start;
    for (let i = start; i < Math.min(end, samples.length); i++) {
      const value = (samples[i] ?? 0) * scale;
      sum += value * value;
    }
    const value = count > 0 ? Math.sqrt(sum / count) : 0;
    rms[bucket] = value;
    if (value > peak) peak = value;
  }
  if (peak <= 0) return out;
  for (let bucket = 0; bucket < buckets; bucket++) {
    out[bucket] = Math.min(100, Math.floor(((rms[bucket] ?? 0) / peak) * 100));
  }
  return out;
}

/** Decodes little-endian mono s16 PCM (ffmpeg `-f s16le -ac 1`) into samples. */
export function pcm16Samples(bytes: Uint8Array): Int16Array {
  const count = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true);
  return samples;
}
