import { isRecord } from './sqlite-values';
import type { DesignedVoiceRecord, VoiceProfile } from './types';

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

export function isDesignedVoiceRecord(value: unknown): value is DesignedVoiceRecord {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['provider', 'providerVoiceId', 'createdBy', 'createdAt', 'consent'].includes(key))) return false;
  if (value.provider !== 'google') return false;
  if (typeof value.providerVoiceId !== 'string' || !isDesignedVoiceId(value.providerVoiceId)) return false;
  if (value.createdBy !== 'owner' && value.createdBy !== 'mcp') return false;
  if (!isIsoTimestamp(value.createdAt)) return false;
  const consent = value.consent;
  return isRecord(consent)
    && Object.keys(consent).every((key) => ['attested', 'statement', 'attestedAt'].includes(key))
    && consent.attested === true
    && consent.statement === DESIGNED_VOICE_CONSENT_STATEMENT
    && isIsoTimestamp(consent.attestedAt);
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
  }
}
