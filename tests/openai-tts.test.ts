import { rejects } from 'node:assert/strict';
import { describe, expect, it } from 'bun:test';
import { isRecord } from '../src/ai/response-validation';
import {
  chunkSpeechText,
  concatWavBuffers,
  OpenAiCompatibleTtsProvider,
  OpenAiTtsError,
  resolveOpenAiTtsConfig,
} from '../src/ai/providers/openai-tts';
import {
  createTtsProvider,
  createTtsProviderFromEnv,
  resolveTtsSelection,
  TtsUnavailableError,
  type TtsProvider,
} from '../src/ai/providers/speech';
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

function parseRequestBody(init: RequestInit): Record<string, unknown> {
  if (typeof init.body !== 'string') throw new Error('request body is not a string');
  const parsed: unknown = JSON.parse(init.body);
  if (!isRecord(parsed)) throw new Error('request body is not an object');
  return parsed;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function providerWith(
  respond: (url: string, init: RequestInit) => Promise<Response>,
  env: Record<string, string | undefined> = baseEnv,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const transcodes: Buffer[] = [];
  // Slice 7 assertions pin the buffered pipeline; slice 8 streaming has
  // its own suite in tests/tts-streaming.test.ts.
  const provider = new OpenAiCompatibleTtsProvider(resolveOpenAiTtsConfig({ TTS_STREAMING: 'false', ...env }), {
    transport: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
    transcode: async (input) => {
      transcodes.push(input);
      return oggOpusFixture('transcoded');
    },
  });
  return { provider, calls, transcodes };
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

function wavFixture(samples: number[], sampleRate = 24000): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => data.writeInt16LE(sample, index * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('resolveOpenAiTtsConfig (#258 slice 7)', () => {
  it('resolves a speech endpoint with the OpenAI voice catalog by default', () => {
    const config = resolveOpenAiTtsConfig(baseEnv);
    expect(config.endpoint).toBe('https://api.example.com/v1/audio/speech');
    expect(config.model).toBe('tts-fixture-1');
    expect(config.defaultVoice).toBe('alloy');
    expect(config.voices).toContain('nova');
    expect(config.format).toBe('opus');
    expect(config.maxInputChars).toBe(4096);
    expect(config.loopback).toBe(false);
  });

  it('reuses the chat endpoint configuration when TTS-specific values are unset', () => {
    const config = resolveOpenAiTtsConfig({
      OPENAI_COMPATIBLE_BASE_URL: 'https://api.example.com/v1/chat/completions',
      OPENAI_COMPATIBLE_API_KEY: fixtureKey,
      OPENAI_COMPATIBLE_TTS_MODEL: 'tts-fixture-1',
    });
    expect(config.endpoint).toBe('https://api.example.com/v1/audio/speech');
    expect(config.apiKey).toBe(fixtureKey);
  });

  it('fails closed with teaching errors for incomplete or unsafe configuration', () => {
    expect(() => resolveOpenAiTtsConfig({})).toThrow(/OPENAI_COMPATIBLE_TTS_BASE_URL/);
    expect(() => resolveOpenAiTtsConfig({ OPENAI_COMPATIBLE_TTS_BASE_URL: baseEnv.OPENAI_COMPATIBLE_TTS_BASE_URL }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_MODEL is required/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_BASE_URL: 'http://api.example.com/v1' }))
      .toThrow(/must use https/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_BASE_URL: 'https://user:pass@api.example.com/v1' }))
      .toThrow(/must not embed credentials/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_BASE_URL: 'https://api.example.com/v1?x=1' }))
      .toThrow(/query string or fragment/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_API_KEY: undefined }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_API_KEY is required/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'ogg' }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_FORMAT must be one of/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_SPEED: '9' }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_SPEED must be between/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_MAX_CHARS: '50' }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_MAX_CHARS must be between/);
    expect(() => resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_VOICE: 'not-a-voice' }))
      .toThrow(/OPENAI_COMPATIBLE_TTS_VOICE must name a voice in the configured catalog/);
  });

  it('accepts a keyless loopback local server and an operator voice/model catalog', () => {
    const config = resolveOpenAiTtsConfig({
      OPENAI_COMPATIBLE_TTS_BASE_URL: 'http://127.0.0.1:8880/v1',
      OPENAI_COMPATIBLE_TTS_MODEL: 'kokoro-fixture',
      OPENAI_COMPATIBLE_TTS_MODELS: 'kokoro-fixture,kokoro-fixture-hd',
      OPENAI_COMPATIBLE_TTS_VOICES: 'af_heart,am_adam',
      OPENAI_COMPATIBLE_TTS_VOICE: 'am_adam',
      OPENAI_COMPATIBLE_TTS_FORMAT: 'wav',
      OPENAI_COMPATIBLE_TTS_SPEED: '1.25',
      OPENAI_COMPATIBLE_TTS_MAX_CHARS: '800',
    });
    expect(config.loopback).toBe(true);
    expect(config.apiKey).toBeUndefined();
    expect(config.models).toEqual(['kokoro-fixture', 'kokoro-fixture-hd']);
    expect(config.voices).toEqual(['af_heart', 'am_adam']);
    expect(config.defaultVoice).toBe('am_adam');
    expect(config.format).toBe('wav');
    expect(config.speed).toBe(1.25);
    expect(config.maxInputChars).toBe(800);
  });

  it('never echoes the API key in configuration errors', () => {
    let caught: unknown;
    try {
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: fixtureKey });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(errorMessage(caught)).not.toContain(fixtureKey);
  });
});

describe('TTS slot selection (#258 slice 7)', () => {
  it('keeps Google as the default selection', () => {
    expect(resolveTtsSelection({}).provider).toBe('google');
    expect(resolveTtsSelection({ TTS_PROVIDER: ' google ' }).provider).toBe('google');
  });

  it('selects the OpenAI-compatible implementation when configured', () => {
    const selection = resolveTtsSelection({ TTS_PROVIDER: 'openai-compatible', ...baseEnv });
    expect(selection.provider).toBe('openai-compatible');
    const slot = createTtsProviderFromEnv({ TTS_PROVIDER: 'openai-compatible', ...baseEnv });
    expect(slot.id).toBe('openai-compatible-tts');
    expect(slot.available).toBe(true);
    expect('createDesignedVoice' in slot).toBe(false);
    expect(slot.designedVoiceUnavailableReason).toContain('Google');
  });

  it('refuses with a typed reason instead of fabricating when the selection is incomplete', async () => {
    const slot = createTtsProviderFromEnv({ TTS_PROVIDER: 'openai-compatible' });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('OPENAI_COMPATIBLE_TTS_BASE_URL');
    let caught: unknown;
    try { await slot.synthesizeVoice('مرحبا'); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TtsUnavailableError);
  });

  it('refuses unknown TTS_PROVIDER values with the teaching reason', () => {
    const slot = createTtsProviderFromEnv({ TTS_PROVIDER: 'elevenlabs' });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('TTS_PROVIDER must be one of google, openai-compatible');
    expect(() => resolveTtsSelection({ TTS_PROVIDER: 'elevenlabs' })).toThrow(/TTS_PROVIDER must be one of/);
  });

  it('preserves the Google typed refusal on the default route', async () => {
    const slot = createTtsProviderFromEnv({ GEMINI_PROVIDER: 'api_key' });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('GEMINI_API_KEY');
  });

  it('createTtsProvider honors an explicit OpenAI-compatible config', async () => {
    const fakeOpenAi: TtsProvider = {
      id: 'openai-compatible-tts',
      available: true,
      streamingSynthesis: false,
      storedVoices: false,
      voiceCloning: false,
      async synthesizeVoice(text: string) { return Buffer.from(`audio:${text}`); },
    };
    const slot = createTtsProvider({
      geminiProvider: 'vertex',
      ttsProvider: 'openai-compatible',
      createOpenAiTts: () => fakeOpenAi,
    });
    expect(slot.id).toBe('openai-compatible-tts');
    expect((await slot.synthesizeVoice('مرحبا')).toString()).toBe('audio:مرحبا');
  });
});

describe('chunkSpeechText (#258 slice 7)', () => {
  it('packs sentences under the limit without splitting words', () => {
    const text = 'الجملة الأولى هنا. الجملة الثانية أطول قليلاً! والثالثة؟ نعم الثالثة.';
    const chunks = chunkSpeechText(text, 30);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(30);
    expect(chunks.join(' ')).toContain('الجملة الأولى هنا.');
  });

  it('hard-splits a single oversized token at the limit', () => {
    const chunks = chunkSpeechText('x'.repeat(250), 100);
    expect(chunks).toEqual(['x'.repeat(100), 'x'.repeat(100), 'x'.repeat(50)]);
  });

  it('returns one chunk for short text and none for empty text', () => {
    expect(chunkSpeechText('مرحبا', 4096)).toEqual(['مرحبا']);
    expect(chunkSpeechText('   ', 4096)).toEqual([]);
  });
});

describe('concatWavBuffers (#258 slice 7)', () => {
  it('concatenates PCM payloads under one recomputed header', () => {
    const joined = concatWavBuffers([wavFixture([1, 2, 3]), wavFixture([4, 5])]);
    expect(joined.toString('ascii', 0, 4)).toBe('RIFF');
    expect(joined.readUInt32LE(40)).toBe(10);
    expect(joined.length).toBe(44 + 10);
    expect(joined.readInt16LE(44)).toBe(1);
    expect(joined.readInt16LE(44 + 8)).toBe(5);
  });

  it('fails closed on mismatched formats and non-WAV input', () => {
    expect(() => concatWavBuffers([wavFixture([1]), wavFixture([2], 16000)])).toThrow(/mismatched WAV formats/);
    expect(() => concatWavBuffers([Buffer.from('not a wav')])).toThrow(/not a WAV/);
    expect(() => concatWavBuffers([])).toThrow(/no WAV buffers/);
  });
});

describe('OpenAiCompatibleTtsProvider (#258 slice 7)', () => {
  it('posts the speech contract and passes native Ogg Opus through untouched', async () => {
    const { provider, calls, transcodes } = providerWith(async () =>
      new Response(new Uint8Array(oggOpusFixture('native')), { status: 200, headers: { 'content-type': 'audio/ogg' } }));
    const audio = await provider.synthesizeVoice('أهلاً بك *يا فندم* ||| تحت أمرك');
    expect(audio.toString()).toBe('OggSnative');
    expect(transcodes.length).toBe(0);
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe('https://api.example.com/v1/audio/speech');
    expect(calls[0]?.init.redirect).toBe('error');
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${fixtureKey}`);
    const body = parseRequestBody(calls[0]?.init ?? {});
    expect(body.model).toBe('tts-fixture-1');
    expect(body.voice).toBe('alloy');
    expect(body.response_format).toBe('opus');
    expect(String(body.input)).toContain('أهلاً بك يا فندم');
    expect(String(body.input)).not.toContain('|||');
    expect(String(body.input)).not.toContain('*');
  });

  it('transcodes non-Opus formats through the media pipeline', async () => {
    const { provider, transcodes } = providerWith(async () =>
      new Response(new Uint8Array(wavFixture([7, 8])), { status: 200, headers: { 'content-type': 'audio/wav' } }),
    { ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' });
    const audio = await provider.synthesizeVoice('مرحبا');
    expect(audio.toString()).toBe('OggStranscoded');
    expect(transcodes.length).toBe(1);
    expect(transcodes[0]?.toString('ascii', 0, 4)).toBe('RIFF');
  });

  it('validates voice and model selection against the configured catalog', async () => {
    const { provider, calls } = providerWith(async () =>
      new Response(new Uint8Array(oggOpusFixture('x')), { status: 200, headers: { 'content-type': 'audio/ogg' } }));
    await provider.synthesizeVoice('مرحبا', 'nova');
    await provider.synthesizeVoice('مرحبا', 'Kore'); // Google-era persona voice never reaches the wire
    await provider.synthesizeVoice('مرحبا', {
      id: 'p1', name: 'P', voice: 'echo', model: 'gemini-3.8-flash-tts', style: 'warm and calm', enabled: true,
    });
    const bodies = calls.map((call) => parseRequestBody(call.init));
    expect(bodies[0]?.voice).toBe('nova');
    expect(bodies[1]?.voice).toBe('alloy');
    expect(bodies[2]?.voice).toBe('echo');
    expect(bodies[2]?.model).toBe('tts-fixture-1');
    expect(bodies[2]?.instructions).toBe('warm and calm');
  });

  it('chunks oversized text, concatenates WAV, and transcodes once', async () => {
    let index = 0;
    const { provider, calls, transcodes } = providerWith(async () => {
      index++;
      return new Response(new Uint8Array(wavFixture([index])), { status: 200, headers: { 'content-type': 'audio/wav' } });
    }, { ...baseEnv, OPENAI_COMPATIBLE_TTS_MAX_CHARS: '100' });
    const text = `${'أ'.repeat(60)}. ${'ب'.repeat(60)}. ${'ج'.repeat(60)}.`;
    const audio = await provider.synthesizeVoice(text);
    expect(audio.toString()).toBe('OggStranscoded');
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      const body = parseRequestBody(call.init);
      expect(String(body.input).length).toBeLessThanOrEqual(100);
      expect(body.response_format).toBe('wav');
    }
    expect(transcodes.length).toBe(1);
    expect(transcodes[0]?.readUInt32LE(40)).toBe(calls.length * 2);
  });

  it('refuses text that cleans to nothing', async () => {
    const { provider, calls } = providerWith(async () => new Response('x', { status: 200 }));
    await rejects(provider.synthesizeVoice('***'), /No synthesizable text/);
    expect(calls.length).toBe(0);
  });

  it('scrubs the API key from upstream errors and honors Retry-After', async () => {
    const { provider } = providerWith(async () =>
      new Response(JSON.stringify({ error: { message: `rate limited for ${fixtureKey}` } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '7' },
      }));
    let caught: unknown;
    try { await provider.synthesizeVoice('مرحبا'); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(OpenAiTtsError);
    if (!(caught instanceof OpenAiTtsError)) throw new Error('expected OpenAiTtsError');
    expect(caught.status).toBe(429);
    expect(caught.retryAfterMs).toBe(7000);
    expect(caught.message).not.toContain(fixtureKey);
    expect(caught.message).toContain('[redacted]');
  });

  it('classifies transport failures as 503 and propagates aborts', async () => {
    const down = providerWith(async () => { throw new Error('socket reset'); });
    let caught: unknown;
    try { await down.provider.synthesizeVoice('مرحبا'); } catch (err) { caught = err; }
    if (!(caught instanceof OpenAiTtsError)) throw new Error('expected OpenAiTtsError');
    expect(caught.status).toBe(503);

    const aborted = providerWith(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    await rejects(aborted.provider.synthesizeVoice('مرحبا'), /aborted/);
  });

  it('fails closed on empty, oversized, and non-audio responses', async () => {
    const empty = providerWith(async () => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'audio/ogg' } }));
    await rejects(empty.provider.synthesizeVoice('مرحبا'), /returned no audio/);

    const json = providerWith(async () =>
      new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await rejects(json.provider.synthesizeVoice('مرحبا'), /non-audio response/);

    const oversized = providerWith(async () =>
      new Response(new Uint8Array(oggOpusFixture('x')), { status: 200, headers: { 'content-type': 'audio/ogg', 'content-length': '999999999' } }));
    await rejects(oversized.provider.synthesizeVoice('مرحبا'), /exceeded/);
  });

  // Real-binary integration: canonical CI installs ffmpeg (ci.yml/lint-gate.yml), but the
  // Sonar macOS job does not — skip there like the cwebp sticker test. Production stays fail-closed.
  it.skipIf(!Bun.which('ffmpeg'))('transcodes WAV to real Ogg Opus through the ffmpeg pipeline', async () => {
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({ ...baseEnv, OPENAI_COMPATIBLE_TTS_FORMAT: 'wav' }),
      {
        transport: async () =>
          new Response(new Uint8Array(wavFixture(Array.from({ length: 2400 }, (_, i) => Math.round(8000 * Math.sin(i / 10))))), {
            status: 200,
            headers: { 'content-type': 'audio/wav' },
          }),
      },
    );
    const audio = await provider.synthesizeVoice('مرحبا');
    expect(audio.toString('ascii', 0, 4)).toBe('OggS');
    expect(audio.length).toBeGreaterThan(100);
  });

  it('reports designed voices as a Google-only capability', () => {
    const { provider } = providerWith(async () => new Response('x', { status: 200 }));
    expect(provider.id).toBe('openai-compatible-tts');
    expect(provider.available).toBe(true);
    expect('createDesignedVoice' in provider).toBe(false);
    expect(provider.designedVoiceUnavailableReason).toContain('Google');
  });
});

describe('doctor reports the TTS selection (#258 slice 7)', () => {
  it('passes with the OpenAI-compatible endpoint, model, and key presence only', async () => {
    const report = await runDoctor(doctorProbes({ TTS_PROVIDER: 'openai-compatible', ...baseEnv }));
    const check = report.checks.find((c) => c.id === 'speech-tts');
    expect(check?.level).toBe('pass');
    expect(check?.label).toContain('api.example.com');
    expect(check?.label).toContain('tts-fixture-1');
    expect(JSON.stringify(report.checks)).not.toContain(fixtureKey);
  });

  it('fails loudly on an invalid explicit TTS configuration', async () => {
    const report = await runDoctor(doctorProbes({ TTS_PROVIDER: 'openai-compatible' }));
    const check = report.checks.find((c) => c.id === 'speech-tts');
    expect(check?.level).toBe('fail');
    expect(check?.detail).toContain('OPENAI_COMPATIBLE_TTS_BASE_URL');
  });
});
