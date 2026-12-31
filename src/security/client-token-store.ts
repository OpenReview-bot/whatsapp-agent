/**
 * #1112 slice 1: the store behind scoped dashboard client tokens.
 *
 * A token is shown once, when it is created, and only a scrypt hash of it is
 * kept, so a lost token cannot be recovered, only revoked. A wrong, revoked
 * or expired token all read back as `null`, so a caller cannot tell them
 * apart. The table lives in the main database and holds no contact data.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { hashApiKey, verifyApiKeyHash } from '../crm/api-keys';
import { normalizeClientTokenScopes, type ClientTokenScope } from './client-token-scopes';

export const CLIENT_TOKEN_PREFIX = 'wa_client_';
const DISPLAY_BODY_CHARS = 8;
const LABEL_MAX_CHARS = 80;
/** Last-used is written at most once a minute per token, so a busy client does not write on every request. */
const LAST_USED_RESOLUTION_MS = 60_000;

export interface ClientTokenRecord {
  id: string;
  label: string;
  /** The first characters of the token, so the owner can tell tokens apart; never enough to use one. */
  prefix: string;
  scopes: ClientTokenScope[];
  accountId: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface CreateClientTokenInput {
  label: string;
  scopes: unknown;
  accountId?: string | null;
  expiresAt?: number | null;
}

export class ClientTokenInputError extends Error {}

interface Row {
  id: string; label: string; token_prefix: string; token_hash: string; scopes_json: string;
  account_id: string | null; created_at: number; expires_at: number | null; revoked_at: number | null; last_used_at: number | null;
}

function toRecord(row: Row): ClientTokenRecord {
  return {
    id: row.id,
    label: row.label,
    prefix: row.token_prefix,
    scopes: normalizeClientTokenScopes(JSON.parse(row.scopes_json)) ?? [],
    accountId: row.account_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

function prefixOf(plaintext: string): string | null {
  if (!plaintext.startsWith(CLIENT_TOKEN_PREFIX) || plaintext.length <= CLIENT_TOKEN_PREFIX.length + DISPLAY_BODY_CHARS) return null;
  return plaintext.slice(0, CLIENT_TOKEN_PREFIX.length + DISPLAY_BODY_CHARS);
}

export class ClientTokenStore {
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) {
    db.run(`CREATE TABLE IF NOT EXISTS client_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      account_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      last_used_at INTEGER
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_client_tokens_prefix ON client_tokens(token_prefix)');
  }

  /** Creates a token. The plaintext is returned here once and is never stored or shown again. */
  create(input: CreateClientTokenInput): { record: ClientTokenRecord; plaintext: string } {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > LABEL_MAX_CHARS) throw new ClientTokenInputError(`A label of 1 to ${LABEL_MAX_CHARS} characters is required`);
    const scopes = normalizeClientTokenScopes(input.scopes);
    if (!scopes) throw new ClientTokenInputError('Scopes must be a non-empty list of read, drafts, send, settings or admin');
    const createdAt = this.now();
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= createdAt)) {
      throw new ClientTokenInputError('An expiry must be a time in the future');
    }
    const plaintext = `${CLIENT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const prefix = prefixOf(plaintext) ?? CLIENT_TOKEN_PREFIX;
    const id = `ct_${randomUUID()}`;
    this.db.query(`INSERT INTO client_tokens
      (id, label, token_prefix, token_hash, scopes_json, account_id, created_at, expires_at, revoked_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`)
      .run(id, label, prefix, hashApiKey(plaintext), JSON.stringify(scopes), input.accountId ?? null, createdAt, expiresAt);
    const record = this.get(id);
    if (!record) throw new Error('Client token was not stored');
    return { record, plaintext };
  }

  get(id: string): ClientTokenRecord | null {
    const row = this.db.query<Row, [string]>('SELECT * FROM client_tokens WHERE id = ?').get(id);
    return row ? toRecord(row) : null;
  }

  /** Every token, newest first, without its hash. */
  list(): ClientTokenRecord[] {
    return this.db.query<Row, []>('SELECT * FROM client_tokens ORDER BY created_at DESC, id').all().map(toRecord);
  }

  /** Revokes a token for good. Returns false when there is no such token or it was already revoked. */
  revoke(id: string): boolean {
    return this.db.query('UPDATE client_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this.now(), id).changes > 0;
  }

  /**
   * The live token a request presented, or `null` for a wrong, revoked or
   * expired one alike. A match records when the token was last used.
   */
  verify(plaintext: string): ClientTokenRecord | null {
    const prefix = typeof plaintext === 'string' ? prefixOf(plaintext) : null;
    if (!prefix) return null;
    const now = this.now();
    const rows = this.db.query<Row, [string]>('SELECT * FROM client_tokens WHERE token_prefix = ?').all(prefix);
    const row = rows.find((candidate) => verifyApiKeyHash(plaintext, candidate.token_hash));
    if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now)) return null;
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_RESOLUTION_MS) {
      this.db.query('UPDATE client_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id);
      row.last_used_at = now;
    }
    return toRecord(row);
  }
}
