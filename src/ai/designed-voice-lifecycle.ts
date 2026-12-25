import {
  assertCloneConsent,
  cloneConsentFromRecord,
  cloneRetentionExpiresAt,
  DesignedVoiceError,
  designedVoiceState,
  validateCloneSamples,
  withSampleRetention,
  type CloneConsentAttestation,
  type CloneVoiceSamples,
} from '../domain/designed-voices';
import type { ClonedVoiceProvenance, DesignedVoiceLifecycleState, DesignedVoiceRecord, VoiceProfile } from '../domain/types';
import type { ModeratorAgent } from './moderator-agent';
import type { TtsProvider } from './providers/speech';
import { VoiceDeletionError } from './voice-synthesizer';
import type { VoiceSampleStore } from './voice-sample-store';
import { assertDonorStillConsented, verifyDonorForClone, type VoiceDonorVerifier, type VoiceDonorVerifierSlot } from './voice-donor-roster';

/**
 * #258 slice 10: designed-voice lifecycle orchestration — the one path
 * REST, MCP, and Settings share for revocation, deletion/erasure,
 * rename, listing, and usage audit.
 *
 * Deletion honesty is the core contract: the local tombstone applies
 * immediately (the voice stops speaking fail-closed), and the recorded
 * state says exactly what the provider did — `deleted` only on a
 * confirmed provider deletion, `provider_delete_failed` with the
 * bounded failure detail otherwise, including the typed
 * no-deletion-contract case. Erasure removes the local profile only
 * when the provider side is confirmed gone; until then the tombstone
 * carries `erasurePending` so the debt stays visible and retryable.
 */

export interface DesignedVoiceLifecycleDeps {
  agent: ModeratorAgent;
  tts?: TtsProvider;
  /**
   * #258 slice 14: encrypted voice-sample store. Retention, re-clone,
   * and sample destruction route through it; without it retention
   * refuses typed and re-clone cannot load samples.
   */
  sampleStore?: VoiceSampleStore;
  /** ADR-0003: roster check for donor voices linked to a team member; absent on hosts without a roster. */
  donorVerifier?: VoiceDonorVerifier;
}

export interface DesignedVoiceSummary {
  profileId: string;
  name: string;
  voiceId: string;
  provider: 'google';
  /** #258 slice 13: 'cloned' when the voice was replicated from samples. */
  origin: 'designed' | 'cloned';
  /** #258 slice 13: sample provenance (hashes only) for cloned voices. */
  clone?: ClonedVoiceProvenance;
  /** #258 slice 14: retained-sample state for cloned voices. */
  sampleRetention?: { retained: boolean; expiresAt?: string };
  state: DesignedVoiceLifecycleState;
  createdBy: DesignedVoiceRecord['createdBy'];
  createdAt: string;
  synthesisCount: number;
  lastUsedAt?: string;
  providerDeleteStatus?: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
  providerDeleteError?: string;
  erasurePending?: true;
}

export function summarizeDesignedVoice(profile: VoiceProfile): DesignedVoiceSummary | undefined {
  const record = profile.designed;
  if (!record) return undefined;
  return {
    profileId: profile.id,
    name: profile.name,
    voiceId: record.providerVoiceId,
    provider: record.provider,
    origin: record.clone ? 'cloned' : 'designed',
    ...(record.clone ? { clone: record.clone } : {}),
    ...(record.clone ? { sampleRetention: { retained: record.clone.samplesRetained, ...(record.clone.retentionExpiresAt ? { expiresAt: record.clone.retentionExpiresAt } : {}) } } : {}),
    state: designedVoiceState(record),
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    synthesisCount: record.usage?.synthesisCount ?? 0,
    ...(record.usage?.lastUsedAt ? { lastUsedAt: record.usage.lastUsedAt } : {}),
    ...(record.lifecycle?.providerDeleteStatus ? { providerDeleteStatus: record.lifecycle.providerDeleteStatus } : {}),
    ...(record.lifecycle?.providerDeleteError ? { providerDeleteError: record.lifecycle.providerDeleteError } : {}),
    ...(record.lifecycle?.erasurePending ? { erasurePending: true as const } : {}),
  };
}

export function listDesignedVoices(deps: Pick<DesignedVoiceLifecycleDeps, 'agent'>): DesignedVoiceSummary[] {
  return (deps.agent.getPersona().voiceProfiles ?? [])
    .map(summarizeDesignedVoice)
    .filter((summary): summary is DesignedVoiceSummary => summary !== undefined);
}

export interface DesignedVoiceRevokeOutcome {
  voiceId: string;
  state: 'consent_revoked';
  profile: VoiceProfile;
  /**
   * #258 slice 14: revocation withdraws the retention basis too, so
   * retained samples are destroyed with the revocation.
   */
  sampleErasure: 'erased' | 'not_retained';
}

export function revokeDesignedVoiceLifecycle(
  deps: Pick<DesignedVoiceLifecycleDeps, 'agent' | 'sampleStore'>,
  providerVoiceId: string,
  by: DesignedVoiceRecord['createdBy'],
): DesignedVoiceRevokeOutcome {
  const existing = deps.agent.findDesignedVoiceProfile(providerVoiceId);
  const hadSamples = existing?.designed?.clone?.samplesRetained === true;
  const revoked = deps.agent.revokeDesignedVoiceConsent(providerVoiceId, by);
  let sampleErasure: DesignedVoiceRevokeOutcome['sampleErasure'] = 'not_retained';
  if (hadSamples) {
    deps.sampleStore?.erase(deps.agent.getSettingsScope(), providerVoiceId);
    sampleErasure = 'erased';
  }
  const profile = hadSamples
    ? deps.agent.markDesignedVoiceSamplesErased(providerVoiceId)
    : revoked;
  return { voiceId: providerVoiceId, state: 'consent_revoked', profile, sampleErasure };
}

export interface DesignedVoiceRenameOutcome {
  voiceId: string;
  name: string;
  /** The Voices API exposes create/get/list/delete only — no update. */
  providerRename: 'unsupported';
  providerRenameReason: string;
  profile: VoiceProfile;
}

export function renameDesignedVoiceLifecycle(
  deps: Pick<DesignedVoiceLifecycleDeps, 'agent'>,
  providerVoiceId: string,
  name: string,
): DesignedVoiceRenameOutcome {
  const profile = deps.agent.renameDesignedVoiceProfile(providerVoiceId, name);
  return {
    voiceId: providerVoiceId,
    name,
    providerRename: 'unsupported',
    providerRenameReason: 'The provider Voices API has no update method (create/get/list/delete only), so the provider-side display name is immutable; this rename applies to the workspace voice profile.',
    profile,
  };
}

export interface DesignedVoiceDeleteOutcome {
  voiceId: string;
  state: 'deleted' | 'provider_delete_failed';
  provider: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
  local: 'tombstoned' | 'erased';
  erasurePending: boolean;
  /**
   * #258 slice 13/14: sample-erasure verdict for cloned voices.
   * 'not_retained' when no samples were held; 'erased' when retained
   * ciphertext was destroyed. Deletion and erasure both destroy
   * retained samples immediately — local biometric data never waits
   * on the provider — while `erasurePending` tracks the provider side.
   */
  sampleErasure?: 'not_retained' | 'erased';
  providerError?: string;
  profile?: VoiceProfile;
}

export async function deleteDesignedVoiceLifecycle(
  deps: DesignedVoiceLifecycleDeps,
  providerVoiceId: string,
  options: { by: DesignedVoiceRecord['createdBy']; erase?: boolean },
): Promise<DesignedVoiceDeleteOutcome> {
  // Ownership first: an unknown id refuses before any provider call.
  const existing = deps.agent.findDesignedVoiceProfile(providerVoiceId);
  if (!existing?.designed) {
    throw new DesignedVoiceError('unowned_voice', `Designed voice '${providerVoiceId}' has no stored designed-voice record in this workspace.`);
  }
  let provider: DesignedVoiceDeleteOutcome['provider'];
  let providerError: string | undefined;
  if (!deps.tts?.deleteDesignedVoice) {
    provider = 'unsupported';
    providerError = 'provider_delete_unsupported: the active speech provider has no provider-side deletion contract for stored voices';
  } else {
    try {
      provider = await deps.tts.deleteDesignedVoice(providerVoiceId);
    } catch (err) {
      provider = 'failed';
      providerError = err instanceof VoiceDeletionError
        ? `provider_delete_${err.status}`
        : 'provider_delete_failed';
    }
  }
  const applied = deps.agent.applyDesignedVoiceTombstone(providerVoiceId, {
    provider,
    by: options.by,
    ...(providerError ? { providerError } : {}),
    ...(options.erase ? { erase: true } : {}),
  });
  // #258 slice 14: retained samples are destroyed with any deletion —
  // a deleted voice must not be resurrectable from kept recordings,
  // and an erasure request destroys local biometric data immediately
  // even while provider deletion is still pending.
  let sampleErasure: DesignedVoiceDeleteOutcome['sampleErasure'];
  let profile = applied.profile;
  if (existing.designed.clone) {
    if (existing.designed.clone.samplesRetained) {
      deps.sampleStore?.erase(deps.agent.getSettingsScope(), providerVoiceId);
      sampleErasure = 'erased';
      if (profile) profile = deps.agent.markDesignedVoiceSamplesErased(providerVoiceId);
    } else {
      sampleErasure = 'not_retained';
    }
  }
  const confirmed = provider === 'deleted' || provider === 'already_absent';
  return {
    voiceId: providerVoiceId,
    state: confirmed ? 'deleted' : 'provider_delete_failed',
    provider,
    local: applied.local,
    erasurePending: Boolean(options.erase && !confirmed),
    ...(sampleErasure ? { sampleErasure } : {}),
    ...(providerError ? { providerError } : {}),
    ...(profile ? { profile } : {}),
  };
}

export interface CloneVoiceLifecycleDeps {
  tts: TtsProvider;
  sampleStore?: VoiceSampleStore;
  /** Store owner scope (the workspace settings scope). */
  ownerId: string;
  /** ADR-0003: required when the attestation names a roster donor. */
  donorVerifier?: VoiceDonorVerifier;
}

export interface CloneVoiceOutcome {
  designed: DesignedVoiceRecord;
  /**
   * 'retained': both samples are held encrypted under the retention
   * consent. 'not_requested': slice-13 behavior, samples discarded.
   * 'failed': the provider voice was created but the store refused
   * the samples afterwards — the record truthfully says not retained
   * and the reason rides along instead of losing the created voice.
   */
  retention: 'retained' | 'not_requested' | 'failed';
  retentionExpiresAt?: string;
  retentionError?: string;
}

/**
 * #258 slice 14: clone creation with optional encrypted retention —
 * the one path REST and MCP share. Retention consent and store
 * availability are checked before any billable provider call; the
 * provider then verifies the consent recording as in slice 13, and
 * only after creation do the samples enter the store and the record
 * is stamped retained.
 */
export async function cloneVoiceLifecycle(
  deps: CloneVoiceLifecycleDeps,
  name: string,
  samples: CloneVoiceSamples,
  requested: CloneConsentAttestation | undefined,
  now: Date = new Date(),
): Promise<CloneVoiceOutcome> {
  assertCloneConsent(requested);
  validateCloneSamples(samples);
  // ADR-0003: callers name a roster member; only this gate stamps the
  // verified provenance, so a caller-supplied `donorRoster` never survives.
  const { donorRoster: _callerProvenance, donorRosterLink, ...attestation } = requested;
  const consent: CloneConsentAttestation = donorRosterLink
    ? { ...attestation, donorRosterLink, donorRoster: verifyDonorForClone(deps.donorVerifier, donorRosterLink, now) }
    : attestation;
  if (consent.retainSamples === true && !deps.sampleStore?.available) {
    throw new DesignedVoiceError(
      'sample_store_unavailable',
      deps.sampleStore?.unavailableReason
        ?? 'Voice-sample retention is unavailable in this runtime: no encrypted sample store is configured. Clone without retention, or configure the sample store key first.',
    );
  }
  if (!deps.tts.cloneVoiceFromSamples) {
    throw new DesignedVoiceError('clone_unsupported', deps.tts.cloningUnavailableReason ?? 'Voice cloning is unavailable in this runtime.');
  }
  const created = await deps.tts.cloneVoiceFromSamples(name, samples, consent);
  if (consent.retainSamples !== true) return { designed: created, retention: 'not_requested' };
  const sampleStore = deps.sampleStore;
  if (!sampleStore) {
    return { designed: created, retention: 'failed', retentionError: 'sample_store_unavailable' };
  }
  try {
    const expiresAt = cloneRetentionExpiresAt(consent, now);
    sampleStore.put(deps.ownerId, created.providerVoiceId, samples, expiresAt, now);
    return { designed: withSampleRetention(created, consent, now), retention: 'retained', retentionExpiresAt: expiresAt };
  } catch (err) {
    return {
      designed: created,
      retention: 'failed',
      retentionError: err instanceof DesignedVoiceError ? err.code : 'sample_store_unavailable',
    };
  }
}

export interface RecloneVoiceOutcome {
  voiceId: string;
  previousVoiceId: string;
  profile: VoiceProfile;
  /** Provider-side outcome for the replaced voice. */
  oldProviderDelete: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
  retentionExpiresAt: string;
}

/**
 * #258 slice 14: re-clone a voice from its retained samples — provider
 * re-creation after a provider-side deletion, or a refresh with a
 * new consent recording. Consent is re-checked from the durable
 * record (legacy non-retained records refuse typed; revoked/deleted
 * voices refuse before any provider call). The retention expiry is
 * preserved: re-cloning never silently extends how long biometric
 * samples are kept. The replaced provider voice is deleted after the
 * new one exists, with its outcome reported honestly.
 */
export async function recloneDesignedVoiceLifecycle(
  deps: DesignedVoiceLifecycleDeps,
  providerVoiceId: string,
  options: { by: DesignedVoiceRecord['createdBy']; name?: string; consentAudio?: Buffer },
  now: Date = new Date(),
): Promise<RecloneVoiceOutcome> {
  const profile = deps.agent.findDesignedVoiceProfile(providerVoiceId);
  if (!profile?.designed) {
    throw new DesignedVoiceError('unowned_voice', `Designed voice '${providerVoiceId}' has no stored designed-voice record in this workspace.`);
  }
  const state = designedVoiceState(profile.designed);
  if (state === 'consent_revoked') {
    throw new DesignedVoiceError('consent_revoked', `Designed voice '${providerVoiceId}' had its consent attestation revoked; re-cloning is refused. Clone again from fresh samples with a new attestation.`);
  }
  if (state === 'deleted' || state === 'provider_delete_failed') {
    throw new DesignedVoiceError('voice_deleted', `Designed voice '${providerVoiceId}' is deleted; re-cloning is refused. Clone again from fresh samples.`);
  }
  assertDonorStillConsented(deps.donorVerifier, profile.designed);
  const consent = cloneConsentFromRecord(profile.designed, options.by);
  if (!deps.sampleStore?.available) {
    throw new DesignedVoiceError(
      'sample_store_unavailable',
      deps.sampleStore?.unavailableReason ?? 'Voice-sample retention is unavailable in this runtime, so retained samples cannot be loaded for re-cloning.',
    );
  }
  if (!deps.tts?.cloneVoiceFromSamples) {
    throw new DesignedVoiceError('clone_unsupported', deps.tts?.cloningUnavailableReason ?? 'Voice cloning is unavailable in this runtime.');
  }
  const ownerId = deps.agent.getSettingsScope();
  const loaded = deps.sampleStore.get(ownerId, providerVoiceId, now);
  const samples: CloneVoiceSamples = options.consentAudio
    ? { sourceAudio: loaded.samples.sourceAudio, consentAudio: options.consentAudio }
    : loaded.samples;
  validateCloneSamples(samples);
  const created = await deps.tts.cloneVoiceFromSamples(options.name?.trim() || profile.name, samples, consent);
  // Retention carries to the new voice under the original expiry; the
  // fresh consent recording (when supplied) replaces the retained one.
  const retained = withSampleRetention(created, consent, now);
  const previousRetainedAt = profile.designed.clone?.retainedAt ?? loaded.meta.createdAt;
  const record: DesignedVoiceRecord = retained.clone
    ? { ...retained, clone: { ...retained.clone, retainedAt: previousRetainedAt, retentionExpiresAt: loaded.meta.expiresAt } }
    : retained;
  deps.sampleStore.rekey(ownerId, providerVoiceId, created.providerVoiceId, samples, now);
  const updated = deps.agent.replaceDesignedVoiceRecord(providerVoiceId, record);
  let oldProviderDelete: RecloneVoiceOutcome['oldProviderDelete'];
  if (!deps.tts.deleteDesignedVoice) {
    oldProviderDelete = 'unsupported';
  } else {
    try {
      oldProviderDelete = await deps.tts.deleteDesignedVoice(providerVoiceId);
    } catch {
      oldProviderDelete = 'failed';
    }
  }
  return {
    voiceId: created.providerVoiceId,
    previousVoiceId: providerVoiceId,
    profile: updated,
    oldProviderDelete,
    retentionExpiresAt: loaded.meta.expiresAt,
  };
}

export interface EraseRetainedSamplesOutcome {
  voiceId: string;
  sampleErasure: 'erased' | 'not_retained';
  profile: VoiceProfile;
}

/**
 * #258 slice 14: destroy retained samples without touching the voice
 * — the provider voice keeps speaking, re-cloning stops being
 * possible, and the record drops its retention claim.
 */
export function eraseRetainedSamplesLifecycle(
  deps: Pick<DesignedVoiceLifecycleDeps, 'agent' | 'sampleStore'>,
  providerVoiceId: string,
): EraseRetainedSamplesOutcome {
  const profile = deps.agent.findDesignedVoiceProfile(providerVoiceId);
  if (!profile?.designed) {
    throw new DesignedVoiceError('unowned_voice', `Designed voice '${providerVoiceId}' has no stored designed-voice record in this workspace.`);
  }
  if (!profile.designed.clone?.samplesRetained) {
    return { voiceId: providerVoiceId, sampleErasure: 'not_retained', profile };
  }
  deps.sampleStore?.erase(deps.agent.getSettingsScope(), providerVoiceId);
  return {
    voiceId: providerVoiceId,
    sampleErasure: 'erased',
    profile: deps.agent.markDesignedVoiceSamplesErased(providerVoiceId),
  };
}

/**
 * Usage audit wrapper: records a successful synthesis against the
 * designed voice that spoke. Refusals and failures record nothing —
 * the audit counts speech that actually happened. Composition roots
 * wrap the TTS slot once so every caller (replies, broadcasts,
 * previews) is audited through the same path.
 */
export function withDesignedVoiceUsageAudit(
  tts: TtsProvider,
  agent: Pick<ModeratorAgent, 'recordDesignedVoiceUse'>,
  donorVerifier?: VoiceDonorVerifierSlot,
): TtsProvider {
  return {
    id: tts.id,
    available: tts.available,
    ...(tts.unavailableReason !== undefined ? { unavailableReason: tts.unavailableReason } : {}),
    streamingSynthesis: tts.streamingSynthesis,
    storedVoices: tts.storedVoices,
    voiceCloning: tts.voiceCloning,
    ...(tts.designedVoiceUnavailableReason !== undefined ? { designedVoiceUnavailableReason: tts.designedVoiceUnavailableReason } : {}),
    ...(tts.cloningUnavailableReason !== undefined ? { cloningUnavailableReason: tts.cloningUnavailableReason } : {}),
    async synthesizeVoice(text, voiceNameOverride, options) {
      const profile = typeof voiceNameOverride === 'object' ? voiceNameOverride : undefined;
      // ADR-0003: a roster-linked donor voice speaks only while its donor's consent verifies.
      assertDonorStillConsented(donorVerifier?.current, profile?.designed);
      const audio = await tts.synthesizeVoice(text, voiceNameOverride, options);
      if (profile?.designed) {
        try { agent.recordDesignedVoiceUse(profile.designed.providerVoiceId); } catch { /* audit never breaks speech */ }
      }
      return audio;
    },
    ...(tts.createDesignedVoice ? { createDesignedVoice: tts.createDesignedVoice.bind(tts) } : {}),
    ...(tts.cloneVoiceFromSamples ? { cloneVoiceFromSamples: tts.cloneVoiceFromSamples.bind(tts) } : {}),
    ...(tts.deleteDesignedVoice ? { deleteDesignedVoice: tts.deleteDesignedVoice.bind(tts) } : {}),
    ...(tts.getDesignedVoiceState ? { getDesignedVoiceState: tts.getDesignedVoiceState.bind(tts) } : {}),
  };
}
