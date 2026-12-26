import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openStoreToken, sealStoreToken } from '../src/sales/store-credentials';
import { rotateStoreCredentialKey } from '../src/sales/store-key-rotation';

/**
 * #914: rotating WA_STORE_CREDENTIAL_KEY must re-seal every stored store token instead of
 * orphaning them. Dry run by default, one transaction on apply, fail closed on a row that cannot
 * be opened, and never a token in the output.
 */

const OLD_KEY = randomBytes(32);
const NEW_KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);

function makeDb(): Database {
  const db = new Database(':memory:');
  db.run(`
    CREATE TABLE store_connections (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      secret TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      api_store_id TEXT,
      api_token_sealed TEXT
    )
  `);
  return db;
}

function insertConnection(
  db: Database,
  id: string,
  options: { sealed?: string; storeId?: string | null } = {},
): void {
  db.query('INSERT INTO store_connections (id, brand_id, provider, secret, created_at, api_store_id, api_token_sealed) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'brand-1', 'nuvemshop', 'webhook-secret', 1, options.storeId === undefined ? '12345' : options.storeId, options.sealed ?? null);
}

function sealedOf(db: Database, id: string): string {
  const row = db.query<{ api_token_sealed: string }, [string]>('SELECT api_token_sealed FROM store_connections WHERE id=?').get(id);
  if (!row) throw new Error(`no row ${id}`);
  return row.api_token_sealed;
}

describe('rotateStoreCredentialKey (#914)', () => {
  it('re-seals every configured connection so the new key opens them and the old one does not', () => {
    const db = makeDb();
    insertConnection(db, 'row-a', { sealed: sealStoreToken(OLD_KEY, 'token-aaaaaaaaaaaa') });
    insertConnection(db, 'row-b', { sealed: sealStoreToken(OLD_KEY, 'token-bbbbbbbbbbbb') });

    const result = rotateStoreCredentialKey({ db, previousKey: OLD_KEY, nextKey: NEW_KEY, dryRun: false });

    expect(result).toMatchObject({ scanned: 2, rotated: 2, skipped: 0, unreadable: [], dryRun: false });
    expect(openStoreToken(NEW_KEY, sealedOf(db, 'row-a'))).toBe('token-aaaaaaaaaaaa');
    expect(openStoreToken(NEW_KEY, sealedOf(db, 'row-b'))).toBe('token-bbbbbbbbbbbb');
    expect(() => openStoreToken(OLD_KEY, sealedOf(db, 'row-a'))).toThrow();
  });

  it('counts without writing when it is a dry run', () => {
    const db = makeDb();
    const sealed = sealStoreToken(OLD_KEY, 'token-cccccccccccc');
    insertConnection(db, 'row-a', { sealed });

    const result = rotateStoreCredentialKey({ db, previousKey: OLD_KEY, nextKey: NEW_KEY, dryRun: true });

    expect(result).toMatchObject({ scanned: 1, rotated: 1, dryRun: true });
    expect(sealedOf(db, 'row-a')).toBe(sealed);
    expect(openStoreToken(OLD_KEY, sealedOf(db, 'row-a'))).toBe('token-cccccccccccc');
  });

  it('writes nothing when the previous key cannot open a row', () => {
    const db = makeDb();
    const sealed = sealStoreToken(OLD_KEY, 'token-dddddddddddd');
    insertConnection(db, 'row-a', { sealed });
    insertConnection(db, 'row-b', { sealed: sealStoreToken(OTHER_KEY, 'token-eeeeeeeeeeee') });

    const result = rotateStoreCredentialKey({ db, previousKey: OLD_KEY, nextKey: NEW_KEY, dryRun: false });

    expect(result.rotated).toBe(0);
    expect(result.unreadable).toEqual(['row-b']);
    expect(sealedOf(db, 'row-a')).toBe(sealed);
    expect(openStoreToken(OLD_KEY, sealedOf(db, 'row-a'))).toBe('token-dddddddddddd');
  });

  it('skips a connection that has no API credentials', () => {
    const db = makeDb();
    insertConnection(db, 'row-a', { sealed: sealStoreToken(OLD_KEY, 'token-ffffffffffff') });
    insertConnection(db, 'row-b', { sealed: undefined, storeId: null });

    const result = rotateStoreCredentialKey({ db, previousKey: OLD_KEY, nextKey: NEW_KEY, dryRun: false });

    expect(result).toMatchObject({ scanned: 1, rotated: 1, skipped: 1, unreadable: [] });
  });

  it('never puts a token in the result', () => {
    const db = makeDb();
    insertConnection(db, 'row-a', { sealed: sealStoreToken(OLD_KEY, 'token-gggggggggggg') });

    const result = rotateStoreCredentialKey({ db, previousKey: OLD_KEY, nextKey: NEW_KEY, dryRun: false });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('token-gggggggggggg');
    expect(serialized).not.toContain('token-');
  });
});
