/**
 * AES-256-GCM secret sealing for owner-managed external MCP credentials and OAuth tokens.
 * Mirrors `src/sales/store-credentials.ts` and adds AAD binding (`serverId:kind`) so a
 * ciphertext from one connection or slot can never be transplanted into another.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logEvent } from '../observability/safe-log';
import { isRecord } from './records';
import { STATE_FILES } from '../persistence/sqlite/data-files';

export const MCP_CREDENTIAL_KEY_ENV = 'WA_MCP_CREDENTIAL_KEY';
export const ENCRYPTION_KEY_ENV = 'ENCRYPTION_KEY';
const FALLBACK_STORE_KEY_ENV = 'WA_STORE_CREDENTIAL_KEY';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEAL_VERSION = 1;
const VAULT_KEY_FILENAME = STATE_FILES.mcpVaultKey.file;

export class McpSecretBoxError extends Error {
  constructor(
    readonly code: 'vault_unavailable' | 'invalid_key' | 'decrypt_failed',
    message: string,
  ) {
    super(message);
    this.name = 'McpSecretBoxError';
  }
}

export interface McpSecretBox {
  readonly key: Buffer;
  readonly keySource: 'env_mcp' | 'env_encryption' | 'env_store' | 'vault_file' | 'ephemeral';
}

function parseKeyMaterial(raw: string | undefined): Buffer | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
  }
  return undefined;
}

function deriveEncryptionKey(raw: string): Buffer {
  return parseKeyMaterial(raw) ?? createHash('sha256').update(raw.trim(), 'utf8').digest();
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT');
}

function isEexist(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST');
}

/**
 * Resolves the 32-byte sealing key:
 * 1. `WA_MCP_CREDENTIAL_KEY` (64-hex or 32-byte base64)
 * 2. `ENCRYPTION_KEY` (64-hex, 32-byte base64, or SHA-256 derived passphrase)
 * 3. `WA_STORE_CREDENTIAL_KEY` (shared store vault key)
 * 4. `dataDir/mcp-vault.key` (mode 0o600, created atomically via `wx` without TOCTOU)
 */
export function resolveMcpSecretBox(options: {
  env?: Readonly<Record<string, string | undefined>>;
  dataDir?: string;
} = {}): McpSecretBox {
  const env = options.env ?? process.env;
  const mcpRaw = env[MCP_CREDENTIAL_KEY_ENV]?.trim();
  if (mcpRaw) {
    const key = parseKeyMaterial(mcpRaw);
    if (!key) {
      throw new McpSecretBoxError('invalid_key', `${MCP_CREDENTIAL_KEY_ENV} must be 64 hex chars or 32-byte base64`);
    }
    return { key, keySource: 'env_mcp' };
  }

  const encryptionRaw = env[ENCRYPTION_KEY_ENV]?.trim();
  if (encryptionRaw) {
    return { key: deriveEncryptionKey(encryptionRaw), keySource: 'env_encryption' };
  }

  const storeKey = parseKeyMaterial(env[FALLBACK_STORE_KEY_ENV]);
  if (storeKey) {
    return { key: storeKey, keySource: 'env_store' };
  }

  if (!options.dataDir?.trim() || options.dataDir === ':memory:') {
    logEvent('warn', 'mcp_secret_box_fallback', {
      keySource: 'ephemeral',
      detail: 'No ENCRYPTION_KEY or WA_MCP_CREDENTIAL_KEY configured; using ephemeral in-memory key.',
    });
    return { key: randomBytes(KEY_BYTES), keySource: 'ephemeral' };
  }

  const keyPath = join(options.dataDir, VAULT_KEY_FILENAME);
  try {
    const existing = readFileSync(keyPath, 'utf8');
    const parsed = parseKeyMaterial(existing);
    if (!parsed) {
      throw new McpSecretBoxError('invalid_key', 'MCP vault key file is malformed');
    }
    logEvent('warn', 'mcp_secret_box_fallback', {
      keySource: 'vault_file',
      detail: 'No ENCRYPTION_KEY or WA_MCP_CREDENTIAL_KEY configured; using local vault key file.',
    });
    return { key: parsed, keySource: 'vault_file' };
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  const generated = randomBytes(KEY_BYTES);
  mkdirSync(dirname(keyPath), { recursive: true });
  // Write the whole key to a private temp file, then publish it with a hard link: another process
  // either sees no key file or a complete one, never an empty file that would block every start.
  const tempPath = `${keyPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tempPath, generated.toString('hex'), { mode: 0o600, flag: 'wx' });
    linkSync(tempPath, keyPath);
    logEvent('warn', 'mcp_secret_box_fallback', {
      keySource: 'vault_file',
      detail: 'Generated local MCP vault key file because ENCRYPTION_KEY / WA_MCP_CREDENTIAL_KEY is unset.',
    });
    return { key: generated, keySource: 'vault_file' };
  } catch (err) {
    if (isEexist(err)) {
      const parsed = parseKeyMaterial(readFileSync(keyPath, 'utf8'));
      if (!parsed) {
        throw new McpSecretBoxError('invalid_key', 'MCP vault key file is malformed');
      }
      return { key: parsed, keySource: 'vault_file' };
    }
    throw err;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function sealSecretJson(box: McpSecretBox, aad: string, value: unknown): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', box.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = JSON.stringify(value);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    v: SEAL_VERSION,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

export function openSecretJson(box: McpSecretBox, aad: string, sealed: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sealed);
  } catch {
    throw new McpSecretBoxError('decrypt_failed', 'Stored MCP secret envelope is unreadable');
  }
  if (
    !isRecord(parsed)
    || parsed.v !== SEAL_VERSION
    || typeof parsed.iv !== 'string'
    || typeof parsed.tag !== 'string'
    || typeof parsed.data !== 'string'
  ) {
    throw new McpSecretBoxError('decrypt_failed', 'Stored MCP secret envelope has invalid shape');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', box.key, Buffer.from(parsed.iv, 'base64'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext) as unknown;
  } catch {
    // Wrong key, mismatched AAD, or tampered ciphertext: fail closed.
    throw new McpSecretBoxError('decrypt_failed', 'Stored MCP secret cannot be decrypted with the configured key');
  }
}
