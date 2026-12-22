import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import {
  assertCloneConsent,
  assertDesignedVoiceProfilesSavable,
  buildClonedVoiceRecord,
  CLONE_VOICE_CONSENT_STATEMENT,
  DesignedVoiceError,
  isDesignedVoiceRecord,
  revokeDesignedVoiceConsent,
  syntheticAudioDisclosure,
  validateCloneSamples,
} from '../src/domain/designed-voices';
import { deleteDesignedVoiceLifecycle, listDesignedVoices } from '../src/ai/designed-voice-lifecycle';
import { OpenAiCompatibleTtsProvider, resolveOpenAiTtsConfig } from '../src/ai/providers/openai-tts';
import { createUnavailableTts } from '../src/ai/providers/speech';
import { VoiceCreationError, VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { isVoiceProfile } from '../src/domain/assistant-settings';
import { GeminiClient } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { McpToolContext } from '../src/mcp/tool-registry';
import type { DesignedVoiceRecord, VoiceProfile } from '../src/domain/types';

// #258 slice 13: voice cloning from samples behind a strict consent gate.
// Cloning is replication of a real person's voice, so it carries its own
// consent statement (voice-clone-consent-v1), sample provenance (hashes
// only — raw samples are never retained at rest), provider-side consent
// verification (the Voices API requires a consent recording from the same
// speaker), and the slice-9/10 lifecycle (revoke/delete/erasure).

/** Builds a WAV buffer: PCM16, mono, 24 kHz unless overridden. */
function wav(seconds: number, overrides: { channels?: number; sampleRate?: number; bitsPerSample?: number; audioFormat?: number } = {}): Buffer {
  const channels = overrides.channels ?? 1;
  const sampleRate = overrides.sampleRate ?? 24000;
  const bitsPerSample = overrides.bitsPerSample ?? 16;
  const audioFormat = overrides.audioFormat ?? 1;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const dataBytes = Math.floor(seconds * byteRate);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const sourceSample = wav(30);
const consentSample = wav(10);

function clonedRecord(): DesignedVoiceRecord {
  return buildClonedVoiceRecord(
    'voice_clone-id',
    { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' },
    { sourceAudio: sourceSample, consentAudio: consentSample },
    new Date('2026-12-20T00:00:00.000Z'),
  );
}

function clonedProfile(overrides: Partial<VoiceProfile> = {}): VoiceProfile {
  return {
    id: 'cloned-1',
    name: 'Cloned',
    voice: 'voice_clone-id',
    model: 'gemini-3.8-flash-tts',
    style: 'natural',
    enabled: true,
    designed: clonedRecord(),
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

describe('clone sample validation', () => {
  it('accepts bounded WAV PCM16 mono 24kHz source and consent samples', () => {
    const validated = validateCloneSamples({ sourceAudio: sourceSample, consentAudio: consentSample });
    expect(validated.source.durationSeconds).toBeCloseTo(30, 0);
    expect(validated.consent.durationSeconds).toBeCloseTo(10, 0);
    expect(validated.source.sha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
    expect(validated.consent.sha256).toBe(createHash('sha256').update(consentSample).digest('hex'));
  });

  it('refuses non-WAV, stereo, wrong-rate, and non-PCM samples typed', () => {
    expectDesignedError(() => validateCloneSamples({ sourceAudio: Buffer.from('OggS not a wav'), consentAudio: consentSample }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: wav(30, { channels: 2 }), consentAudio: consentSample }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: wav(30, { sampleRate: 16000 }), consentAudio: consentSample }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: wav(30, { audioFormat: 3 }), consentAudio: consentSample }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: sourceSample, consentAudio: wav(10, { bitsPerSample: 8 }) }), 'sample_invalid');
  });

  it('refuses too-short and oversized samples typed', () => {
    expectDesignedError(() => validateCloneSamples({ sourceAudio: wav(5), consentAudio: consentSample }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: sourceSample, consentAudio: wav(1) }), 'sample_invalid');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: wav(180), consentAudio: consentSample }), 'sample_too_large');
    expectDesignedError(() => validateCloneSamples({ sourceAudio: sourceSample, consentAudio: wav(90) }), 'sample_too_large');
  });

  it('refuses truncated WAV data', () => {
    const truncated = Buffer.from(sourceSample.subarray(0, 100));
    expectDesignedError(() => validateCloneSamples({ sourceAudio: truncated, consentAudio: consentSample }), 'sample_invalid');
  });
});

describe('clone consent gate', () => {
  it('requires the clone attestation before anything else', () => {
    expectDesignedError(() => assertCloneConsent(undefined), 'clone_consent_missing');
    const unattested = Object.assign(
      { attested: true as const, createdBy: 'owner' as const, sampleOwnership: 'own_voice' as const },
      { attested: false },
    );
    expectDesignedError(() => assertCloneConsent(unattested), 'clone_consent_missing');
  });

  it('refuses third-party samples without donor consent', () => {
    expectDesignedError(
      () => assertCloneConsent({ attested: true, createdBy: 'owner', sampleOwnership: 'consented_donor' }),
      'clone_consent_missing',
    );
    expect(() => assertCloneConsent({ attested: true, createdBy: 'owner', sampleOwnership: 'consented_donor', donorConsentAttested: true })).not.toThrow();
    expect(() => assertCloneConsent({ attested: true, createdBy: 'mcp', sampleOwnership: 'own_voice' })).not.toThrow();
  });
});

describe('cloned-voice record contract', () => {
  it('builds a durable record with the clone consent statement and hash-only provenance', () => {
    const record = clonedRecord();
    expect(record.consent.statement).toBe(CLONE_VOICE_CONSENT_STATEMENT);
    expect(record.consent.statement).toBe('voice-clone-consent-v1');
    expect(record.clone?.sampleOwnership).toBe('own_voice');
    expect(record.clone?.sourceAudioSha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
    expect(record.clone?.consentAudioSha256).toBe(createHash('sha256').update(consentSample).digest('hex'));
    expect(record.clone?.samplesRetained).toBe(false);
    expect(record.clone?.consentVerifiedByProvider).toBe(true);
    expect(isDesignedVoiceRecord(record)).toBe(true);
    expect(isVoiceProfile(clonedProfile())).toBe(true);
  });

  it('refuses cross-statement records fail-closed', () => {
    const record = clonedRecord();
    // A cloned voice carrying the design statement never consented to cloning.
    expect(isDesignedVoiceRecord({ ...record, consent: { ...record.consent, statement: 'synthetic-voice-design-v1' } })).toBe(false);
    // A designed voice carrying the clone statement without provenance is not a clone record.
    const designed = { provider: 'google', providerVoiceId: 'voice_clone-id', createdBy: 'owner', createdAt: record.createdAt, consent: record.consent };
    expect(isDesignedVoiceRecord(designed)).toBe(false);
    // Provenance claiming retained samples is refused: there is no safe sample store.
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, samplesRetained: true } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, sourceAudioSha256: 'not-a-hash' } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, sampleOwnership: 'stranger' } })).toBe(false);
  });

  it('save gate accepts a cloned profile and refuses a statement-stripped one', () => {
    expect(() => assertDesignedVoiceProfilesSavable([clonedProfile()])).not.toThrow();
    const stripped = clonedProfile({ designed: { ...clonedRecord(), consent: { attested: true, statement: 'synthetic-voice-design-v1', attestedAt: '2026-12-20T00:00:00.000Z' } } });
    expectDesignedError(() => assertDesignedVoiceProfilesSavable([stripped]), 'consent_missing');
  });

  it('names synthetic-audio disclosure metadata for cloned and designed voices', () => {
    const disclosure = syntheticAudioDisclosure(clonedProfile());
    expect(disclosure).toMatchObject({ synthetic: true, origin: 'cloned', voiceId: 'voice_clone-id', consentStatement: 'voice-clone-consent-v1' });
    expect(syntheticAudioDisclosure({ ...clonedProfile(), designed: undefined })).toBeUndefined();
    expect(syntheticAudioDisclosure(undefined)).toBeUndefined();
  });
});

function googleSynth() {
  const requests: Array<{ url: string; body: unknown }> = [];
  const transcodeMetadata: unknown[] = [];
  const synth = new VoiceSynthesizer({
    streaming: false,
    authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
    transcode: async (input, metadata) => { transcodeMetadata.push(metadata); return input; },
    fetcher: async (url, init) => {
      if (url.includes('/voices')) {
        requests.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
        return Response.json({ id: 'voice_clone-id' });
      }
      requests.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
      const wavBuf = Buffer.alloc(44);
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: wavBuf.toString('base64') } }] } }] });
    },
  });
  return { synth, requests, transcodeMetadata };
}

describe('Google voice cloning', () => {
  it('clones via VOICE_TYPE_REPLICATED with source and consent audio', async () => {
    const { synth, requests } = googleSynth();
    const record = await synth.cloneVoiceFromSamples('My Voice', { sourceAudio: sourceSample, consentAudio: consentSample }, { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' });
    expect(record.providerVoiceId).toBe('voice_clone-id');
    expect(record.consent.statement).toBe('voice-clone-consent-v1');
    expect(record.clone?.uploadedBy).toBe('owner');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/voices');
    expect(requests[0]?.body).toEqual({
      store: true,
      voice: {
        type: 'VOICE_TYPE_REPLICATED',
        displayName: 'My Voice',
        replicated: {
          source_audio: { mime_type: 'audio/wav', data: sourceSample.toString('base64') },
          consent_audio: { mime_type: 'audio/wav', data: consentSample.toString('base64') },
        },
      },
    });
  });

  it('refuses missing consent and invalid samples with zero provider calls', async () => {
    const { synth, requests } = googleSynth();
    await rejects(synth.cloneVoiceFromSamples('X', { sourceAudio: sourceSample, consentAudio: consentSample }, undefined), /consent/i);
    await rejects(synth.cloneVoiceFromSamples('X', { sourceAudio: sourceSample, consentAudio: consentSample }, { attested: true, createdBy: 'owner', sampleOwnership: 'consented_donor' }), /consent/i);
    await rejects(synth.cloneVoiceFromSamples('X', { sourceAudio: Buffer.from('nope'), consentAudio: consentSample }, { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' }), /sample/i);
    expect(requests).toHaveLength(0);
  });

  it('surfaces provider quota failure typed and never retries the billable create', async () => {
    let calls = 0;
    const synth = new VoiceSynthesizer({
      authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
      fetcher: async () => { calls++; return new Response('quota', { status: 429 }); },
    });
    await rejects(
      synth.cloneVoiceFromSamples('X', { sourceAudio: sourceSample, consentAudio: consentSample }, { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' }),
      (err: unknown) => err instanceof VoiceCreationError && err.status === 429,
    );
    expect(calls).toBe(1);
  });

  it('speaks with a cloned voice and tags the audio as synthetic', async () => {
    const { synth, requests, transcodeMetadata } = googleSynth();
    const audio = await synth.synthesizeVoice('Hello', clonedProfile());
    expect(audio.length).toBeGreaterThan(0);
    expect(requests[0]?.body).toMatchObject({ generationConfig: { speechConfig: { voiceConfig: { voice: 'voice_clone-id' } } } });
    expect(transcodeMetadata).toHaveLength(1);
    expect(transcodeMetadata[0]).toMatchObject({ synthetic: true, origin: 'cloned', voiceId: 'voice_clone-id' });
  });

  it('refuses to speak after clone consent revocation with zero provider calls', async () => {
    const { synth, requests } = googleSynth();
    const revoked = clonedProfile({ designed: revokeDesignedVoiceConsent(clonedRecord(), 'owner') });
    await rejects(synth.synthesizeVoice('Hello', revoked), /revoked/i);
    expect(requests).toHaveLength(0);
  });

  it('reports cloning support truthfully', () => {
    expect(new VoiceSynthesizer().voiceCloning).toBe(true);
    expect(createUnavailableTts('down').voiceCloning).toBe(false);
    expect('cloneVoiceFromSamples' in createUnavailableTts('down')).toBe(false);
  });
});

function agentWithClonedProfile() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  agent.updateSettings({ persona: { voiceProfiles: [clonedProfile()] } });
  return { agent, memoryStore };
}

describe('cloned-voice lifecycle inheritance', () => {

  it('lists cloned voices with origin and provenance', () => {
    const { agent, memoryStore } = agentWithClonedProfile();
    const voices = listDesignedVoices({ agent });
    expect(voices).toHaveLength(1);
    expect(voices[0]).toMatchObject({ voiceId: 'voice_clone-id', origin: 'cloned', state: 'active' });
    expect(voices[0]?.clone?.sourceAudioSha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
    expect(voices[0]?.clone?.samplesRetained).toBe(false);
    memoryStore.close();
  });

  it('erasure removes the profile and its sample provenance once provider deletion confirms', async () => {
    const { agent, memoryStore } = agentWithClonedProfile();
    const tts = new VoiceSynthesizer({
      authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
      fetcher: async () => new Response(null, { status: 200 }),
    });
    const outcome = await deleteDesignedVoiceLifecycle({ agent, tts }, 'voice_clone-id', { by: 'owner', erase: true });
    expect(outcome.state).toBe('deleted');
    expect(outcome.local).toBe('erased');
    expect(outcome.sampleErasure).toBe('not_retained');
    expect(agent.getPersona().voiceProfiles ?? []).toHaveLength(0);
    memoryStore.close();
  });

  it('keeps provenance visible on a pending provider deletion', async () => {
    const { agent, memoryStore } = agentWithClonedProfile();
    const outcome = await deleteDesignedVoiceLifecycle({ agent }, 'voice_clone-id', { by: 'owner', erase: true });
    expect(outcome.state).toBe('provider_delete_failed');
    expect(outcome.erasurePending).toBe(true);
    expect(outcome.sampleErasure).toBe('not_retained');
    expect(outcome.profile?.designed?.clone?.sourceAudioSha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
    memoryStore.close();
  });
});

describe('MCP voice cloning', () => {
  it('requires clone consent and returns the durable record', async () => {
    const { settingsTools } = await import('../src/mcp/tools/settings');
    const tool = settingsTools.find((t) => t.name === 'whatsapp_clone_voice');
    if (!tool) throw new Error('clone MCP tool missing');
    const synth = new VoiceSynthesizer({
      authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
      fetcher: async () => Response.json({ id: 'voice_mcp-clone' }),
    });
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) });
    const ctx: McpToolContext = { memoryStore, moderatorAgent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents, voiceSynthesizer: synth };
    const args = { name: 'Mine', sourceAudioBase64: sourceSample.toString('base64'), consentAudioBase64: consentSample.toString('base64'), sampleOwnership: 'own_voice' };
    await rejects(tool.handler(args, ctx), /consentAttested/);
    await rejects(tool.handler({ ...args, consentAttested: true, sampleOwnership: 'consented_donor' }, ctx), /donor/i);
    const result: unknown = await tool.handler({ ...args, consentAttested: true }, ctx);
    expect(result).toMatchObject({ success: true, voiceId: 'voice_mcp-clone', designed: { createdBy: 'mcp', consent: { statement: 'voice-clone-consent-v1' }, clone: { samplesRetained: false } } });
    memoryStore.close();
  });
});

describe('OpenAI-compatible TTS cloning refusal', () => {
  it('reports no cloning contract and refuses cloned voices typed', async () => {
    const provider = new OpenAiCompatibleTtsProvider(
      resolveOpenAiTtsConfig({
        OPENAI_COMPATIBLE_TTS_BASE_URL: 'https://api.example.com/v1',
        OPENAI_COMPATIBLE_TTS_API_KEY: ['fixture', 'tts', 'key'].join('-'),
        OPENAI_COMPATIBLE_TTS_MODEL: 'tts-fixture-1',
        TTS_STREAMING: 'false',
      }),
      { transport: async () => new Response(Buffer.from('OggS'), { headers: { 'content-type': 'audio/ogg' } }), transcode: async (input) => input },
    );
    expect(provider.voiceCloning).toBe(false);
    expect('cloneVoiceFromSamples' in provider).toBe(false);
    expect(provider.cloningUnavailableReason).toMatch(/clon/i);
    await rejects(provider.synthesizeVoice('Hello', clonedProfile()), /stored designed voices|designed voices/i);
  });
});
