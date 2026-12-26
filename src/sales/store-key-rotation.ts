/**
 * #914: re-seal the stored store API tokens when `WA_STORE_CREDENTIAL_KEY` changes.
 *
 * The tokens in `store_connections.api_token_sealed` are sealed with the key in the environment
 * (src/sales/store-credentials.ts). Changing that key orphans every stored token, so an operator
 * needs a way to move them to the new key without re-entering each store's credentials by hand.
 *
 * The rotation is a dry run unless the caller asks to apply it. It opens every token with the
 * previous key, seals it with the new one, and confirms the new value opens again before it counts.
 * Any row that cannot be opened stops the whole rotation before a single write, so a database is
 * never left half rotated. The result carries counts and row ids only: no token, no prefix, no
 * length, so it is safe to print and to paste into a ticket.
 */
import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../domain/sqlite-values';
import { openStoreToken, sealStoreToken } from './store-credentials';

export interface StoreKeyRotationResult {
  /** Rows that carry both a store id and a sealed token. */
  readonly scanned: number;
  /** Rows re-sealed, or that would be re-sealed on a dry run. Zero when anything was unreadable. */
  readonly rotated: number;
  /** Rows with no store API credentials, which the rotation leaves alone. */
  readonly skipped: number;
  /** Row ids whose token the previous key could not open. Nothing is written when this is not empty. */
  readonly unreadable: readonly string[];
  readonly dryRun: boolean;
}

interface SealedRow {
  readonly id: string;
  readonly api_token_sealed: string;
}

export function rotateStoreCredentialKey(input: {
  db: Database;
  previousKey: Buffer;
  nextKey: Buffer;
  dryRun: boolean;
}): StoreKeyRotationResult {
  // Run read, verify, and write inside one IMMEDIATE transaction to prevent TOCTOU overwrites.
  return sqliteTransaction(input.db, 'immediate', () => {
    const rows = input.db
      .query<SealedRow, []>(
        `SELECT id, api_token_sealed FROM store_connections
         WHERE api_store_id IS NOT NULL AND api_token_sealed IS NOT NULL
         ORDER BY id ASC`,
      )
      .all();
    const total = input.db.query<{ total: number }, []>('SELECT COUNT(*) AS total FROM store_connections').get()?.total ?? 0;
    const skipped = Math.max(0, total - rows.length);

    const resealed: Array<{ id: string; sealed: string }> = [];
    const unreadable: string[] = [];
    for (const row of rows) {
      try {
        const token = openStoreToken(input.previousKey, row.api_token_sealed);
        const sealed = sealStoreToken(input.nextKey, token);
        // A value that does not open with the new key is not a rotation, it is data loss.
        if (openStoreToken(input.nextKey, sealed) !== token) throw new Error('reseal verification failed');
        resealed.push({ id: row.id, sealed });
      } catch {
        unreadable.push(row.id);
      }
    }

    if (unreadable.length > 0) {
      return { scanned: rows.length, rotated: 0, skipped, unreadable, dryRun: input.dryRun };
    }
    if (input.dryRun) {
      return { scanned: rows.length, rotated: resealed.length, skipped, unreadable: [], dryRun: true };
    }

    const update = input.db.query('UPDATE store_connections SET api_token_sealed=? WHERE id=?');
    for (const entry of resealed) update.run(entry.sealed, entry.id);
    return { scanned: rows.length, rotated: resealed.length, skipped, unreadable: [], dryRun: false };
  });
}
