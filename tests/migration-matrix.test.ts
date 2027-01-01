import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_FILES } from '../src/persistence/sqlite/data-files';
import {
  appliedVersions, recordMigrations, runUpgradeMatrix, schemaSnapshot, versionGaps,
  type RecordedMigrations, type StoreUnderTest,
} from '../src/persistence/sqlite/migration-matrix';
import { openDatabase } from '../src/persistence/sqlite/datastore';
import { observeMigrations, runMigrations, type SqliteMigration } from '../src/persistence/sqlite/migrations';
import { AttributionStore } from '../src/attribution/store';
import { PromptVersionStore } from '../src/prompts/prompt-versions';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { TeamConsensusEngine } from '../src/agent/team-coordinator/executive/team-consensus-engine';
import { SalesPipelineStore } from '../src/sales/pipeline-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { FollowUpStore } from '../src/agent/follow-ups';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { ActionJournal } from '../src/agent/tools';
import { TaskSwitchEngine } from '../src/agent/task-switch-engine';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { RsiLedger } from '../src/domain/rsi-ledger';
import { MemoryStore } from '../src/domain/memory-store';
import { FlywheelStore } from '../src/flywheel/flywheel-store';
import { SallaControlStore } from '../src/salla/db/repository';

/** The stores whose upgrade path is proved here. Each names its own file inside a directory. */
const STORES: { name: string; fileIn: (dir: string) => string; open: (dir: string) => void }[] = [
  {
    name: 'attribution',
    fileIn: (dir) => join(dir, DATA_FILES.attribution.file),
    open: (dir) => { new AttributionStore({ dbPath: join(dir, DATA_FILES.attribution.file) }).close(); },
  },
  {
    name: 'prompts.versions',
    fileIn: (dir) => join(dir, DATA_FILES.promptVersions.file),
    open: (dir) => { new PromptVersionStore({ dbPath: join(dir, DATA_FILES.promptVersions.file) }).close(); },
  },
  {
    name: 'executive',
    fileIn: (dir) => join(dir, DATA_FILES.executive.file),
    open: (dir) => { new CeoExecutiveSettingsStore(dir).close(); },
  },
  {
    name: 'executive.consensus',
    fileIn: (dir) => join(dir, DATA_FILES.teamConsensus.file),
    open: (dir) => { new TeamConsensusEngine({ dbPath: join(dir, DATA_FILES.teamConsensus.file) }).close(); },
  },
  {
    name: 'sales.pipeline',
    fileIn: (dir) => join(dir, DATA_FILES.salesPipeline.file),
    open: (dir) => { new SalesPipelineStore({ dbPath: join(dir, DATA_FILES.salesPipeline.file) }).close(); },
  },
  {
    name: 'sales.orders',
    fileIn: (dir) => join(dir, DATA_FILES.salesPipeline.file),
    open: (dir) => { new SalesOrdersStore({ dbPath: join(dir, DATA_FILES.salesPipeline.file) }).close(); },
  },
  {
    name: 'agent.followups',
    fileIn: (dir) => join(dir, DATA_FILES.followups.file),
    open: (dir) => { new FollowUpStore({ dbPath: join(dir, DATA_FILES.followups.file) }).close(); },
  },
  {
    name: 'agent.brand_knowledge',
    fileIn: (dir) => join(dir, DATA_FILES.knowledge.file),
    open: (dir) => { new BrandKnowledgeStore({ dbPath: join(dir, DATA_FILES.knowledge.file) }).close(); },
  },
  {
    name: 'sales.catalog',
    fileIn: (dir) => join(dir, DATA_FILES.salesCatalog.file),
    open: (dir) => { new SalesCatalogStore({ dbPath: join(dir, DATA_FILES.salesCatalog.file) }).close(); },
  },
  {
    name: 'agent.actions',
    fileIn: (dir) => join(dir, DATA_FILES.actions.file),
    open: (dir) => { new ActionJournal({ dbPath: join(dir, DATA_FILES.actions.file) }).close(); },
  },
  {
    name: 'agent.task_claims',
    fileIn: (dir) => join(dir, DATA_FILES.taskClaims.file),
    open: (dir) => { new TaskSwitchEngine({ dbPath: join(dir, DATA_FILES.taskClaims.file) }).close(); },
  },
  {
    name: 'identity.contacts',
    fileIn: (dir) => join(dir, DATA_FILES.contactIdentity.file),
    open: (dir) => { new ContactIdentityDirectory({ dbPath: join(dir, DATA_FILES.contactIdentity.file) }).close(); },
  },
  {
    name: 'main',
    fileIn: (dir) => join(dir, DATA_FILES.main.file),
    open: (dir) => { new MemoryStore({ dataDir: dir }).close(); },
  },
  {
    name: 'rsi',
    fileIn: (dir) => join(dir, DATA_FILES.rsiLedger.file),
    open: (dir) => { new RsiLedger({ dbPath: join(dir, DATA_FILES.rsiLedger.file) }).close(); },
  },
  {
    name: 'agent.flywheel',
    fileIn: (dir) => join(dir, DATA_FILES.flywheel.file),
    open: (dir) => { new FlywheelStore({ dbPath: join(dir, DATA_FILES.flywheel.file) }).close(); },
  },
  {
    name: 'salla.control',
    fileIn: (dir) => join(dir, DATA_FILES.sallaControl.file),
    open: (dir) => { new SallaControlStore({ dbPath: join(dir, DATA_FILES.sallaControl.file), tokenKeyHex: '0'.repeat(64) }).close(); },
  },
];

// The main store rebuilds and upgrades a full data directory once per earlier version, so its
// cost grows with every migration. It runs in about 3s alone but took 24s on a loaded CI runner
// under --parallel (#734), past the global 20s default. The work is the check, so it gets room.
const MATRIX_TIMEOUT_MS = 90_000;

describe('every store reaches the current schema from every earlier version', () => {
  for (const entry of STORES) {
    test(entry.name, () => {
      const recorded = recordMigrations(() => entry.open(mkdtempSync(join(tmpdir(), 'record-'))));
      expect(recorded.length).toBeGreaterThan(0);
      for (const stream of recorded) {
        const report = runUpgradeMatrix({ storeName: stream.store, latest: stream.migrations.length, store: entry });
        // Report every stranding case at once instead of stopping at the first.
        expect({ store: report.store, cases: report.cases.filter((entryCase) =>
          entryCase.gaps.length > 0 ||
          entryCase.differences.missingTables.length > 0 ||
          entryCase.differences.missingColumns.length > 0) }).toEqual({ store: report.store, cases: [] });
        expect(report.clean).toBe(true);
        // Every earlier version was actually exercised, not just the latest.
        expect(report.cases.map((entryCase) => entryCase.version))
          .toEqual(Array.from({ length: report.latest - 1 }, (_, index) => index + 1));
        // A table the seeder could not fill would make the row-survival check vacuous, so the
        // matrix must be able to seed every table it compares.
        expect(report.cases.flatMap((entryCase) => entryCase.unseededTables)).toEqual([]);
        // The rows a version wrote are still readable after the upgrade, column values included.
        expect(report.cases.flatMap((entryCase) =>
          entryCase.lostValues.map((loss) => `${loss.table}.${loss.column}@${entryCase.version}`))).toEqual([]);
        expect(report.cases.flatMap((entryCase) => entryCase.lostRows.map((table) => `${table}@${entryCase.version}`)))
          .toEqual([]);
      }
    }, MATRIX_TIMEOUT_MS);
  }
});

/** A store backed by a synthetic migration stream, so a bad rewrite can be tried without one. */
function streamStore(migrations: SqliteMigration[]): StoreUnderTest {
  return {
    fileIn: (dir) => join(dir, 'unit.sqlite'),
    open: (dir) => {
      const db = openDatabase(join(dir, 'unit.sqlite'));
      try {
        runMigrations(db, 'unit', migrations);
      } finally {
        db.close();
      }
    },
  };
}

function withDb(run: (db: Database, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-unit-'));
  const db = new Database(join(dir, 'unit.sqlite'));
  try {
    run(db, dir);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the matrix catches the failures it exists for', () => {
  const stream: SqliteMigration[] = [
    { version: 1, name: 'base', up: (db) => db.run('CREATE TABLE a (id TEXT PRIMARY KEY)') },
    { version: 2, name: 'add-b', up: (db) => db.run('CREATE TABLE b (id TEXT PRIMARY KEY)') },
    { version: 3, name: 'add-column', up: (db) => db.run('ALTER TABLE a ADD COLUMN note TEXT') },
  ];

  test('a stranded table is reported, not passed over', () => {
    withDb((db) => {
      runMigrations(db, 'unit', stream);
      const fresh = schemaSnapshot(db);
      // Simulate a database whose version 2 was recorded but whose table never landed.
      db.run('DROP TABLE b');
      const difference = schemaSnapshot(db);
      expect(Object.keys(difference.tables)).toEqual(['a']);
      expect(Object.keys(fresh.tables)).toEqual(['a', 'b']);
      expect(fresh.tables.b).toBeDefined();
    });
  });

  test('a gap in the applied versions is named, because the runner resumes from the highest', () => {
    withDb((db) => {
      runMigrations(db, 'unit', stream);
      db.run("DELETE FROM schema_migrations WHERE store = 'unit' AND version = 2");
      expect(appliedVersions(db, 'unit')).toEqual([1, 3]);
      expect(versionGaps(db, 'unit')).toEqual([2]);
      // The runner resumes at the highest applied version, so the missing one never runs again.
      runMigrations(db, 'unit', stream);
      expect(appliedVersions(db, 'unit')).toEqual([1, 3]);
    });
  });

  test('a rewrite that keeps only some of the rows is reported as lost data', () => {
    const rewrite: SqliteMigration[] = [
      { version: 1, name: 'base', up: (db) => db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, flag INTEGER)') },
      { version: 2, name: 'add-column', up: (db) => db.run('ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0') },
      {
        version: 3,
        name: 'rewrite-keeping-one-row',
        up: (db) => {
          db.run('CREATE TABLE notes_new (id TEXT PRIMARY KEY, body TEXT, flag INTEGER, pinned INTEGER NOT NULL DEFAULT 0)');
          db.run('INSERT INTO notes_new (id, body, flag, pinned) SELECT id, body, flag, pinned FROM notes LIMIT 1');
          db.run('DROP TABLE notes');
          db.run('ALTER TABLE notes_new RENAME TO notes');
        },
      },
    ];
    const report = runUpgradeMatrix({ storeName: 'unit', latest: rewrite.length, store: streamStore(rewrite) });
    // A single seeded row would have survived this rewrite and hidden the loss.
    expect(report.cases.filter((entryCase) => entryCase.lostRows.includes('notes')).map((entryCase) => entryCase.version))
      .toEqual([1, 2]);
    expect(report.clean).toBe(false);
  });

  test('a rewrite that keeps the rows but blanks a column is reported as lost values', () => {
    const rewrite: SqliteMigration[] = [
      { version: 1, name: 'base', up: (db) => db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)') },
      {
        version: 2,
        name: 'rewrite-blanking-body',
        up: (db) => {
          db.run('CREATE TABLE notes_new (id TEXT PRIMARY KEY, body TEXT)');
          db.run("INSERT INTO notes_new (id, body) SELECT id, '' FROM notes");
          db.run('DROP TABLE notes');
          db.run('ALTER TABLE notes_new RENAME TO notes');
        },
      },
    ];
    const report = runUpgradeMatrix({ storeName: 'unit', latest: rewrite.length, store: streamStore(rewrite) });
    // The row count is unchanged, so only a value check can see this.
    expect(report.cases.flatMap((entryCase) => entryCase.lostRows)).toEqual([]);
    expect(report.cases.flatMap((entryCase) => entryCase.lostValues.map((loss) => `${loss.table}.${loss.column}`)))
      .toContain('notes.body');
    expect(report.clean).toBe(false);
  });

  test('the runner refuses a list that is not numbered 1..N in order', () => {
    withDb((db) => {
      const [first, second, third] = stream;
      if (!first || !second || !third) throw new Error('the unit stream must have three migrations');
      const outOfOrder: SqliteMigration[] = [first, third, second];
      expect(() => runMigrations(db, 'unit', outOfOrder)).toThrow(/numbered 1 to 3 in order/);
      // A list that skips a number is refused for the same reason.
      expect(() => runMigrations(db, 'unit', [first, third])).toThrow(/numbered 1 to 2 in order/);
    });
  });

  test('a database ahead of the app is refused instead of being downgraded silently', () => {
    withDb((db) => {
      runMigrations(db, 'unit', stream);
      expect(() => runMigrations(db, 'unit', stream.slice(0, 2)))
        .toThrow(/supports up to 2/);
    });
  });
});

describe('the recorded migrations are the ones the store runs', () => {
  test('recording twice gives the same stream, in order', () => {
    const first = recordMigrations((dbPath) => new AttributionStore({ dbPath }).close());
    const second = recordMigrations((dbPath) => new AttributionStore({ dbPath }).close());
    expect(first.map((stream) => stream.store)).toEqual(second.map((stream) => stream.store));
    for (const stream of first) {
      expect(stream.migrations.map((migration) => migration.version))
        .toEqual(stream.migrations.map((_, index) => index + 1));
    }
  });

  test('the observer is cleared after recording, so production runs record nothing', () => {
    recordMigrations((dbPath) => new PromptVersionStore({ dbPath }).close());
    const dir = mkdtempSync(join(tmpdir(), 'observer-cleared-'));
    try {
      const db = new Database(join(dir, 'x.sqlite'));
      const recorded: RecordedMigrations[] = recordMigrations((dbPath) => {
        const store = new PromptVersionStore({ dbPath });
        store.close();
      });
      // A second, unrelated migration run must not be captured by the previous recording.
      const seen: string[] = [];
      observeMigrations((store) => seen.push(store));
      runMigrations(db, 'plain', [{ version: 1, name: 'base', up: () => {} }]);
      observeMigrations(undefined);
      expect(seen).toEqual(['plain']);
      expect(recorded.length).toBeGreaterThan(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
