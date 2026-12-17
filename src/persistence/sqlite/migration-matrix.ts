/**
 * The upgrade path, proved rather than assumed. A store that has been through many releases must
 * reach the current schema from any earlier version it once shipped, without stranding a table or
 * a column that a later migration assumed was already there.
 *
 * The matrix works from the migrations a store actually runs - recorded through the observer seam -
 * so it needs no store to export its list. For every earlier version it builds a database at exactly
 * that version, then opens it with the current code and compares the result with a database built
 * fresh. Two databases that disagree mean an install from that version is stranded.
 */
import type { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeMigrations, type SqliteMigration } from './migrations';
import { openDatabase } from './datastore';

export interface SchemaSnapshot {
  /** `table` -> sorted column names. A view or index is not a schema fact for this purpose. */
  tables: Record<string, string[]>;
}

export function schemaSnapshot(db: Database): SchemaSnapshot {
  const tables = db
    // schema_migrations is the runner's own bookkeeping, not the store's schema.
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name"
    )
    .all();
  const snapshot: SchemaSnapshot = { tables: {} };
  for (const { name } of tables) {
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info("${name}")`).all();
    snapshot.tables[name] = columns.map((column) => column.name).toSorted();
  }
  return snapshot;
}

export interface SchemaDifference {
  missingTables: string[];
  extraTables: string[];
  /** Columns present in the fresh schema but missing after the upgrade. */
  missingColumns: { table: string; columns: string[] }[];
}

export function compareSnapshots(fresh: SchemaSnapshot, upgraded: SchemaSnapshot): SchemaDifference {
  const freshTables = Object.keys(fresh.tables);
  const upgradedTables = Object.keys(upgraded.tables);
  const missingTables = freshTables.filter((table) => !upgradedTables.includes(table));
  const extraTables = upgradedTables.filter((table) => !freshTables.includes(table));
  const missingColumns: { table: string; columns: string[] }[] = [];
  for (const table of freshTables) {
    const upgradedColumns = upgraded.tables[table];
    if (!upgradedColumns) continue;
    const columns = fresh.tables[table]?.filter((column) => !upgradedColumns.includes(column)) ?? [];
    if (columns.length > 0) missingColumns.push({ table, columns });
  }
  return { missingTables, extraTables, missingColumns };
}

/** Applied versions for a store, as the file records them. */
export function appliedVersions(db: Database, store: string): number[] {
  const tracked = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!tracked) return [];
  return db.query<{ version: number }, [string]>('SELECT version FROM schema_migrations WHERE store = ? ORDER BY version')
    .all(store)
    .map((row) => row.version);
}

/**
 * A gap in a store's applied versions is the failure we have hit by hand: the runner resumes from
 * the highest applied version, so a missing lower number is never applied and whatever it created
 * stays missing forever. This names the gaps so a test can fail on them instead of the owner.
 */
export function versionGaps(db: Database, store: string): number[] {
  const applied = appliedVersions(db, store);
  if (applied.length === 0) return [];
  const highest = Math.max(...applied);
  const gaps: number[] = [];
  for (let version = 1; version <= highest; version += 1) {
    if (!applied.includes(version)) gaps.push(version);
  }
  return gaps;
}

export interface RecordedMigrations {
  store: string;
  migrations: SqliteMigration[];
}

/**
 * Records every migration a store runs while it builds a database from scratch. The store is
 * constructed by the caller, so this works for any store without it exporting anything.
 */
export function recordMigrations(build: (dbPath: string) => void): RecordedMigrations[] {
  const recorded = new Map<string, SqliteMigration[]>();
  observeMigrations((store, migration) => {
    const list = recorded.get(store) ?? [];
    list.push(migration);
    recorded.set(store, list);
  });
  const dir = mkdtempSync(join(tmpdir(), 'migration-record-'));
  try {
    build(join(dir, 'record'));
  } finally {
    observeMigrations(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
  return [...recorded.entries()].map(([store, migrations]) => ({ store, migrations }));
}

/**
 * How a store is opened on a directory. The store names its own file, so the matrix asks the entry
 * for the file it will use rather than assuming one.
 */
export interface StoreUnderTest {
  /** The database file this store creates inside a given directory. */
  fileIn: (dir: string) => string;
  /** Opens the real store on that directory and closes it again. */
  open: (dir: string) => void;
}

/**
 * Writes one row into every table that exists at this point, filling the NOT NULL columns the
 * schema requires. A row that was readable before an upgrade and is gone after it is a stranding
 * the schema comparison alone cannot see: the table and its columns can survive while the data
 * that a later migration rewrote does not.
 */
/** The values a column's `CHECK (column IN (...))` constraint allows, when it has one. */
function checkAllowedValues(db: Database, table: string): Map<string, string[]> {
  const row = db.query<{ sql: string | null }, [string, string]>('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?')
    .get('table', table);
  const sql = row?.sql ?? '';
  const allowed = new Map<string, string[]>();
  for (const match of sql.matchAll(/(\w+)\s+IN\s*\(([^)]*)\)/gi)) {
    const column = match[1];
    const values = (match[2] ?? '').split(',').map((value) => value.trim().replace(/^'|'$/g, '')).filter((value) => value.length > 0);
    if (column && values.length > 0) allowed.set(column, values);
  }
  return allowed;
}

export function seedCanaries(db: Database): Record<string, number> {
  const seeded: Record<string, number> = {};
  for (const name of Object.keys(schemaSnapshot(db).tables)) {
    // A table the migration already filled (a singleton settings row, say) cannot take another
    // row; its existing row is what the survival check should watch.
    const existing = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${name}"`).get()?.c ?? 0;
    if (existing > 0) {
      seeded[name] = existing;
      continue;
    }
    const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }, []>(
      `PRAGMA table_info("${name}")`
    ).all();
    // A column needs a value when it is NOT NULL without a default, or when it is part of a
    // primary key that SQLite will not fill in (anything but a single INTEGER PRIMARY KEY).
    const needsValue = columns.filter((column) =>
      (column.notnull === 1 && column.dflt_value === null) ||
      (column.pk > 0 && !(columns.length === 1 && /^INTEGER$/i.test(column.type))));
    // A CHECK (column IN (...)) constraint names the values that column will accept, so a
    // placeholder can be a legal one instead of a guess that the table rejects.
    const allowed = checkAllowedValues(db, name);
    const valueFor = (column: { name: string; type: string }, candidate: string): string | number => {
      const permitted = allowed.get(column.name);
      if (permitted && permitted.length > 0) return permitted[0] ?? candidate;
      return /INT|REAL/i.test(column.type) ? (candidate === 'canary' ? 1 : Number(candidate) || 1) : candidate;
    };
    // A CHECK constraint can reject a placeholder, so try a few plausible values before giving up.
    const candidates = ['canary', 'open', 'pending', '1'];
    let inserted = false;
    for (const candidate of candidates) {
      const names = needsValue.map((column) => `"${column.name}"`).join(', ');
      const placeholders = needsValue.map(() => '?').join(', ');
      const values = needsValue.map((column) => valueFor(column, candidate));
      try {
        db.run(
          needsValue.length > 0
            ? `INSERT INTO "${name}" (${names}) VALUES (${placeholders})`
            : `INSERT INTO "${name}" DEFAULT VALUES`,
          values
        );
        inserted = true;
        break;
      } catch {
        // Try the next candidate.
      }
    }
    // A table this seeder still cannot fill is recorded as unseeded, and the test names those
    // tables explicitly, so the gap can only shrink and never be mistaken for a pass.
    seeded[name] = inserted ? 1 : 0;
  }
  return seeded;
}

/** Tables whose seeded row is no longer there after the upgrade. */
export function lostCanaries(db: Database, seeded: Record<string, number>): string[] {
  const lost: string[] = [];
  for (const [table, count] of Object.entries(seeded)) {
    if (count === 0) continue;
    const present = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0;
    if (present < count) lost.push(table);
  }
  return lost;
}

/** Thrown from the observer to stop a store's migrations at a chosen version. */
class MigrationStop extends Error {
  constructor(readonly stopBefore: number) { super(`stop before ${stopBefore}`); this.name = 'MigrationStop'; }
}

const isMigrationStop = (error: unknown): boolean =>
  error instanceof MigrationStop ||
  (error instanceof Error && error.cause instanceof MigrationStop);

/**
 * Builds a database at exactly `version` using the store's own migrations: the store is opened
 * with the observer armed to abort before the next version, so every migration up to and
 * including `version` has really run, with the store's own code.
 */
export function buildAtVersion(store: StoreUnderTest, dir: string, version: number): void {
  observeMigrations((_stream, migration) => {
    if (migration.version > version) throw new MigrationStop(migration.version);
  });
  try {
    store.open(dir);
  } catch (error) {
    if (!isMigrationStop(error)) throw error;
  } finally {
    observeMigrations(undefined);
  }
}

export interface UpgradeCase {
  version: number;
  differences: SchemaDifference;
  gaps: number[];
  /** Tables whose pre-upgrade row did not survive the upgrade. */
  lostRows: string[];
  /** Tables the seeder could not fill, so their rows were not checked. */
  unseededTables: string[];
}

export interface UpgradeReport {
  store: string;
  latest: number;
  cases: UpgradeCase[];
  /** True when every earlier version upgrades to the same schema as a fresh install. */
  clean: boolean;
}

/**
 * Builds a database at each earlier version, opens it with the current code, and reports what the
 * upgrade left behind. `latest` is the store's current migration count, which the caller knows
 * from recording the store once.
 */
export function runUpgradeMatrix(
  input: { storeName: string; latest: number; store: StoreUnderTest }
): UpgradeReport {
  const root = mkdtempSync(join(tmpdir(), 'migration-matrix-'));
  const snapshotOf = (dir: string): SchemaSnapshot => {
    // Opened read-write: a WAL database needs its write-ahead log to be readable, and a readonly
    // handle on one can fail with a disk I/O error.
    const db = openDatabase(input.store.fileIn(dir));
    try {
      return schemaSnapshot(db);
    } finally {
      db.close();
    }
  };
  const cases: UpgradeCase[] = [];
  try {
    const freshDir = join(root, 'fresh');
    mkdirSync(freshDir, { recursive: true });
    input.store.open(freshDir);
    const fresh = snapshotOf(freshDir);

    for (let version = 1; version < input.latest; version += 1) {
      const dir = join(root, `at-${version}`);
      mkdirSync(dir, { recursive: true });
      buildAtVersion(input.store, dir, version);
      // A row per table before the upgrade, so the check is "the data is still there", not only
      // "the table is still there".
      const before = openDatabase(input.store.fileIn(dir));
      let seeded: Record<string, number>;
      try {
        seeded = seedCanaries(before);
      } finally {
        before.close();
      }
      // Now the current code opens the same directory and finishes the job.
      input.store.open(dir);
      const db = openDatabase(input.store.fileIn(dir));
      try {
        cases.push({
          version,
          differences: compareSnapshots(fresh, snapshotOf(dir)),
          gaps: versionGaps(db, input.storeName),
          lostRows: lostCanaries(db, seeded),
          unseededTables: Object.entries(seeded).filter(([, count]) => count === 0).map(([table]) => table),
        });
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const clean = cases.every((entry) =>
    entry.gaps.length === 0 &&
    entry.differences.missingTables.length === 0 &&
    entry.differences.missingColumns.length === 0 &&
    entry.lostRows.length === 0);
  return { store: input.storeName, latest: input.latest, cases, clean };
}
