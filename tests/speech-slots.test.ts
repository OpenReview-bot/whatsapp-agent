import { describe, expect, it } from 'bun:test';
import { AudioTranscriber } from '../src/ai/audio-transcriber';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import {
  createTranscriptionProvider,
  createTtsProvider,
  TranscriptionUnavailableError,
  TtsUnavailableError,
  type TtsProvider,
} from '../src/ai/providers/speech';
import { userTextMessage, type LlmCapabilities } from '../src/ai/providers/llm-provider';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';

/**
 * #258 slice 3: transcription and TTS capability slots. Availability is
 * derived from what the runtime can actually do — never from a stub — and
 * an unavailable slot refuses with a typed error naming the reason.
 */
const noAudio: LlmCapabilities = {
  toolCalling: true, jsonSchema: true, multimodal: true,
  groundedSearch: false, thinking: true, audioTranscription: false, draftGeneration: true,
};

describe('Transcription slot (#258 slice 3)', () => {
  it('transcribes through an audio-capable provider and parses the structured reply', async () => {
    const models: string[] = [];
    const provider = createFakeLlmProvider(async (messages, options) => {
      models.push(options.model ?? '');
      expect(messages[0]?.parts[0]).toEqual({ type: 'media', mimeType: 'audio/ogg; codecs=opus', data: 'QUJD' });
      return { text: JSON.stringify({ transcription: 'عايز أحجز', summary: 'حجز', language: 'مصري' }), toolCalls: [] };
    });
    const slot = createTranscriptionProvider(provider);
    expect(slot.available).toBe(true);
    const result = await slot.transcribe(Buffer.from('ABC'), 'audio/ogg; codecs=opus');
    expect(result).toEqual({ transcription: 'عايز أحجز', summary: 'حجز', languageDetected: 'مصري' });
    expect(models).toEqual([provider.models.purposes.transcription]);
  });

  it('falls back to the transcription fallback model on transient failure, never on auth', async () => {
    const models: string[] = [];
    const flaky = createFakeLlmProvider(async (_messages, options) => {
      models.push(options.model ?? '');
      if (models.length === 1) throw Object.assign(new Error('rate limited'), { status: 429 });
      return { text: 'recovered transcript', toolCalls: [] };
    });
    const slot = createTranscriptionProvider(flaky);
    const result = await slot.transcribe(Buffer.from('ABC'));
    expect(result.transcription).toBe('recovered transcript');
    expect(models).toEqual([flaky.models.purposes.transcription, flaky.models.purposes.transcriptionFallback]);

    const authModels: string[] = [];
    const denied = createFakeLlmProvider(async (_messages, options) => {
      authModels.push(options.model ?? '');
      throw Object.assign(new Error('denied'), { status: 401 });
    });
    let caught: unknown;
    try { await createTranscriptionProvider(denied).transcribe(Buffer.from('ABC')); } catch (err) { caught = err; }
    expect(caught instanceof Error && 'status' in caught ? caught.status : undefined).toBe(401);
    expect(authModels).toHaveLength(1);
  });

  it('reports unavailable and refuses honestly when the provider cannot take audio', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: 'never', toolCalls: [] }), { id: 'claude', capabilities: noAudio });
    const slot = createTranscriptionProvider(provider);
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('claude');
    let caught: unknown;
    try { await slot.transcribe(Buffer.from('ABC')); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TranscriptionUnavailableError);

    // The AudioTranscriber facade every transport already consumes keeps
    // its shape and surfaces the same typed refusal.
    const transcriber = new AudioTranscriber(provider);
    expect(transcriber.available).toBe(false);
    caught = undefined;
    try { await transcriber.transcribeAudio(Buffer.from('ABC')); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TranscriptionUnavailableError);
  });

  it('keeps AudioTranscriber working end-to-end for an audio-capable provider', async () => {
    const provider = createFakeLlmProvider(async () => ({ text: 'نص صوتي', toolCalls: [] }));
    const transcriber = new AudioTranscriber(provider);
    expect(transcriber.available).toBe(true);
    expect(await transcriber.transcribeAudio(Buffer.from('ABC'))).toEqual({ transcription: 'نص صوتي' });
  });
});

describe('TTS slot (#258 slice 3)', () => {
  const fakeGoogle: TtsProvider = {
    id: 'google-tts',
    available: true,
    streamingSynthesis: true,
    storedVoices: true,
    voiceCloning: true,
    async synthesizeVoice(text: string) { return Buffer.from(`audio:${text}`); },
    async createDesignedVoice() { return { provider: 'google' as const, providerVoiceId: 'voice_fixture', createdBy: 'owner' as const, createdAt: '2026-12-20T00:00:00.000Z', consent: { attested: true as const, statement: 'synthetic-voice-design-v1' as const, attestedAt: '2026-12-20T00:00:00.000Z' } }; },
  };

  it('is unavailable with a typed refusal when the Google credential route has no key', async () => {
    const slot = createTtsProvider({ geminiProvider: 'api_key', geminiApiKey: undefined, createGoogleTts: () => fakeGoogle });
    expect(slot.available).toBe(false);
    expect(slot.unavailableReason).toContain('GEMINI_API_KEY');
    let caught: unknown;
    try { await slot.synthesizeVoice('مرحبا'); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TtsUnavailableError);
    expect('createDesignedVoice' in slot).toBe(false);
  });

  it('delegates to the Google synthesizer when credentials are configured', async () => {
    const slot = createTtsProvider({ geminiProvider: 'api_key', geminiApiKey: 'fixture', createGoogleTts: () => fakeGoogle });
    expect(slot.available).toBe(true);
    expect(slot.id).toBe('google-tts');
    expect((await slot.synthesizeVoice('مرحبا')).toString()).toBe('audio:مرحبا');
    expect((await slot.createDesignedVoice?.('name', 'desc', undefined, { attested: true, createdBy: 'owner' }))?.providerVoiceId).toBe('voice_fixture');

    const vertex = createTtsProvider({ geminiProvider: 'vertex', createGoogleTts: () => fakeGoogle });
    expect(vertex.available).toBe(true);
  });

  it('VoiceSynthesizer itself satisfies the TtsProvider shape', () => {
    const synth: TtsProvider = new VoiceSynthesizer({ provider: 'api_key', apiKey: 'fixture' });
    expect(synth.id).toBe('google-tts');
    expect(synth.available).toBe(true);
    expect(typeof synth.createDesignedVoice).toBe('function');
  });
});

describe('speech slots never fabricate output (#258 slice 3)', () => {
  it('an unavailable transcription slot does not call the provider', async () => {
    let calls = 0;
    const provider = createFakeLlmProvider(async () => { calls++; return { text: 'x', toolCalls: [] }; }, { id: 'openai-compatible', capabilities: noAudio });
    const slot = createTranscriptionProvider(provider);
    let caught: unknown;
    try { await slot.transcribe(Buffer.from('ABC')); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TranscriptionUnavailableError);
    expect(calls).toBe(0);
    // Sanity: the same provider still answers ordinary text turns.
    const reply = await provider.generate([userTextMessage('hi')]);
    expect(reply.text).toBe('x');
  });
});
