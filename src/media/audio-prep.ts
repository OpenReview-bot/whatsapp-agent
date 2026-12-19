/**
 * #584: shared audio preparation — the synthesizer's WAV→Opus pipe,
 * generalized into one bounded service every voice path reuses:
 * any-audio→PTT transcoding (ffmpeg voip profile), real Ogg duration, and
 * a real PCM waveform. Children spawn with the FL-076 env allowlist, hard
 * timeouts, and input/output caps; ffmpeg absence is a typed refusal that
 * names the raw-file alternative instead of a silent degrade.
 */
import { buildSpawnEnv } from '../spawn-env';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import {
  computeWaveform,
  isOggOpusBytes,
  parseOggOpus,
  pcm16Samples,
  type OggOpusMetadata,
} from './ogg-opus';

export class FfmpegUnavailableError extends Error {
  readonly code = 'ffmpeg_unavailable' as const;
  constructor() {
    super('ffmpeg is unavailable, so this audio cannot be converted to a voice note; send it as a file with whatsapp_send_file instead');
    this.name = 'FfmpegUnavailableError';
  }
}

export class AudioPrepError extends Error {
  readonly code: 'transcode_failed' | 'input_too_large' | 'output_too_large' | 'timeout';
  constructor(code: AudioPrepError['code'], message: string) {
    super(message);
    this.name = 'AudioPrepError';
    this.code = code;
  }
}

export interface FfmpegRunResult {
  exitCode: number;
  stdout: Buffer;
}

export type FfmpegRunner = (args: string[], input: Uint8Array, timeoutMs: number) => Promise<FfmpegRunResult>;

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_OPUS_OUTPUT_BYTES = 16 * 1024 * 1024;
/** 16 kHz mono s16: 32 KB/s, so 32 MiB covers ~17 minutes of decoded audio. */
const MAX_PCM_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function isSpawnMissing(error: unknown): boolean {
  return error instanceof Error && (error.message.includes('ENOENT') || error.message.includes('No such file'));
}

/** Default runner: Bun.spawn with the FL-076 allowlisted environment. */
export const bunFfmpegRunner: FfmpegRunner = async (args, input, timeoutMs) => {
  let proc: { kill: () => void; stdout: ReadableStream<Uint8Array>; exited: Promise<number> };
  try {
    proc = Bun.spawn(['ffmpeg', ...args], {
      stdin: Buffer.from(input),
      stdout: 'pipe',
      stderr: 'ignore',
      env: buildSpawnEnv(process.env),
    });
  } catch (error) {
    if (isSpawnMissing(error)) throw new FfmpegUnavailableError();
    throw error;
  }
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [arrayBuf, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    return { exitCode, stdout: Buffer.from(arrayBuf) };
  } finally {
    clearTimeout(timer);
  }
};

export interface PreparedVoiceNote {
  bytes: Buffer;
  mimetype: 'audio/ogg; codecs=opus';
  /** Exact parsed duration; undefined only when the Opus bytes are unparseable. */
  durationSeconds?: number;
  /** WhatsApp wire seconds (1..300) when a duration was parsed. */
  seconds?: number;
  /** Real 64-bucket waveform; undefined when ffmpeg could not decode (never faked). */
  waveform?: Uint8Array;
  waveformPresent: boolean;
  transcoded: boolean;
}

export class AudioPrepService {
  constructor(private readonly options: { runner?: FfmpegRunner; timeoutMs?: number } = {}) {}

  private get runner(): FfmpegRunner {
    return this.options.runner ?? bunFfmpegRunner;
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Any supported audio → Opus OGG (voip profile), bounded on both sides. */
  async transcodeToOpus(input: Uint8Array): Promise<Buffer> {
    if (input.byteLength === 0 || input.byteLength > MAX_INPUT_BYTES) {
      throw new AudioPrepError('input_too_large', `Audio input must be between 1 byte and ${MAX_INPUT_BYTES} bytes`);
    }
    const result = await this.runner(
      ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', 'pipe:1'],
      input,
      this.timeoutMs,
    );
    if (result.exitCode !== 0 || result.stdout.byteLength === 0) {
      throw new AudioPrepError('transcode_failed', `ffmpeg transcoding failed with exit code ${result.exitCode}`);
    }
    if (result.stdout.byteLength > MAX_OPUS_OUTPUT_BYTES) {
      throw new AudioPrepError('output_too_large', 'Transcoded voice note exceeds the 16 MB cap');
    }
    return result.stdout;
  }

  /** Decodes audio to 16 kHz mono PCM for waveform computation. */
  async decodeToPcm(input: Uint8Array): Promise<Int16Array> {
    const result = await this.runner(
      ['-v', 'error', '-i', 'pipe:0', '-vn', '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'],
      input,
      this.timeoutMs,
    );
    if (result.exitCode !== 0) {
      throw new AudioPrepError('transcode_failed', `ffmpeg decode failed with exit code ${result.exitCode}`);
    }
    if (result.stdout.byteLength > MAX_PCM_OUTPUT_BYTES) {
      throw new AudioPrepError('output_too_large', 'Decoded audio exceeds the waveform computation cap');
    }
    return pcm16Samples(result.stdout);
  }

  /**
   * Real waveform for Opus bytes, or undefined when ffmpeg cannot decode —
   * the send then carries duration only, never a synthetic waveform.
   */
  async waveformFor(opus: Uint8Array): Promise<Uint8Array | undefined> {
    try {
      const samples = await this.decodeToPcm(opus);
      if (samples.length === 0) return undefined;
      return computeWaveform(samples);
    } catch (error) {
      logEvent('warn', 'voice_waveform_unavailable', { error: describeErrorDetail(error) });
      return undefined;
    }
  }

  /** Attaches real duration + waveform metadata to already-Opus bytes. */
  async enrichOpus(opus: Uint8Array, transcoded: boolean): Promise<PreparedVoiceNote> {
    const bytes = Buffer.isBuffer(opus) ? opus : Buffer.from(opus);
    let metadata: OggOpusMetadata | undefined;
    try {
      metadata = parseOggOpus(bytes);
    } catch {
      metadata = undefined;
    }
    const waveform = await this.waveformFor(bytes);
    return {
      bytes,
      mimetype: 'audio/ogg; codecs=opus',
      durationSeconds: metadata?.durationSeconds,
      seconds: metadata?.wireSeconds,
      waveform,
      waveformPresent: waveform !== undefined,
      transcoded,
    };
  }

  /** Any-audio→PTT: Opus passes through enriched; anything else transcodes first. */
  async prepareVoiceNote(input: Uint8Array): Promise<PreparedVoiceNote> {
    if (isOggOpusBytes(input)) return this.enrichOpus(input, false);
    const opus = await this.transcodeToOpus(input);
    return this.enrichOpus(opus, true);
  }
}

export const sharedAudioPrep = new AudioPrepService();
