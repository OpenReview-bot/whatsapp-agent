import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLONE_CONSENT_MAX_BYTES,
  CLONE_SOURCE_MAX_BYTES,
  DesignedVoiceError,
  isDesignedVoiceId,
  validateCloneSamples,
  type CloneVoiceSamples,
} from '../domain/designed-voices';
import { isRecord } from '../domain/sqlite-values';

/**
 * #258 slice 14: encrypted-at-rest store for voice-cloning samples.
 *
 * Voice samples are biometric data, so retention is opt-in and the
 * store is built to minimize what a leak can expose:
 * - AES-256-GCM per sample with a random IV; the additional data binds
 *   owner scope, voice id, and sample kind, so ciphertext cannot be
 *   replayed under another owner or voice.
 * - The key comes from `WA_VOICE_SAMPLE_KEY` (base64 or hex, 32
 *   bytes). Without a valid key the store is unavailable and retention
 *   refuses typed — cloning without retention keeps working. No key
 *   is ever generated or persisted beside the ciphertext.
 * - Entries are scoped per owner (the workspace settings scope), live
 *   as 0600 files under a 0700 directory (the AssistantSettingsStore
 *   pattern), and carry a bounded expiry: loading an expired entry
 *   purges it and refuses typed.
 * - Plaintext hashes are verified after decryption; any integrity
 *   failure refuses typed instead of handing tampered audio to the
 *   provider.
 */

export const VOICE_SAMPLE_KEY_ENV = 'WA_VOICE_SAMPLE_KEY';
const STORE_VERSION = 1;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_BYTES = 32;

export interface StoredVoiceSampleMeta {
  voiceId: string;
  createdAt: string;
  expiresAt: string;
  sourceSha256: string;
  consentSha256: string;
  sourceBytes: number;
  consentBytes: number;
}

export interface LoadedVoiceSamples {
  samples: CloneVoiceSamples;
  meta: StoredVoiceSampleMeta;
}

export interface VoiceSampleStoreStatus {
  available: boolean;
  retained: number;
  expiredPending: number;
  nearestExpiry?: string;
}

interface EncryptedSample {
  iv: string;
  tag: string;
  data: string;
  sha256: string;
  bytes: number;
}

interface StoredEntry {
  version: number;
  ownerHash: string;
  voiceId: string;
  createdAt: string;
  expiresAt: string;
  source: EncryptedSample;
  consent: EncryptedSample;
}

export interface VoiceSampleStoreOptions {
  /** Directory holding the encrypted entries; omit for an ephemeral in-memory store. */
  directory?: string;
  /** 32-byte AES key; omit to make the store unavailable (retention refuses). */
  key?: Buffer;
}

/** Resolves the sample-store key from the environment; undefined when absent or malformed. */
export function resolveVoiceSampleStoreKey(env: Record<string, string | undefined>): Buffer | undefined {
  const raw = env[VOICE_SAMPLE_KEY_ENV]?.trim();
  if (!raw) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
  }
  return undefined;
}

/** Builds the store for a composition root: `<dataDir>/voice-samples`, key from the environment. */
export function createVoiceSampleStoreFromEnv(
  env: Record<string, string | undefined>,
  dataDir: string,
): VoiceSampleStore {
  const key = resolveVoiceSampleStoreKey(env);
  return new VoiceSampleStore({
    ...(dataDir === ':memory:' ? {} : { directory: join(dataDir, 'voice-samples') }),
    ...(key ? { key } : {}),
  });
}

function ownerHash(ownerId: string): string {
  return createHash('sha256').update(ownerId).digest('hex');
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function isEncryptedSample(value: unknown): value is EncryptedSample {
  return isRecord(value)
    && typeof value.iv === 'string' && typeof value.tag === 'string' && typeof value.data === 'string'
    && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256)
    && typeof value.bytes === 'number' && Number.isInteger(value.bytes) && value.bytes > 0;
}

function isStoredEntry(value: unknown): value is StoredEntry {
  return isRecord(value)
    && value.version === STORE_VERSION
    && typeof value.ownerHash === 'string' && /^[0-9a-f]{64}$/.test(value.ownerHash)
    && typeof value.voiceId === 'string' && isDesignedVoiceId(value.voiceId)
    && isIsoTimestamp(value.createdAt) && isIsoTimestamp(value.expiresAt)
    && isEncryptedSample(value.source) && isEncryptedSample(value.consent);
}

export class VoiceSampleStore {
  private readonly directory: string | undefined;
  private readonly key: Buffer | undefined;
  private readonly ephemeral = new Map<string, StoredEntry>();

  constructor(options: VoiceSampleStoreOptions = {}) {
    this.directory = options.directory;
    this.key = options.key && options.key.length === KEY_BYTES ? options.key : undefined;
  }

  /** True when retention can be offered: a valid key is configured. */
  get available(): boolean {
    return this.key !== undefined;
  }

  get unavailableReason(): string | undefined {
    return this.key === undefined
      ? `Voice-sample retention is unavailable: set ${VOICE_SAMPLE_KEY_ENV} to a base64 or hex 32-byte key to enable the encrypted sample store. Cloning without retention still works.`
      : undefined;
  }

  private requireKey(): Buffer {
    if (!this.key) {
      throw new DesignedVoiceError('sample_store_unavailable', this.unavailableReason ?? 'Voice-sample retention is unavailable.');
    }
    return this.key;
  }

  private path(ownerId: string, voiceId: string): string {
    if (!this.directory) throw new Error('Voice sample store directory unavailable');
    return join(this.directory, ownerHash(ownerId), `${voiceId}.json`);
  }

  private mapKey(ownerId: string, voiceId: string): string {
    return `${ownerHash(ownerId)}:${voiceId}`;
  }

  private encrypt(ownerId: string, voiceId: string, kind: 'source' | 'consent', sample: Buffer): EncryptedSample {
    const iv = randomBytes(GCM_IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.requireKey(), iv, { authTagLength: GCM_TAG_BYTES });
    cipher.setAAD(Buffer.from(`voice-sample:v${STORE_VERSION}:${ownerHash(ownerId)}:${voiceId}:${kind}`, 'utf8'));
    const data = Buffer.concat([cipher.update(sample), cipher.final()]);
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
      sha256: createHash('sha256').update(sample).digest('hex'),
      bytes: sample.length,
    };
  }

  private decrypt(ownerId: string, voiceId: string, kind: 'source' | 'consent', encrypted: EncryptedSample): Buffer {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.requireKey(), Buffer.from(encrypted.iv, 'base64'), { authTagLength: GCM_TAG_BYTES });
      decipher.setAAD(Buffer.from(`voice-sample:v${STORE_VERSION}:${ownerHash(ownerId)}:${voiceId}:${kind}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
      const sample = Buffer.concat([decipher.update(Buffer.from(encrypted.data, 'base64')), decipher.final()]);
      if (sample.length !== encrypted.bytes || createHash('sha256').update(sample).digest('hex') !== encrypted.sha256) {
        throw new Error('sample integrity check failed');
      }
      return sample;
    } catch {
      throw new DesignedVoiceError(
        'samples_corrupt',
        'The retained voice samples could not be decrypted or failed their integrity check (wrong key or damaged store). Erase the retained samples and clone again from fresh recordings.',
      );
    }
  }

  private readEntry(ownerId: string, voiceId: string): StoredEntry | undefined {
    if (!this.directory) return this.ephemeral.get(this.mapKey(ownerId, voiceId));
    let raw: string;
    try {
      raw = readFileSync(this.path(ownerId, voiceId), 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (!isStoredEntry(parsed) || parsed.ownerHash !== ownerHash(ownerId) || parsed.voiceId !== voiceId) {
      throw new DesignedVoiceError(
        'samples_corrupt',
        'The retained voice-sample entry is damaged or does not belong to this owner and voice. Erase the retained samples and clone again from fresh recordings.',
      );
    }
    return parsed;
  }

  private writeEntry(ownerId: string, entry: StoredEntry): void {
    if (!this.directory) {
      this.ephemeral.set(this.mapKey(ownerId, entry.voiceId), entry);
      return;
    }
    const target = this.path(ownerId, entry.voiceId);
    mkdirSync(join(this.directory, ownerHash(ownerId)), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private removeEntry(ownerId: string, voiceId: string): boolean {
    if (!this.directory) return this.ephemeral.delete(this.mapKey(ownerId, voiceId));
    try {
      rmSync(this.path(ownerId, voiceId));
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  private metaOf(entry: StoredEntry): StoredVoiceSampleMeta {
    return {
      voiceId: entry.voiceId,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      sourceSha256: entry.source.sha256,
      consentSha256: entry.consent.sha256,
      sourceBytes: entry.source.bytes,
      consentBytes: entry.consent.bytes,
    };
  }

  /**
   * Retains both samples encrypted under the owner's scope. Samples
   * are re-validated here (bounded WAV) so the store never holds
   * audio the clone gate would refuse.
   */
  put(ownerId: string, voiceId: string, samples: CloneVoiceSamples, expiresAt: string, now: Date = new Date()): StoredVoiceSampleMeta {
    this.requireKey();
    if (!isDesignedVoiceId(voiceId)) {
      throw new DesignedVoiceError('samples_not_retained', `Voice id '${voiceId}' is not a stored voice id; samples cannot be retained for it.`);
    }
    if (!isIsoTimestamp(expiresAt) || Date.parse(expiresAt) <= now.getTime()) {
      throw new DesignedVoiceError('retention_consent_missing', 'Sample retention requires a future expiry; choose a bounded retention window.');
    }
    if (samples.sourceAudio.length > CLONE_SOURCE_MAX_BYTES || samples.consentAudio.length > CLONE_CONSENT_MAX_BYTES) {
      throw new DesignedVoiceError('sample_too_large', 'A cloning sample exceeds the size cap and cannot be retained.');
    }
    validateCloneSamples(samples);
    const entry: StoredEntry = {
      version: STORE_VERSION,
      ownerHash: ownerHash(ownerId),
      voiceId,
      createdAt: now.toISOString(),
      expiresAt,
      source: this.encrypt(ownerId, voiceId, 'source', samples.sourceAudio),
      consent: this.encrypt(ownerId, voiceId, 'consent', samples.consentAudio),
    };
    this.writeEntry(ownerId, entry);
    return this.metaOf(entry);
  }

  /**
   * Loads retained samples for re-cloning. Missing entries refuse
   * `samples_not_retained`; expired entries are purged on sight and
   * refuse `samples_expired`; integrity failures refuse
   * `samples_corrupt`. Decrypted samples are re-validated as bounded
   * WAV before they can reach the provider again.
   */
  get(ownerId: string, voiceId: string, now: Date = new Date()): LoadedVoiceSamples {
    this.requireKey();
    const entry = this.readEntry(ownerId, voiceId);
    if (!entry) {
      throw new DesignedVoiceError(
        'samples_not_retained',
        'No retained voice samples exist for this voice in this workspace. Clone it again from fresh samples to re-create it.',
      );
    }
    if (Date.parse(entry.expiresAt) <= now.getTime()) {
      this.removeEntry(ownerId, voiceId);
      throw new DesignedVoiceError(
        'samples_expired',
        'The retained voice samples passed their retention expiry and were purged. Clone the voice again from fresh samples.',
      );
    }
    const samples: CloneVoiceSamples = {
      sourceAudio: this.decrypt(ownerId, voiceId, 'source', entry.source),
      consentAudio: this.decrypt(ownerId, voiceId, 'consent', entry.consent),
    };
    validateCloneSamples(samples);
    return { samples, meta: this.metaOf(entry) };
  }

  /** Destroys the retained ciphertext for one voice. True when an entry existed. */
  erase(ownerId: string, voiceId: string): boolean {
    if (!isDesignedVoiceId(voiceId)) return false;
    return this.removeEntry(ownerId, voiceId);
  }

  /** Moves a retained entry to a new voice id (re-clone), preserving expiry. */
  rekey(ownerId: string, fromVoiceId: string, toVoiceId: string, samples: CloneVoiceSamples, now: Date = new Date()): StoredVoiceSampleMeta {
    const entry = this.readEntry(ownerId, fromVoiceId);
    if (!entry) {
      throw new DesignedVoiceError('samples_not_retained', 'No retained voice samples exist to move to the re-cloned voice.');
    }
    const meta = this.put(ownerId, toVoiceId, samples, entry.expiresAt, now);
    this.removeEntry(ownerId, fromVoiceId);
    return meta;
  }

  /** Retention metadata for one owner (never sample bytes). */
  list(ownerId: string): StoredVoiceSampleMeta[] {
    const entries: StoredEntry[] = [];
    if (!this.directory) {
      for (const [key, entry] of this.ephemeral) {
        if (key.startsWith(`${ownerHash(ownerId)}:`)) entries.push(entry);
      }
    } else {
      let names: string[];
      try {
        names = readdirSync(join(this.directory, ownerHash(ownerId)));
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return [];
        throw error;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const entry = this.readEntry(ownerId, name.slice(0, -'.json'.length));
        if (entry) entries.push(entry);
      }
    }
    return entries.map((entry) => this.metaOf(entry)).toSorted((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  }

  /** Purges expired entries for one owner; returns how many were removed. */
  sweepExpired(ownerId: string, now: Date = new Date()): number {
    let removed = 0;
    for (const meta of this.list(ownerId)) {
      if (Date.parse(meta.expiresAt) <= now.getTime() && this.removeEntry(ownerId, meta.voiceId)) removed++;
    }
    return removed;
  }

  status(ownerId: string, now: Date = new Date()): VoiceSampleStoreStatus {
    const metas = this.available ? this.list(ownerId) : [];
    const live = metas.filter((meta) => Date.parse(meta.expiresAt) > now.getTime());
    return {
      available: this.available,
      retained: live.length,
      expiredPending: metas.length - live.length,
      ...(live[0] ? { nearestExpiry: live[0].expiresAt } : {}),
    };
  }
}
