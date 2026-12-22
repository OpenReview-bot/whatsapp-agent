import { rejects } from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import {
  assertCloneConsent,
  buildClonedVoiceRecord,
  DesignedVoiceError,
  isDesignedVoiceRecord,
  withSampleRetention,
} from '../src/domain/designed-voices';
import {
  cloneVoiceLifecycle,
  deleteDesignedVoiceLifecycle,
  eraseRetainedSamplesLifecycle,
  recloneDesignedVoiceLifecycle,
  revokeDesignedVoiceLifecycle,
} from '../src/ai/designed-voice-lifecycle';
import { VoiceSampleStore, createVoiceSampleStoreFromEnv, resolveVoiceSampleStoreKey } from '../src/ai/voice-sample-store';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { GeminiClient } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import type { CloneConsentAttestation } from '../src/domain/designed-voices';
import type { VoiceProfile } from '../src/domain/types';

// #258 slice 14: encrypted voice-sample retention + re-clone. Slice 13
// refused retention structurally (samplesRetained:false) because no
// encrypted store existed. This slice adds the store (AES-256-GCM,
// per-owner scoping, bounded expiry), retention consent (donor retention
// needs donor retention consent; legacy records fail closed), and the
// re-clone flow (consent re-checked; revoke/delete destroy samples).

function wav(seconds: number): Buffer {
  const byteRate = 24000 * 2;
  const dataBytes = Math.floor(seconds * byteRate);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const sourceSample = wav(30);
const consentSample = wav(10);
const freshConsentSample = wav(12);
const NOW = new Date('2026-12-20T00:00:00.000Z');
const EXPIRES = '2027-01-19T00:00:00.000Z';

function retainedConsent(overrides: Partial<CloneConsentAttestation> = {}): CloneConsentAttestation {
  return { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice', retainSamples: true, retentionDays: 30, ...overrides };
}

function retainedRecord() {
  const base = buildClonedVoiceRecord('voice_clone-id', retainedConsent(), { sourceAudio: sourceSample, consentAudio: consentSample }, NOW);
  return withSampleRetention(base, retainedConsent(), NOW);
}

function retainedProfile(overrides: Partial<VoiceProfile> = {}): VoiceProfile {
  return {
    id: 'cloned-1', name: 'Cloned', voice: 'voice_clone-id', model: 'gemini-3.8-flash-tts',
    style: 'natural', enabled: true, designed: retainedRecord(), ...overrides,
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

async function expectDesignedRejection(promise: Promise<unknown>, code: DesignedVoiceError['code']): Promise<void> {
  let err: unknown;
  try { await promise; } catch (caught) { err = caught; }
  if (!(err instanceof DesignedVoiceError)) throw new Error(`Expected DesignedVoiceError(${code}), got ${String(err)}`);
  expect(err.code).toBe(code);
}

function makeSampleStore(key: Buffer = randomBytes(32)): VoiceSampleStore {
  return new VoiceSampleStore({ key });
}

describe('retention consent gate', () => {
  it('requires donor retention consent for retained donor clones', () => {
    expectDesignedError(
      () => assertCloneConsent(retainedConsent({ sampleOwnership: 'consented_donor', donorConsentAttested: true })),
      'retention_consent_missing',
    );
    expect(() => assertCloneConsent(retainedConsent({
      sampleOwnership: 'consented_donor', donorConsentAttested: true, donorRetentionConsentAttested: true,
    }))).not.toThrow();
    expect(() => assertCloneConsent(retainedConsent())).not.toThrow();
  });

  it('bounds retention days', () => {
    expectDesignedError(() => assertCloneConsent(retainedConsent({ retentionDays: 0 })), 'retention_consent_missing');
    expectDesignedError(() => assertCloneConsent(retainedConsent({ retentionDays: 366 })), 'retention_consent_missing');
    expectDesignedError(() => assertCloneConsent(retainedConsent({ retentionDays: 1.5 })), 'retention_consent_missing');
    expect(() => assertCloneConsent(retainedConsent({ retentionDays: 365 }))).not.toThrow();
    expect(() => assertCloneConsent({ attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' })).not.toThrow();
  });
});

describe('retained-voice record contract', () => {
  it('stamps retention fields and validates fail-closed', () => {
    const record = retainedRecord();
    expect(record.clone?.samplesRetained).toBe(true);
    expect(record.clone?.retentionConsentAttested).toBe(true);
    expect(record.clone?.retainedAt).toBe(NOW.toISOString());
    expect(record.clone?.retentionExpiresAt).toBe(EXPIRES);
    expect(isDesignedVoiceRecord(record)).toBe(true);
    // Retained without retention consent fields is invalid.
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, retentionConsentAttested: undefined } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, retentionExpiresAt: undefined } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, retentionExpiresAt: NOW.toISOString() } })).toBe(false);
    // Retention fields on a non-retained record are invalid.
    expect(isDesignedVoiceRecord({ ...record, clone: { ...record.clone, samplesRetained: false } })).toBe(false);
    // Donor retention without donor retention consent is invalid.
    const donorBase = buildClonedVoiceRecord('voice_clone-id', retainedConsent({ sampleOwnership: 'consented_donor', donorConsentAttested: true, donorRetentionConsentAttested: true }), { sourceAudio: sourceSample, consentAudio: consentSample }, NOW);
    const donor = withSampleRetention(donorBase, retainedConsent({ sampleOwnership: 'consented_donor', donorConsentAttested: true, donorRetentionConsentAttested: true }), NOW);
    expect(donor.clone?.donorRetentionConsentAttested).toBe(true);
    expect(isDesignedVoiceRecord(donor)).toBe(true);
    expect(isDesignedVoiceRecord({ ...donor, clone: { ...donor.clone, donorRetentionConsentAttested: undefined } })).toBe(false);
  });

  it('legacy non-retained records stay valid', () => {
    const legacy = buildClonedVoiceRecord('voice_clone-id', { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' }, { sourceAudio: sourceSample, consentAudio: consentSample }, NOW);
    expect(legacy.clone?.samplesRetained).toBe(false);
    expect(isDesignedVoiceRecord(legacy)).toBe(true);
  });
});

describe('encrypted voice-sample store', () => {
  it('round-trips samples encrypted at rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-samples-'));
    try {
      const store = new VoiceSampleStore({ directory: dir, key: randomBytes(32) });
      const meta = store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
      expect(meta.expiresAt).toBe(EXPIRES);
      expect(meta.sourceSha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
      const loaded = store.get('owner-a', 'voice_clone-id', NOW);
      expect(loaded.samples.sourceAudio.equals(sourceSample)).toBe(true);
      expect(loaded.samples.consentAudio.equals(consentSample)).toBe(true);
      // Ciphertext on disk never contains the plaintext WAV payload:
      // the stored bytes decode to ciphertext, not to the WAV sample.
      const files = readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith('.json'));
      expect(files.length).toBe(1);
      const [storedFile] = files;
      if (!storedFile) throw new Error('stored sample file missing');
      const raw = readFileSync(join(dir, storedFile), 'utf8');
      expect(raw).not.toContain(sourceSample.toString('base64').slice(0, 64));
      const entry: unknown = JSON.parse(raw);
      if (!entry || typeof entry !== 'object' || !('source' in entry) || !('consent' in entry)) throw new Error('stored entry malformed');
      const { source, consent } = entry;
      if (!source || typeof source !== 'object' || !('data' in source) || typeof source.data !== 'string') throw new Error('stored source malformed');
      if (!consent || typeof consent !== 'object' || !('data' in consent) || typeof consent.data !== 'string') throw new Error('stored consent malformed');
      expect(Buffer.from(source.data, 'base64').subarray(0, 4).toString('ascii')).not.toBe('RIFF');
      expect(Buffer.from(consent.data, 'base64').subarray(0, 4).toString('ascii')).not.toBe('RIFF');
      expect(Buffer.from(source.data, 'base64').equals(sourceSample)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses decryption under the wrong key typed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-samples-'));
    try {
      const store = new VoiceSampleStore({ directory: dir, key: randomBytes(32) });
      store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
      const wrongKey = new VoiceSampleStore({ directory: dir, key: randomBytes(32) });
      expectDesignedError(() => wrongKey.get('owner-a', 'voice_clone-id', NOW), 'samples_corrupt');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('isolates owners: another owner cannot load or erase samples', () => {
    const store = makeSampleStore();
    store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
    expectDesignedError(() => store.get('owner-b', 'voice_clone-id', NOW), 'samples_not_retained');
    expect(store.erase('owner-b', 'voice_clone-id')).toBe(false);
    expect(store.get('owner-a', 'voice_clone-id', NOW).samples.sourceAudio.equals(sourceSample)).toBe(true);
    expect(store.list('owner-b')).toEqual([]);
    expect(store.list('owner-a')).toHaveLength(1);
  });

  it('expires samples: load after expiry purges and refuses typed', () => {
    const store = makeSampleStore();
    store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
    const after = new Date('2027-01-20T00:00:00.000Z');
    expectDesignedError(() => store.get('owner-a', 'voice_clone-id', after), 'samples_expired');
    expect(store.list('owner-a')).toEqual([]);
    expect(store.sweepExpired('owner-a', after)).toBe(0);
  });

  it('erasure destroys the ciphertext', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-samples-'));
    try {
      const store = new VoiceSampleStore({ directory: dir, key: randomBytes(32) });
      store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
      expect(store.erase('owner-a', 'voice_clone-id')).toBe(true);
      expect(store.erase('owner-a', 'voice_clone-id')).toBe(false);
      expectDesignedError(() => store.get('owner-a', 'voice_clone-id', NOW), 'samples_not_retained');
      const files = readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith('.json'));
      expect(files).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('is unavailable without a valid key and refuses typed', () => {
    const store = new VoiceSampleStore({});
    expect(store.available).toBe(false);
    expectDesignedError(() => store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW), 'sample_store_unavailable');
    expect(resolveVoiceSampleStoreKey({})).toBeUndefined();
    expect(resolveVoiceSampleStoreKey({ WA_VOICE_SAMPLE_KEY: 'not-a-key' })).toBeUndefined();
    const key = randomBytes(32);
    expect(resolveVoiceSampleStoreKey({ WA_VOICE_SAMPLE_KEY: key.toString('base64') })?.equals(key)).toBe(true);
    expect(resolveVoiceSampleStoreKey({ WA_VOICE_SAMPLE_KEY: key.toString('hex') })?.equals(key)).toBe(true);
    expect(createVoiceSampleStoreFromEnv({}, ':memory:').available).toBe(false);
    expect(createVoiceSampleStoreFromEnv({ WA_VOICE_SAMPLE_KEY: key.toString('base64') }, ':memory:').available).toBe(true);
  });

  it('reports retention status with nearest expiry', () => {
    const store = makeSampleStore();
    store.put('owner-a', 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
    const status = store.status('owner-a', NOW);
    expect(status.retained).toBe(1);
    expect(status.nearestExpiry).toBe(EXPIRES);
    expect(status.expiredPending).toBe(0);
    expect(store.status('owner-a', new Date('2027-02-01T00:00:00.000Z')).expiredPending).toBe(1);
  });
});

function googleSynth(createdIds: string[] = ['voice_clone-id']) {
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  let createCount = 0;
  const synth = new VoiceSynthesizer({
    streaming: false,
    authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
    transcode: async (input) => input,
    fetcher: async (url, init) => {
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      if (url.includes(':delete')) return new Response(null, { status: 200 });
      if (url.includes('/voices')) {
        const id = createdIds[Math.min(createCount, createdIds.length - 1)] ?? 'voice_clone-id';
        createCount++;
        return Response.json({ id });
      }
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.alloc(44).toString('base64') } }] } }] });
    },
  });
  return { synth, requests };
}

function agentWithRetainedProfile(store: VoiceSampleStore) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  agent.updateSettings({ persona: { voiceProfiles: [retainedProfile()] } });
  store.put(agent.getSettingsScope(), 'voice_clone-id', { sourceAudio: sourceSample, consentAudio: consentSample }, EXPIRES, NOW);
  return { agent, memoryStore };
}

describe('clone with retention lifecycle', () => {
  it('retains samples encrypted and stamps the record', async () => {
    const store = makeSampleStore();
    const { synth, requests } = googleSynth();
    const outcome = await cloneVoiceLifecycle(
      { tts: synth, sampleStore: store, ownerId: 'owner-a' },
      'Mine', { sourceAudio: sourceSample, consentAudio: consentSample }, retainedConsent(), NOW,
    );
    expect(outcome.retention).toBe('retained');
    expect(outcome.designed.clone?.samplesRetained).toBe(true);
    expect(outcome.designed.clone?.retentionExpiresAt).toBe(EXPIRES);
    expect(isDesignedVoiceRecord(outcome.designed)).toBe(true);
    expect(store.get('owner-a', 'voice_clone-id', NOW).samples.sourceAudio.equals(sourceSample)).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('refuses retention without a store before any provider call', async () => {
    const { synth, requests } = googleSynth();
    await expectDesignedRejection(
      cloneVoiceLifecycle({ tts: synth, ownerId: 'owner-a' }, 'Mine', { sourceAudio: sourceSample, consentAudio: consentSample }, retainedConsent(), NOW),
      'sample_store_unavailable',
    );
    await expectDesignedRejection(
      cloneVoiceLifecycle({ tts: synth, sampleStore: new VoiceSampleStore({}), ownerId: 'owner-a' }, 'Mine', { sourceAudio: sourceSample, consentAudio: consentSample }, retainedConsent(), NOW),
      'sample_store_unavailable',
    );
    expect(requests).toHaveLength(0);
  });

  it('clones without retention exactly as slice 13', async () => {
    const { synth } = googleSynth();
    const outcome = await cloneVoiceLifecycle(
      { tts: synth, ownerId: 'owner-a' },
      'Mine', { sourceAudio: sourceSample, consentAudio: consentSample },
      { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' }, NOW,
    );
    expect(outcome.retention).toBe('not_requested');
    expect(outcome.designed.clone?.samplesRetained).toBe(false);
  });
});

describe('re-clone lifecycle', () => {
  it('re-clones from retained samples, re-keys the store, and deletes the old provider voice', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const { synth, requests } = googleSynth(['voice_reclone-id']);
    const outcome = await recloneDesignedVoiceLifecycle(
      { agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner' }, NOW,
    );
    expect(outcome.voiceId).toBe('voice_reclone-id');
    expect(outcome.previousVoiceId).toBe('voice_clone-id');
    expect(outcome.oldProviderDelete).toBe('deleted');
    expect(outcome.profile.voice).toBe('voice_reclone-id');
    expect(outcome.profile.designed?.clone?.samplesRetained).toBe(true);
    expect(outcome.profile.designed?.clone?.retentionExpiresAt).toBe(EXPIRES);
    expect(store.get(agent.getSettingsScope(), 'voice_reclone-id', NOW).samples.sourceAudio.equals(sourceSample)).toBe(true);
    expectDesignedError(() => store.get(agent.getSettingsScope(), 'voice_clone-id', NOW), 'samples_not_retained');
    const create = requests.find((request) => request.method === 'POST');
    expect(create?.body).toMatchObject({ voice: { type: 'VOICE_TYPE_REPLICATED', replicated: { source_audio: { data: sourceSample.toString('base64') } } } });
    memoryStore.close();
  });

  it('re-clones with fresh consent audio and updates the consent hash', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const { synth } = googleSynth(['voice_reclone-id']);
    const outcome = await recloneDesignedVoiceLifecycle(
      { agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner', consentAudio: freshConsentSample }, NOW,
    );
    expect(outcome.profile.designed?.clone?.consentAudioSha256).toBe(createHash('sha256').update(freshConsentSample).digest('hex'));
    expect(outcome.profile.designed?.clone?.sourceAudioSha256).toBe(createHash('sha256').update(sourceSample).digest('hex'));
    expect(store.get(agent.getSettingsScope(), 'voice_reclone-id', NOW).samples.consentAudio.equals(freshConsentSample)).toBe(true);
    memoryStore.close();
  });

  it('refuses re-clone for legacy records without retained samples', async () => {
    const store = makeSampleStore();
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const legacy = buildClonedVoiceRecord('voice_clone-id', { attested: true, createdBy: 'owner', sampleOwnership: 'own_voice' }, { sourceAudio: sourceSample, consentAudio: consentSample }, NOW);
    agent.updateSettings({ persona: { voiceProfiles: [{ ...retainedProfile(), designed: legacy }] } });
    const { synth, requests } = googleSynth(['voice_reclone-id']);
    await expectDesignedRejection(
      recloneDesignedVoiceLifecycle({ agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner' }, NOW),
      'samples_not_retained',
    );
    expect(requests).toHaveLength(0);
    memoryStore.close();
  });

  it('revoke destroys retained samples and blocks re-clone', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const outcome = revokeDesignedVoiceLifecycle({ agent, sampleStore: store }, 'voice_clone-id', 'owner');
    expect(outcome.sampleErasure).toBe('erased');
    expect(outcome.profile.designed?.clone?.samplesRetained).toBe(false);
    expectDesignedError(() => store.get(agent.getSettingsScope(), 'voice_clone-id', NOW), 'samples_not_retained');
    const { synth, requests } = googleSynth(['voice_reclone-id']);
    await expectDesignedRejection(
      recloneDesignedVoiceLifecycle({ agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner' }, NOW),
      'consent_revoked',
    );
    expect(requests).toHaveLength(0);
    memoryStore.close();
  });

  it('expired samples refuse re-clone typed and purge', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const { synth, requests } = googleSynth(['voice_reclone-id']);
    await expectDesignedRejection(
      recloneDesignedVoiceLifecycle({ agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner' }, new Date('2027-02-01T00:00:00.000Z')),
      'samples_expired',
    );
    expect(requests).toHaveLength(0);
    memoryStore.close();
  });
});

describe('sample erasure lifecycle', () => {
  it('erase-samples destroys ciphertext and keeps the voice usable', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const outcome = eraseRetainedSamplesLifecycle({ agent, sampleStore: store }, 'voice_clone-id');
    expect(outcome.sampleErasure).toBe('erased');
    expect(outcome.profile.designed?.clone?.samplesRetained).toBe(false);
    expect(outcome.profile.designed?.clone?.retentionExpiresAt).toBeUndefined();
    expect(outcome.profile.enabled).toBe(true);
    expectDesignedError(() => store.get(agent.getSettingsScope(), 'voice_clone-id', NOW), 'samples_not_retained');
    const again = eraseRetainedSamplesLifecycle({ agent, sampleStore: store }, 'voice_clone-id');
    expect(again.sampleErasure).toBe('not_retained');
    memoryStore.close();
  });

  it('delete destroys retained samples and reports erased', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const { synth } = googleSynth();
    const outcome = await deleteDesignedVoiceLifecycle({ agent, tts: synth, sampleStore: store }, 'voice_clone-id', { by: 'owner', erase: true });
    expect(outcome.state).toBe('deleted');
    expect(outcome.sampleErasure).toBe('erased');
    expectDesignedError(() => store.get(agent.getSettingsScope(), 'voice_clone-id', NOW), 'samples_not_retained');
    memoryStore.close();
  });

  it('pending provider deletion still destroys local samples on erase', async () => {
    const store = makeSampleStore();
    const { agent, memoryStore } = agentWithRetainedProfile(store);
    const outcome = await deleteDesignedVoiceLifecycle({ agent, sampleStore: store }, 'voice_clone-id', { by: 'owner', erase: true });
    expect(outcome.state).toBe('provider_delete_failed');
    expect(outcome.erasurePending).toBe(true);
    expect(outcome.sampleErasure).toBe('erased');
    expect(outcome.profile?.designed?.clone?.samplesRetained).toBe(false);
    memoryStore.close();
  });
});

describe('MCP retention tools', () => {
  it('clones with retention and exposes re-clone + erase-sample tools', async () => {
    const { settingsTools } = await import('../src/mcp/tools/settings');
    const cloneTool = settingsTools.find((t) => t.name === 'whatsapp_clone_voice');
    const recloneTool = settingsTools.find((t) => t.name === 'whatsapp_reclone_voice');
    const eraseTool = settingsTools.find((t) => t.name === 'whatsapp_erase_voice_samples');
    if (!cloneTool || !recloneTool || !eraseTool) throw new Error('retention MCP tools missing');
    const { SendIntentService } = await import('../src/domain/send-intent-service');
    const { WhatsAppSocketClient } = await import('../src/transport/whatsapp-socket');
    const store = makeSampleStore();
    const { synth } = googleSynth(['voice_mcp-clone', 'voice_mcp-reclone']);
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) });
    const ctx = { memoryStore, moderatorAgent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents, voiceSynthesizer: synth, voiceSampleStore: store };
    const args = {
      name: 'Mine', sourceAudioBase64: sourceSample.toString('base64'), consentAudioBase64: consentSample.toString('base64'),
      sampleOwnership: 'own_voice', consentAttested: true, retainSamples: true, retentionDays: 30,
    };
    const result: unknown = await cloneTool.handler(args, ctx);
    expect(result).toMatchObject({ success: true, voiceId: 'voice_mcp-clone', retention: 'retained', designed: { clone: { samplesRetained: true } } });
    // Persist the profile the way Settings would, then re-clone via MCP.
    if (!result || typeof result !== 'object' || !('designed' in result) || !isDesignedVoiceRecord(result.designed)) throw new Error('clone result missing designed record');
    const designed: VoiceProfile['designed'] = result.designed;
    moderatorAgent.updateSettings({ persona: { voiceProfiles: [{ id: 'mcp-1', name: 'Mine', voice: 'voice_mcp-clone', model: 'gemini-3.8-flash-tts', style: '', enabled: true, designed }] } });
    const recloned: unknown = await recloneTool.handler({ voiceId: 'voice_mcp-clone' }, ctx);
    expect(recloned).toMatchObject({ success: true, voiceId: 'voice_mcp-reclone', previousVoiceId: 'voice_mcp-clone' });
    const erased: unknown = await eraseTool.handler({ voiceId: 'voice_mcp-reclone' }, ctx);
    expect(erased).toMatchObject({ success: true, sampleErasure: 'erased' });
    await rejects(cloneTool.handler({ ...args, sampleOwnership: 'consented_donor', donorConsentAttested: true }, ctx), /retention|donor/i);
    memoryStore.close();
  });
});
