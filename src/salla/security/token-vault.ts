/**
 * Salla OAuth token vault (docs/salla/02-salla-oauth-and-webhooks.md §2).
 *
 * Tokens are sealed with AES-256-GCM under `SALLA_TOKEN_ENCRYPTION_KEY` (32 bytes as 64 hex chars)
 * in the wire format `v1:<iv 24 hex>:<tag 32 hex>:<ciphertext hex>`, with a fresh 96-bit IV per
 * call. Callers bind each ciphertext to its merchant through the additional authenticated data, so
 * a sealed token copied onto another tenant's row fails to open instead of leaking across tenants.
 * A wrong key, a tampered part or a wrong binding all throw the same `DECRYPT_FAILED`, and no
 * partial plaintext is ever returned.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const IV_HEX = /^[0-9a-f]{24}$/;
const TAG_HEX = /^[0-9a-f]{32}$/;
const CIPHERTEXT_HEX = /^(?:[0-9a-f]{2})+$/;
const MAX_PLAINTEXT_BYTES = 16 * 1024;

export type SallaCryptoErrorCode = 'INVALID_KEY' | 'EMPTY_PLAINTEXT' | 'DECRYPT_FAILED';

export class SallaCryptoError extends Error {
  constructor(readonly code: SallaCryptoErrorCode) {
    super(code === 'INVALID_KEY'
      ? 'Salla token key must be 64 hex characters'
      : code === 'EMPTY_PLAINTEXT'
        ? 'Salla token to encrypt is empty or too long'
        : 'Salla token could not be decrypted');
    this.name = 'SallaCryptoError';
  }
}

function keyOf(keyHex: string): Buffer {
  if (typeof keyHex !== 'string' || !HEX_KEY.test(keyHex)) throw new SallaCryptoError('INVALID_KEY');
  return Buffer.from(keyHex, 'hex');
}

/** Seals one token; `binding` (the merchant id) must be given again to open it. */
export function encryptToken(plaintext: string, keyHex: string, binding = ''): string {
  const key = keyOf(keyHex);
  if (typeof plaintext !== 'string' || plaintext.length === 0 || Buffer.byteLength(plaintext, 'utf8') > MAX_PLAINTEXT_BYTES) {
    throw new SallaCryptoError('EMPTY_PLAINTEXT');
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(`salla-token:${binding}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${VERSION}:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

/** Opens a token sealed by `encryptToken` under the same key and binding. */
export function decryptToken(encoded: string, keyHex: string, binding = ''): string {
  const key = keyOf(keyHex);
  const parts = typeof encoded === 'string' ? encoded.split(':') : [];
  const [version, ivHex, tagHex, ciphertextHex] = parts;
  if (parts.length !== 4 || version !== VERSION || !ivHex || !IV_HEX.test(ivHex) || !tagHex || !TAG_HEX.test(tagHex)
    || !ciphertextHex || !CIPHERTEXT_HEX.test(ciphertextHex)) {
    throw new SallaCryptoError('DECRYPT_FAILED');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(`salla-token:${binding}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key, wrong binding or tampered bytes: one error, no partial output.
    throw new SallaCryptoError('DECRYPT_FAILED');
  }
}

export const REDACTED = '[REDACTED]';
const SECRET_KEYS = new Set([
  'access_token', 'accesstoken', 'refresh_token', 'refreshtoken', 'authorization', 'client_secret', 'clientsecret',
  'salla_webhook_secret', 'webhook_secret', 'webhooksecret', 'salla_token_encryption_key', 'salla_client_secret',
  'salla_session_secret', 'x-salla-signature', 'cookie', 'set-cookie',
]);
const MAX_DEPTH = 12;

function redactString(value: string): string {
  // A bearer credential inside free text (an error message, a header dump) is masked too.
  return value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`);
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH || seen.has(value)) return REDACTED;
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1, seen));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEYS.has(key.toLowerCase()) ? REDACTED : redactValue(item, depth + 1, seen);
  }
  return out;
}

/** A copy of `input` with every token, secret and authorization value masked, for logs and errors. */
export function redactSecrets(input: unknown): unknown {
  return redactValue(input, 0, new WeakSet());
}
