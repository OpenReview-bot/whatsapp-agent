import { DesignedVoiceError, designedVoiceState } from '../domain/designed-voices';
import type { ClonedVoiceProvenance, DesignedVoiceLifecycleState, DesignedVoiceRecord, VoiceProfile } from '../domain/types';
import type { ModeratorAgent } from './moderator-agent';
import type { TtsProvider } from './providers/speech';
import { VoiceDeletionError } from './voice-synthesizer';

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
}

export function revokeDesignedVoiceLifecycle(
  deps: Pick<DesignedVoiceLifecycleDeps, 'agent'>,
  providerVoiceId: string,
  by: DesignedVoiceRecord['createdBy'],
): DesignedVoiceRevokeOutcome {
  const profile = deps.agent.revokeDesignedVoiceConsent(providerVoiceId, by);
  return { voiceId: providerVoiceId, state: 'consent_revoked', profile };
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
   * #258 slice 13: sample-erasure verdict for cloned voices. Samples
   * are never retained, so erasure is structural ('not_retained');
   * with erase=true the provenance hashes leave with the profile.
   */
  sampleErasure?: 'not_retained';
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
  const confirmed = provider === 'deleted' || provider === 'already_absent';
  return {
    voiceId: providerVoiceId,
    state: confirmed ? 'deleted' : 'provider_delete_failed',
    provider,
    local: applied.local,
    erasurePending: Boolean(options.erase && !confirmed),
    ...(existing.designed.clone ? { sampleErasure: 'not_retained' as const } : {}),
    ...(providerError ? { providerError } : {}),
    ...(applied.profile ? { profile: applied.profile } : {}),
  };
}

/**
 * Usage audit wrapper: records a successful synthesis against the
 * designed voice that spoke. Refusals and failures record nothing —
 * the audit counts speech that actually happened. Composition roots
 * wrap the TTS slot once so every caller (replies, broadcasts,
 * previews) is audited through the same path.
 */
export function withDesignedVoiceUsageAudit(tts: TtsProvider, agent: Pick<ModeratorAgent, 'recordDesignedVoiceUse'>): TtsProvider {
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
      const audio = await tts.synthesizeVoice(text, voiceNameOverride, options);
      const profile = typeof voiceNameOverride === 'object' ? voiceNameOverride : undefined;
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
