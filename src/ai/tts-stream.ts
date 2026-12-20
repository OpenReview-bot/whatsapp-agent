import { isRecord } from './response-validation';

/**
 * #258 slice 8: the streaming synthesis primitives shared by every TTS
 * implementation. Streaming is synthesis-side only — providers pull audio
 * chunks as they arrive and transcode progressively so first-audio latency
 * drops, but a caller still receives exactly one complete, validated Ogg
 * Opus buffer. Nothing partial ever resolves: a mid-stream failure, a
 * stalled chunk, an abort, or an oversized stream rejects the whole
 * synthesis and cancels the transport reader.
 */

export type TtsStreamErrorKind = 'idle-timeout' | 'oversized' | 'stream-error' | 'truncated';

export class TtsStreamError extends Error {
  readonly kind: TtsStreamErrorKind;
  readonly status: number;
  constructor(kind: TtsStreamErrorKind, message: string, status = 503) {
    super(message);
    this.name = 'TtsStreamError';
    this.kind = kind;
    this.status = status;
  }
}

export interface TtsProgress {
  /** first-audio: first provider byte; transcoding: first Opus byte; complete: validated buffer ready. */
  phase: 'first-audio' | 'transcoding' | 'complete';
  bytesReceived: number;
  firstAudioMs?: number;
  totalMs?: number;
}

export interface TtsSynthesisOptions {
  signal?: AbortSignal;
  onProgress?: (progress: TtsProgress) => void;
}

export interface TtsStreamingConfig {
  streaming: boolean;
  chunkIdleTimeoutMs: number;
}

type ProviderEnv = Record<string, string | undefined>;

/**
 * Resolves the operator streaming knobs with the same fail-closed
 * discipline as every other provider setting: streaming defaults on, an
 * explicit off value keeps the buffered paths, and anything unrecognized
 * is a teaching error `doctor` fails on instead of a silent guess.
 */
export function resolveTtsStreamingConfig(env: ProviderEnv = process.env): TtsStreamingConfig {
  const raw = env.TTS_STREAMING?.trim().toLowerCase();
  let streaming = true;
  if (raw) {
    if (['true', '1', 'on', 'yes'].includes(raw)) streaming = true;
    else if (['false', '0', 'off', 'no'].includes(raw)) streaming = false;
    else throw new Error(`TTS_STREAMING must be true or false (got "${env.TTS_STREAMING}"). Unset TTS_STREAMING to keep streaming synthesis on.`);
  }
  let chunkIdleTimeoutMs = 15_000;
  const timeoutRaw = env.TTS_CHUNK_TIMEOUT_MS?.trim();
  if (timeoutRaw) {
    chunkIdleTimeoutMs = Number(timeoutRaw);
    if (!Number.isInteger(chunkIdleTimeoutMs) || chunkIdleTimeoutMs < 100 || chunkIdleTimeoutMs > 120_000) {
      throw new Error('TTS_CHUNK_TIMEOUT_MS must be an integer between 100 and 120000 (the longest silence allowed between streamed audio chunks).');
    }
  }
  return { streaming, chunkIdleTimeoutMs };
}

/** Combines the per-request deadline with a caller cancellation signal. */
export function combineSignals(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 1 && present[0]) return present[0];
  return AbortSignal.any(present);
}

export interface BoundedChunkOptions {
  maxBytes: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  onBytes?: (totalBytes: number) => void;
}

type ReaderReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<ReaderReadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const read = reader.read();
  // The losing side of the race must never surface as an unhandled rejection.
  read.catch(() => undefined);
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new TtsStreamError('idle-timeout', `timed out waiting for the next audio chunk (${idleTimeoutMs}ms without data)`));
        }, idleTimeoutMs);
      }),
      new Promise<never>((_resolve, reject) => {
        if (!signal) return;
        if (signal.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
          return;
        }
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Pulls a response body chunk by chunk under three bounds: a total byte
 * cap enforced incrementally (never after buffering the whole body), an
 * idle timeout between chunks, and caller cancellation. Pull-based
 * reading is the backpressure: the transport is only read when the
 * consumer asks for the next chunk. Any failure cancels the reader.
 */
export async function* readBoundedChunks(
  body: ReadableStream<Uint8Array>,
  options: BoundedChunkOptions,
): AsyncGenerator<Buffer> {
  const reader = body.getReader();
  let total = 0;
  let completed = false;
  try {
    for (;;) {
      let result: ReaderReadResult;
      try {
        result = await readWithIdleTimeout(reader, options.idleTimeoutMs, options.signal);
      } catch (err) {
        if (err instanceof TtsStreamError) throw err;
        if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        throw new TtsStreamError('stream-error', `audio stream failed mid-response: ${detail}`);
      }
      if (result.done) {
        completed = true;
        break;
      }
      total += result.value.byteLength;
      if (total > options.maxBytes) {
        throw new TtsStreamError('oversized', `audio stream exceeded ${options.maxBytes} bytes`);
      }
      options.onBytes?.(total);
      yield Buffer.from(result.value);
    }
  } finally {
    if (!completed) {
      try { await reader.cancel(); } catch { /* reader already errored */ }
    }
    try { reader.releaseLock(); } catch { /* lock released by cancel */ }
  }
}

export interface PcmFormat {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

/**
 * Incremental WAV → PCM extraction. Headers may split across arbitrary
 * network chunks; PCM pieces flow out as soon as the `data` chunk starts,
 * which is what lets transcoding begin on the first chunk. Segments
 * (one per synthesized text chunk) must share the exact `fmt ` chunk —
 * a format change mid-join fails closed instead of producing audio with
 * silently wrong playback parameters. Streaming WAVs whose `data` size
 * is the 0xFFFFFFFF placeholder are read to end-of-segment.
 */
export class WavPcmExtractor {
  private pending: Buffer = Buffer.alloc(0);
  private stage: 'riff' | 'chunk-header' | 'fmt' | 'skip' | 'data' = 'riff';
  private needed = 0;
  private fmtBytes: Buffer | undefined;
  private parsedFormat: PcmFormat | undefined;
  private dataRemaining = 0;
  private dataSeen = false;
  private segmentDataComplete = false;

  get format(): PcmFormat | undefined {
    return this.parsedFormat;
  }

  /** Starts a new WAV segment under the format the first segment established. */
  beginSegment(): void {
    if (this.stage === 'data' && this.dataRemaining !== Number.POSITIVE_INFINITY && this.dataRemaining > 0) {
      throw new TtsStreamError('truncated', 'speech endpoint returned a truncated WAV buffer');
    }
    this.pending = Buffer.alloc(0);
    this.stage = 'riff';
    this.dataSeen = false;
    this.segmentDataComplete = false;
  }

  push(chunk: Buffer): Array<Buffer<ArrayBuffer>> {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const pieces: Array<Buffer<ArrayBuffer>> = [];
    for (;;) {
      if (this.stage === 'riff') {
        if (this.pending.length < 12) break;
        if (this.pending.toString('ascii', 0, 4) !== 'RIFF' || this.pending.toString('ascii', 8, 12) !== 'WAVE') {
          throw new TtsStreamError('stream-error', 'speech endpoint returned audio that is not a WAV buffer');
        }
        this.pending = this.pending.subarray(12);
        this.stage = 'chunk-header';
      } else if (this.stage === 'chunk-header') {
        if (this.pending.length < 8) break;
        const id = this.pending.toString('ascii', 0, 4);
        const size = this.pending.readUInt32LE(4);
        this.pending = this.pending.subarray(8);
        if (id === 'fmt ') {
          this.stage = 'fmt';
          this.needed = size;
        } else if (id === 'data') {
          if (!this.fmtBytes) {
            throw new TtsStreamError('stream-error', 'speech endpoint returned a WAV buffer without fmt/data chunks');
          }
          this.stage = 'data';
          this.dataSeen = true;
          this.dataRemaining = size === 0xffffffff ? Number.POSITIVE_INFINITY : size;
          if (this.dataRemaining === 0) this.segmentDataComplete = true;
        } else {
          this.stage = 'skip';
          this.needed = size + (size % 2);
        }
      } else if (this.stage === 'fmt') {
        if (this.pending.length < this.needed) break;
        const fmt = Buffer.from(this.pending.subarray(0, this.needed));
        this.pending = this.pending.subarray(this.needed + (this.needed % 2));
        this.acceptFmt(fmt);
        this.stage = 'chunk-header';
      } else if (this.stage === 'skip') {
        const take = Math.min(this.pending.length, this.needed);
        this.pending = this.pending.subarray(take);
        this.needed -= take;
        if (this.needed > 0) break;
        this.stage = 'chunk-header';
      } else {
        // data
        if (!this.pending.length) break;
        const take = Math.min(this.pending.length, this.dataRemaining);
        pieces.push(Buffer.from(this.pending.subarray(0, take)));
        this.pending = this.pending.subarray(take);
        if (this.dataRemaining !== Number.POSITIVE_INFINITY) {
          this.dataRemaining -= take;
          if (this.dataRemaining === 0) {
            this.segmentDataComplete = true;
            this.stage = 'chunk-header';
          }
        }
        if (!this.pending.length) break;
      }
    }
    return pieces;
  }

  private acceptFmt(fmt: Buffer): void {
    if (this.fmtBytes) {
      if (!fmt.equals(this.fmtBytes)) {
        throw new TtsStreamError('stream-error', 'speech endpoint returned chunks with mismatched WAV formats');
      }
      return;
    }
    if (fmt.length < 16) {
      throw new TtsStreamError('stream-error', 'speech endpoint returned a WAV buffer without fmt/data chunks');
    }
    const audioFormat = fmt.readUInt16LE(0);
    const channels = fmt.readUInt16LE(2);
    const sampleRate = fmt.readUInt32LE(4);
    const bitsPerSample = fmt.readUInt16LE(14);
    if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 192_000) {
      throw new TtsStreamError('stream-error', `speech endpoint returned an unsupported WAV format (format ${audioFormat}, ${bitsPerSample}-bit, ${channels}ch, ${sampleRate}Hz)`);
    }
    this.fmtBytes = fmt;
    this.parsedFormat = { sampleRate, channels, bitsPerSample };
  }

  finish(): void {
    if (!this.fmtBytes || !this.dataSeen) {
      throw new TtsStreamError('truncated', 'speech endpoint returned a WAV buffer without fmt/data chunks');
    }
    if (this.stage === 'data' && this.dataRemaining !== Number.POSITIVE_INFINITY && this.dataRemaining > 0) {
      throw new TtsStreamError('truncated', 'speech endpoint returned a truncated WAV buffer');
    }
    if (this.stage === 'fmt' || this.stage === 'riff') {
      throw new TtsStreamError('truncated', 'speech endpoint returned a truncated WAV buffer');
    }
    if (!this.segmentDataComplete && this.stage !== 'data') {
      throw new TtsStreamError('truncated', 'speech endpoint returned a truncated WAV buffer');
    }
  }
}

/** Rebuilds a canonical PCM16 WAV buffer (the buffered join path). */
export function buildWavBuffer(format: PcmFormat, pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(format.channels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(format.sampleRate * format.channels * 2, 28);
  header.writeUInt16LE(format.channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * A bounded async queue bridging a producer (network/SSE) and the
 * transcoder. `push` waits when the queue is full, so a fast producer
 * can never run unboundedly ahead of the consumer — backpressure end
 * to end. `fail` rejects the consumer with the producer's error.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private consumerWaiters: Array<{ resolve: (value: IteratorResult<T>) => void; reject: (err: unknown) => void }> = [];
  private producerWaiters: Array<() => void> = [];
  private done = false;
  private failure: unknown;
  private failed = false;

  constructor(private readonly capacity = 16) {}

  async push(item: T): Promise<void> {
    while (!this.failed && !this.done && this.items.length >= this.capacity && this.consumerWaiters.length === 0) {
      await new Promise<void>((resolve) => this.producerWaiters.push(resolve));
    }
    if (this.failed) throw this.failure;
    const waiter = this.consumerWaiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.done = true;
    for (const waiter of this.consumerWaiters.splice(0)) waiter.resolve({ value: undefined, done: true });
    for (const wake of this.producerWaiters.splice(0)) wake();
  }

  fail(err: unknown): void {
    this.failed = true;
    this.failure = err;
    for (const waiter of this.consumerWaiters.splice(0)) waiter.reject(err);
    for (const wake of this.producerWaiters.splice(0)) wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      if (this.failed) throw this.failure;
      const item = this.items.shift();
      if (item !== undefined) {
        const wake = this.producerWaiters.shift();
        if (wake) wake();
        yield item;
        continue;
      }
      if (this.done) return;
      const result = await new Promise<IteratorResult<T>>((resolve, reject) => {
        this.consumerWaiters.push({ resolve, reject });
      });
      if (result.done) return;
      const wake = this.producerWaiters.shift();
      if (wake) wake();
      yield result.value;
    }
  }
}

export interface SseAudioChunk {
  bytes: Buffer;
  mimeType?: string;
}

/**
 * Incrementally parses a Gemini `streamGenerateContent` SSE body into
 * audio chunks. Parsing is a linear scan over decoded lines (FL-086);
 * events may split across network chunks at any byte. An upstream
 * `error` event becomes a typed stream failure carrying its status.
 */
export async function* readSseAudioChunks(
  body: ReadableStream<Uint8Array>,
  options: BoundedChunkOptions,
): AsyncGenerator<SseAudioChunk> {
  const decoder = new TextDecoder();
  let text = '';
  let eventData: string[] = [];
  let audioBytes = 0;
  const dispatch = function* (): Generator<SseAudioChunk> {
    if (!eventData.length) return;
    const raw = eventData.join('\n');
    eventData = [];
    if (raw === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new TtsStreamError('stream-error', 'Gemini streaming TTS returned a malformed event');
    }
    if (isRecord(parsed) && isRecord(parsed.error)) {
      const code = typeof parsed.error.code === 'number' ? parsed.error.code : 503;
      const message = typeof parsed.error.message === 'string' ? parsed.error.message.slice(0, 200) : 'streaming error';
      throw new TtsStreamError('stream-error', `Gemini streaming TTS failed (${code}): ${message}`, code >= 400 && code <= 599 ? code : 503);
    }
    const candidates: unknown[] = isRecord(parsed) && Array.isArray(parsed.candidates) ? parsed.candidates : [];
    for (const candidate of candidates) {
      const content = isRecord(candidate) ? candidate.content : undefined;
      const parts: unknown[] = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
      for (const part of parts) {
        if (isRecord(part) && isRecord(part.inlineData) && typeof part.inlineData.data === 'string' && part.inlineData.data) {
          const bytes = Buffer.from(part.inlineData.data, 'base64');
          audioBytes += bytes.length;
          if (audioBytes > options.maxBytes) {
            throw new TtsStreamError('oversized', `audio stream exceeded ${options.maxBytes} bytes`);
          }
          yield {
            bytes,
            ...(typeof part.inlineData.mimeType === 'string' ? { mimeType: part.inlineData.mimeType } : {}),
          };
        }
      }
    }
  };
  // Base64 + JSON framing inflates the wire well past the audio cap; the
  // raw bound is generous, the decoded audio bound above is the real one.
  for await (const chunk of readBoundedChunks(body, { ...options, maxBytes: options.maxBytes * 2 + 1_000_000, onBytes: undefined })) {
    text += decoder.decode(chunk, { stream: true });
    let newline = text.indexOf('\n');
    while (newline >= 0) {
      const line = text.slice(0, newline).replace(/\r$/, '');
      text = text.slice(newline + 1);
      if (line === '') {
        yield* dispatch();
      } else if (line.startsWith('data:')) {
        eventData.push(line.slice(5).trimStart());
      }
      newline = text.indexOf('\n');
    }
    if (text.length > 1_000_000) {
      throw new TtsStreamError('oversized', 'Gemini streaming TTS returned an oversized event');
    }
  }
  text += decoder.decode();
  if (text.trim()) eventData.push(text.replace(/^data:\s?/, ''));
  yield* dispatch();
}

const SENTENCE_ENDERS = new Set(['.', '!', '?', '؟', '…', '\n']);

/**
 * Splits speech text into request-sized chunks bounded by UTF-8 bytes
 * (the Chirp request limit is byte-based, and Arabic text is two bytes
 * per character). Single linear scan, sentence boundaries first.
 */
export function chunkSpeechTextByBytes(text: string, maxBytes: number): string[] {
  const encoder = new TextEncoder();
  const byteLength = (value: string) => encoder.encode(value).length;
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (byteLength(trimmed) <= maxBytes) return [trimmed];
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];
    if (char !== undefined && SENTENCE_ENDERS.has(char)) {
      sentences.push(trimmed.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < trimmed.length) sentences.push(trimmed.slice(start));
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const sentence of sentences) {
    let rest = sentence;
    while (byteLength(rest) > maxBytes) {
      flush();
      let bytes = 0;
      let cut = 0;
      let lastSpace = -1;
      for (let i = 0; i < rest.length; i++) {
        const char = rest[i] ?? '';
        const charBytes = byteLength(char);
        if (bytes + charBytes > maxBytes) break;
        bytes += charBytes;
        cut = i + 1;
        if (char === ' ') lastSpace = i;
      }
      const splitAt = lastSpace > 0 ? lastSpace : cut;
      chunks.push(rest.slice(0, splitAt).trim());
      rest = rest.slice(lastSpace > 0 ? splitAt + 1 : splitAt);
    }
    if (current && byteLength(current) + byteLength(rest) > maxBytes) flush();
    current += rest;
  }
  flush();
  return chunks.filter(Boolean);
}
