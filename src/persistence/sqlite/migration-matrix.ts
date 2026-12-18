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
 * Writes rows into every table that exists at this point, using the columns that version actually
 * had. A migration that rebuilds a table is where data goes missing: the table and its columns can
 * survive the upgrade while the rows a rewrite did not copy are gone, so the matrix writes several
 * distinguishable rows per table and checks both the row count and the values afterwards.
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

interface SeededColumn {
  name: string;
  type: string;
}

/** One table's seeded rows, as the values written, so the survival check knows what to look for. */
export interface SeededRows {
  /** The row count the table held before the upgrade; a fall below it is lost data. */
  count: number;
  /** Per written row, the value written into each column. */
  rows: Record<string, string | number>[];
  /** Columns written, in the order the table declares them. */
  columns: string[];
}

const isNumericType = (type: string): boolean => /INT|REAL|NUM|DEC|FLOAT|DOUBLE/i.test(type);
const isTimeColumn = (name: string): boolean => /(_at|_ts|_on)$|^ts$|^at$|date|time|expires|created|updated/i.test(name);
const isJsonColumn = (name: string): boolean => /json|payload|metadata|config|state|data|detail|settings|context|snapshot|evidence|facts/i.test(name);

/**
 * A value for one column that is distinct per row, and shaped like what the column holds: a
 * timestamp where the column stores time, an object where it stores JSON, a number where it stores
 * a number. A migration that parses a column must not fail on the canary for a reason the real
 * install would never hit.
 */
function canaryValue(table: string, column: SeededColumn, index: number, row: number): string | number {
  const tag = `canary:${table}.${column.name}.${row}`;
  if (isJsonColumn(column.name)) return JSON.stringify({ canary: tag });
  if (isTimeColumn(column.name) && !isNumericType(column.type)) return `2024-01-0${(row % 9) + 1}T0${row % 10}:00:00.000Z`;
  if (isNumericType(column.type)) return row * 100 + index + 1;
  return tag;
}

function insertRow(db: Database, table: string, values: Record<string, string | number>): boolean {
  const names = Object.keys(values).map((name) => `"${name}"`).join(', ');
  const placeholders = Object.keys(values).map(() => '?').join(', ');
  try {
    db.run(`INSERT INTO "${table}" (${names}) VALUES (${placeholders})`, Object.values(values));
    return true;
  } catch {
    return false;
  }
}

/**
 * Seeds up to `rowsPerTable` rows per table. Tables the store fills itself (a singleton settings
 * row) keep their existing rows and are watched as they are.
 */
export function seedRows(
  db: Database,
  options: { rowsPerTable?: number; preferred?: Map<string, string[]> } = {}
): Record<string, SeededRows> {
  const rowsPerTable = options.rowsPerTable ?? 3;
  const preferred = options.preferred ?? new Map<string, string[]>();
  const seeded: Record<string, SeededRows> = {};
  const pending = Object.keys(schemaSnapshot(db).tables);
  // A child table cannot be written before its parent, so a failed insert is retried on the next
  // pass rather than counted as a table that cannot be seeded.
  for (let pass = 0; pass <= pending.length && pending.length > 0; pass += 1) {
    const deferred: string[] = [];
    let progressed = false;
    for (const table of pending) {
      const existing = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0;
      if (existing > 0) {
        seeded[table] = { count: existing, rows: [], columns: [] };
        progressed = true;
        continue;
      }
      const info = db.query<{ name: string; type: string; pk: number }, []>(`PRAGMA table_info("${table}")`).all();
      // A single INTEGER PRIMARY KEY is filled by SQLite; every other column gets a value.
      const autoId = info.length === 1 && info[0] && info[0].pk > 0 && /^INTEGER$/i.test(info[0].type) ? info[0].name : null;
      const columns: SeededColumn[] = info.filter((column) => column.name !== autoId).map((column) => ({ name: column.name, type: column.type }));
      const allowed = checkAllowedValues(db, table);
      const rows: Record<string, string | number>[] = [];
      for (let row = 0; row < rowsPerTable; row += 1) {
        const values: Record<string, string | number> = {};
        for (const [index, column] of columns.entries()) {
          // A value the current schema accepts is the most realistic one to write: a later
          // migration that sanitises out-of-domain values then leaves it alone, so a flagged
          // loss means the row or the value really went missing rather than being normalised.
          const current = preferred.get(`${table}.${column.name}`);
          const permitted = current && current.length > 0 ? current : allowed.get(column.name);
          if (permitted && permitted.length > 0) {
            values[column.name] = permitted[row % permitted.length] ?? permitted[0] ?? '';
          } else {
            values[column.name] = canaryValue(table, column, index, row);
          }
        }
        if (columns.length === 0 ? !insertDefaultRow(db, table) : !insertRow(db, table, values)) {
          if (row === 0) {
            // A constraint the canary cannot satisfy: try the plainer shapes the store's own
            // schema may insist on before calling the table unseedable.
            if (seedWithFallbacks(db, table, columns, allowed)) {
              rows.push(fallbackRow(columns, allowed));
              progressed = true;
              continue;
            }
            deferred.push(table);
          }
          break;
        }
        rows.push(values);
      }
      if (!deferred.includes(table)) {
        seeded[table] = { count: rows.length, rows, columns: columns.map((column) => column.name) };
        progressed = true;
      }
    }
    pending.length = 0;
    pending.push(...deferred);
    if (!progressed && pending.length > 0) {
      for (const table of pending) seeded[table] = { count: 0, rows: [], columns: [] };
      break;
    }
  }
  return seeded;
}

function insertDefaultRow(db: Database, table: string): boolean {
  try {
    db.run(`INSERT INTO "${table}" DEFAULT VALUES`);
    return true;
  } catch {
    return false;
  }
}

function fallbackRow(
  columns: SeededColumn[],
  allowed: Map<string, string[]>
): Record<string, string | number> {
  const values: Record<string, string | number> = {};
  for (const column of columns) {
    const permitted = allowed.get(column.name);
    if (permitted && permitted.length > 0) values[column.name] = permitted[0] ?? '';
    else if (isNumericType(column.type)) values[column.name] = 1;
    else values[column.name] = 'canary';
  }
  return values;
}

function seedWithFallbacks(
  db: Database,
  table: string,
  columns: SeededColumn[],
  allowed: Map<string, string[]>
): boolean {
  const flavours = ['canary', 'open', 'pending', '1'] as const;
  for (const flavour of flavours) {
    const values: Record<string, string | number> = {};
    for (const column of columns) {
      const permitted = allowed.get(column.name);
      if (permitted && permitted.length > 0) values[column.name] = permitted[0] ?? '';
      else if (isNumericType(column.type)) values[column.name] = 1;
      else values[column.name] = flavour;
    }
    if (columns.length === 0 ? insertDefaultRow(db, table) : insertRow(db, table, values)) return true;
  }
  return false;
}

/** Tables whose seeded rows are fewer than they were before the upgrade. */
export function lostRows(db: Database, seeded: Record<string, SeededRows>): string[] {
  const lost: string[] = [];
  for (const [table, entry] of Object.entries(seeded)) {
    if (entry.count === 0) continue;
    const present = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0;
    if (present < entry.count) lost.push(table);
  }
  return lost;
}

/** The values every `CHECK (column IN (...))` in this database accepts, keyed `table.column`. */
export function allowedValuesAcross(db: Database): Map<string, string[]> {
  const across = new Map<string, string[]>();
  for (const table of Object.keys(schemaSnapshot(db).tables)) {
    for (const [column, values] of checkAllowedValues(db, table)) across.set(`${table}.${column}`, values);
  }
  return across;
}

export interface LostValues {
  table: string;
  column: string;
  /** Values written before the upgrade that the column no longer holds. */
  missing: (string | number)[];
}

/**
 * Columns that no longer hold the values they held before the upgrade. Only columns the current
 * schema still has are checked: a column a migration deliberately replaces is a schema change the
 * snapshot already covers, and holding its old values against it would be noise.
 */
export function lostValues(
  db: Database,
  seeded: Record<string, SeededRows>,
  fresh: SchemaSnapshot
): LostValues[] {
  const losses: LostValues[] = [];
  for (const [table, entry] of Object.entries(seeded)) {
    if (entry.count === 0 || entry.rows.length === 0) continue;
    const current = fresh.tables[table];
    if (!current) continue;
    for (const column of entry.columns) {
      if (!current.includes(column)) continue;
      const written = [...new Set(entry.rows.map((row) => row[column]))].filter((value) => value !== undefined);
      if (written.length === 0) continue;
      let present: Set<string>;
      try {
        present = new Set(
          db.query<Record<string, unknown>, []>(`SELECT DISTINCT "${column}" AS value FROM "${table}"`)
            .all()
            .map((row) => String(row.value))
        );
      } catch {
        continue;
      }
      const missing = written.filter((value) => !present.has(String(value)));
      if (missing.length > 0) losses.push({ table, column, missing });
    }
  }
  return losses;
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
  /** Tables whose pre-upgrade rows did not survive the upgrade. */
  lostRows: string[];
  /** Columns that no longer hold the values they held before the upgrade. */
  lostValues: LostValues[];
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
    const freshDb = openDatabase(input.store.fileIn(freshDir));
    let preferred: Map<string, string[]>;
    try {
      preferred = allowedValuesAcross(freshDb);
    } finally {
      freshDb.close();
    }

    for (let version = 1; version < input.latest; version += 1) {
      const dir = join(root, `at-${version}`);
      mkdirSync(dir, { recursive: true });
      buildAtVersion(input.store, dir, version);
      // A row per table before the upgrade, so the check is "the data is still there", not only
      // "the table is still there".
      const before = openDatabase(input.store.fileIn(dir));
      let seeded: Record<string, SeededRows>;
      try {
        seeded = seedRows(before, { preferred });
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
          lostRows: lostRows(db, seeded),
          lostValues: lostValues(db, seeded, fresh),
          unseededTables: Object.entries(seeded).filter(([, entry]) => entry.count === 0).map(([table]) => table),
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
    entry.lostRows.length === 0 &&
    entry.lostValues.length === 0);
  return { store: input.storeName, latest: input.latest, cases, clean };
}
