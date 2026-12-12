import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openLockDatabase } from './sqlite/datastore';

/**
 * #249: who is using a data directory. Every runtime that opens the stores shares it for its whole
 * life, connected to WhatsApp or not; a maintenance command that rewrites the stores (a contact
 * erasure, a restore) takes it over and waits for no one. The lock is an SQLite file kept out of
 * WAL: a runtime holds a read transaction (a shared lock), maintenance an exclusive one. The kernel
 * drops both when a process dies, so there is nothing stale to clean up.
 */
const LOCK_FILE = '.wa-runtime-use.lock';
const IN_MEMORY = ':memory:';

function busy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED');
}

export class DataDirectoryUse {
  private released = false;

  /** No database for an in-memory runtime: it has no directory to share. */
  private constructor(private readonly database: Database | undefined) {}

  private static open(dataDir: string): Database {
    mkdirSync(dataDir, { recursive: true });
    return openLockDatabase(join(dataDir, LOCK_FILE));
  }

  /** For a runtime: many can share, none while maintenance runs. */
  static share(dataDir: string): DataDirectoryUse {
    if (dataDir === IN_MEMORY) return new DataDirectoryUse(undefined);
    const database = DataDirectoryUse.open(dataDir);
    try {
      database.run('BEGIN');
      database.query('SELECT count(*) FROM sqlite_master').get();
      return new DataDirectoryUse(database);
    } catch (error) {
      database.close();
      if (busy(error)) throw new Error(`The data directory ${dataDir} is under maintenance (a restore or an erasure); try again once it finishes`, { cause: error });
      throw error;
    }
  }

  /** For maintenance that rewrites the stores: refused while any runtime shares the directory. */
  static takeOver(dataDir: string): DataDirectoryUse {
    if (dataDir === IN_MEMORY) return new DataDirectoryUse(undefined);
    const database = DataDirectoryUse.open(dataDir);
    try {
      database.run('BEGIN EXCLUSIVE');
      return new DataDirectoryUse(database);
    } catch (error) {
      database.close();
      if (busy(error)) throw new Error(`The data directory ${dataDir} is in use by a running agent; stop it first`, { cause: error });
      throw error;
    }
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.database?.close();
  }
}
