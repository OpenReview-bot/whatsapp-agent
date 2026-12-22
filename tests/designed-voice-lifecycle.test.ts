import { rejects } from 'node:assert/strict';
import { describe, expect, it } from 'bun:test';
import {
  assertDesignedVoiceProfilesSavable,
  assertDesignedVoiceUsable,
  DesignedVoiceError,
  designedVoiceState,
  isDesignedVoiceRecord,
  recordDesignedVoiceUse,
  revokeDesignedVoiceConsent,
  tombstoneDesignedVoice,
} from '../src/domain/designed-voices';
import {
  deleteDesignedVoiceLifecycle,
  listDesignedVoices,
  renameDesignedVoiceLifecycle,
  revokeDesignedVoiceLifecycle,
  withDesignedVoiceUsageAudit,
} from '../src/ai/designed-voice-lifecycle';
import { VoiceDeletionError, VoiceSynthesizer, selectVoiceProfile } from '../src/ai/voice-synthesizer';
import { createUnavailableTts, type TtsProvider } from '../src/ai/providers/speech';
import { GeminiClient } from '../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { McpToolContext } from '../src/mcp/tool-registry';
import type { DesignedVoiceRecord, VoiceProfile } from '../src/domain/types';

// #258 slice 10: provider-side designed-voice deletion/lifecycle. A stored
// designed voice can be revoked (consent withdrawn -> immediately
// unspeakable, fail-closed), deleted (provider-side where the provider
// has a deletion contract, honest typed local-only tombstone where it
// does not), renamed locally (the Voices API has no update method), and
// audited (synthesis count + last use). Erasure removes local data and
// provider data together, or says plainly that provider erasure is
// still pending.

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

function catchError(run: () => void): unknown {
  try { run(); } catch (err) { return err; }
  return undefined;
}

function expectDesignedError(run: () => void, code: DesignedVoiceError['code']): void {
  const err = catchError(run);
  if (!(err instanceof DesignedVoiceError)) throw new Error(`Expected DesignedVoiceError(${code}), got ${String(err)}`);
  expect(err.code).toBe(code);
}

function agentWithProfile(profile: VoiceProfile): { agent: ModeratorAgent; memoryStore: MemoryStore } {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const agent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  agent.updateSettings({ persona: { voiceProfiles: [profile, { id: 'preset-1', name: 'Preset', voice: 'Kore', model: 'gemini-3.8-flash-tts', style: '', enabled: true }] } });
  return { agent, memoryStore };
}

function googleSynth(deleteStatus = 200): { synth: VoiceSynthesizer; calls: Array<{ url: string; method: string }> } {
  const calls: Array<{ url: string; method: string }> = [];
  const synth = new VoiceSynthesizer({
    streaming: false,
    authProvider: async () => ({ token: 'test-token', project: 'test-project' }),
    transcode: async (input) => input,
    fetcher: async (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url.includes(':delete')) return new Response(null, { status: deleteStatus });
      if (url.includes(':get')) return Response.json({ id: 'voice_test-id' });
      const wav = Buffer.alloc(44);
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: wav.toString('base64') } }] } }] });
    },
  });
  return { synth, calls };
}

describe('designed-voice lifecycle record transitions', () => {
  it('defaults legacy records to active and validates lifecycle/usage shapes strictly', () => {
    expect(designedVoiceState(designedRecord())).toBe('active');
    expect(isDesignedVoiceRecord(designedRecord())).toBe(true);
    const revoked = revokeDesignedVoiceConsent(designedRecord(), 'owner', new Date('2026-12-20T01:00:00.000Z'));
    expect(designedVoiceState(revoked)).toBe('consent_revoked');
    expect(isDesignedVoiceRecord(revoked)).toBe(true);
    expect(isDesignedVoiceRecord({ ...revoked, lifecycle: { state: 'bogus', updatedAt: consent.attestedAt, updatedBy: 'owner' } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), usage: { synthesisCount: -1 } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...designedRecord(), usage: { synthesisCount: 2, lastUsedAt: consent.attestedAt } })).toBe(true);
  });

  it('revoke-then-speak refuses typed and a revoked voice cannot save enabled', () => {
    const revoked = revokeDesignedVoiceConsent(designedRecord(), 'owner');
    const profile = designedProfile({ designed: revoked });
    expectDesignedError(() => assertDesignedVoiceUsable(profile.voice, profile, 'google-tts'), 'consent_revoked');
    expectDesignedError(() => assertDesignedVoiceProfilesSavable([profile]), 'consent_revoked');
    expect(() => assertDesignedVoiceProfilesSavable([{ ...profile, enabled: false }])).not.toThrow();
    // Selection never picks a revoked voice even if a stale enabled flag survives.
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const persona = { ...agent.getPersona(), voiceProfiles: [profile] };
    memoryStore.close();
    // Selection falls back to the legacy voice name, never the revoked profile.
    const legacyVoice = persona.voiceName;
    if (!legacyVoice) throw new Error('Expected a legacy voice name on the fixture persona');
    expect(selectVoiceProfile(persona, 'chat-1')).toBe(legacyVoice);
  });

  it('deleted and provider-delete-failed tombstones refuse synthesis typed', () => {
    const deleted = tombstoneDesignedVoice(designedRecord(), { provider: 'deleted', by: 'owner' });
    expect(designedVoiceState(deleted)).toBe('deleted');
    expectDesignedError(() => assertDesignedVoiceUsable('voice_test-id', designedProfile({ designed: deleted }), 'google-tts'), 'voice_deleted');
    const failed = tombstoneDesignedVoice(designedRecord(), { provider: 'failed', by: 'mcp', providerError: 'provider_delete_500' });
    expect(designedVoiceState(failed)).toBe('provider_delete_failed');
    expect(failed.lifecycle?.providerDeleteStatus).toBe('failed');
    expectDesignedError(() => assertDesignedVoiceUsable('voice_test-id', designedProfile({ designed: failed }), 'google-tts'), 'voice_deleted');
    const unsupported = tombstoneDesignedVoice(designedRecord(), { provider: 'unsupported', by: 'owner' });
    expect(designedVoiceState(unsupported)).toBe('provider_delete_failed');
    expect(unsupported.lifecycle?.providerDeleteStatus).toBe('unsupported');
  });

  it('usage audit counts syntheses and stamps last use', () => {
    const once = recordDesignedVoiceUse(designedRecord(), new Date('2026-12-20T02:00:00.000Z'));
    expect(once.usage).toEqual({ synthesisCount: 1, lastUsedAt: '2026-12-20T02:00:00.000Z' });
    const twice = recordDesignedVoiceUse(once, new Date('2026-12-20T03:00:00.000Z'));
    expect(twice.usage?.synthesisCount).toBe(2);
    expect(twice.usage?.lastUsedAt).toBe('2026-12-20T03:00:00.000Z');
  });
});

describe('Google provider-side voice deletion', () => {
  it('deletes via the Voices API delete method and treats 404 as already absent', async () => {
    const { synth, calls } = googleSynth(200);
    expect(await synth.deleteDesignedVoice('voice_test-id')).toBe('deleted');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.url).toContain('/projects/test-project/locations/global/voices/voice_test-id:delete');
    const absent = googleSynth(404);
    expect(await absent.synth.deleteDesignedVoice('voice_test-id')).toBe('already_absent');
  });

  it('surfaces provider deletion failures typed, never as success', async () => {
    const { synth } = googleSynth(500);
    await rejects(synth.deleteDesignedVoice('voice_test-id'), (err: unknown) => err instanceof VoiceDeletionError && err.status === 500);
  });

  it('reports provider-side presence through the get method', async () => {
    const { synth, calls } = googleSynth();
    expect(await synth.getDesignedVoiceState('voice_test-id')).toBe('present');
    expect(calls[0]?.url).toContain('/voices/voice_test-id:get');
  });
});

describe('designed-voice lifecycle orchestration', () => {
  it('revocation disables the profile and the voice stops speaking with zero provider calls', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const { synth, calls } = googleSynth();
    const outcome = revokeDesignedVoiceLifecycle({ agent }, 'voice_test-id', 'owner');
    expect(outcome.state).toBe('consent_revoked');
    const profile = agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    expect(profile?.enabled).toBe(false);
    await rejects(synth.synthesizeVoice('Hello', profile), /revoked/i);
    expect(calls).toHaveLength(0);
    memoryStore.close();
  });

  it('deletion tombstones locally, deletes provider-side, and refuses later synthesis', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const { synth, calls } = googleSynth(200);
    const outcome = await deleteDesignedVoiceLifecycle({ agent, tts: synth }, 'voice_test-id', { by: 'owner' });
    expect(outcome).toMatchObject({ state: 'deleted', provider: 'deleted', local: 'tombstoned' });
    const profile = agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    expect(profile?.enabled).toBe(false);
    expect(profile?.designed?.lifecycle?.state).toBe('deleted');
    const before = calls.length;
    await rejects(synth.synthesizeVoice('Hello', profile), /deleted/i);
    expect(calls.length).toBe(before);
    memoryStore.close();
  });

  it('provider-delete failure stays honest: local tombstone refuses speech and retry can succeed', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const failing = googleSynth(500);
    const outcome = await deleteDesignedVoiceLifecycle({ agent, tts: failing.synth }, 'voice_test-id', { by: 'owner' });
    expect(outcome).toMatchObject({ state: 'provider_delete_failed', provider: 'failed' });
    expect(outcome.providerError).toContain('500');
    const profile = agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    await rejects(failing.synth.synthesizeVoice('Hello', profile), /deleted|pending/i);
    const retry = googleSynth(200);
    const retried = await deleteDesignedVoiceLifecycle({ agent, tts: retry.synth }, 'voice_test-id', { by: 'owner' });
    expect(retried).toMatchObject({ state: 'deleted', provider: 'deleted' });
    memoryStore.close();
  });

  it('a provider without a deletion contract gets a typed local-only tombstone', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const unavailable: TtsProvider = createUnavailableTts('no speech provider');
    const outcome = await deleteDesignedVoiceLifecycle({ agent, tts: unavailable }, 'voice_test-id', { by: 'mcp' });
    expect(outcome).toMatchObject({ state: 'provider_delete_failed', provider: 'unsupported', local: 'tombstoned' });
    expect(outcome.providerError).toMatch(/no provider-side deletion/i);
    memoryStore.close();
  });

  it('erasure removes the profile entirely on provider success and stays pending on failure', async () => {
    const erased = agentWithProfile(designedProfile());
    const ok = googleSynth(200);
    const outcome = await deleteDesignedVoiceLifecycle({ agent: erased.agent, tts: ok.synth }, 'voice_test-id', { by: 'owner', erase: true });
    expect(outcome).toMatchObject({ state: 'deleted', local: 'erased', erasurePending: false });
    expect(erased.agent.getPersona().voiceProfiles?.some((p) => p.voice === 'voice_test-id')).toBe(false);
    erased.memoryStore.close();

    const pending = agentWithProfile(designedProfile());
    const failing = googleSynth(503);
    const pendingOutcome = await deleteDesignedVoiceLifecycle({ agent: pending.agent, tts: failing.synth }, 'voice_test-id', { by: 'owner', erase: true });
    expect(pendingOutcome).toMatchObject({ state: 'provider_delete_failed', local: 'tombstoned', erasurePending: true });
    const tombstone = pending.agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    expect(tombstone?.designed?.lifecycle?.erasurePending).toBe(true);
    pending.memoryStore.close();
  });

  it('rename is local and honest about the missing provider update method', () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const outcome = renameDesignedVoiceLifecycle({ agent }, 'voice_test-id', 'Warm Narrator');
    expect(outcome).toMatchObject({ name: 'Warm Narrator', providerRename: 'unsupported' });
    expect(outcome.providerRenameReason).toMatch(/no update method/i);
    expect(agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id')?.name).toBe('Warm Narrator');
    memoryStore.close();
  });

  it('usage audit records only successful designed-voice syntheses', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const { synth } = googleSynth();
    const audited = withDesignedVoiceUsageAudit(synth, agent);
    const profile = agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    await audited.synthesizeVoice('Hello', profile);
    const after = agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id');
    expect(after?.designed?.usage?.synthesisCount).toBe(1);
    expect(after?.designed?.usage?.lastUsedAt).toBeTruthy();
    await rejects(audited.synthesizeVoice('Hello', 'voice_unowned'), /unowned/i);
    expect(agent.getPersona().voiceProfiles?.find((p) => p.voice === 'voice_test-id')?.designed?.usage?.synthesisCount).toBe(1);
    memoryStore.close();
  });

  it('lists designed voices with lifecycle state and usage for owner surfaces', () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile({ designed: recordDesignedVoiceUse(designedRecord()) }));
    const listed = listDesignedVoices({ agent });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ voiceId: 'voice_test-id', state: 'active', synthesisCount: 1, provider: 'google' });
    memoryStore.close();
  });

  it('unknown voice ids refuse lifecycle actions typed', async () => {
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const { synth } = googleSynth();
    await rejects(deleteDesignedVoiceLifecycle({ agent, tts: synth }, 'voice_nope', { by: 'owner' }), /no stored designed-voice record/i);
    expect(() => revokeDesignedVoiceLifecycle({ agent }, 'voice_nope', 'owner')).toThrow(/no stored designed-voice record/i);
    memoryStore.close();
  });
});

describe('MCP designed-voice lifecycle tools', () => {
  it('revokes, renames, lists, and deletes through MCP with the same semantics', async () => {
    const { settingsTools } = await import('../src/mcp/tools/settings');
    const { agent, memoryStore } = agentWithProfile(designedProfile());
    const { synth } = googleSynth(200);
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) });
    const ctx: McpToolContext = { memoryStore, moderatorAgent: agent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents, voiceSynthesizer: synth };
    const tool = (name: string) => {
      const found = settingsTools.find((t) => t.name === name);
      if (!found) throw new Error(`MCP tool ${name} missing`);
      return found;
    };
    const renamed: unknown = await tool('whatsapp_rename_designed_voice').handler({ voiceId: 'voice_test-id', name: 'Narrator' }, ctx);
    expect(renamed).toMatchObject({ success: true, providerRename: 'unsupported' });
    const revoked: unknown = await tool('whatsapp_revoke_designed_voice_consent').handler({ voiceId: 'voice_test-id' }, ctx);
    expect(revoked).toMatchObject({ success: true, state: 'consent_revoked' });
    const listed: unknown = await tool('whatsapp_list_designed_voices').handler({}, ctx);
    expect(listed).toMatchObject({ voices: [{ voiceId: 'voice_test-id', state: 'consent_revoked' }] });
    const deleted: unknown = await tool('whatsapp_delete_designed_voice').handler({ voiceId: 'voice_test-id' }, ctx);
    expect(deleted).toMatchObject({ success: true, state: 'deleted', provider: 'deleted' });
    memoryStore.close();
  });
});
