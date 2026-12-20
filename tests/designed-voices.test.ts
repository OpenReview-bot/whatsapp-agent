import { rejects } from 'node:assert/strict';
import { describe, expect, it } from 'bun:test';
import {
  assertDesignedVoiceProfilesSavable,
  assertDesignedVoiceUsable,
  DesignedVoiceError,
  isDesignedVoiceId,
  isDesignedVoiceRecord,
} from '../src/domain/designed-voices';
import { OpenAiCompatibleTtsProvider, resolveOpenAiTtsConfig } from '../src/ai/providers/openai-tts';
import { createUnavailableTts } from '../src/ai/providers/speech';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { isVoiceProfile } from '../src/domain/assistant-settings';
import { GeminiClient } from '../src/ai/gemini-client';
import { isRecord } from '../src/ai/response-validation';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { McpToolContext } from '../src/mcp/tool-registry';
import type { DesignedVoiceRecord, VoiceProfile } from '../src/domain/types';

// #258 slice 9: the stored designed-voice contract. A designed voice is a
// durable record (provider, provider voice id, creator, consent
// attestation), never a bare id: synthesis fails closed on unknown,
// unowned, consent-missing, or provider-unsupported designed voices and
// never silently substitutes another voice.

const consent = { attested: true as const, statement: 'synthetic-voice-design-v1' as const, attestedAt: '2026-12-20T00:00:00.000Z' };

function designedRecord(overrides: Partial<DesignedVoiceRecord> = {}): DesignedVoiceRecord {
  return {
    provider: 'google',
    providerVoiceId: 'voice_test-id',
    createdBy: 'owner',
    createdAt: '2026-12-20T00:00:00.000Z',
    consent,
    ...overrides,
  };
}

function catchError(run: () => void): unknown {
  try { run(); } catch (err) { return err; }
  return undefined;
}

function expectDesignedError(run: () => void, code: DesignedVoiceError['code']): void {
  const err = catchError(run);
  if (!(err instanceof DesignedVoiceError)) throw new Error(`Expected DesignedVoiceError(${code}), got ${String(err)}`);
  expect(err.code).toBe(code);
}

/** Builds a profile carrying a runtime-malformed designed record. */
function profileWithDesigned(designed: unknown): VoiceProfile {
  return Object.assign({}, designedProfile(), { designed });
}

function designedProfile(overrides: Partial<VoiceProfile> = {}): VoiceProfile {
  return {
    id: 'designed-1',
    name: 'Designed',
    voice: 'voice_test-id',
    model: 'gemini-3.8-flash-tts',
    style: 'warm',
    enabled: true,
    designed: designedRecord(),
    ...overrides,
  };
}

describe('designed-voice contract core', () => {
  it('recognizes designed voice ids and only them', () => {
    expect(isDesignedVoiceId('voice_test-id')).toBe(true);
    expect(isDesignedVoiceId('voice_ABC123')).toBe(true);
    expect(isDesignedVoiceId('Kore')).toBe(false);
    expect(isDesignedVoiceId('ar-XA-Chirp3-HD-Fenrir')).toBe(false);
    expect(isDesignedVoiceId('voice_')).toBe(false);
    expect(isDesignedVoiceId('voice_has space')).toBe(false);
  });

  it('validates durable records strictly', () => {
    expect(isDesignedVoiceRecord(designedRecord())).toBe(true);
    expect(isDesignedVoiceRecord({ ...designedRecord(), provider: 'openai-compatible' })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), consent: { attested: false, statement: 'synthetic-voice-design-v1', attestedAt: consent.attestedAt } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), extra: true })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), providerVoiceId: 'Kore' })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), createdAt: 'not-a-date' })).toBe(false);
  });

  it('refuses an unowned designed voice with a typed error', () => {
    expectDesignedError(() => assertDesignedVoiceUsable('voice_unknown', undefined, 'google-tts'), 'unowned_voice');
  });

  it('refuses a designed voice whose record lacks consent', () => {
    const profile = profileWithDesigned({ ...designedRecord(), consent: undefined });
    expectDesignedError(() => assertDesignedVoiceUsable(profile.voice, profile, 'google-tts'), 'consent_missing');
  });

  it('refuses a designed voice on a provider without stored-voice support', () => {
    expectDesignedError(() => assertDesignedVoiceUsable('voice_test-id', designedProfile(), 'openai-compatible-tts'), 'provider_unsupported');
  });

  it('accepts an owned, consented designed voice on its own provider and preset voices anywhere', () => {
    expect(() => assertDesignedVoiceUsable('voice_test-id', designedProfile(), 'google-tts')).not.toThrow();
    expect(() => assertDesignedVoiceUsable('Kore', undefined, 'openai-compatible-tts')).not.toThrow();
  });

  it('save enforcement: designed voices need a matching consented record', () => {
    expect(() => assertDesignedVoiceProfilesSavable([designedProfile()])).not.toThrow();
    expect(() => assertDesignedVoiceProfilesSavable([{ ...designedProfile(), designed: undefined }])).toThrow(DesignedVoiceError);
    expect(() => assertDesignedVoiceProfilesSavable([designedProfile({ voice: 'voice_other' })])).toThrow(/does not match/);
    expect(() => assertDesignedVoiceProfilesSavable([{ id: 'p', name: 'P', voice: 'Kore', model: 'gemini-3.8-flash-tts', style: '', enabled: true }])).not.toThrow();
  });

  it('profile validation accepts a consented designed record and rejects malformed ones', () => {
    expect(isVoiceProfile(designedProfile())).toBe(true);
    expect(isVoiceProfile({ ...designedProfile(), designed: { ...designedRecord(), providerVoiceId: 'voice_other' } })).toBe(false);
    // Legacy profiles (pre-contract) still decode so stored personas load;
    // synthesis and save enforcement refuse them until attested.
    expect(isVoiceProfile({ ...designedProfile(), designed: undefined })).toBe(true);
  });
});

function googleSynth() {
    const requests: Array<{ url: string; body: unknown }> = [];
    const synth = new VoiceSynthesizer({
      streaming: false,
      authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
      transcode: async (input) => input,
      fetcher: async (url, init) => {
        if (url.includes('/voices')) return Response.json({ id: 'voice_test-id' });
        requests.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
        const wav = Buffer.alloc(44);
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: wav.toString('base64') } }] } }] });
      },
    });
  return { synth, requests };
}

describe('Google synthesizer designed-voice enforcement', () => {
  it('creates a designed voice only with a consent attestation and returns the durable record', async () => {
    const { synth } = googleSynth();
    const record = await synth.createDesignedVoice('Ahmed', 'Warm Egyptian voice', undefined, { attested: true, createdBy: 'owner' });
    expect(record.provider).toBe('google');
    expect(record.providerVoiceId).toBe('voice_test-id');
    expect(record.createdBy).toBe('owner');
    expect(record.consent.attested).toBe(true);
    expect(record.consent.statement).toBe('synthetic-voice-design-v1');
    expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
    const parsedConsent: unknown = JSON.parse('{"attested":false}');
    if (!isRecord(parsedConsent)) throw new Error('Expected a consent object');
    const refusedConsent = Object.assign({ attested: true as const, createdBy: 'owner' as const }, parsedConsent);
    await rejects(synth.createDesignedVoice('Ahmed', 'Warm', undefined, refusedConsent), /consent/i);
  });

  it('refuses a bare designed voice id with no ownership record', async () => {
    const { synth, requests } = googleSynth();
    await rejects(synth.synthesizeVoice('Hello', 'voice_unowned'), /unowned|no stored designed-voice record/i);
    expect(requests).toHaveLength(0);
  });

  it('speaks with an owned consented designed voice', async () => {
    const { synth, requests } = googleSynth();
    const audio = await synth.synthesizeVoice('Hello', designedProfile());
    expect(audio.length).toBeGreaterThan(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      generationConfig: { speechConfig: { voiceConfig: { voice: 'voice_test-id' } } },
    });
  });

  it('refuses a designed profile whose consent was stripped', async () => {
    const { synth, requests } = googleSynth();
    const profile = profileWithDesigned({ ...designedRecord(), consent: undefined });
    await rejects(synth.synthesizeVoice('Hello', profile), /consent/i);
    expect(requests).toHaveLength(0);
  });

  it('reports stored-voice support truthfully', () => {
    expect(new VoiceSynthesizer().storedVoices).toBe(true);
    expect(createUnavailableTts('down').storedVoices).toBe(false);
  });
});

describe('MCP designed-voice creation', () => {
  it('requires the consent attestation and returns the durable record', async () => {
    const { settingsTools } = await import('../src/mcp/tools/settings');
    const tool = settingsTools.find((t) => t.name === 'whatsapp_create_designed_voice');
    if (!tool) throw new Error('designed-voice MCP tool missing');
    const synth = new VoiceSynthesizer({
      authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
      fetcher: async () => Response.json({ id: 'voice_mcp-id' }),
    });
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) });
    const ctx: McpToolContext = { memoryStore, moderatorAgent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents, voiceSynthesizer: synth };
    await rejects(tool.handler({ name: 'Ahmed', description: 'Warm' }, ctx), /consentAttested/);
    const result: unknown = await tool.handler({ name: 'Ahmed', description: 'Warm', consentAttested: true }, ctx);
    expect(result).toMatchObject({ success: true, voiceId: 'voice_mcp-id', designed: { provider: 'google', createdBy: 'mcp', consent: { attested: true } } });
    memoryStore.close();
  });
});

describe('OpenAI-compatible TTS designed-voice refusal', () => {
  it('refuses designed voices typed instead of silently substituting the default', async () => {
    let transportCalls = 0;
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({
        OPENAI_COMPATIBLE_TTS_BASE_URL: 'https://api.example.com/v1',
        OPENAI_COMPATIBLE_TTS_API_KEY: ['fixture', 'tts', 'key'].join('-'),
        OPENAI_COMPATIBLE_TTS_MODEL: 'tts-fixture-1',
        TTS_STREAMING: 'false',
      }),
      {
        transport: async () => { transportCalls++; return new Response(Buffer.from('OggS'), { headers: { 'content-type': 'audio/ogg' } }); },
        transcode: async (input) => input,
      },
    );
    expect(provider.storedVoices).toBe(false);
    await rejects(provider.synthesizeVoice('Hello', designedProfile()), /stored designed voices|designed voices/i);
    await rejects(provider.synthesizeVoice('Hello', 'voice_unowned'), /stored designed voices|designed voices/i);
    expect(transportCalls).toBe(0);
    // Catalog voices still speak.
    await provider.synthesizeVoice('Hello', 'alloy');
    expect(transportCalls).toBe(1);
  });
});
