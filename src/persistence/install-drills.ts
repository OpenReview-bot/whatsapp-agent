/**
 * #226: install, upgrade and rollback drills. The backup, migration and doctor surfaces each
 * prove their own half; these drills prove the operator story end to end on throwaway data
 * directories: a fresh install boots to a green preflight, an older schema upgrades with its
 * rows and checksums intact, and a failed upgrade restores the pre-upgrade snapshot
 * byte-identically. Every drill plants dynamically built canary secrets in the session
 * credentials and scans its own outputs (reports, doctor text, manifests, error text) to prove
 * none of them leak a secret. The artifact-matrix signoff, the executable row (#225), the
 * second-owner drill and owner signoff semantics stay with the maintainer decisions on #226.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Database } from 'bun:sqlite';
import { MemoryStore } from '../domain/memory-store';
import { formatDoctorReport, runDoctor } from '../doctor';
import { createBackup, restoreBackup, verifyBackup } from './backup';
import { DATA_DIRECTORIES, DATA_FILE_IDS, dataFileSpec, existingDataFilePath } from './sqlite/data-files';
import { openDatabase, openImmutableDatabase, openReadOnlyDatabase } from './sqlite/datastore';
import { collectSchemaStatus, formatSchemaStatus } from './sqlite/db-status';
import {
  allowedValuesAcross,
  buildAtVersion,
  compareSnapshots,
  lostRows,
  lostValues,
  recordMigrations,
  schemaSnapshot,
  seedRows,
  versionGaps,
  type SeededRows,
  type StoreUnderTest,
} from './sqlite/migration-matrix';
import { readSchemaVersions, runMigrations, type SqliteMigration } from './sqlite/migrations';
import { bootRuntimeProbe } from './supported-versions';

export type DrillName = 'clean-install' | 'upgrade' | 'rollback' | 'crash' | 'mode-rollback' | 'second-owner';

export interface DrillStep {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface CanaryHit {
  /** The output surface that carried a canary. The canary value itself is never reported. */
  surface: string;
  canaryIndex: number;
}

export interface DrillReport {
  drill: DrillName;
  ok: boolean;
  steps: DrillStep[];
  digests: Record<string, string>;
  canaryHits: CanaryHit[];
  workDir: string;
}

export interface DataDirDigest {
  /** Schema shape plus applied migration versions (never applied_at timestamps). */
  schema: string;
  /** Logical row content, order-independent. */
  content: string;
  /** Non-database state files, excluding the session lease and SQLite side files. */
  files: string;
}

export interface DrillOptions {
  /** Scratch root for the drill; a temp directory when omitted. */
  workDir?: string;
  /** Keep an auto-created work directory instead of removing it. */
  keep?: boolean;
  /** Canary secrets to plant and scan for; dynamically built when omitted. */
  canaries?: string[];
  appVersion?: string;
  /** Boot smoke seam: opens the store on a directory and proves a write commits. */
  boot?: (dataDir: string) => { chats: number; writeOk: boolean };
  /** Doctor preflight seam: returns the failure count and the operator-facing text. */
  doctorPreflight?: (dataDir: string) => Promise<{ failures: number; text: string }>;
  /** Full-runtime boot seam: starts the whole agent on a directory and stops it. */
  runtimeBoot?: (dataDir: string) => void;
}

const SESSION_GUARD = '.wa-session-owner';
const HASH_CHUNK_BYTES = 1024 * 1024;

function sha256File(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
  const fd = openSync(path, 'r');
  try {
    let read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Canaries are built per run (FL-015): nothing secret-shaped is ever written to source. */
export function makeDrillCanaries(): string[] {
  return [0, 1].map((index) => ['drill', 'canary', index, crypto.randomUUID()].join('-'));
}

/** Reports which surface carried which canary, by index only — the value never leaves this scan. */
/** Replaces every canary value in `text` with a fixed placeholder naming its index. */
export function redactCanaries(text: string, canaries: readonly string[]): string {
  let redacted = text;
  canaries.forEach((canary, index) => {
    if (canary.length > 0) redacted = redacted.split(canary).join(`[canary#${index} redacted]`);
  });
  return redacted;
}

export function scanForCanaries(surfaces: Record<string, string>, canaries: readonly string[]): CanaryHit[] {
  const hits: CanaryHit[] = [];
  for (const [surface, text] of Object.entries(surfaces)) {
    canaries.forEach((canary, canaryIndex) => {
      if (canary.length > 0 && text.includes(canary)) hits.push({ surface, canaryIndex });
    });
  }
  return hits;
}

/** A complete file opens immutable (no side files); with a WAL or journal present, read-only. */
function openForRead(path: string): Database {
  if (existsSync(`${path}-wal`) || existsSync(`${path}-journal`)) return openReadOnlyDatabase(path);
  return openImmutableDatabase(path);
}

function databaseFiles(dataDir: string): string[] {
  return DATA_FILE_IDS
    .map((id) => existingDataFilePath(id, dataDir))
    .filter((path) => existsSync(path))
    .toSorted();
}

function serializeValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Uint8Array) return `blob:${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? 'null';
}

function tableRowsDigest(db: Database, table: string): string {
  // schema_migrations carries an applied_at timestamp per row; the version facts are the
  // schema, the timestamps are not, so they stay out of the content digest.
  const sql = table === 'schema_migrations'
    ? 'SELECT store, version, name FROM schema_migrations'
    : `SELECT * FROM "${table}"`;
  const rows = db.query<Record<string, unknown>, []>(sql).all()
    .map((row) => Object.keys(row).toSorted().map((key) => `${key}=${serializeValue(row[key])}`).join(','))
    .toSorted();
  return sha256Text(rows.join('\n'));
}

function allTables(db: Database): string[] {
  return db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((row) => row.name);
}

function stateFilesDigest(dataDir: string): string {
  const databaseNames = new Set<string>();
  for (const id of DATA_FILE_IDS) {
    const spec = dataFileSpec(id);
    databaseNames.add(spec.file);
    if (spec.legacyName) databaseNames.add(spec.legacyName);
  }
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === SESSION_GUARD) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && !entry.name.endsWith('.tmp') && !/-(wal|shm|journal)$/.test(entry.name) && !databaseNames.has(entry.name)) {
        parts.push(`${relative(dataDir, path).split(sep).join('/')}:${sha256File(path)}`);
      }
    }
  };
  if (existsSync(dataDir)) walk(dataDir);
  return sha256Text(parts.toSorted().join('\n'));
}

/**
 * A logical fingerprint of a data directory: schema shape and versions, row content, and state
 * files. Two directories with the same digest hold the same data even when their database files
 * differ byte-wise (a VACUUM INTO copy, a checkpointed WAL).
 */
export function dataDirDigest(dataDir: string): DataDirDigest {
  const schemaParts: string[] = [];
  const contentParts: string[] = [];
  for (const path of databaseFiles(dataDir)) {
    const file = relative(dataDir, path);
    const db = openForRead(path);
    try {
      const versions = readSchemaVersions(db).map(({ store, version }) => `${store}=${version}`).join(',');
      schemaParts.push(`${file}:${JSON.stringify(schemaSnapshot(db))}:${versions}`);
      for (const table of allTables(db)) contentParts.push(`${file}:${table}:${tableRowsDigest(db, table)}`);
    } finally {
      db.close();
    }
  }
  return {
    schema: sha256Text(schemaParts.join('\n')),
    content: sha256Text(contentParts.join('\n')),
    files: stateFilesDigest(dataDir),
  };
}

export function combinedDigest(digest: DataDirDigest): string {
  return `${digest.schema}:${digest.content}`;
}

export function integrityOk(db: Database): boolean {
  const rows = db.query<Record<string, unknown>, []>('PRAGMA integrity_check').all();
  return rows.length > 0 && rows.every((row) => Object.values(row)[0] === 'ok');
}

function countsSnapshot(dataDir: string): string {
  const parts: string[] = [];
  for (const path of databaseFiles(dataDir)) {
    const db = openForRead(path);
    try {
      for (const table of allTables(db)) {
        const count = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0;
        parts.push(`${relative(dataDir, path)}:${table}=${count}`);
      }
    } finally {
      db.close();
    }
  }
  const versions = collectSchemaStatus(dataDir)
    .map((status) => `${status.file}:${status.stores.map(({ store, version }) => `${store}=${version}`).join(',')}`)
    .join(';');
  return `${versions}|${parts.join(';')}`;
}

function defaultBoot(dataDir: string): { chats: number; writeOk: boolean } {
  const store = new MemoryStore({ dataDir });
  try {
    return { chats: store.listChats().length, writeOk: store.verifyWriteCommit() };
  } finally {
    store.close();
  }
}

export async function defaultDoctorPreflight(dataDir: string, env: Record<string, string | undefined> = {}): Promise<{ failures: number; text: string }> {
  const report = await runDoctor({
    bunVersion: Bun.version,
    env,
    openStorage: () => {
      const store = new MemoryStore({ dataDir });
      try {
        return store.listChats().length;
      } finally {
        store.close();
      }
    },
    testStorageWrite: () => {
      const store = new MemoryStore({ dataDir });
      try {
        return store.verifyWriteCommit();
      } finally {
        store.close();
      }
    },
    uiBuilt: () => existsSync(join(process.cwd(), 'ui', 'dist', 'index.html')),
    gcloudAuthenticated: async () => false,
    sessionPaired: () => false,
  }, { preflightOnly: true });
  return { failures: report.failures, text: formatDoctorReport(report, { preflightOnly: true }) };
}

/** Plants the canaries where real secrets live: the WhatsApp session credentials. */
export function plantCanaries(dataDir: string, canaries: readonly string[]): void {
  const sessionDir = join(dataDir, DATA_DIRECTORIES.session.dir);
  mkdirSync(sessionDir, { recursive: true });
  const credsPath = join(sessionDir, 'creds.json');
  writeFileSync(credsPath, `${JSON.stringify({ me: { id: 'drill' }, drillCanaries: canaries })}\n`, { mode: 0o600 });
  chmodSync(credsPath, 0o600);
}

export class DrillRun {
  readonly steps: DrillStep[] = [];
  readonly digests: Record<string, string> = {};
  readonly surfaces: Record<string, string> = {};

  constructor(
    readonly drill: DrillName,
    readonly workDir: string,
    readonly canaries: readonly string[],
  ) {}

  step(name: string, ok: boolean, detail?: string): boolean {
    this.steps.push(detail === undefined ? { name, ok } : { name, ok, detail });
    return ok;
  }

  async attemptAsync(name: string, run: () => Promise<string | void>): Promise<boolean> {
    try {
      const detail = await run();
      return this.step(name, true, detail ?? undefined);
    } catch (error) {
      return this.step(name, false, error instanceof Error ? error.message : String(error));
    }
  }

  attempt(name: string, run: () => string | void): boolean {
    try {
      const detail = run();
      return this.step(name, true, detail ?? undefined);
    } catch (error) {
      return this.step(name, false, error instanceof Error ? error.message : String(error));
    }
  }

  finish(): DrillReport {
    const draft: DrillReport = {
      drill: this.drill, ok: false, steps: this.steps, digests: this.digests, canaryHits: [], workDir: this.workDir,
    };
    const hits = scanForCanaries({ ...this.surfaces, report: formatDrillReport(draft) }, this.canaries);
    draft.canaryHits = hits;
    // Detection ran on the original text; the returned report never carries a canary value.
    // The failed step and each hit's surface and index stay, so the report still says where.
    if (hits.length > 0) {
      this.steps.splice(0, this.steps.length, ...this.steps.map((step) =>
        step.detail === undefined ? step : { ...step, detail: redactCanaries(step.detail, this.canaries) }));
    }
    this.step(
      'canary-secret absence in drill outputs',
      hits.length === 0,
      hits.length === 0
        ? `${this.canaries.length} canaries absent from report, doctor, status, manifest and error text`
        : hits.map((hit) => `${hit.surface}#${hit.canaryIndex}`).join(', '),
    );
    draft.ok = this.steps.every((step) => step.ok);
    return draft;
  }
}

export function formatDrillReport(report: DrillReport): string {
  const lines = [`Drill ${report.drill}: ${report.ok ? 'PASS' : 'FAIL'}`];
  for (const step of report.steps) {
    lines.push(`  ${step.ok ? '✓' : '✗'} ${step.name}${step.detail ? ` — ${step.detail}` : ''}`);
  }
  for (const [name, digest] of Object.entries(report.digests)) lines.push(`  digest ${name}: ${digest}`);
  lines.push(report.canaryHits.length === 0
    ? '  canary hits: none'
    : `  canary hits: ${report.canaryHits.map((hit) => `${hit.surface}#${hit.canaryIndex}`).join(', ')}`);
  return lines.join('\n');
}

export interface ResolvedOptions {
  workDir: string;
  autoWorkDir: boolean;
  keep: boolean;
  canaries: string[];
  appVersion: string;
  boot: NonNullable<DrillOptions['boot']>;
  doctorPreflight: NonNullable<DrillOptions['doctorPreflight']>;
  runtimeBoot: NonNullable<DrillOptions['runtimeBoot']>;
}

export function resolveOptions(options: DrillOptions): ResolvedOptions {
  return {
    workDir: options.workDir ?? mkdtempSync(join(tmpdir(), 'wa-drill-')),
    autoWorkDir: options.workDir === undefined,
    keep: options.keep ?? false,
    canaries: options.canaries ?? makeDrillCanaries(),
    appVersion: options.appVersion ?? 'drill',
    boot: options.boot ?? defaultBoot,
    doctorPreflight: options.doctorPreflight ?? defaultDoctorPreflight,
    runtimeBoot: options.runtimeBoot ?? bootRuntimeProbe,
  };
}

export function cleanup(resolved: ResolvedOptions): void {
  if (resolved.autoWorkDir && !resolved.keep) rmSync(resolved.workDir, { recursive: true, force: true });
}

function checkIntegrityAndGaps(run: DrillRun, dataDir: string, stepName: string): void {
  run.attempt(stepName, () => {
    const problems: string[] = [];
    for (const path of databaseFiles(dataDir)) {
      const db = openForRead(path);
      try {
        if (!integrityOk(db)) problems.push(`${relative(dataDir, path)} integrity_check not ok`);
        for (const { store } of readSchemaVersions(db)) {
          const gaps = versionGaps(db, store);
          if (gaps.length > 0) problems.push(`${store} version gaps ${gaps.join(',')}`);
        }
      } finally {
        db.close();
      }
    }
    if (problems.length > 0) throw new Error(problems.join('; '));
    return 'integrity_check ok, no version gaps';
  });
}

async function checkDoctor(run: DrillRun, resolved: ResolvedOptions, dataDir: string, stepName: string): Promise<void> {
  try {
    const doctor = await resolved.doctorPreflight(dataDir);
    run.surfaces.doctor = doctor.text;
    run.step(stepName, doctor.failures === 0, doctor.failures === 0 ? 'preflight failures 0' : `${doctor.failures} preflight failure(s)`);
  } catch (error) {
    run.step(stepName, false, error instanceof Error ? error.message : String(error));
  }
}

/** Clean install: a fresh directory boots, migrates, passes preflight, and reboots unchanged. */
export async function runCleanInstallDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('clean-install', resolved.workDir, resolved.canaries);
  try {
    const dataDir = join(resolved.workDir, 'data');
    const occupied = existsSync(dataDir) && readdirSync(dataDir).length > 0;
    if (!run.step('fresh data directory', !occupied, occupied ? `refused: ${dataDir} is not empty` : 'directory empty')) {
      return run.finish();
    }
    mkdirSync(dataDir, { recursive: true });

    run.attempt('boot smoke (first boot)', () => {
      const boot = resolved.boot(dataDir);
      if (!boot.writeOk) throw new Error('write probe did not commit');
      return `${boot.chats} chats indexed, WAL commit verified`;
    });
    run.attempt('full runtime boot probe', () => {
      resolved.runtimeBoot(dataDir);
      return 'the whole agent starts and stops on the fresh directory';
    });
    plantCanaries(dataDir, resolved.canaries);

    run.attempt('schema status clean', () => {
      const status = collectSchemaStatus(dataDir);
      run.surfaces.status = formatSchemaStatus(dataDir, status);
      const errors = status.filter((entry) => entry.error);
      if (errors.length > 0) throw new Error(errors.map((entry) => `${entry.file}: ${entry.error}`).join('; '));
      const stores = status.reduce((sum, entry) => sum + entry.stores.length, 0);
      if (stores === 0) throw new Error('no schema versions recorded after boot');
      return `${stores} store version(s) recorded, no read errors`;
    });
    checkIntegrityAndGaps(run, dataDir, 'database integrity and version continuity');
    await checkDoctor(run, resolved, dataDir, 'doctor preflight green');

    const before = countsSnapshot(dataDir);
    run.attempt('second boot idempotent', () => {
      resolved.boot(dataDir);
      const after = countsSnapshot(dataDir);
      if (after !== before) throw new Error('versions or row counts changed across a reboot with no writes');
      return 'versions and row counts unchanged across reboot';
    });
    run.digests.cleanInstall = combinedDigest(dataDirDigest(dataDir));
    return run.finish();
  } finally {
    cleanup(resolved);
  }
}

function mainStore(): StoreUnderTest {
  return {
    fileIn: (dir) => join(dir, dataFileSpec('main').file),
    open: (dir) => {
      new MemoryStore({ dataDir: dir }).close();
    },
  };
}

interface MainStream {
  store: string;
  migrations: SqliteMigration[];
  latest: number;
}

function recordMainStream(): MainStream {
  const recorded = recordMigrations(() => {
    const dir = mkdtempSync(join(tmpdir(), 'drill-record-'));
    try {
      new MemoryStore({ dataDir: dir }).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const primary = recorded.toSorted((a, b) => b.migrations.length - a.migrations.length)[0];
  if (!primary) throw new Error('the main store recorded no migrations');
  return { store: primary.store, migrations: primary.migrations, latest: primary.migrations.length };
}

function seedMainDatabase(store: StoreUnderTest, dir: string, preferred: Map<string, string[]>): Record<string, SeededRows> {
  const db = openDatabase(store.fileIn(dir));
  try {
    return seedRows(db, { preferred });
  } finally {
    db.close();
  }
}

/**
 * Values the current code accepts when seeding: CHECK-allowed values first, then the schema
 * default of a text column. A column like chats.agent_mode has no CHECK but the code validates
 * it as an enum on read, so a canary string there would make the restored directory unreadable
 * for a reason no real install hits; its default ('autopilot') is the realistic seed.
 */
function preferredWithDefaults(db: Database): Map<string, string[]> {
  const preferred = allowedValuesAcross(db);
  for (const table of Object.keys(schemaSnapshot(db).tables)) {
    const columns = db.query<{ name: string; type: string; dflt_value: string | null }, []>(`PRAGMA table_info("${table}")`).all();
    for (const column of columns) {
      const key = `${table}.${column.name}`;
      if (preferred.has(key) || column.dflt_value === null) continue;
      if (/INT|REAL|NUM|DEC|FLOAT|DOUBLE/i.test(column.type)) continue;
      const literal = column.dflt_value.trim();
      if (literal.startsWith("'") && literal.endsWith("'")) {
        preferred.set(key, [literal.slice(1, -1).replaceAll("''", "'")]);
      }
    }
  }
  return preferred;
}

function freshPreferred(store: StoreUnderTest, freshDir: string): Map<string, string[]> {
  mkdirSync(freshDir, { recursive: true });
  store.open(freshDir);
  const db = openForRead(store.fileIn(freshDir));
  try {
    return preferredWithDefaults(db);
  } finally {
    db.close();
  }
}

/** Upgrade: the previous schema, seeded with rows, reaches the current schema loss-free. */
export async function runUpgradeDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('upgrade', resolved.workDir, resolved.canaries);
  try {
    const store = mainStore();
    const stream = recordMainStream();
    if (!run.step('previous schema available', stream.latest >= 2, `${stream.store} latest v${stream.latest}`)) {
      return run.finish();
    }
    const fromVersion = stream.latest - 1;
    const freshDir = join(resolved.workDir, 'fresh');
    const dir = join(resolved.workDir, 'data');
    const archiveDir = join(resolved.workDir, 'archive');
    mkdirSync(dir, { recursive: true });

    const preferred = freshPreferred(store, freshDir);
    const freshDb = openForRead(store.fileIn(freshDir));
    const fresh = (() => {
      try {
        return schemaSnapshot(freshDb);
      } finally {
        freshDb.close();
      }
    })();

    run.attempt(`build schema at v${fromVersion} and seed rows`, () => {
      buildAtVersion(store, dir, fromVersion);
      return `built at v${fromVersion}`;
    });
    const seeded = seedMainDatabase(store, dir, preferred);
    plantCanaries(dir, resolved.canaries);
    run.digests.preUpgrade = combinedDigest(dataDirDigest(dir));

    run.attempt('pre-upgrade snapshot verified', () => {
      createBackup({ dataDir: dir, outDir: archiveDir, appVersion: resolved.appVersion });
      const manifest = verifyBackup(archiveDir);
      run.surfaces.manifest = readFileSync(join(archiveDir, 'manifest.json'), 'utf8');
      return `${manifest.entries.length} entries, manifest checksums verify`;
    });

    run.attempt(`upgrade v${fromVersion} to v${stream.latest}`, () => {
      store.open(dir);
      return 'current code opened the older directory';
    });

    run.attempt('upgraded schema matches a fresh install', () => {
      const db = openForRead(store.fileIn(dir));
      try {
        const difference = compareSnapshots(fresh, schemaSnapshot(db));
        const missing = [
          ...difference.missingTables.map((table) => `table ${table}`),
          ...difference.missingColumns.map(({ table, columns }) => `${table}.${columns.join(',')}`),
        ];
        if (missing.length > 0) throw new Error(`missing after upgrade: ${missing.join('; ')}`);
        const gaps = versionGaps(db, stream.store);
        if (gaps.length > 0) throw new Error(`${stream.store} version gaps ${gaps.join(',')}`);
        if (!integrityOk(db)) throw new Error('integrity_check not ok after upgrade');
        return 'no missing tables or columns, no gaps, integrity ok';
      } finally {
        db.close();
      }
    });

    run.attempt('seeded rows and values survive the upgrade', () => {
      const db = openForRead(store.fileIn(dir));
      try {
        const lost = lostRows(db, seeded);
        const values = lostValues(db, seeded, fresh);
        if (lost.length > 0 || values.length > 0) {
          throw new Error(`lost rows: ${lost.join(',') || 'none'}; lost values: ${values.map((loss) => `${loss.table}.${loss.column}`).join(',') || 'none'}`);
        }
        return 'every seeded row and value still readable';
      } finally {
        db.close();
      }
    });

    run.attempt('full runtime boot probe on the upgraded directory', () => {
      resolved.runtimeBoot(dir);
      return 'the whole agent starts and stops on the upgraded directory';
    });

    run.attempt('snapshot checksums still verify after the upgrade', () => {
      verifyBackup(archiveDir);
      return 'pre-upgrade snapshot untouched by the upgrade';
    });
    run.surfaces.status = formatSchemaStatus(dir, collectSchemaStatus(dir));
    run.digests.afterUpgrade = combinedDigest(dataDirDigest(dir));
    return run.finish();
  } finally {
    cleanup(resolved);
  }
}

/** Rollback: a forced migration failure leaves the snapshot restorable byte-identically. */
export async function runRollbackDrill(options: DrillOptions = {}): Promise<DrillReport> {
  const resolved = resolveOptions(options);
  const run = new DrillRun('rollback', resolved.workDir, resolved.canaries);
  try {
    const store = mainStore();
    const stream = recordMainStream();
    const dir = join(resolved.workDir, 'data');
    const archiveDir = join(resolved.workDir, 'archive');
    const failedDir = join(resolved.workDir, 'data-failed');
    const restoredDir = join(resolved.workDir, 'restored');
    mkdirSync(dir, { recursive: true });

    const preferred = freshPreferred(store, join(resolved.workDir, 'fresh'));
    store.open(dir);
    const seeded = seedMainDatabase(store, dir, preferred);
    plantCanaries(dir, resolved.canaries);
    const preDigest = dataDirDigest(dir);
    run.digests.preUpgrade = combinedDigest(preDigest);

    const manifest = createBackup({ dataDir: dir, outDir: archiveDir, appVersion: resolved.appVersion });
    verifyBackup(archiveDir);
    run.surfaces.manifest = readFileSync(join(archiveDir, 'manifest.json'), 'utf8');
    run.step('pre-upgrade snapshot verified', true, `${manifest.entries.length} entries, manifest checksums verify`);

    const failing: SqliteMigration = {
      version: stream.latest + 1,
      name: 'drill-forced-failure',
      up: (db) => {
        db.run('CREATE TABLE drill_partial (id TEXT PRIMARY KEY)');
        throw new Error('drill forced migration failure');
      },
    };
    let failureText = '';
    const db = openDatabase(store.fileIn(dir));
    try {
      runMigrations(db, stream.store, [...stream.migrations, failing]);
      run.step('forced migration failure is refused', false, 'the failing migration unexpectedly succeeded');
    } catch (error) {
      failureText = error instanceof Error ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}` : String(error);
      run.step('forced migration failure is refused', /failed/.test(failureText), 'migration runner stopped startup on the failing step');
    }
    run.surfaces.failure = failureText;
    run.attempt('partial DDL rolled back, version unchanged', () => {
      const partial = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'drill_partial'").get();
      if (partial) throw new Error('drill_partial survived the failed migration');
      const applied = readSchemaVersions(db).find((entry) => entry.store === stream.store)?.version;
      if (applied !== stream.latest) throw new Error(`${stream.store} at v${applied}, expected v${stream.latest}`);
      if (!integrityOk(db)) throw new Error('integrity_check not ok after the failed migration');
      return 'no partial table, schema version unchanged, integrity ok';
    });
    db.close();

    run.attempt('current code still opens the failed directory', () => {
      store.open(dir);
      return 'the pre-upgrade schema still boots';
    });

    renameSync(dir, failedDir);
    run.attempt('restore the pre-upgrade snapshot', () => {
      const supported = collectSchemaStatus(join(archiveDir, 'data')).flatMap((status) => status.stores);
      const restored = restoreBackup({ archiveDir, dataDir: restoredDir, supportedVersions: () => supported });
      return `${restored.files} files restored into an empty directory`;
    });

    run.attempt('restored files are byte-identical to the snapshot', () => {
      const mismatched = manifest.entries.filter((entry) => {
        const restoredPath = join(restoredDir, ...entry.path.slice('data/'.length).split('/'));
        return !existsSync(restoredPath) || sha256File(restoredPath) !== entry.sha256;
      });
      if (mismatched.length > 0) throw new Error(`checksum mismatch: ${mismatched.map((entry) => entry.path).join(', ')}`);
      return `all ${manifest.entries.length} files match their manifest SHA-256`;
    });

    const restoredDigest = dataDirDigest(restoredDir);
    run.digests.restored = combinedDigest(restoredDigest);
    run.step(
      'restored data matches the pre-upgrade digest',
      combinedDigest(restoredDigest) === combinedDigest(preDigest),
      'schema and content digests equal the pre-upgrade fingerprint',
    );

    run.attempt('seeded rows readable after restore', () => {
      const restoredDb = openForRead(store.fileIn(restoredDir));
      try {
        const lost = lostRows(restoredDb, seeded);
        if (lost.length > 0) throw new Error(`rows lost in restore: ${lost.join(', ')}`);
        return 'every seeded row readable in the restored directory';
      } finally {
        restoredDb.close();
      }
    });
    await checkDoctor(run, resolved, restoredDir, 'doctor preflight green on the restored directory');
    run.attempt('full runtime boot probe on the restored directory', () => {
      resolved.runtimeBoot(restoredDir);
      return 'the whole agent starts and stops on the restored directory';
    });
    run.surfaces.status = formatSchemaStatus(restoredDir, collectSchemaStatus(restoredDir));
    return run.finish();
  } finally {
    cleanup(resolved);
  }
}
