import { isRecord } from './sqlite-values';
import type { DesignedVoiceLifecycleState, DesignedVoiceRecord, VoiceProfile } from './types';

/**
 * #258 slice 9: the stored designed-voice contract.
 *
 * A designed voice is a durable record — provider, provider voice id,
 * who created it, and the consent/ownership attestation captured when it
 * was saved — never a bare `voice_…` id floating in a profile. The
 * attestation states the voice is a synthetic design from a written
 * profile, not a clone of a real person made without their consent.
 *
 * Enforcement is fail-closed at every surface:
 * - creation requires the attestation before any billable provider call;
 * - saving a profile whose voice is a designed id requires a matching
 *   consented record (legacy pre-contract profiles still load, but cannot
 *   be re-saved or spoken with until attested);
 * - synthesis refuses unknown/unowned ids, consent-missing records, and
 *   providers without stored-voice support with a typed error — a
 *   designed voice is never silently replaced by another voice.
 */

export const DESIGNED_VOICE_CONSENT_STATEMENT = 'synthetic-voice-design-v1' as const;

export const DESIGNED_VOICE_ID_PATTERN = /^voice_[A-Za-z0-9_-]{1,154}$/;

export function isDesignedVoiceId(voice: string): boolean {
  return DESIGNED_VOICE_ID_PATTERN.test(voice);
}

export type DesignedVoiceErrorCode =
  | 'consent_missing'
  | 'consent_revoked'
  | 'voice_deleted'
  | 'unowned_voice'
  | 'provider_unsupported'
  | 'provider_mismatch';

export class DesignedVoiceError extends Error {
  readonly code: DesignedVoiceErrorCode;
  constructor(code: DesignedVoiceErrorCode, message: string) {
    super(message);
    this.name = 'DesignedVoiceError';
    this.code = code;
  }
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function isDesignedVoiceLifecycle(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['state', 'updatedAt', 'updatedBy', 'providerDeleteStatus', 'providerDeleteError', 'erasurePending'].includes(key))) return false;
  if (value.state !== 'consent_revoked' && value.state !== 'deleted' && value.state !== 'provider_delete_failed') return false;
  if (!isIsoTimestamp(value.updatedAt)) return false;
  if (value.updatedBy !== 'owner' && value.updatedBy !== 'mcp') return false;
  if (value.providerDeleteStatus !== undefined
    && (typeof value.providerDeleteStatus !== 'string'
      || !['deleted', 'already_absent', 'failed', 'unsupported'].includes(value.providerDeleteStatus))) return false;
  if (value.providerDeleteError !== undefined
    && (typeof value.providerDeleteError !== 'string' || value.providerDeleteError.length > 120)) return false;
  if (value.erasurePending !== undefined && value.erasurePending !== true) return false;
  // A deleted tombstone must carry a confirmed provider outcome; a failed
  // one must name why, so the record never overstates what happened.
  if (value.state === 'deleted' && value.providerDeleteStatus !== 'deleted' && value.providerDeleteStatus !== 'already_absent') return false;
  if (value.state === 'provider_delete_failed' && value.providerDeleteStatus !== 'failed' && value.providerDeleteStatus !== 'unsupported') return false;
  return true;
}

function isDesignedVoiceUsage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['synthesisCount', 'lastUsedAt'].includes(key))) return false;
  if (typeof value.synthesisCount !== 'number' || !Number.isInteger(value.synthesisCount) || value.synthesisCount < 0) return false;
  return value.lastUsedAt === undefined || isIsoTimestamp(value.lastUsedAt);
}

export function isDesignedVoiceRecord(value: unknown): value is DesignedVoiceRecord {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['provider', 'providerVoiceId', 'createdBy', 'createdAt', 'consent', 'lifecycle', 'usage'].includes(key))) return false;
  if (value.provider !== 'google') return false;
  if (typeof value.providerVoiceId !== 'string' || !isDesignedVoiceId(value.providerVoiceId)) return false;
  if (value.createdBy !== 'owner' && value.createdBy !== 'mcp') return false;
  if (!isIsoTimestamp(value.createdAt)) return false;
  if (value.lifecycle !== undefined && !isDesignedVoiceLifecycle(value.lifecycle)) return false;
  if (value.usage !== undefined && !isDesignedVoiceUsage(value.usage)) return false;
  const consent = value.consent;
  return isRecord(consent)
    && Object.keys(consent).every((key) => ['attested', 'statement', 'attestedAt'].includes(key))
    && consent.attested === true
    && consent.statement === DESIGNED_VOICE_CONSENT_STATEMENT
    && isIsoTimestamp(consent.attestedAt);
}

/** Lifecycle state of a record; slice-9 records without a tombstone are active. */
export function designedVoiceState(record: DesignedVoiceRecord): DesignedVoiceLifecycleState {
  return record.lifecycle?.state ?? 'active';
}

/**
 * #258 slice 10: consent revocation. The attestation stays on the record
 * as history; the tombstone makes the voice immediately unspeakable.
 * Revocation is not deletion — the provider-side voice still exists
 * until the owner deletes it.
 */
export function revokeDesignedVoiceConsent(
  record: DesignedVoiceRecord,
  by: DesignedVoiceRecord['createdBy'],
  now: Date = new Date(),
): DesignedVoiceRecord {
  return {
    ...record,
    lifecycle: { state: 'consent_revoked', updatedAt: now.toISOString(), updatedBy: by },
  };
}

export interface DesignedVoiceTombstoneOutcome {
  provider: 'deleted' | 'already_absent' | 'failed' | 'unsupported';
  by: DesignedVoiceRecord['createdBy'];
  providerError?: string;
  /** Erasure was requested; provider deletion still owed keeps it pending. */
  erase?: boolean;
}

/**
 * #258 slice 10: deletion tombstone. The local record refuses synthesis
 * from this moment regardless of the provider outcome; only a confirmed
 * provider deletion (or an already-absent voice) earns the `deleted`
 * state — failures and missing deletion contracts stay visibly pending.
 */
export function tombstoneDesignedVoice(
  record: DesignedVoiceRecord,
  outcome: DesignedVoiceTombstoneOutcome,
  now: Date = new Date(),
): DesignedVoiceRecord {
  const confirmed = outcome.provider === 'deleted' || outcome.provider === 'already_absent';
  return {
    ...record,
    lifecycle: {
      state: confirmed ? 'deleted' : 'provider_delete_failed',
      updatedAt: now.toISOString(),
      updatedBy: outcome.by,
      providerDeleteStatus: outcome.provider,
      ...(outcome.providerError ? { providerDeleteError: outcome.providerError.slice(0, 120) } : {}),
      ...(outcome.erase && !confirmed ? { erasurePending: true as const } : {}),
    },
  };
}

/** #258 slice 10: usage audit — counts successful syntheses only. */
export function recordDesignedVoiceUse(
  record: DesignedVoiceRecord,
  now: Date = new Date(),
): DesignedVoiceRecord {
  return {
    ...record,
    usage: {
      synthesisCount: (record.usage?.synthesisCount ?? 0) + 1,
      lastUsedAt: now.toISOString(),
    },
  };
}

/** Builds the durable record the server stamps at creation time. */
export function buildDesignedVoiceRecord(
  providerVoiceId: string,
  createdBy: DesignedVoiceRecord['createdBy'],
  now: Date = new Date(),
): DesignedVoiceRecord {
  const stamp = now.toISOString();
  return {
    provider: 'google',
    providerVoiceId,
    createdBy,
    createdAt: stamp,
    consent: { attested: true, statement: DESIGNED_VOICE_CONSENT_STATEMENT, attestedAt: stamp },
  };
}

export interface DesignedVoiceConsentAttestation {
  attested: true;
  createdBy: DesignedVoiceRecord['createdBy'];
}

/** Creation gate: no attestation, no billable provider call. */
export function assertDesignedVoiceConsent(
  consent: DesignedVoiceConsentAttestation | undefined,
): asserts consent is DesignedVoiceConsentAttestation {
  const attested: unknown = consent?.attested;
  if (attested !== true) {
    throw new DesignedVoiceError(
      'consent_missing',
      'Creating a designed voice requires a consent attestation: confirm the voice is a synthetic design from a written profile and does not clone a real person without their consent.',
    );
  }
}

/**
 * Synthesis gate for one requested voice. Preset/catalog voices pass
 * untouched; a designed id must be owned (a matching record rides with
 * the profile), consented, and spoken by the provider that stores it.
 * `providerId` is the active TTS slot id ('google-tts' stores voices;
 * every other slot refuses designed voices typed).
 */
export function assertDesignedVoiceUsable(
  voice: string,
  profile: VoiceProfile | undefined,
  providerId: string,
): void {
  const record = profile?.designed;
  if (!isDesignedVoiceId(voice) && !record) return;
  if (providerId !== 'google-tts') {
    throw new DesignedVoiceError(
      'provider_unsupported',
      `Designed voices are stored voices served by Google TTS; speech provider '${providerId}' has no stored-voice contract and will not substitute another voice. Switch TTS_PROVIDER to google or choose a catalog voice.`,
    );
  }
  if (!record || record.providerVoiceId !== voice) {
    throw new DesignedVoiceError(
      'unowned_voice',
      `Designed voice '${voice}' has no stored designed-voice record in this workspace; refusing to speak with an unowned voice. Create it in Settings (with the consent attestation) or choose a preset voice.`,
    );
  }
  if (!isDesignedVoiceRecord(record)) {
    throw new DesignedVoiceError(
      'consent_missing',
      `Designed voice '${voice}' is missing its consent attestation record; refusing to speak with it. Re-attest it in Settings before use.`,
    );
  }
  // #258 slice 10: lifecycle tombstones refuse immediately and typed —
  // a revoked consent or a deleted voice never speaks again, and a
  // pending provider deletion never silently keeps the voice alive.
  const state = designedVoiceState(record);
  if (state === 'consent_revoked') {
    throw new DesignedVoiceError(
      'consent_revoked',
      `Designed voice '${voice}' had its consent attestation revoked; refusing to speak with it. Re-attest it in Settings or choose another voice.`,
    );
  }
  if (state === 'deleted' || state === 'provider_delete_failed') {
    throw new DesignedVoiceError(
      'voice_deleted',
      state === 'deleted'
        ? `Designed voice '${voice}' was deleted; refusing to speak with it. Choose another voice.`
        : `Designed voice '${voice}' is deleted locally with provider deletion pending; refusing to speak with it. Retry the deletion in Settings or choose another voice.`,
    );
  }
}

/**
 * Save gate for persona voice profiles: every designed id must carry its
 * matching consented record. Runs at settings-save time (dashboard and
 * MCP share `updateSettings`), never at load time, so personas stored
 * before this contract still boot — they simply cannot speak or re-save
 * the designed voice until the owner attests it.
 */
export function assertDesignedVoiceProfilesSavable(profiles: readonly VoiceProfile[]): void {
  for (const profile of profiles) {
    if (!isDesignedVoiceId(profile.voice) && !profile.designed) continue;
    if (!profile.designed) {
      throw new DesignedVoiceError(
        'consent_missing',
        `Voice profile '${profile.name}' uses designed voice '${profile.voice}' without a consent attestation record; attest it in Settings before saving.`,
      );
    }
    if (profile.designed.providerVoiceId !== profile.voice) {
      throw new DesignedVoiceError(
        'provider_mismatch',
        `Voice profile '${profile.name}' designed-voice record does not match its voice id ('${profile.designed.providerVoiceId}' vs '${profile.voice}'); refusing to save a mismatched record.`,
      );
    }
    if (!isDesignedVoiceRecord(profile.designed)) {
      throw new DesignedVoiceError(
        'consent_missing',
        `Voice profile '${profile.name}' designed-voice record is incomplete or missing its consent attestation; re-attest it in Settings before saving.`,
      );
    }
    // #258 slice 10: a non-active tombstone may be kept for audit and
    // deletion retry, but only on a disabled profile — an enabled
    // revoked/deleted voice would be selected and then refuse at speak
    // time, which is exactly the surprise the save gate exists to stop.
    const state = designedVoiceState(profile.designed);
    if (state !== 'active' && profile.enabled) {
      throw new DesignedVoiceError(
        state === 'consent_revoked' ? 'consent_revoked' : 'voice_deleted',
        `Voice profile '${profile.name}' uses designed voice '${profile.voice}' whose lifecycle state is '${state}'; disable the profile before saving.`,
      );
    }
  }
}
