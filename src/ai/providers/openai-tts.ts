import { assertDesignedVoiceUsable } from '../../domain/designed-voices';
import type { VoiceProfile } from '../../domain/types';
import {
  isOggContainer,
  transcodeStreamToOggOpus,
  transcodeToOggOpus,
  transcodeWavSegments,
  type OpusTranscoder,
  type StreamOpusTranscoder,
} from '../audio-opus';
import { logEvent } from '../../observability/safe-log';
import { isRecord } from '../response-validation';
import {
  combineSignals,
  readBoundedChunks,
  resolveTtsStreamingConfig,
  TtsStreamError,
  type TtsSynthesisOptions,
} from '../tts-stream';
import { cleanTextForSpeech } from '../voice-synthesizer';
import type { TtsProvider } from './speech';

/**
 * #258 slice 7: the non-Google TTS implementation behind the speech slot —
 * an OpenAI-compatible speech endpoint (`POST /audio/speech`: OpenAI,
 * Kokoro-FastAPI, and other local/remote servers speaking that contract)
 * over an injectable transport.
 *
 * It reuses slice 2's fail-closed configuration discipline: https required
 * (plain http only for loopback local servers), no credentials or query in
 * the URL, an API key required off loopback, the key scrubbed from every
 * error, `Retry-After` honored, redirects refused. Voice and model
 * selection are validated against the operator-configured catalogs — a
 * persona voice or model from another provider's era never reaches the
 * wire; the configured default speaks instead. Oversized text is chunked
 * at sentence boundaries, synthesized as WAV, concatenated at the PCM
 * level, and transcoded once to WhatsApp-acceptable Ogg Opus through the
 * shared media pipeline. Nothing here fabricates audio: every failure is
 * a typed error naming its status.
 *
 * Slice 8 adds streaming synthesis: the speech response is pulled chunk
 * by chunk under byte, idle-timeout, and abort bounds and transcoded
 * progressively (WAV segments join at the PCM level inside one running
 * transcode), so first-audio latency is one chunk instead of one full
 * download. The buffered path remains behind `TTS_STREAMING=false`.
 * Either way the caller receives one complete validated Ogg Opus
 * buffer — a mid-stream failure rejects and discards everything.
 */

export type OpenAiTtsTransport = (url: string, init: RequestInit) => Promise<Response>;

export type OpenAiTtsFormat = 'opus' | 'wav' | 'mp3' | 'flac' | 'aac';

const OPENAI_TTS_FORMATS: readonly OpenAiTtsFormat[] = ['opus', 'wav', 'mp3', 'flac', 'aac'];

/** The stock OpenAI voice catalog; operators replace it with OPENAI_COMPATIBLE_TTS_VOICES. */
const DEFAULT_OPENAI_VOICES: readonly string[] = [
  'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse',
];

const MAX_AUDIO_BYTES = 20_000_000;

export interface OpenAiTtsConfig {
  /** Normalized base URL (no trailing slash). */
  baseUrl: string;
  /** Full speech endpoint the provider posts to. */
  endpoint: string;
  apiKey?: string;
  model: string;
  /** Configured model catalog; the primary model is always a member. */
  models: string[];
  voices: string[];
  defaultVoice: string;
  format: OpenAiTtsFormat;
  speed?: number;
  maxInputChars: number;
  loopback: boolean;
  /** Slice 8: stream the speech response into a progressive transcode. */
  streaming: boolean;
  /** Longest silence allowed between streamed audio chunks. */
  chunkIdleTimeoutMs: number;
}

type ProviderEnv = Record<string, string | undefined>;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
}

function parseCatalog(raw: string | undefined, fallback: readonly string[]): string[] {
  const entries = (raw ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  return entries.length ? [...new Set(entries)] : [...fallback];
}

export function resolveOpenAiTtsConfig(env: ProviderEnv = process.env): OpenAiTtsConfig {
  const rawBase = env.OPENAI_COMPATIBLE_TTS_BASE_URL?.trim() || env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  if (!rawBase) {
    throw new Error(
      'OPENAI_COMPATIBLE_TTS_BASE_URL is required when TTS_PROVIDER=openai-compatible ' +
      '(or set OPENAI_COMPATIBLE_BASE_URL to reuse the chat endpoint, for example https://api.openai.com/v1).',
    );
  }
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    throw new Error('OPENAI_COMPATIBLE_TTS_BASE_URL is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new Error('OPENAI_COMPATIBLE_TTS_BASE_URL must not embed credentials; use OPENAI_COMPATIBLE_TTS_API_KEY instead.');
  }
  if (url.search || url.hash) {
    throw new Error('OPENAI_COMPATIBLE_TTS_BASE_URL must not contain a query string or fragment.');
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('OPENAI_COMPATIBLE_TTS_BASE_URL must use https (plain http is allowed only for loopback local servers).');
  }
  const model = env.OPENAI_COMPATIBLE_TTS_MODEL?.trim();
  if (!model) {
    throw new Error(
      'OPENAI_COMPATIBLE_TTS_MODEL is required when TTS_PROVIDER=openai-compatible ' +
      '(the speech model the endpoint serves, for example tts-1 or gpt-4o-mini-tts).',
    );
  }
  const apiKey = env.OPENAI_COMPATIBLE_TTS_API_KEY?.trim() || env.OPENAI_COMPATIBLE_API_KEY?.trim() || undefined;
  if (!apiKey && !loopback) {
    throw new Error('OPENAI_COMPATIBLE_TTS_API_KEY is required for non-loopback OpenAI-compatible speech endpoints.');
  }
  const formatRaw = env.OPENAI_COMPATIBLE_TTS_FORMAT?.trim().toLowerCase() || 'opus';
  const format = OPENAI_TTS_FORMATS.find((candidate) => candidate === formatRaw);
  if (!format) {
    throw new Error(`OPENAI_COMPATIBLE_TTS_FORMAT must be one of ${OPENAI_TTS_FORMATS.join(', ')}.`);
  }
  let speed: number | undefined;
  const speedRaw = env.OPENAI_COMPATIBLE_TTS_SPEED?.trim();
  if (speedRaw) {
    speed = Number(speedRaw);
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
      throw new Error('OPENAI_COMPATIBLE_TTS_SPEED must be between 0.25 and 4.');
    }
  }
  let maxInputChars = 4096;
  const maxCharsRaw = env.OPENAI_COMPATIBLE_TTS_MAX_CHARS?.trim();
  if (maxCharsRaw) {
    maxInputChars = Number(maxCharsRaw);
    if (!Number.isInteger(maxInputChars) || maxInputChars < 100 || maxInputChars > 100_000) {
      throw new Error('OPENAI_COMPATIBLE_TTS_MAX_CHARS must be between 100 and 100000.');
    }
  }
  const voices = parseCatalog(env.OPENAI_COMPATIBLE_TTS_VOICES, DEFAULT_OPENAI_VOICES);
  const defaultVoiceRaw = env.OPENAI_COMPATIBLE_TTS_VOICE?.trim();
  const defaultVoice = defaultVoiceRaw
    ? voices.find((voice) => voice.toLowerCase() === defaultVoiceRaw.toLowerCase())
    : voices[0];
  if (!defaultVoice) {
    throw new Error('OPENAI_COMPATIBLE_TTS_VOICE must name a voice in the configured catalog (OPENAI_COMPATIBLE_TTS_VOICES).');
  }
  const models = parseCatalog(env.OPENAI_COMPATIBLE_TTS_MODELS, [model]);
  if (!models.includes(model)) models.unshift(model);
  const { streaming, chunkIdleTimeoutMs } = resolveTtsStreamingConfig(env);
  const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const baseUrl = `${url.origin}${path}`;
  const endpoint = path.endsWith('/audio/speech') ? baseUrl : `${baseUrl}/audio/speech`;
  return { baseUrl, endpoint, apiKey, model, models, voices, defaultVoice, format, speed, maxInputChars, loopback, streaming, chunkIdleTimeoutMs };
}

export class OpenAiTtsError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'OpenAiTtsError';
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function scrubKey(text: string, apiKey?: string): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

const SENTENCE_ENDERS = new Set(['.', '!', '?', '؟', '…', '\n']);

/**
 * Splits speech text into request-sized chunks at sentence boundaries with
 * a single linear scan (FL-086: no backtracking regex over untrusted
 * text). Oversized sentences split at the last space inside the limit;
 * a single oversized token hard-splits at the limit.
 */
export function chunkSpeechText(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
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
    while (rest.length > maxChars) {
      flush();
      const window = rest.slice(0, maxChars);
      const cut = window.lastIndexOf(' ');
      if (cut > 0) {
        chunks.push(window.slice(0, cut).trim());
        rest = rest.slice(cut + 1);
      } else {
        chunks.push(window);
        rest = rest.slice(maxChars);
      }
    }
    if (current && current.length + rest.length > maxChars) flush();
    current += rest;
  }
  flush();
  return chunks.filter(Boolean);
}

interface WavParts {
  fmt: Buffer;
  data: Buffer;
}

function parseWav(buffer: Buffer): WavParts {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('OpenAI-compatible speech endpoint returned audio that is not a WAV buffer');
  }
  let fmt: Buffer | undefined;
  let data: Buffer | undefined;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) {
      throw new Error('OpenAI-compatible speech endpoint returned a truncated WAV buffer');
    }
    if (id === 'fmt ') fmt = buffer.subarray(start, start + size);
    if (id === 'data') data = buffer.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (!fmt || !data) {
    throw new Error('OpenAI-compatible speech endpoint returned a WAV buffer without fmt/data chunks');
  }
  return { fmt: Buffer.from(fmt), data: Buffer.from(data) };
}

/**
 * Concatenates WAV buffers at the PCM level under one recomputed header.
 * Every chunk must share the exact `fmt ` chunk; a mismatch fails closed
 * instead of producing audio with silently wrong playback parameters.
 */
export function concatWavBuffers(buffers: readonly Buffer[]): Buffer {
  if (!buffers.length) throw new Error('cannot concatenate: no WAV buffers');
  const parts = buffers.map(parseWav);
  const [first, ...rest] = parts;
  if (!first) throw new Error('cannot concatenate: no WAV buffers');
  for (const part of rest) {
    if (!part.fmt.equals(first.fmt)) {
      throw new Error('OpenAI-compatible speech endpoint returned chunks with mismatched WAV formats');
    }
  }
  const data = Buffer.concat(parts.map((part) => part.data));
  const header = Buffer.alloc(20);
  header.write('RIFF', 0);
  header.writeUInt32LE(4 + (8 + first.fmt.length) + (8 + data.length + (data.length % 2)), 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(first.fmt.length, 16);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0);
  dataHeader.writeUInt32LE(data.length, 4);
  const padding = data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([header, first.fmt, dataHeader, data, padding]);
}

export interface OpenAiTtsDeps {
  transport?: OpenAiTtsTransport;
  transcode?: OpusTranscoder;
  transcodeStream?: StreamOpusTranscoder;
}

export class OpenAiCompatibleTtsProvider implements TtsProvider {
  readonly id = 'openai-compatible-tts';
  readonly available = true;
  readonly streamingSynthesis: boolean;
  /** #258 slice 9: the speech endpoint has no stored-voice contract. */
  readonly storedVoices = false;
  readonly designedVoiceUnavailableReason =
    'Designed voices are stored voices served by Google TTS; the OpenAI-compatible speech endpoint serves its configured voice catalog only and refuses designed voices instead of substituting another voice.';
  /** #258 slice 13: no sample-cloning contract on the speech endpoint. */
  readonly voiceCloning = false;
  readonly cloningUnavailableReason =
    'Voice cloning from samples is a stored-voice capability served by Google TTS (Voices replication with provider-verified consent audio); the OpenAI-compatible speech endpoint has no cloning contract and will not fake a clone from a catalog voice.';
  private readonly transport: OpenAiTtsTransport;
  private readonly transcode: OpusTranscoder;
  private readonly transcodeStream: StreamOpusTranscoder;

  constructor(
    private readonly config: OpenAiTtsConfig,
    deps: OpenAiTtsDeps = {},
  ) {
    this.streamingSynthesis = config.streaming;
    this.transport = deps.transport ?? ((url, init) => fetch(url, init));
    this.transcode = deps.transcode ?? transcodeToOggOpus;
    this.transcodeStream = deps.transcodeStream ?? transcodeStreamToOggOpus;
  }

  /** Only catalog voices reach the wire; anything else speaks with the configured default. */
  private resolveVoice(override?: string | VoiceProfile): string {
    const candidate = (typeof override === 'string' ? override : override?.voice)?.trim();
    if (!candidate) return this.config.defaultVoice;
    return this.config.voices.find((voice) => voice.toLowerCase() === candidate.toLowerCase())
      ?? this.config.defaultVoice;
  }

  /** Only catalog models reach the wire; a Google-era profile model never does. */
  private resolveModel(override?: string | VoiceProfile): string {
    const candidate = typeof override === 'object' ? override.model : undefined;
    return candidate && this.config.models.includes(candidate) ? candidate : this.config.model;
  }

  private async synthesizeChunk(
    input: string,
    voice: string,
    model: string,
    format: OpenAiTtsFormat,
    instructions?: string,
  ): Promise<Buffer> {
    const body: Record<string, unknown> = { model, voice, input, response_format: format };
    if (this.config.speed !== undefined) body.speed = this.config.speed;
    if (instructions) body.instructions = instructions;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    let response: Response;
    try {
      response = await this.transport(this.config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Operator-configured endpoint; credentials must never bounce.
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new OpenAiTtsError(`OpenAI-compatible speech transport error: ${scrubKey(detail, this.config.apiKey)}`, 503);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
      throw new OpenAiTtsError(`OpenAI-compatible speech response exceeded ${MAX_AUDIO_BYTES} bytes`, response.status);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      let detail = '';
      try {
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
          detail = parsed.error.message;
        }
      } catch {
        detail = '';
      }
      if (!detail) detail = bytes.length ? bytes.toString('utf8').slice(0, 300) : `HTTP ${response.status}: ${response.statusText}`;
      throw new OpenAiTtsError(
        `OpenAI-compatible speech API Error (${response.status}): ${scrubKey(detail.slice(0, 300), this.config.apiKey)}`,
        response.status,
        parseRetryAfterMs(response),
      );
    }
    if (bytes.length > MAX_AUDIO_BYTES) {
      throw new OpenAiTtsError(`OpenAI-compatible speech response exceeded ${MAX_AUDIO_BYTES} bytes`, response.status);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned a non-audio response', response.status);
    }
    if (!bytes.length) {
      throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned no audio', response.status);
    }
    return bytes;
  }

  /** Maps a stream failure onto the provider's typed error taxonomy. */
  private mapStreamError(err: unknown): unknown {
    if (err instanceof OpenAiTtsError) return err;
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return err;
    if (err instanceof TtsStreamError) {
      return new OpenAiTtsError(`OpenAI-compatible speech ${err.message}`, err.status);
    }
    const detail = err instanceof Error ? err.message : String(err);
    return new OpenAiTtsError(`OpenAI-compatible speech transport error: ${scrubKey(detail, this.config.apiKey)}`, 503);
  }

  /**
   * Opens one speech request and returns its streaming body. Error
   * responses are read whole (they are small and bounded by the declared
   * length guard) so the typed taxonomy keeps its upstream detail.
   */
  private async openSpeechStream(
    input: string,
    voice: string,
    model: string,
    format: OpenAiTtsFormat,
    instructions: string | undefined,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const body: Record<string, unknown> = { model, voice, input, response_format: format };
    if (this.config.speed !== undefined) body.speed = this.config.speed;
    if (instructions) body.instructions = instructions;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    let response: Response;
    try {
      response = await this.transport(this.config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    } catch (err) {
      throw this.mapStreamError(err);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
      throw new OpenAiTtsError(`OpenAI-compatible speech response exceeded ${MAX_AUDIO_BYTES} bytes`, response.status);
    }
    if (!response.ok) {
      const bytes = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
      let detail = '';
      try {
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
          detail = parsed.error.message;
        }
      } catch {
        detail = '';
      }
      if (!detail) detail = bytes.length ? bytes.toString('utf8').slice(0, 300) : `HTTP ${response.status}: ${response.statusText}`;
      throw new OpenAiTtsError(
        `OpenAI-compatible speech API Error (${response.status}): ${scrubKey(detail.slice(0, 300), this.config.apiKey)}`,
        response.status,
        parseRetryAfterMs(response),
      );
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned a non-audio response', response.status);
    }
    if (!response.body) {
      throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned no audio', response.status);
    }
    return response.body;
  }

  /** One bounded WAV stream per text chunk, opened lazily in order. */
  private async *wavSegments(
    chunks: string[],
    voice: string,
    model: string,
    instructions: string | undefined,
    signal: AbortSignal,
    bounded: (body: ReadableStream<Uint8Array>) => AsyncGenerator<Buffer>,
  ): AsyncGenerator<AsyncGenerator<Buffer>> {
    for (const chunk of chunks) {
      const body = await this.openSpeechStream(chunk, voice, model, 'wav', instructions, signal);
      yield bounded(body);
    }
  }

  /**
   * Streaming synthesis (slice 8): the speech response is pulled chunk
   * by chunk under byte/idle/abort bounds and transcoded progressively,
   * so first-audio latency is one chunk instead of one full download.
   * The caller still receives one complete validated Ogg Opus buffer —
   * a mid-stream failure rejects and discards everything in flight.
   */
  private async synthesizeStreaming(
    chunks: string[],
    voice: string,
    model: string,
    instructions: string | undefined,
    options: TtsSynthesisOptions,
  ): Promise<Buffer> {
    const startedAt = Date.now();
    const signal = combineSignals([AbortSignal.timeout(60_000), options.signal]);
    let bytesReceived = 0;
    let firstAudioFired = false;
    const onBytes = (total: number) => {
      bytesReceived = total;
      if (!firstAudioFired) {
        firstAudioFired = true;
        options.onProgress?.({ phase: 'first-audio', bytesReceived: total, firstAudioMs: Date.now() - startedAt });
      }
    };
    const onFirstAudio = (ms: number) => {
      logEvent('info', 'voice_synthesis_first_audio', { provider: this.id, ms });
      options.onProgress?.({ phase: 'transcoding', bytesReceived, firstAudioMs: ms });
    };
    const bounded = (body: ReadableStream<Uint8Array>) => readBoundedChunks(body, {
      maxBytes: MAX_AUDIO_BYTES,
      idleTimeoutMs: this.config.chunkIdleTimeoutMs,
      signal,
      onBytes,
    });
    try {
      const [onlyChunk] = chunks;
      let audio: Buffer;
      if (chunks.length === 1 && onlyChunk !== undefined) {
        const body = await this.openSpeechStream(onlyChunk, voice, model, this.config.format, instructions, signal);
        if (this.config.format === 'opus') {
          // Native Ogg Opus passes through, validated on the first bytes
          // so a mislabeled response fails fast instead of after download.
          const parts: Buffer[] = [];
          let head = Buffer.alloc(0);
          for await (const piece of bounded(body)) {
            if (head.length < 4) {
              head = Buffer.concat([head, piece]);
              if (head.length >= 4 && !isOggContainer(head)) {
                throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned audio that is not an Ogg container', 200);
              }
            }
            parts.push(piece);
          }
          audio = Buffer.concat(parts);
          if (!audio.length) throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned no audio', 200);
          if (!isOggContainer(audio)) {
            throw new OpenAiTtsError('OpenAI-compatible speech endpoint returned audio that is not an Ogg container', 200);
          }
          onFirstAudio(Date.now() - startedAt);
        } else if (this.config.format === 'wav') {
          async function* segments() { yield bounded(body); }
          audio = await transcodeWavSegments(segments(), this.transcodeStream, { signal, onFirstAudio, startedAt });
        } else {
          audio = await this.transcodeStream(bounded(body), { input: 'container', signal, onFirstAudio, startedAt });
        }
      } else {
        // Multi-chunk: WAV segments join progressively at the PCM level
        // in one transcode that starts on the first segment's format.
        audio = await transcodeWavSegments(
          this.wavSegments(chunks, voice, model, instructions, signal, bounded),
          this.transcodeStream,
          { signal, onFirstAudio, startedAt },
        );
      }
      if (!isOggContainer(audio)) {
        throw new OpenAiTtsError('OpenAI-compatible speech synthesis produced no valid Ogg Opus audio', 200);
      }
      options.onProgress?.({ phase: 'complete', bytesReceived, totalMs: Date.now() - startedAt });
      return audio;
    } catch (err) {
      throw this.mapStreamError(err);
    }
  }

  async synthesizeVoice(text: string, voiceNameOverride?: string | VoiceProfile, options: TtsSynthesisOptions = {}): Promise<Buffer> {
    const cleanedText = cleanTextForSpeech(text);
    if (!cleanedText) {
      throw new Error('No synthesizable text after cleaning');
    }
    const profile = typeof voiceNameOverride === 'object' ? voiceNameOverride : undefined;
    // #258 slice 9: a designed voice refuses typed here — the catalog
    // fallback below must never silently substitute the default voice
    // for a stored designed voice this endpoint cannot serve.
    const requestedVoice = (typeof voiceNameOverride === 'string' ? voiceNameOverride : profile?.voice)?.trim();
    if (requestedVoice) assertDesignedVoiceUsable(requestedVoice, profile, this.id);
    const voice = this.resolveVoice(voiceNameOverride);
    const model = this.resolveModel(voiceNameOverride);
    const instructions = profile?.style.trim() ? profile.style.trim() : undefined;
    const chunks = chunkSpeechText(cleanedText, this.config.maxInputChars);
    if (this.config.streaming) {
      return this.synthesizeStreaming(chunks, voice, model, instructions, options);
    }
    const [onlyChunk] = chunks;
    if (chunks.length === 1 && onlyChunk !== undefined) {
      const audio = await this.synthesizeChunk(onlyChunk, voice, model, this.config.format, instructions);
      // Native Ogg Opus is already WhatsApp-acceptable; anything else goes
      // through the shared media pipeline, which fails closed on bad audio.
      if (this.config.format === 'opus' && isOggContainer(audio)) return audio;
      if (this.config.format === 'wav') parseWav(audio);
      return this.transcode(audio);
    }
    // Multi-chunk: synthesize WAV so chunks join at the PCM level, then
    // transcode the joined buffer to Ogg Opus exactly once.
    const wavChunks: Buffer[] = [];
    let totalBytes = 0;
    for (const chunk of chunks) {
      const audio = await this.synthesizeChunk(chunk, voice, model, 'wav', instructions);
      totalBytes += audio.length;
      if (totalBytes > MAX_AUDIO_BYTES) {
        throw new OpenAiTtsError(`OpenAI-compatible speech response exceeded ${MAX_AUDIO_BYTES} bytes`, 200);
      }
      wavChunks.push(audio);
    }
    return this.transcode(concatWavBuffers(wavChunks));
  }
}
