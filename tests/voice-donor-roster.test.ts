import { describe, expect, it } from 'bun:test';
import { cloneVoiceLifecycle, withDesignedVoiceUsageAudit } from '../src/ai/designed-voice-lifecycle';
import type { TtsProvider } from '../src/ai/providers/speech';
import { assertDonorStillConsented, type VoiceDonorCheckContext, type VoiceDonorVerdict, type VoiceDonorVerifier } from '../src/ai/voice-donor-roster';
import {
  assertCloneConsent,
  buildClonedVoiceRecord,
  cloneConsentFromRecord,
  DesignedVoiceError,
  isDesignedVoiceRecord,
  withSampleRetention,
  type CloneConsentAttestation,
} from '../src/domain/designed-voices';
import type { DesignedVoiceRecord, VoiceDonorRosterLink, VoiceProfile } from '../src/domain/types';

// ADR-0003: a donor clone may name a consented roster member. The clone and
// every later use verify that member's roster consent; the donor's own
// consent attestation stays required either way.

function wav(seconds: number): Buffer {
  const dataBytes = seconds * 48_000;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24_000, 24);
  buf.writeUInt32LE(48_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const samples = { sourceAudio: wav(30), consentAudio: wav(10) };
const NOW = new Date('2026-12-25T08:00:00.000Z');
const link: VoiceDonorRosterLink = { workspaceId: 'ws-1', projectId: 'proj-1', memberId: 'member-1' };
const donorConsent: CloneConsentAttestation = {
  attested: true, createdBy: 'owner', sampleOwnership: 'consented_donor', donorConsentAttested: true,
};

class FakeVerifier implements VoiceDonorVerifier {
  readonly checks: VoiceDonorCheckContext[] = [];
  constructor(public verdict: VoiceDonorVerdict) {}
  verify(checked: VoiceDonorRosterLink, context: VoiceDonorCheckContext): VoiceDonorVerdict {
    expect(checked).toEqual(link);
    this.checks.push(context);
    return this.verdict;
  }
}

const consented = (): VoiceDonorVerdict => ({ consented: true, reason: null, consentGeneration: 3 });

function fakeTts() {
  const clones: CloneConsentAttestation[] = [];
  let spoken = 0;
  const tts: TtsProvider = {
    id: 'google-tts', available: true, streamingSynthesis: false, storedVoices: true, voiceCloning: true,
    synthesizeVoice: async () => { spoken += 1; return Buffer.from('ogg'); },
    cloneVoiceFromSamples: async (_name, cloneSamples, consent) => {
      if (!consent) throw new Error('consent required');
      clones.push(consent);
      return buildClonedVoiceRecord('voice_donor_1', consent, cloneSamples, NOW);
    },
  };
  return { tts, clones, spokenCount: () => spoken };
}

function catchDesigned(run: () => unknown): DesignedVoiceError['code'] | undefined {
  try { run(); } catch (error) { if (error instanceof DesignedVoiceError) return error.code; throw error; }
  return undefined;
}

async function catchDesignedAsync(run: () => Promise<unknown>): Promise<DesignedVoiceError['code'] | undefined> {
  try { await run(); } catch (error) { if (error instanceof DesignedVoiceError) return error.code; throw error; }
  return undefined;
}

describe('roster-linked donor clones', () => {
  it('stores the verified link and generation before the provider sees the consent', async () => {
    const verifier = new FakeVerifier(consented());
    const { tts, clones } = fakeTts();
    const outcome = await cloneVoiceLifecycle({ tts, ownerId: 'owner', donorVerifier: verifier }, 'Donor', samples, { ...donorConsent, donorRosterLink: link }, NOW);
    expect(verifier.checks).toEqual(['voice_donor_clone']);
    expect(clones[0]?.donorRoster).toEqual({ ...link, consentGeneration: 3, verifiedAt: NOW.toISOString() });
    expect(outcome.designed.clone?.donorRoster).toEqual({ ...link, consentGeneration: 3, verifiedAt: NOW.toISOString() });
    expect(isDesignedVoiceRecord(outcome.designed)).toBe(true);
  });

  it('refuses before any provider call when the member is not consented or no roster exists', async () => {
    const { tts, clones } = fakeTts();
    const refused = new FakeVerifier({ consented: false, reason: 'consent_revoked', consentGeneration: null });
    expect(await catchDesignedAsync(() => cloneVoiceLifecycle({ tts, ownerId: 'owner', donorVerifier: refused }, 'Donor', samples, { ...donorConsent, donorRosterLink: link }, NOW)))
      .toBe('donor_not_consented');
    expect(await catchDesignedAsync(() => cloneVoiceLifecycle({ tts, ownerId: 'owner' }, 'Donor', samples, { ...donorConsent, donorRosterLink: link }, NOW)))
      .toBe('donor_roster_unavailable');
    expect(clones).toEqual([]);
  });

  it('never keeps a caller-supplied provenance and keeps unlinked donor clones unchanged', async () => {
    const { tts, clones } = fakeTts();
    const forged = { ...link, consentGeneration: 9, verifiedAt: NOW.toISOString() };
    const outcome = await cloneVoiceLifecycle({ tts, ownerId: 'owner' }, 'Donor', samples, { ...donorConsent, donorRoster: forged }, NOW);
    expect(clones[0]?.donorRoster).toBeUndefined();
    expect(outcome.designed.clone?.donorRoster).toBeUndefined();
  });

  it('accepts a roster link only on donor clones with id-shaped fields', () => {
    expect(catchDesigned(() => assertCloneConsent({ attested: true, createdBy: 'owner', sampleOwnership: 'own_voice', donorRosterLink: link })))
      .toBe('clone_consent_missing');
    expect(catchDesigned(() => assertCloneConsent({ ...donorConsent, donorRosterLink: { ...link, memberId: 'has spaces' } })))
      .toBe('clone_consent_missing');
    expect(catchDesigned(() => assertCloneConsent({ ...donorConsent, donorRosterLink: link }))).toBeUndefined();
  });

  it('rejects stored records whose roster provenance is malformed or on an own-voice clone', () => {
    const record = buildClonedVoiceRecord('voice_donor_1', { ...donorConsent, donorRoster: { ...link, consentGeneration: 3, verifiedAt: NOW.toISOString() } }, samples, NOW);
    expect(isDesignedVoiceRecord(record)).toBe(true);
    const clone = record.clone;
    if (!clone) throw new Error('expected clone provenance');
    expect(isDesignedVoiceRecord({ ...record, clone: { ...clone, donorRoster: { ...link, consentGeneration: 0, verifiedAt: NOW.toISOString() } } })).toBe(false);
    expect(isDesignedVoiceRecord({ ...record, clone: { ...clone, sampleOwnership: 'own_voice', donorConsentAttested: undefined } })).toBe(false);
  });
});

function linkedRecord(): DesignedVoiceRecord {
  return buildClonedVoiceRecord('voice_donor_1', { ...donorConsent, donorRoster: { ...link, consentGeneration: 3, verifiedAt: NOW.toISOString() } }, samples, NOW);
}

describe('roster-linked donor use', () => {
  it('lets the voice speak while the same generation verifies and audits each use', async () => {
    const verifier = new FakeVerifier(consented());
    const { tts, spokenCount } = fakeTts();
    const profile: VoiceProfile = { id: 'p1', name: 'Donor', voice: 'voice_donor_1', model: 'gemini-3.8-flash-tts', style: '', enabled: true, designed: linkedRecord() };
    const audited = withDesignedVoiceUsageAudit(tts, { recordDesignedVoiceUse: () => undefined }, { current: verifier });
    await audited.synthesizeVoice('hi', profile);
    expect(spokenCount()).toBe(1);
    expect(verifier.checks).toEqual(['voice_donor_use']);
  });

  it('refuses typed when consent lapsed, the generation changed, or the roster is missing', async () => {
    const { tts, spokenCount } = fakeTts();
    const profile: VoiceProfile = { id: 'p1', name: 'Donor', voice: 'voice_donor_1', model: 'gemini-3.8-flash-tts', style: '', enabled: true, designed: linkedRecord() };
    const lapsed = new FakeVerifier({ consented: false, reason: 'consent_revoked', consentGeneration: null });
    const renewed = new FakeVerifier({ consented: true, reason: null, consentGeneration: 4 });
    for (const slot of [{ current: lapsed }, { current: renewed }, {}]) {
      const audited = withDesignedVoiceUsageAudit(tts, { recordDesignedVoiceUse: () => undefined }, slot);
      const code = await catchDesignedAsync(() => audited.synthesizeVoice('hi', profile));
      expect(code).toBe(slot.current ? 'donor_consent_lapsed' : 'donor_roster_unavailable');
    }
    expect(spokenCount()).toBe(0);
  });

  it('passes voices without a roster link without asking the roster', () => {
    const verifier = new FakeVerifier(consented());
    const record = buildClonedVoiceRecord('voice_donor_1', donorConsent, samples, NOW);
    expect(catchDesigned(() => assertDonorStillConsented(undefined, record))).toBeUndefined();
    expect(verifier.checks).toEqual([]);
  });

  it('carries the stored link into the re-clone attestation', () => {
    const retained = withSampleRetention(
      linkedRecord(),
      { ...donorConsent, retainSamples: true, donorRetentionConsentAttested: true },
      NOW,
    );
    expect(cloneConsentFromRecord(retained, 'owner').donorRoster).toEqual({ ...link, consentGeneration: 3, verifiedAt: NOW.toISOString() });
  });
});

describe('MCP clone tool with a roster donor', () => {
  it('passes the roster link to the clone gate and refuses malformed links', async () => {
    const { settingsTools } = await import('../src/mcp/tools/settings');
    const { MemoryStore } = await import('../src/domain/memory-store');
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { GeminiClient } = await import('../src/ai/gemini-client');
    const { llmProviderFromGeminiStub } = await import('./helpers/fake-llm-provider');
    const { SendIntentService } = await import('../src/domain/send-intent-service');
    const { WhatsAppSocketClient } = await import('../src/transport/whatsapp-socket');
    const cloneTool = settingsTools.find((tool) => tool.name === 'whatsapp_clone_voice');
    if (!cloneTool) throw new Error('clone tool missing');
    const memoryStore = new MemoryStore({ dataDir: ':memory:' });
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) });
    const verifier = new FakeVerifier(consented());
    const { tts } = fakeTts();
    const ctx = {
      memoryStore, moderatorAgent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents,
      voiceSynthesizer: tts, voiceDonorVerifier: { current: verifier },
    };
    const args = {
      name: 'Donor', sourceAudioBase64: samples.sourceAudio.toString('base64'), consentAudioBase64: samples.consentAudio.toString('base64'),
      sampleOwnership: 'consented_donor', consentAttested: true, donorConsentAttested: true, donorRoster: link,
    };
    const result: unknown = await cloneTool.handler(args, ctx);
    expect(result).toMatchObject({ success: true, designed: { clone: { donorRoster: { ...link, consentGeneration: 3 } } } });
    expect(verifier.checks).toEqual(['voice_donor_clone']);
    let malformed: unknown;
    try { await cloneTool.handler({ ...args, donorRoster: { memberId: 'member-1' } }, ctx); } catch (error) { malformed = error; }
    expect(malformed).toBeInstanceOf(Error);
    memoryStore.close();
  });
});
