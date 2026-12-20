import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { buildSpawnEnv } from '../spawn-env';
import { syntheticAudioDisclosureComment, type SyntheticAudioDisclosure } from '../domain/designed-voices';
import { AsyncQueue, WavPcmExtractor, type PcmFormat } from './tts-stream';

/**
 * The shared media pipeline step every TTS implementation ends with:
 * transcode synthesized audio to WhatsApp-acceptable Ogg Opus (PTT) via
 * ffmpeg. Fail-closed — a transcode failure throws instead of sending
 * audio WhatsApp would reject or mislabel.
 */

/**
 * #258 slice 13: when a disclosure rides along, the Ogg Opus output
 * carries it as a container comment — the transport-supported form of
 * synthetic-audio disclosure metadata for stored (designed/cloned)
 * voices. Catalog voices pass no disclosure and stay untagged.
 */
export type OpusTranscoder = (input: Buffer, disclosure?: SyntheticAudioDisclosure) => Promise<Buffer>;

const OPUS_ARGS = ['-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', '-f', 'ogg', 'pipe:1'];

function opusArgs(disclosure?: SyntheticAudioDisclosure): string[] {
  if (!disclosure) return OPUS_ARGS;
  return ['-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', '-metadata', `comment=${syntheticAudioDisclosureComment(disclosure)}`, '-f', 'ogg', 'pipe:1'];
}

export async function transcodeToOggOpus(input: Buffer, disclosure?: SyntheticAudioDisclosure): Promise<Buffer> {
  try {
    const ffmpeg = Bun.spawn(
      ['ffmpeg', '-v', 'error', '-i', 'pipe:0', ...opusArgs(disclosure)],
      {
        stdin: input,
        stdout: 'pipe',
        stderr: 'ignore',
        env: buildSpawnEnv(process.env),
      },
    );
    const arrayBuf = await new Response(ffmpeg.stdout).arrayBuffer();
    const exitCode = await ffmpeg.exited;
    if (exitCode === 0 && arrayBuf.byteLength > 0) {
      return Buffer.from(arrayBuf);
    }
    throw new Error(`ffmpeg transcoding failed with exit code ${exitCode}`);
  } catch (err: unknown) {
    logEvent('warn', 'voice_transcode_failed', { error: describeErrorDetail(err) });
    throw err;
  }
}

export interface StreamTranscodeOptions {
  /** 'container': ffmpeg sniffs the input; 'pcm': raw s16le at the given format. */
  input: 'container' | 'pcm';
  sampleRate?: number;
  channels?: number;
  signal?: AbortSignal;
  /** Fires once, when the first transcoded Opus byte leaves ffmpeg. */
  onFirstAudio?: (ms: number) => void;
  startedAt?: number;
  /** #258 slice 13: synthetic-audio disclosure written as an Ogg comment. */
  disclosure?: SyntheticAudioDisclosure;
}

export type StreamOpusTranscoder = (
  source: AsyncIterable<Uint8Array>,
  options: StreamTranscodeOptions,
) => Promise<Buffer>;

/**
 * Progressive transcode (#258 slice 8): audio pieces are written to
 * ffmpeg as the provider streams them, and Opus output is drained
 * concurrently, so transcoding overlaps synthesis instead of starting
 * after the full download. The write loop pulls the source only as
 * ffmpeg accepts input (backpressure). Any source failure, abort, or
 * ffmpeg failure kills the process and throws — the partial Opus in
 * flight is discarded, never returned.
 */
export async function transcodeStreamToOggOpus(
  source: AsyncIterable<Uint8Array>,
  options: StreamTranscodeOptions,
): Promise<Buffer> {
  const startedAt = options.startedAt ?? Date.now();
  const inputArgs = options.input === 'pcm'
    ? ['-f', 's16le', '-ar', String(options.sampleRate ?? 24000), '-ac', String(options.channels ?? 1), '-i', 'pipe:0']
    : ['-i', 'pipe:0'];
  const ffmpeg = Bun.spawn(['ffmpeg', '-v', 'error', ...inputArgs, ...opusArgs(options.disclosure)], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
    env: buildSpawnEnv(process.env),
  });
  const onAbort = () => { try { ffmpeg.kill(); } catch { /* already exited */ } };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const stdoutPromise = (async (): Promise<Buffer> => {
    const reader = ffmpeg.stdout.getReader();
    const parts: Buffer[] = [];
    let firstAudioFired = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstAudioFired) {
          firstAudioFired = true;
          options.onFirstAudio?.(Date.now() - startedAt);
        }
        parts.push(Buffer.from(value));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* stream closed */ }
    }
    return Buffer.concat(parts);
  })();
  stdoutPromise.catch(() => undefined);
  try {
    const writer = ffmpeg.stdin;
    try {
      for await (const piece of source) {
        if (options.signal?.aborted) {
          throw options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted');
        }
        writer.write(piece);
        // Flush awaits the pipe drain: ffmpeg's pace bounds the source pull.
        await writer.flush();
      }
      await writer.end();
    } catch (err) {
      onAbort();
      await stdoutPromise.catch(() => undefined);
      // A broken pipe usually means ffmpeg rejected the input; report the
      // transcode failure unless the source or the caller caused the stop.
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
      const exitCode = await ffmpeg.exited.catch(() => -1);
      if (exitCode !== 0 && err instanceof Error && /EPIPE|broken pipe|write/i.test(err.message)) {
        throw new Error(`ffmpeg transcoding failed with exit code ${exitCode}`, { cause: err });
      }
      throw err;
    }
    const output = await stdoutPromise;
    const exitCode = await ffmpeg.exited;
    if (exitCode !== 0 || output.length === 0 || !isOggContainer(output)) {
      throw new Error(`ffmpeg transcoding failed with exit code ${exitCode}`);
    }
    return output;
  } catch (err: unknown) {
    logEvent('warn', 'voice_transcode_failed', { error: describeErrorDetail(err) });
    throw err;
  } finally {
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Transcodes one or more streamed WAV segments into a single Ogg Opus
 * buffer. PCM pieces flow into ffmpeg as each segment streams in, and
 * segments join at the PCM level under one format (a format change
 * fails closed in the extractor). The producer is gated until the
 * transcoder has started, so synthesis of later segments never runs
 * ahead of the transcode it feeds.
 */
export async function transcodeWavSegments(
  segments: AsyncIterable<AsyncIterable<Buffer>>,
  transcodeStream: StreamOpusTranscoder,
  options: Omit<StreamTranscodeOptions, 'input' | 'sampleRate' | 'channels'> = {},
): Promise<Buffer> {
  const extractor = new WavPcmExtractor();
  const queue = new AsyncQueue<Buffer>(16);
  const { promise: formatPromise, resolve: resolveFormat, reject: rejectFormat } = Promise.withResolvers<PcmFormat>();
  formatPromise.catch(() => undefined);
  const { promise: producerGate, resolve: releaseProducer } = Promise.withResolvers<void>();
  let formatSignalled = false;
  const producer = (async () => {
    try {
      let first = true;
      for await (const segment of segments) {
        if (!first) extractor.beginSegment();
        first = false;
        for await (const chunk of segment) {
          for (const piece of extractor.push(chunk)) await queue.push(piece);
          if (!formatSignalled && extractor.format) {
            formatSignalled = true;
            resolveFormat(extractor.format);
            await producerGate;
          }
        }
      }
      extractor.finish();
      if (!formatSignalled) throw new Error('speech endpoint returned no WAV audio');
      queue.end();
    } catch (err) {
      if (!formatSignalled) rejectFormat(err);
      queue.fail(err);
    }
  })();
  producer.catch(() => undefined);
  const format = await formatPromise;
  releaseProducer();
  const result = await transcodeStream(queue, {
    input: 'pcm',
    sampleRate: format.sampleRate,
    channels: format.channels,
    ...options,
  });
  await producer;
  return result;
}

/** True when the buffer already carries an Ogg container (native Opus passthrough). */
export function isOggContainer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'OggS';
}
