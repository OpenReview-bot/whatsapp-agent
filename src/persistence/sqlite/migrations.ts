import type { Database } from 'bun:sqlite';
import { sqliteTransaction } from '../../domain/sqlite-values';

/**
 * One numbered schema change. Migration 1 is a store's baseline: it must leave a fresh database
 * and any database an earlier release created in the same shape, so it is written to be re-runnable.
 * Later migrations run exactly once.
 */
export interface SqliteMigration {
  version: number;
  name: string;
  up: (db: Database) => void;
}

export interface SchemaVersion {
  store: string;
  version: number;
}

/**
 * A test seam, and only that: the upgrade matrix records the migrations a store actually runs
 * so it can rebuild the same database at any earlier version without every store exporting its
 * list. Production never sets it.
 */
export type MigrationObserver = (store: string, migration: SqliteMigration) => void;
let migrationObserver: MigrationObserver | undefined;

export function observeMigrations(observer: MigrationObserver | undefined): void {
  migrationObserver = observer;
}

function ensureMigrationTable(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    store TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (store, version)
  )`);
}

function currentVersion(db: Database, store: string): number {
  return db.query<{ version: number | null }, [string]>(
    'SELECT MAX(version) AS version FROM schema_migrations WHERE store = ?'
  ).get(store)?.version ?? 0;
}

/**
 * Brings one store's tables up to date inside the given file. Each pending migration runs in its own
 * transaction with its version record, so a failure rolls that step back and stops startup.
 * Returns the store's schema version afterwards.
 */
export function runMigrations(db: Database, store: string, migrations: readonly SqliteMigration[]): number {
  const latest = migrations.length;
  if (migrations.some((migration, index) => migration.version !== index + 1)) {
    throw new Error(`${store} migrations must be numbered 1 to ${latest} in order`);
  }
  // The runner takes a write lock; a connection with no busy timeout would fail at once while
  // another process (an overlapping restart) holds it, instead of waiting its turn. The timeout is
  // only lent for the migration: a shared connection's owner may rely on failing at once.
  const lendTimeout = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()?.timeout === 0;
  if (lendTimeout) db.run('PRAGMA busy_timeout = 5000');
  try {
    return migrateStore(db, store, migrations, latest);
  } finally {
    if (lendTimeout) db.run('PRAGMA busy_timeout = 0');
  }
}

function migrateStore(db: Database, store: string, migrations: readonly SqliteMigration[], latest: number): number {
  ensureMigrationTable(db);
  const current = currentVersion(db, store);
  if (current > latest) {
    throw new Error(
      `The ${store} data is at schema version ${current}, but this version of the app supports up to ${latest}. ` +
      'Update the app before starting it on this data directory.'
    );
  }
  for (const migration of migrations.slice(current)) {
    try {
      sqliteTransaction(db, 'immediate', () => {
        // Another process starting on the same file may have applied it while this one waited for the lock.
        if (currentVersion(db, store) >= migration.version) return;
        migrationObserver?.(store, migration);
        migration.up(db);
        db.query('INSERT INTO schema_migrations (store, version, name, applied_at) VALUES (?, ?, ?, ?)')
          .run(store, migration.version, migration.name, Date.now());
      });
    } catch (error) {
      throw new Error(`${store} migration ${migration.version} (${migration.name}) failed`, { cause: error });
    }
  }
  return latest;
}

/**
 * For a store that opened its own file: the file keeps a busy timeout, since no other owner shares the
 * connection, and it is closed when its migrations fail before the error is rethrown.
 */
export function migrateOwnedDatabase(db: Database, store: string, migrations: readonly SqliteMigration[]): number {
  try {
    if (db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()?.timeout === 0) db.run('PRAGMA busy_timeout = 5000');
    return runMigrations(db, store, migrations);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Every store's schema version in this file, for support and diagnostics. */
export function readSchemaVersions(db: Database): SchemaVersion[] {
  const tracked = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!tracked) return [];
  return db.query<SchemaVersion, []>(
    'SELECT store, MAX(version) AS version FROM schema_migrations GROUP BY store ORDER BY store'
  ).all();
}

/** For a baseline migration: add a column an older release did not create. Any failure is raised. */
export function addColumnIfMissing(db: Database, table: string, column: string, definition: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (columns.length === 0) throw new Error(`Table ${table} does not exist`);
  if (!columns.some((existing) => existing.name === column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}
