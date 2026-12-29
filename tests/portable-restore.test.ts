import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { MAX_PORTABLE_EXPORT_BYTES, PortableExportError, buildPortableExport, encodePortableExport } from '../src/persistence/portable-export';
import {
  PortableRestoreError, clearRestoreSnapshots, installId, listRestoreSnapshots, restorePortableExport, undoPortableRestore,
} from '../src/persistence/portable-restore';
import { DATA_DIRECTORIES, dataFilePath } from '../src/persistence/sqlite/data-files';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A data directory with the real main schema. */
function install(): string {
  const dir = mkdtempSync(join(tmpdir(), 'portable-restore-'));
  dirs.push(dir);
  new MemoryStore({ dbPath: dataFilePath('main', dir) }).close();
  return dir;
}
function sql<T>(dir: string, work: (db: Database) => T): T {
  const db = new Database(dataFilePath('main', dir));
  try { return work(db); } finally { db.close(); }
}
const chat = (dir: string) => sql(dir, (db) => db.query<{ name: string; agent_mode: string | null }, []>("SELECT name, agent_mode FROM chats WHERE id='c1'").get());
const notes = (dir: string) => sql(dir, (db) => db.query<{ id: string; body: string }, []>('SELECT id, body FROM conversation_notes ORDER BY id').all());

describe('portable restore (#929)', () => {
  it('merges the file over this install, keeps what the export left out, and can be undone', () => {
    const dir = install();
    sql(dir, (db) => {
      db.run("INSERT INTO chats (id, name, phone_number, agent_mode) VALUES ('c1', 'Mona', '201000000929', 'manual')");
      db.run("INSERT INTO conversation_notes (id, chat_id, author_id, body, created_at, updated_at) VALUES ('n1', 'c1', 'owner', 'first', 1, 1)");
    });
    const bytes = encodePortableExport(buildPortableExport({ dataDir: dir, installId: installId(dir), now: 10 }));
    sql(dir, (db) => {
      db.run("UPDATE chats SET name='Changed', agent_mode='auto' WHERE id='c1'");
      db.run("DELETE FROM conversation_notes WHERE id='n1'");
      db.run("INSERT INTO conversation_notes (id, chat_id, author_id, body, created_at, updated_at) VALUES ('n2', 'c1', 'owner', 'later', 2, 2)");
    });

    const restored = restorePortableExport({ dataDir: dir, bytes, now: 20 });
    expect(restored.rows).toMatchObject({ chats: 1, conversation_notes: 1 });
    expect(chat(dir)).toEqual({ name: 'Mona', agent_mode: 'auto' });
    expect(notes(dir)).toEqual([{ id: 'n1', body: 'first' }, { id: 'n2', body: 'later' }]);
    expect(listRestoreSnapshots(dir)).toEqual([restored.snapshotId]);
    expect(statSync(join(dir, DATA_DIRECTORIES.restoreSnapshots.dir, `${restored.snapshotId}.json.gz`)).mode & 0o777).toBe(0o600);

    undoPortableRestore({ dataDir: dir, snapshotId: restored.snapshotId });
    expect(chat(dir)).toEqual({ name: 'Changed', agent_mode: 'auto' });
    expect(notes(dir)).toEqual([{ id: 'n2', body: 'later' }]);
    expect(listRestoreSnapshots(dir)).toEqual([]);
    expect(() => undoPortableRestore({ dataDir: dir, snapshotId: restored.snapshotId })).toThrow(PortableRestoreError);
  });

  it('refuses another install and an oversized file, and changes nothing', () => {
    const source = install();
    const other = install();
    const bytes = encodePortableExport(buildPortableExport({ dataDir: source, installId: installId(source) }));
    expect(installId(source)).not.toBe(installId(other));
    expect(() => restorePortableExport({ dataDir: other, bytes })).toThrow('another install');
    expect(() => restorePortableExport({ dataDir: other, bytes: new Uint8Array(MAX_PORTABLE_EXPORT_BYTES + 1) })).toThrow(PortableExportError);
    expect(listRestoreSnapshots(other)).toEqual([]);
  });

  it('keeps the three newest snapshots, and erasing clears them', () => {
    const dir = install();
    sql(dir, (db) => db.run("INSERT INTO chats (id, name) VALUES ('c1', 'Mona')"));
    const bytes = encodePortableExport(buildPortableExport({ dataDir: dir, installId: installId(dir) }));
    const ids = [1, 2, 3, 4].map((n) => restorePortableExport({ dataDir: dir, bytes, now: 1_700_000_000_000 + n }).snapshotId);
    expect(listRestoreSnapshots(dir)).toEqual(ids.slice(1).toReversed());
    clearRestoreSnapshots(dir);
    expect(listRestoreSnapshots(dir)).toEqual([]);
    expect(() => undoPortableRestore({ dataDir: dir, snapshotId: '../../etc/passwd' })).toThrow(PortableRestoreError);
  });
});
