import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addColumnIfMissing,
  migrateOwnedDatabase,
  readSchemaVersions,
  runMigrations,
  type SqliteMigration
} from '../src/persistence/sqlite/migrations';
import { MemoryStore } from '../src/domain/memory-store';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpStore } from '../src/agent/follow-ups';
import { SalesPipelineStore } from '../src/sales/pipeline-store';

const opened: Array<{ close: () => void }> = [];
const dirs: string[] = [];
afterEach(() => {
  for (const resource of opened.splice(0)) resource.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryDb(): Database {
  const db = new Database(':memory:');
  opened.push(db);
  return db;
}

function dbFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-migrations-'));
  dirs.push(dir);
  return join(dir, name);
}

const tableNames = (db: Database) =>
  db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
const columnNames = (db: Database, table: string) =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name);

const baseline: SqliteMigration = { version: 1, name: 'baseline', up: (db) => db.run('CREATE TABLE notes (id TEXT PRIMARY KEY)') };
const noteBody: SqliteMigration = { version: 2, name: 'note body', up: (db) => db.run('ALTER TABLE notes ADD COLUMN body TEXT') };
const notes = [baseline, noteBody];

describe('versioned SQLite migrations', () => {
  it('applies pending migrations in order and records each one', () => {
    const db = memoryDb();
    expect(runMigrations(db, 'notes', notes)).toBe(2);
    expect(columnNames(db, 'notes')).toEqual(['id', 'body']);
    expect(readSchemaVersions(db)).toEqual([{ store: 'notes', version: 2 }]);
  });

  it('runs nothing again on the next start', () => {
    const db = memoryDb();
    runMigrations(db, 'notes', notes);
    expect(runMigrations(db, 'notes', notes)).toBe(2);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM schema_migrations').get()?.n).toBe(2);
  });

  it('applies only what a store has not run yet', () => {
    const db = memoryDb();
    runMigrations(db, 'notes', notes.slice(0, 1));
    db.run("INSERT INTO notes (id) VALUES ('kept')");
    runMigrations(db, 'notes', notes);
    expect(db.query<{ id: string; body: string | null }, []>('SELECT id, body FROM notes').all()).toEqual([{ id: 'kept', body: null }]);
  });

  it('keeps the versions of stores that share one file apart', () => {
    const db = memoryDb();
    runMigrations(db, 'notes', notes);
    runMigrations(db, 'tags', [{ version: 1, name: 'baseline', up: (target) => target.run('CREATE TABLE tags (id TEXT)') }]);
    expect(readSchemaVersions(db)).toEqual([{ store: 'notes', version: 2 }, { store: 'tags', version: 1 }]);
  });

  it('rolls a failed migration back and stops, so no partial schema is left', () => {
    const db = memoryDb();
    runMigrations(db, 'notes', notes.slice(0, 1));
    const broken: SqliteMigration = {
      version: 2,
      name: 'half done',
      up: (target) => {
        target.run('CREATE TABLE half_done (id TEXT)');
        target.run('ALTER TABLE missing_table ADD COLUMN body TEXT');
      }
    };
    expect(() => runMigrations(db, 'notes', [baseline, broken])).toThrow(/notes migration 2 \(half done\) failed/);
    expect(tableNames(db)).not.toContain('half_done');
    expect(readSchemaVersions(db)).toEqual([{ store: 'notes', version: 1 }]);
  });

  it('refuses to start against a schema written by a newer version', () => {
    const db = memoryDb();
    runMigrations(db, 'notes', notes);
    expect(() => runMigrations(db, 'notes', notes.slice(0, 1))).toThrow(
      'The notes data is at schema version 2, but this version of the app supports up to 1. Update the app before starting it on this data directory.'
    );
  });

  it('rejects a migration list that is not numbered 1, 2, 3 in order', () => {
    const db = memoryDb();
    const skipped = [baseline, { ...noteBody, version: 3 }];
    expect(() => runMigrations(db, 'notes', skipped)).toThrow('notes migrations must be numbered 1 to 2 in order');
    expect(tableNames(db)).not.toContain('notes');
  });

  it('adds a missing column once and never hides other errors', () => {
    const db = memoryDb();
    db.run('CREATE TABLE notes (id TEXT)');
    addColumnIfMissing(db, 'notes', 'body', 'body TEXT');
    addColumnIfMissing(db, 'notes', 'body', 'body TEXT');
    expect(columnNames(db, 'notes')).toEqual(['id', 'body']);
    expect(() => addColumnIfMissing(db, 'missing_table', 'body', 'body TEXT')).toThrow();
  });
});

describe('stores that change their schema record a version', () => {
  it('upgrades a main database from before group rules and draft tool calls, then records it', () => {
    const path = dbFile('fable_whatsapp.db');
    const legacy = new Database(path);
    legacy.run("CREATE TABLE chats (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone_number TEXT, unread_count INTEGER DEFAULT 0, last_message TEXT, last_timestamp INTEGER, is_group INTEGER DEFAULT 0, agent_mode TEXT DEFAULT 'autopilot', avatar_url TEXT)");
    legacy.run('CREATE TABLE drafts (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, incoming_message_id TEXT NOT NULL, incoming_text TEXT NOT NULL, proposed_reply TEXT NOT NULL, reasoning TEXT NOT NULL, confidence REAL NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)');
    legacy.run("INSERT INTO chats (id, name) VALUES ('201000000001@s.whatsapp.net', 'Mona')");
    legacy.close();

    const store = new MemoryStore({ dataDir: ':memory:', dbPath: path });
    opened.push(store);
    expect(store.getChat('201000000001@s.whatsapp.net')?.name).toBe('Mona');
    store.close();
    opened.pop();

    const check = new Database(path);
    opened.push(check);
    expect(columnNames(check, 'chats')).toContain('group_policy');
    expect(columnNames(check, 'drafts')).toContain('tool_call');
    expect(readSchemaVersions(check).map((row) => row.store)).toEqual(
      expect.arrayContaining(['memory.core', 'memory.send_ledger', 'memory.enterprise'])
    );
  });

  it('adds the claim gate column to a database whose baseline already ran (#320)', () => {
    const path = dbFile('fable_whatsapp.db');
    new MemoryStore({ dataDir: ':memory:', dbPath: path }).close();
    // A release that shipped the baseline before the claim gate existed: same shape, no column, and
    // its version record stops at the schema it had.
    const legacy = new Database(path);
    legacy.run('ALTER TABLE drafts DROP COLUMN claim_gate');
    legacy.run("DELETE FROM schema_migrations WHERE store = 'memory.core' AND version > 2");
    legacy.close();

    const store = new MemoryStore({ dataDir: ':memory:', dbPath: path });
    opened.push(store);
    store.saveDraft({
      id: 'draft_gate', chatId: '201000000001@s.whatsapp.net', incomingMessageId: 'm1', incomingText: 'بكام؟',
      proposedReply: 'الباقة الذهبية بـ3000 جنيه', reasoning: 'sales', confidence: 0.9, status: 'pending',
      createdAt: Date.now(),
      claimGate: { claims: ['3000 EGP'], unverified: ['3000 EGP'], evidence: ['catalog_lookup: 5000 EGP'] }
    });
    expect(store.getPendingDrafts('201000000001@s.whatsapp.net')[0]?.claimGate).toEqual({
      claims: ['3000 EGP'], unverified: ['3000 EGP'], evidence: ['catalog_lookup: 5000 EGP']
    });
    store.close();
    opened.pop();

    const check = new Database(path);
    opened.push(check);
    expect(columnNames(check, 'drafts')).toContain('claim_gate');
  });

  it('will not open a main database written by a newer version', () => {
    const path = dbFile('fable_whatsapp.db');
    new MemoryStore({ dataDir: ':memory:', dbPath: path }).close();
    const db = new Database(path);
    db.run("INSERT INTO schema_migrations (store, version, name, applied_at) VALUES ('memory.core', 999, 'future', 0)");
    db.close();
    expect(() => new MemoryStore({ dataDir: ':memory:', dbPath: path })).toThrow(/memory\.core data is at schema version 999/);
    // Leaving WAL needs every other connection closed, so this fails if the refused store kept its file open.
    const after = new Database(path);
    opened.push(after);
    expect(after.query<{ journal_mode: string }, []>('PRAGMA journal_mode = DELETE').get()?.journal_mode).toBe('delete');
  });

  it('closes a standalone store file it refused to open', () => {
    const path = dbFile('followups.sqlite');
    new FollowUpStore({ dbPath: path }).close();
    const db = new Database(path);
    db.run("INSERT INTO schema_migrations (store, version, name, applied_at) VALUES ('followups', 999, 'future', 0)");
    db.close();
    expect(() => new FollowUpStore({ dbPath: path })).toThrow(/followups data is at schema version 999/);
    const after = new Database(path);
    opened.push(after);
    expect(after.query<{ journal_mode: string }, []>('PRAGMA journal_mode = DELETE').get()?.journal_mode).toBe('delete');
  });

  it('records a version for the executive, follow-up and sales pipeline stores', () => {
    const executiveDir = dbFile('executive');
    const executive = join(executiveDir, 'executive-ceo.sqlite');
    const followups = dbFile('followups.sqlite');
    const pipeline = dbFile('pipeline.sqlite');
    new CeoExecutiveSettingsStore(executiveDir).close();
    new FollowUpStore({ dbPath: followups }).close();
    new SalesPipelineStore({ dbPath: pipeline }).close();
    const stores = [executive, followups, pipeline].flatMap((path) => {
      const db = new Database(path);
      const rows = readSchemaVersions(db).map((row) => row.store);
      db.close();
      return rows;
    });
    expect(stores).toEqual(['executive', 'followups', 'sales.pipeline']);
  });
});

describe('runMigrations waits for a lock (#248)', () => {
  it('leaves the timeout on a file the store opened itself, which nobody else shares', () => {
    const db = new Database(':memory:');
    try {
      db.run('PRAGMA busy_timeout = 0');
      migrateOwnedDatabase(db, 'demo', [{ version: 1, name: 'baseline', up: () => {} }]);
      expect(db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()?.timeout).toBe(5000);
    } finally {
      db.close();
    }
  });

  it('gives a connection with no busy timeout one while it migrates, then gives the connection back as it was', () => {
    const db = new Database(':memory:');
    const timeout = () => db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()?.timeout;
    try {
      db.run('PRAGMA busy_timeout = 0');
      let during: number | undefined;
      runMigrations(db, 'demo', [{ version: 1, name: 'baseline', up: () => { during = timeout(); } }]);
      expect(during).toBe(5000);
      // A shared connection's owner may rely on failing at once when busy.
      expect(timeout()).toBe(0);
      db.run('PRAGMA busy_timeout = 1234');
      runMigrations(db, 'demo', [{ version: 1, name: 'baseline', up: () => {} }]);
      expect(timeout()).toBe(1234);
    } finally {
      db.close();
    }
  });
});
