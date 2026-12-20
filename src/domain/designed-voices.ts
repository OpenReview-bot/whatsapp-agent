import { createHash } from 'node:crypto';
import { isRecord } from './sqlite-values';
import type { ClonedVoiceProvenance, DesignedVoiceLifecycleState, DesignedVoiceRecord, VoiceProfile } from './types';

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

/**
 * #258 slice 13: cloning replicates a real person's voice from samples,
 * so it carries a distinct consent statement from voice design. The
 * attestation states the samples are the uploader's own voice or a
 * donor's voice used with that donor's consent, and the provider
 * additionally verifies a consent recording from the same speaker
 * before creating the voice.
 */
export const CLONE_VOICE_CONSENT_STATEMENT = 'voice-clone-consent-v1' as const;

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
  | 'provider_mismatch'
  | 'clone_consent_missing'
  | 'sample_invalid'
  | 'sample_too_large'
  | 'clone_unsupported';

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

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * #258 slice 13: clone provenance validation. Samples are never
 * retained, so a record claiming retention is invalid — there is no
 * encrypted sample store to retain them in, and the record must not
 * pretend otherwise. A donor clone must carry the donor-consent flag.
 */
function isClonedVoiceProvenance(value: unknown): value is ClonedVoiceProvenance {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['sampleOwnership', 'donorConsentAttested', 'sourceAudioSha256', 'consentAudioSha256', 'sourceAudioBytes', 'consentAudioBytes', 'sampleFormat', 'uploadedBy', 'uploadedAt', 'consentVerifiedByProvider', 'samplesRetained'].includes(key))) return false;
  if (value.sampleOwnership !== 'own_voice' && value.sampleOwnership !== 'consented_donor') return false;
  if (value.sampleOwnership === 'consented_donor' && value.donorConsentAttested !== true) return false;
  if (value.donorConsentAttested !== undefined && value.donorConsentAttested !== true) return false;
  if (typeof value.sourceAudioSha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sourceAudioSha256)) return false;
  if (typeof value.consentAudioSha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.consentAudioSha256)) return false;
  if (typeof value.sourceAudioBytes !== 'number' || !Number.isInteger(value.sourceAudioBytes) || value.sourceAudioBytes <= 0) return false;
  if (typeof value.consentAudioBytes !== 'number' || !Number.isInteger(value.consentAudioBytes) || value.consentAudioBytes <= 0) return false;
  if (value.sampleFormat !== 'wav-pcm16-mono-24khz') return false;
  if (value.uploadedBy !== 'owner' && value.uploadedBy !== 'mcp') return false;
  if (!isIsoTimestamp(value.uploadedAt)) return false;
  return value.consentVerifiedByProvider === true && value.samplesRetained === false;
}

export function isDesignedVoiceRecord(value: unknown): value is DesignedVoiceRecord {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => ['provider', 'providerVoiceId', 'createdBy', 'createdAt', 'consent', 'clone', 'lifecycle', 'usage'].includes(key))) return false;
  if (value.provider !== 'google') return false;
  if (typeof value.providerVoiceId !== 'string' || !isDesignedVoiceId(value.providerVoiceId)) return false;
  if (value.createdBy !== 'owner' && value.createdBy !== 'mcp') return false;
  if (!isIsoTimestamp(value.createdAt)) return false;
  if (value.lifecycle !== undefined && !isDesignedVoiceLifecycle(value.lifecycle)) return false;
  if (value.usage !== undefined && !isDesignedVoiceUsage(value.usage)) return false;
  const consent = value.consent;
  if (!isRecord(consent)
    || !Object.keys(consent).every((key) => ['attested', 'statement', 'attestedAt'].includes(key))
    || consent.attested !== true
    || !isIsoTimestamp(consent.attestedAt)) return false;
  // #258 slice 13: consent statement and clone provenance must agree —
  // a cloned voice under the design statement never consented to
  // cloning, and a clone statement without provenance proves nothing.
  if (value.clone !== undefined) {
    return consent.statement === CLONE_VOICE_CONSENT_STATEMENT && isClonedVoiceProvenance(value.clone);
  }
  return consent.statement === DESIGNED_VOICE_CONSENT_STATEMENT;
}

/** True when the record is a voice cloned from samples (slice 13). */
export function isClonedVoiceRecord(record: DesignedVoiceRecord): boolean {
  return record.clone !== undefined;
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
  if (!consent || attested !== true) {
    throw new DesignedVoiceError(
      'consent_missing',
      'Creating a designed voice requires a consent attestation: confirm the voice is a synthetic design from a written profile and does not clone a real person without their consent.',
    );
  }
}

/**
 * #258 slice 13: voice cloning from samples.
 *
 * Cloning needs two recordings of the same adult speaker — a reference
 * (source) sample and a consent recording in which the speaker reads
 * the provider's consent statement; the provider verifies the consent
 * recording before creating the voice, so a third party's voice cannot
 * be cloned from scraped audio alone. This module adds the workspace
 * gates in front of that provider verification: an explicit
 * sample-ownership + consent attestation (distinct consent statement),
 * bounded sample validation, and hash-only provenance. Raw samples are
 * held in memory for the provider call and then discarded — the repo
 * has no encrypted-at-rest sample store, so retention is refused
 * structurally rather than improvised.
 */

export interface CloneVoiceSamples {
  sourceAudio: Buffer;
  consentAudio: Buffer;
}

export interface CloneConsentAttestation {
  attested: true;
  createdBy: DesignedVoiceRecord['createdBy'];
  sampleOwnership: ClonedVoiceProvenance['sampleOwnership'];
  donorConsentAttested?: true;
}

/** Clone creation gate: no attestation, no provider call. */
export function assertCloneConsent(
  consent: CloneConsentAttestation | undefined,
): asserts consent is CloneConsentAttestation {
  const attested: unknown = consent?.attested;
  if (!consent || attested !== true) {
    throw new DesignedVoiceError(
      'clone_consent_missing',
      'Cloning a voice requires a consent attestation: confirm the samples are your own voice, or a donor voice used with that donor\u2019s consent, and that the consent recording is the same speaker reading the consent statement.',
    );
  }
  if (consent.sampleOwnership !== 'own_voice' && consent.sampleOwnership !== 'consented_donor') {
    throw new DesignedVoiceError(
      'clone_consent_missing',
      'Cloning a voice requires declaring whose voice the samples carry: your own voice, or a donor voice used with that donor\u2019s consent.',
    );
  }
  if (consent.sampleOwnership === 'consented_donor' && consent.donorConsentAttested !== true) {
    throw new DesignedVoiceError(
      'clone_consent_missing',
      'Cloning a donor\u2019s voice requires attesting that the donor consented to their voice being cloned; third-party samples without donor consent are refused.',
    );
  }
}

/** WAV PCM16 mono 24 kHz: 48,000 bytes per second of audio. */
const CLONE_SAMPLE_BYTES_PER_SECOND = 48_000;
export const CLONE_SOURCE_MIN_SECONDS = 10;
export const CLONE_SOURCE_MAX_SECONDS = 120;
export const CLONE_CONSENT_MIN_SECONDS = 3;
export const CLONE_CONSENT_MAX_SECONDS = 60;
/** Hard byte caps (duration cap + WAV header slack), checked before parsing. */
export const CLONE_SOURCE_MAX_BYTES = CLONE_SOURCE_MAX_SECONDS * CLONE_SAMPLE_BYTES_PER_SECOND + 65_536;
export const CLONE_CONSENT_MAX_BYTES = CLONE_CONSENT_MAX_SECONDS * CLONE_SAMPLE_BYTES_PER_SECOND + 65_536;

interface WavSampleInfo {
  durationSeconds: number;
  bytes: number;
  sha256: string;
}

export interface ValidatedCloneSamples {
  source: WavSampleInfo;
  consent: WavSampleInfo;
}

/**
 * Parses a WAV sample strictly: RIFF/WAVE container, a PCM fmt chunk
 * (16-bit, mono, 24 kHz — the provider's replication format), and a
 * data chunk whose declared length fits the buffer. Anything else is
 * refused typed before any provider call; the provider re-verifies
 * content (speaker match, consent statement) server-side.
 */
function parseCloneWavSample(sample: Buffer, label: 'source' | 'consent'): WavSampleInfo {
  const invalid = (reason: string): DesignedVoiceError => new DesignedVoiceError(
    'sample_invalid',
    `The ${label} sample is not a usable cloning sample: ${reason}. Provide a WAV file with 16-bit PCM, mono, 24 kHz audio.`,
  );
  if (sample.length < 44) throw invalid('file is too small to be a WAV recording');
  if (sample.toString('ascii', 0, 4) !== 'RIFF' || sample.toString('ascii', 8, 12) !== 'WAVE') {
    throw invalid('file is not a WAV container');
  }
  let fmt: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | undefined;
  let dataBytes: number | undefined;
  let offset = 12;
  while (offset + 8 <= sample.length) {
    const chunkId = sample.toString('ascii', offset, offset + 4);
    const chunkSize = sample.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkStart + chunkSize > sample.length) throw invalid('a WAV chunk extends past the end of the file');
    if (chunkId === 'fmt ') {
      if (chunkSize < 16) throw invalid('the WAV format chunk is truncated');
      fmt = {
        audioFormat: sample.readUInt16LE(chunkStart),
        channels: sample.readUInt16LE(chunkStart + 2),
        sampleRate: sample.readUInt32LE(chunkStart + 4),
        bitsPerSample: sample.readUInt16LE(chunkStart + 14),
      };
    } else if (chunkId === 'data') {
      dataBytes = chunkSize;
    }
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }
  if (!fmt) throw invalid('the WAV format chunk is missing');
  if (dataBytes === undefined) throw invalid('the WAV audio data chunk is missing');
  if (fmt.audioFormat !== 1) throw invalid('audio is not linear PCM');
  if (fmt.channels !== 1) throw invalid('audio is not mono');
  if (fmt.sampleRate !== 24000) throw invalid('audio sample rate is not 24 kHz');
  if (fmt.bitsPerSample !== 16) throw invalid('audio is not 16-bit');
  const durationSeconds = dataBytes / CLONE_SAMPLE_BYTES_PER_SECOND;
  const min = label === 'source' ? CLONE_SOURCE_MIN_SECONDS : CLONE_CONSENT_MIN_SECONDS;
  const max = label === 'source' ? CLONE_SOURCE_MAX_SECONDS : CLONE_CONSENT_MAX_SECONDS;
  if (durationSeconds < min) throw invalid(`recording is ${durationSeconds.toFixed(1)}s; at least ${min}s of speech is required`);
  if (durationSeconds > max) {
    throw new DesignedVoiceError(
      'sample_too_large',
      `The ${label} sample is ${durationSeconds.toFixed(1)}s; cloning samples are capped at ${max}s. Trim the recording and retry.`,
    );
  }
  return { durationSeconds, bytes: sample.length, sha256: createHash('sha256').update(sample).digest('hex') };
}

/** Validates both cloning samples; returns provenance facts (hashes, sizes). */
export function validateCloneSamples(samples: CloneVoiceSamples): ValidatedCloneSamples {
  if (samples.sourceAudio.length > CLONE_SOURCE_MAX_BYTES) {
    throw new DesignedVoiceError('sample_too_large', `The source sample exceeds the ${CLONE_SOURCE_MAX_SECONDS}s cloning cap. Trim the recording and retry.`);
  }
  if (samples.consentAudio.length > CLONE_CONSENT_MAX_BYTES) {
    throw new DesignedVoiceError('sample_too_large', `The consent sample exceeds the ${CLONE_CONSENT_MAX_SECONDS}s cloning cap. Trim the recording and retry.`);
  }
  return {
    source: parseCloneWavSample(samples.sourceAudio, 'source'),
    consent: parseCloneWavSample(samples.consentAudio, 'consent'),
  };
}

/** Builds the durable cloned-voice record stamped after provider creation. */
export function buildClonedVoiceRecord(
  providerVoiceId: string,
  consent: CloneConsentAttestation,
  samples: CloneVoiceSamples,
  now: Date = new Date(),
): DesignedVoiceRecord {
  const validated = validateCloneSamples(samples);
  const stamp = now.toISOString();
  return {
    provider: 'google',
    providerVoiceId,
    createdBy: consent.createdBy,
    createdAt: stamp,
    consent: { attested: true, statement: CLONE_VOICE_CONSENT_STATEMENT, attestedAt: stamp },
    clone: {
      sampleOwnership: consent.sampleOwnership,
      ...(consent.sampleOwnership === 'consented_donor' ? { donorConsentAttested: true as const } : {}),
      sourceAudioSha256: validated.source.sha256,
      consentAudioSha256: validated.consent.sha256,
      sourceAudioBytes: validated.source.bytes,
      consentAudioBytes: validated.consent.bytes,
      sampleFormat: 'wav-pcm16-mono-24khz',
      uploadedBy: consent.createdBy,
      uploadedAt: stamp,
      consentVerifiedByProvider: true,
      samplesRetained: false,
    },
  };
}

/**
 * Synthetic-audio disclosure metadata for transports that can carry it
 * (Ogg Opus comments, HTTP response headers). Stored voices are
 * synthetic by construction; cloned voices disclose their origin and
 * consent basis so a listener-side surface can label the audio.
 */
export interface SyntheticAudioDisclosure {
  synthetic: true;
  origin: 'cloned' | 'designed';
  voiceId: string;
  consentStatement: DesignedVoiceRecord['consent']['statement'];
}

export function syntheticAudioDisclosure(profile: VoiceProfile | undefined): SyntheticAudioDisclosure | undefined {
  const record = profile?.designed;
  if (!record || !isDesignedVoiceRecord(record)) return undefined;
  return {
    synthetic: true,
    origin: record.clone ? 'cloned' : 'designed',
    voiceId: record.providerVoiceId,
    consentStatement: record.consent.statement,
  };
}

/** One-line disclosure text for audio-container comments. */
export function syntheticAudioDisclosureComment(disclosure: SyntheticAudioDisclosure): string {
  return `Synthetic audio: ${disclosure.origin} voice ${disclosure.voiceId} (consent ${disclosure.consentStatement})`;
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
