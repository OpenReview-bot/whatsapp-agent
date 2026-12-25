import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isDesignedVoiceId } from '../domain/designed-voices';
import { isRecord } from '../domain/sqlite-values';

/** On-disk format of the encrypted voice-sample store (#258 slice 14), shared by the store and key rotation. */
export const STORE_VERSION = 1;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
export const KEY_BYTES = 32;

export type SampleKind = 'source' | 'consent';

export interface EncryptedSample {
  iv: string;
  tag: string;
  data: string;
  sha256: string;
  bytes: number;
}

export interface StoredEntry {
  version: number;
  ownerHash: string;
  voiceId: string;
  createdAt: string;
  expiresAt: string;
  source: EncryptedSample;
  consent: EncryptedSample;
}

export function ownerHash(ownerId: string): string {
  return createHash('sha256').update(ownerId).digest('hex');
}

export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function isEncryptedSample(value: unknown): value is EncryptedSample {
  return isRecord(value)
    && typeof value.iv === 'string' && typeof value.tag === 'string' && typeof value.data === 'string'
    && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256)
    && typeof value.bytes === 'number' && Number.isInteger(value.bytes) && value.bytes > 0;
}

export function isStoredEntry(value: unknown): value is StoredEntry {
  return isRecord(value)
    && value.version === STORE_VERSION
    && typeof value.ownerHash === 'string' && /^[0-9a-f]{64}$/.test(value.ownerHash)
    && typeof value.voiceId === 'string' && isDesignedVoiceId(value.voiceId)
    && isIsoTimestamp(value.createdAt) && isIsoTimestamp(value.expiresAt)
    && isEncryptedSample(value.source) && isEncryptedSample(value.consent);
}

function sampleAad(ownerHashValue: string, voiceId: string, kind: SampleKind): Buffer {
  return Buffer.from(`voice-sample:v${STORE_VERSION}:${ownerHashValue}:${voiceId}:${kind}`, 'utf8');
}

/** AES-256-GCM with a random IV; the additional data binds owner scope, voice id and sample kind. */
export function sealSample(key: Buffer, ownerHashValue: string, voiceId: string, kind: SampleKind, sample: Buffer): EncryptedSample {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(sampleAad(ownerHashValue, voiceId, kind));
  const data = Buffer.concat([cipher.update(sample), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
    sha256: createHash('sha256').update(sample).digest('hex'),
    bytes: sample.length,
  };
}

/** Decrypts and verifies one sample; throws on a wrong key, tampering or a failed integrity check. */
export function openSample(key: Buffer, ownerHashValue: string, voiceId: string, kind: SampleKind, encrypted: EncryptedSample): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'), { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(sampleAad(ownerHashValue, voiceId, kind));
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
  const sample = Buffer.concat([decipher.update(Buffer.from(encrypted.data, 'base64')), decipher.final()]);
  if (sample.length !== encrypted.bytes || createHash('sha256').update(sample).digest('hex') !== encrypted.sha256) {
    throw new Error('sample integrity check failed');
  }
  return sample;
}
