import { rejects } from 'node:assert/strict';
import { describe, expect, it } from 'bun:test';
import { transcodeStreamToOggOpus } from '../src/ai/audio-opus';
import { isRecord } from '../src/ai/response-validation';
import {
  OpenAiCompatibleTtsProvider,
  OpenAiTtsError,
  resolveOpenAiTtsConfig,
} from '../src/ai/providers/openai-tts';
import {
  createTtsProviderFromEnv,
  resolveTtsSelection,
  type TtsProgress,
} from '../src/ai/providers/speech';
import {
  readBoundedChunks,
  resolveTtsStreamingConfig,
  TtsStreamError,
  WavPcmExtractor,
} from '../src/ai/tts-stream';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { runDoctor, type DoctorProbes } from '../src/doctor';

// Built dynamically so the secret scanner never sees a static key fixture.
const fixtureKey = ['fixture', 'tts', 'key'].join('-');

const baseEnv = {
  OPENAI_COMPATIBLE_TTS_BASE_URL: 'https://api.example.com/v1',
  OPENAI_COMPATIBLE_TTS_API_KEY: fixtureKey,
  OPENAI_COMPATIBLE_TTS_MODEL: 'tts-fixture-1',
};

function oggOpusFixture(tag: string): Buffer {
  return Buffer.concat([Buffer.from('OggS'), Buffer.from(tag)]);
}

function wavFixture(samples: number[], sampleRate = 24000): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => data.writeInt16LE(sample, index * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function pcmOf(wav: Buffer): Buffer<ArrayBuffer> {
  return Buffer.from(wav.subarray(44));
}

interface ManualStream {
  stream: ReadableStream<Uint8Array>;
  enqueue(chunk: Uint8Array): void;
  close(): void;
  error(err: Error): void;
  cancelled: () => boolean;
  pulls: () => number;
}

/** A pull-driven stream the test feeds by hand, recording pulls and cancellation. */
function manualStream(): ManualStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull() { pulls++; },
    cancel() { cancelled = true; },
  });
  return {
    stream,
    enqueue(chunk) { controller?.enqueue(new Uint8Array(chunk)); },
    close() { controller?.close(); },
    error(err) { controller?.error(err); },
    cancelled: () => cancelled,
    pulls: () => pulls,
  };
}

function streamResponse(stream: ReadableStream<Uint8Array>, contentType = 'audio/wav'): Response {
  return new Response(stream, { status: 200, headers: { 'content-type': contentType } });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* failingPieces(): AsyncGenerator<Buffer> {
  yield Buffer.alloc(2048, 1);
  throw new Error('source died');
}

function doctorProbes(env: Record<string, string | undefined>): DoctorProbes {
  return {
    bunVersion: '1.4.4',
    env,
    openStorage: () => 0,
    uiBuilt: () => true,
    gcloudAuthenticated: async () => false,
    sessionPaired: () => true,
    verifyModelKey: async () => true,
  };
}

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts);
}

describe('resolveTtsStreamingConfig (#258 slice 8)', () => {
  it('defaults to streaming on with a 15s chunk idle timeout', () => {
    expect(resolveTtsStreamingConfig({})).toEqual({ streaming: true, chunkIdleTimeoutMs: 15_000 });
  });

  it('accepts explicit off values and a tuned idle timeout', () => {
    expect(resolveTtsStreamingConfig({ TTS_STREAMING: 'false' }).streaming).toBe(false);
    expect(resolveTtsStreamingConfig({ TTS_STREAMING: 'off' }).streaming).toBe(false);
    expect(resolveTtsStreamingConfig({ TTS_STREAMING: 'on', TTS_CHUNK_TIMEOUT_MS: '250' }))
      .toEqual({ streaming: true, chunkIdleTimeoutMs: 250 });
  });

  it('fails closed with teaching errors on invalid values', () => {
    expect(() => resolveTtsStreamingConfig({ TTS_STREAMING: 'maybe' })).toThrow(/TTS_STREAMING/);
    expect(() => resolveTtsStreamingConfig({ TTS_CHUNK_TIMEOUT_MS: '50' })).toThrow(/TTS_CHUNK_TIMEOUT_MS/);
    expect(() => resolveTtsStreamingConfig({ TTS_CHUNK_TIMEOUT_MS: 'soon' })).toThrow(/TTS_CHUNK_TIMEOUT_MS/);
  });
});

describe('readBoundedChunks (#258 slice 8)', () => {
  it('yields chunks as they arrive and enforces the byte cap incrementally', async () => {
    const manual = manualStream();
    const reading = collect(readBoundedChunks(manual.stream, { maxBytes: 10, idleTimeoutMs: 1_000 }));
    manual.enqueue(new Uint8Array([1, 2, 3]));
    manual.enqueue(new Uint8Array([4, 5, 6, 7, 8, 9, 10, 11]));
    await rejects(reading, (err: unknown) => err instanceof TtsStreamError && err.kind === 'oversized');
    expect(manual.cancelled()).toBe(true);
  });

  it('fails with an idle-timeout when a chunk stalls', async () => {
    const manual = manualStream();
    const reading = collect(readBoundedChunks(manual.stream, { maxBytes: 100, idleTimeoutMs: 60 }));
    manual.enqueue(new Uint8Array([1]));
    await rejects(reading, (err: unknown) => err instanceof TtsStreamError && err.kind === 'idle-timeout');
    expect(manual.cancelled()).toBe(true);
  });

  it('propagates caller aborts and cancels the reader', async () => {
    const manual = manualStream();
    const controller = new AbortController();
    const reading = collect(readBoundedChunks(manual.stream, { maxBytes: 100, idleTimeoutMs: 5_000, signal: controller.signal }));
    manual.enqueue(new Uint8Array([1]));
    controller.abort();
    await rejects(reading, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    expect(manual.cancelled()).toBe(true);
  });

  it('surfaces mid-stream transport errors as typed stream failures', async () => {
    const manual = manualStream();
    const reading = collect(readBoundedChunks(manual.stream, { maxBytes: 100, idleTimeoutMs: 5_000 }));
    manual.enqueue(new Uint8Array([1]));
    manual.error(new Error('socket reset mid-stream'));
    await rejects(reading, (err: unknown) => err instanceof TtsStreamError && err.kind === 'stream-error');
  });
});

describe('WavPcmExtractor (#258 slice 8)', () => {
  it('extracts PCM across arbitrary chunk splits once the header completes', () => {
    const wav = wavFixture([10, 20, 30, 40]);
    const extractor = new WavPcmExtractor();
    expect(extractor.push(wav.subarray(0, 10))).toEqual([]);
    expect(extractor.format).toBeUndefined();
    const pieces = [...extractor.push(wav.subarray(10, 46)), ...extractor.push(wav.subarray(46))];
    expect(extractor.format).toEqual({ sampleRate: 24000, channels: 1, bitsPerSample: 16 });
    expect(Buffer.concat(pieces)).toEqual(pcmOf(wav));
    extractor.finish();
  });

  it('joins segments under one format and fails closed on a format change', () => {
    const extractor = new WavPcmExtractor();
    extractor.push(wavFixture([1, 2]));
    extractor.beginSegment();
    expect(() => extractor.push(wavFixture([3], 16000))).toThrow(/mismatched WAV formats/);
  });

  it('fails closed on truncated data and non-WAV input', () => {
    const truncated = new WavPcmExtractor();
    truncated.push(wavFixture([1, 2, 3]).subarray(0, 46));
    expect(() => truncated.finish()).toThrow(/truncated/);
    const junk = new WavPcmExtractor();
    expect(() => junk.push(Buffer.from('not a wav buffer at all.....'))).toThrow(/not a WAV/);
  });

  it('accepts streaming WAV data chunks with a placeholder size', () => {
    const wav = Buffer.from(wavFixture([5, 6]));
    wav.writeUInt32LE(0xffffffff, 40);
    const extractor = new WavPcmExtractor();
    const pieces = extractor.push(wav);
    expect(Buffer.concat(pieces)).toEqual(pcmOf(wav));
    extractor.finish();
  });
});

interface StreamTranscodeCall {
  kind: string;
  sampleRate?: number;
  channels?: number;
  received: Array<Buffer<ArrayBuffer>>;
  aborted: boolean;
}

function fakeStreamTranscoder(events: string[], calls: StreamTranscodeCall[], pauseMs = 0) {
  return async (source: AsyncIterable<Uint8Array>, options: { input: string; sampleRate?: number; channels?: number }) => {
    const call: StreamTranscodeCall = { kind: options.input, sampleRate: options.sampleRate, channels: options.channels, received: [], aborted: false };
    calls.push(call);
    events.push('transcode-start');
    try {
      for await (const piece of source) {
        call.received.push(Buffer.from(piece));
        events.push('transcode-piece');
        if (pauseMs) await delay(pauseMs);
      }
    } catch (err) {
      call.aborted = true;
      events.push('transcode-aborted');
      throw err;
    }
    events.push('transcode-done');
    return oggOpusFixture('streamed');
  };
}

describe('OpenAI-compatible streaming synthesis (#258 slice 8)', () => {
  it('starts transcoding WAV on the first chunk, before the response completes', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const manual = manualStream();
    const wav = wavFixture(Array.from({ length: 200 }, (_, i) => i % 97));
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () => { events.push('request'); return streamResponse(manual.stream); },
        transcodeStream: fakeStreamTranscoder(events, calls),
      },
    );
    const progress: TtsProgress[] = [];
    const pending = provider.synthesizeVoice('مرحبا', undefined, { onProgress: (p) => progress.push(p) });
    await delay(10);
    manual.enqueue(wav.subarray(0, 100));
    await delay(10);
    // Transcoding began while the response body is still open.
    expect(events).toContain('transcode-start');
    expect(events).not.toContain('transcode-done');
    manual.enqueue(wav.subarray(100));
    manual.close();
    const audio = await pending;
    expect(audio.toString()).toBe('OggSstreamed');
    expect(calls[0]?.kind).toBe('pcm');
    expect(calls[0]?.sampleRate).toBe(24000);
    expect(Buffer.concat(calls[0]?.received ?? [])).toEqual(pcmOf(wav));
    expect(progress.some((p) => p.phase === 'first-audio')).toBe(true);
    expect(progress.at(-1)?.phase).toBe('complete');
  });

  it('applies backpressure: the transport is pulled only as the transcoder consumes', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const wav = wavFixture(Array.from({ length: 4000 }, (_, i) => i % 89));
    const totalChunks = Math.ceil(wav.length / 60);
    let pulls = 0;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (offset >= wav.length) {
          controller.close();
          return;
        }
        controller.enqueue(wav.subarray(offset, offset + 60));
        offset += 60;
      },
    });
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () => streamResponse(stream),
        transcodeStream: fakeStreamTranscoder(events, calls, 25),
      },
    );
    const pending = provider.synthesizeVoice('مرحبا');
    await delay(40);
    const piecesConsumed = calls[0]?.received.length ?? 0;
    // The bounded queue (16 pieces) is the only run-ahead allowed: the
    // transport must not drain while the transcoder is still on piece 1.
    expect(piecesConsumed).toBeLessThan(6);
    expect(pulls).toBeLessThan(totalChunks / 2);
    expect(pulls).toBeLessThanOrEqual(piecesConsumed + 24);
    await pending;
    expect(Buffer.concat(calls[0]?.received ?? [])).toEqual(pcmOf(wav));
  });

  it('fails closed on a mid-stream failure: no partial audio ever resolves', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const manual = manualStream();
    const wav = wavFixture([1, 2, 3, 4, 5, 6]);
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () => streamResponse(manual.stream),
        transcodeStream: fakeStreamTranscoder(events, calls),
      },
    );
    let sent = false;
    const pending = provider.synthesizeVoice('مرحبا').then((audio) => { sent = true; return audio; });
    await delay(10);
    manual.enqueue(wav.subarray(0, 48));
    await delay(10);
    manual.error(new Error('connection dropped'));
    let caught: unknown;
    try { await pending; } catch (err) { caught = err; }
    expect(sent).toBe(false);
    expect(caught).toBeInstanceOf(OpenAiTtsError);
    if (!(caught instanceof OpenAiTtsError)) throw new Error('expected OpenAiTtsError');
    expect(caught.status).toBe(503);
    expect(calls[0]?.aborted).toBe(true);
  });

  it('times out a stalled chunk instead of hanging the reply', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const manual = manualStream();
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav', TTS_CHUNK_TIMEOUT_MS: '120' }),
      {
        transport: async () => streamResponse(manual.stream),
        transcodeStream: fakeStreamTranscoder(events, calls),
      },
    );
    const pending = provider.synthesizeVoice('مرحبا');
    await delay(10);
    manual.enqueue(wavFixture([1, 2]).subarray(0, 46));
    await rejects(pending, /timed out waiting for the next audio chunk/);
    expect(manual.cancelled()).toBe(true);
  });

  it('propagates caller cancellation to the transport reader', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const manual = manualStream();
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () => streamResponse(manual.stream),
        transcodeStream: fakeStreamTranscoder(events, calls),
      },
    );
    const controller = new AbortController();
    const pending = provider.synthesizeVoice('مرحبا', undefined, { signal: controller.signal });
    await delay(10);
    manual.enqueue(wavFixture([1, 2]).subarray(0, 46));
    await delay(10);
    controller.abort();
    await rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    expect(manual.cancelled()).toBe(true);
  });

  it('streams native Ogg Opus through, validating the container on the first bytes', async () => {
    const manual = manualStream();
    const provider = new OpenAiCompatibleTtsProvider(resolveOpenAiTtsConfig(baseEnv), {
      transport: async () => streamResponse(manual.stream, 'audio/ogg'),
    });
    const pending = provider.synthesizeVoice('مرحبا');
    await delay(10);
    manual.enqueue(Buffer.from('Og'));
    manual.enqueue(Buffer.from('gS'));
    manual.enqueue(Buffer.from('payload'));
    manual.close();
    expect((await pending).toString()).toBe('OggSpayload');

    const bad = manualStream();
    const badProvider = new OpenAiCompatibleTtsProvider(resolveOpenAiTtsConfig(baseEnv), {
      transport: async () => streamResponse(bad.stream, 'audio/ogg'),
    });
    const badPending = badProvider.synthesizeVoice('مرحبا');
    await delay(10);
    bad.enqueue(Buffer.from('NOPE-not-ogg'));
    await rejects(badPending, /not an Ogg container/);
    expect(bad.cancelled()).toBe(true);
  });

  it('joins multi-chunk text progressively: transcoding starts before later chunks synthesize', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    let requestIndex = 0;
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_MAX_CHARS: '100' }),
      {
        transport: async () => {
          requestIndex++;
          events.push(`request-${requestIndex}`);
          const wav = wavFixture([requestIndex, requestIndex]);
          const manual = manualStream();
          void (async () => {
            await delay(5);
            manual.enqueue(wav);
            manual.close();
          })();
          return streamResponse(manual.stream);
        },
        transcodeStream: fakeStreamTranscoder(events, calls),
      },
    );
    const text = `${'أ'.repeat(60)}. ${'ب'.repeat(60)}. ${'ج'.repeat(60)}.`;
    const audio = await provider.synthesizeVoice(text);
    expect(audio.toString()).toBe('OggSstreamed');
    expect(requestIndex).toBeGreaterThan(1);
    expect(events.indexOf('transcode-start')).toBeLessThan(events.indexOf('request-2'));
    const joined = Buffer.concat(calls[0]?.received ?? []);
    expect(joined.length).toBe(requestIndex * 4);
  });

  it('keeps the buffered path when streaming is disabled', async () => {
    const events: string[] = [];
    const calls: StreamTranscodeCall[] = [];
    const config = resolveOpenAiTtsConfig({ ...baseEnv, TTS_STREAMING: 'false' });
    expect(config.streaming).toBe(false);
    const provider = new OpenAiCompatibleTtsProvider(config, {
      transport: async () => new Response(new Uint8Array(oggOpusFixture('buffered')), { status: 200, headers: { 'content-type': 'audio/ogg' } }),
      transcodeStream: fakeStreamTranscoder(events, calls),
    });
    expect(provider.streamingSynthesis).toBe(false);
    expect((await provider.synthesizeVoice('مرحبا')).toString()).toBe('OggSbuffered');
    expect(calls.length).toBe(0);
  });

  it.skipIf(!Bun.which('ffmpeg'))('transcodes a streamed WAV to real Ogg Opus through ffmpeg', async () => {
    const wav = wavFixture(Array.from({ length: 4800 }, (_, i) => Math.round(8000 * Math.sin(i / 10))));
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () => {
          const manual = manualStream();
          void (async () => {
            for (let offset = 0; offset < wav.length; offset += 512) {
              manual.enqueue(wav.subarray(offset, offset + 512));
              await delay(2);
            }
            manual.close();
          })();
          return streamResponse(manual.stream);
        },
      },
    );
    const audio = await provider.synthesizeVoice('مرحبا');
    expect(audio.toString('ascii', 0, 4)).toBe('OggS');
    expect(audio.length).toBeGreaterThan(100);
  });

  it('still scrubs the key from streamed error responses', async () => {
    const provider = new OpenAiCompatibleTtsProvider(resolveOpenAiTtsConfig(baseEnv), {
      transport: async () => new Response(JSON.stringify({ error: { message: `bad key ${fixtureKey}` } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    });
    let caught: unknown;
    try { await provider.synthesizeVoice('مرحبا'); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(OpenAiTtsError);
    expect(caught instanceof Error ? caught.message : '').not.toContain(fixtureKey);
  });
});

describe('progressive ffmpeg transcode (#258 slice 8)', () => {
  it.skipIf(!Bun.which('ffmpeg'))('transcodes PCM pieces as they arrive and reports first audio', async () => {
    const wav = wavFixture(Array.from({ length: 4800 }, (_, i) => Math.round(8000 * Math.sin(i / 10))));
    const pcm = pcmOf(wav);
    let firstAudioMs: number | undefined;
    async function* pieces() {
      for (let offset = 0; offset < pcm.length; offset += 1024) {
        yield pcm.subarray(offset, offset + 1024);
        await delay(2);
      }
    }
    const audio = await transcodeStreamToOggOpus(pieces(), {
      input: 'pcm',
      sampleRate: 24000,
      channels: 1,
      onFirstAudio: (ms) => { firstAudioMs = ms; },
    });
    expect(audio.toString('ascii', 0, 4)).toBe('OggS');
    expect(firstAudioMs).toBeDefined();
  });

  it.skipIf(!Bun.which('ffmpeg'))('kills the transcode and throws when the source fails mid-stream', async () => {
    await rejects(
      transcodeStreamToOggOpus(failingPieces(), { input: 'pcm', sampleRate: 24000, channels: 1 }),
      /source died/,
    );
  });
});

function sseEvent(data: Buffer, mimeType = 'audio/pcm;rate=24000'): string {
  return `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType, data: data.toString('base64') } }] } }] })}\n\n`;
}

function googleSynth(fetcher: (url: string, init?: RequestInit) => Promise<Response>, extra: Record<string, unknown> = {}) {
  const events: string[] = [];
  const calls: StreamTranscodeCall[] = [];
  const synth = new VoiceSynthesizer({
    vertexOnly: false,
    authProvider: async () => ({ token: 'local-test-token', project: 'local-test-project' }),
    fetcher,
    transcodeStream: fakeStreamTranscoder(events, calls),
    ...extra,
  });
  return { synth, events, calls };
}

describe('Google streaming synthesis (#258 slice 8)', () => {
  it('streams Gemini TTS over SSE and transcodes PCM progressively', async () => {
    const urls: string[] = [];
    const pcmA = Buffer.alloc(480, 3);
    const pcmB = Buffer.alloc(480, 4);
    const { synth, calls } = googleSynth(async (url) => {
      urls.push(url);
      const manual = manualStream();
      void (async () => {
        const payload = Buffer.from(sseEvent(pcmA) + sseEvent(pcmB));
        // Split mid-line: SSE parsing must be incremental, not per-network-chunk.
        manual.enqueue(payload.subarray(0, 37));
        await delay(2);
        manual.enqueue(payload.subarray(37));
        manual.close();
      })();
      return streamResponse(manual.stream, 'text/event-stream');
    });
    expect(synth.streamingSynthesis).toBe(true);
    const audio = await synth.synthesizeVoice('أهلاً بك');
    expect(audio.toString()).toBe('OggSstreamed');
    expect(urls[0]).toContain(':streamGenerateContent');
    expect(calls[0]?.kind).toBe('pcm');
    expect(calls[0]?.sampleRate).toBe(24000);
    expect(Buffer.concat(calls[0]?.received ?? [])).toEqual(Buffer.concat([pcmA, pcmB]));
  });

  it('falls back to buffered Gemini when streaming fails before any audio', async () => {
    const urls: string[] = [];
    const { synth } = googleSynth(async (url) => {
      urls.push(url);
      if (url.includes(':streamGenerateContent')) return new Response(null, { status: 503 });
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavFixture([9, 9]).toString('base64') } }] } }],
      });
    }, {
      transcode: async () => oggOpusFixture('buffered-google'),
    });
    const audio = await synth.synthesizeVoice('أهلاً بك');
    expect(audio.toString()).toBe('OggSbuffered-google');
    expect(urls[0]).toContain(':streamGenerateContent');
    expect(urls[1]).toContain(':generateContent');
  });

  it('never falls back on a streaming authentication rejection', async () => {
    let calls = 0;
    const { synth } = googleSynth(async () => { calls++; return new Response(null, { status: 401 }); });
    await rejects(synth.synthesizeVoice('Hello'), /401/);
    expect(calls).toBe(1);
  });

  it('re-synthesizes through Chirp after a mid-stream failure, never sending partial audio', async () => {
    const chirpAudio = Buffer.from(await Bun.file(new URL('./fixtures/valid-silence-opus.ogg', import.meta.url)).arrayBuffer());
    const { synth, calls } = googleSynth(async (url) => {
      if (url.includes(':streamGenerateContent')) {
        const manual = manualStream();
        void (async () => {
          manual.enqueue(Buffer.from(sseEvent(Buffer.alloc(240, 1))));
          await delay(5);
          manual.error(new Error('stream dropped'));
        })();
        return streamResponse(manual.stream, 'text/event-stream');
      }
      if (url === 'https://texttospeech.googleapis.com/v1/text:synthesize') {
        return Response.json({ audioContent: chirpAudio.toString('base64') });
      }
      throw new Error('Unexpected URL: ' + url);
    });
    const audio = await synth.synthesizeVoice('أهلاً بك يا فندم');
    expect(audio).toEqual(chirpAudio);
    expect(calls[0]?.aborted).toBe(true);
  });

  it('keeps the buffered generateContent path when streaming is disabled', async () => {
    const urls: string[] = [];
    const { synth } = googleSynth(async (url) => {
      urls.push(url);
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavFixture([9, 9]).toString('base64') } }] } }],
      });
    }, {
      streaming: false,
      transcode: async () => oggOpusFixture('buffered-google'),
    });
    expect(synth.streamingSynthesis).toBe(false);
    expect((await synth.synthesizeVoice('أهلاً')).toString()).toBe('OggSbuffered-google');
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(':generateContent');
    expect(urls[0]).not.toContain('streamGenerateContent');
  });

  it('chunks oversized Chirp fallback text by UTF-8 bytes and joins LINEAR16 progressively', async () => {
    const chirpBodies: Array<Record<string, unknown>> = [];
    const { synth, calls } = googleSynth(async (url, init) => {
      if (url.includes(':streamGenerateContent') || url.includes(':generateContent')) {
        return new Response(null, { status: 503 });
      }
      if (url === 'https://texttospeech.googleapis.com/v1/text:synthesize') {
        const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
        if (!isRecord(body)) throw new Error('bad body');
        chirpBodies.push(body);
        return Response.json({ audioContent: wavFixture([chirpBodies.length]).toString('base64') });
      }
      throw new Error('Unexpected URL: ' + url);
    });
    const sentence = `${'أ'.repeat(900)}. `;
    const audio = await synth.synthesizeVoice(sentence.repeat(4));
    expect(audio.toString()).toBe('OggSstreamed');
    expect(chirpBodies.length).toBeGreaterThan(1);
    for (const body of chirpBodies) {
      if (!isRecord(body.input) || typeof body.input.text !== 'string') throw new Error('bad chirp input');
      expect(Buffer.byteLength(body.input.text, 'utf8')).toBeLessThanOrEqual(4500);
      if (!isRecord(body.audioConfig)) throw new Error('bad chirp audioConfig');
      expect(body.audioConfig.audioEncoding).toBe('LINEAR16');
    }
    expect(Buffer.concat(calls[0]?.received ?? []).length).toBe(chirpBodies.length * 2);
  });
});

describe('streaming capability parity (#258 slice 8)', () => {
  it('exposes the streaming flag on every slot state', () => {
    expect(createTtsProviderFromEnv({ TTS_PROVIDER: 'openai-compatible', ...baseEnv }).streamingSynthesis).toBe(true);
    expect(createTtsProviderFromEnv({ TTS_PROVIDER: 'openai-compatible', ...baseEnv, TTS_STREAMING: 'false' }).streamingSynthesis).toBe(false);
    expect(createTtsProviderFromEnv({ GEMINI_PROVIDER: 'api_key' }).streamingSynthesis).toBe(false);
    const googleSelection = resolveTtsSelection({});
    if (googleSelection.provider !== 'google') throw new Error('expected the Google selection');
    expect(googleSelection.streaming).toBe(true);
    expect(() => resolveTtsSelection({ TTS_STREAMING: 'maybe' })).toThrow(/TTS_STREAMING/);
  });

  it('doctor names the streaming mode for both selections', async () => {
    const openai = await runDoctor(doctorProbes({ TTS_PROVIDER: 'openai-compatible', ...baseEnv }));
    expect(openai.checks.find((c) => c.id === 'speech-tts')?.label).toContain('streaming');
    const google = await runDoctor(doctorProbes({}));
    expect(google.checks.find((c) => c.id === 'speech-tts')?.label).toContain('streaming');
    const invalid = await runDoctor(doctorProbes({ TTS_STREAMING: 'maybe' }));
    expect(invalid.checks.find((c) => c.id === 'speech-tts')?.level).toBe('fail');
  });
});
