import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { MemoryStore } from '../src/domain/memory-store';
import { InspectionRefusedError, openInspectionSnapshot } from '../src/persistence/inspection-snapshot';
import { DATA_FILES, dataFilePath } from '../src/persistence/sqlite/data-files';
import { chatsCommand, messagesCommand } from '../src/cli-read-commands';
import { AuditChain } from '../src/security/audit-chain';

const CHAT = '201001234567@s.whatsapp.net';
const dirs: string[] = [];

function fixture(): { dataDir: string; live: MemoryStore } {
  const dataDir = mkdtempSync(join(tmpdir(), 'inspect-fixture-'));
  dirs.push(dataDir);
  const live = new MemoryStore({ dataDir });
  live.addMessage({ id: 'm-1', chatId: CHAT, sender: CHAT, senderName: 'Mona', text: 'عايزة أعرف سعر الباقة', timestamp: 1_000, isFromMe: false, type: 'text' });
  return { dataDir, live };
}

const digest = (path: string) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('inspection snapshot (#1060)', () => {
  test('reads a running store through a private copy and leaves the live file as it was', () => {
    const { dataDir, live } = fixture();
    const main = join(dataDir, DATA_FILES.main.file);
    const before = { db: digest(main), wal: digest(`${main}-wal`) };
    const snapshot = openInspectionSnapshot(dataDir);
    let copyDir = '';
    try {
      copyDir = snapshot.memory.getDataDir();
      expect(copyDir.startsWith(dataDir)).toBe(false);
      expect(snapshot.memory.listChats({}).map((chat) => chat.id)).toEqual([CHAT]);
      expect(snapshot.memory.searchMessages({ query: 'الباقة' }).hits.map((hit) => hit.messageId)).toEqual(['m-1']);
      live.addMessage({ id: 'm-2', chatId: CHAT, sender: CHAT, text: 'later', timestamp: 2_000, isFromMe: false, type: 'text' });
      expect(snapshot.memory.searchMessages({ query: 'later' }).hits).toEqual([]);
    } finally {
      snapshot.close();
    }
    expect(existsSync(copyDir)).toBe(false);
    expect(digest(main)).toBe(before.db);
    live.close();
    expect(before.wal).not.toBe('absent');
  });

  test('a write transaction held open by the agent neither blocks the read nor shows in it', () => {
    const { dataDir, live } = fixture();
    const writer = new Database(join(dataDir, DATA_FILES.main.file));
    writer.run('BEGIN IMMEDIATE');
    writer.run("UPDATE messages SET text = 'uncommitted' WHERE id = 'm-1'");
    try {
      const snapshot = openInspectionSnapshot(dataDir);
      try {
        expect(snapshot.memory.searchMessages({ query: 'uncommitted' }).hits).toEqual([]);
        expect(snapshot.memory.searchMessages({ query: 'الباقة' }).hits).toHaveLength(1);
      } finally {
        snapshot.close();
      }
    } finally {
      writer.run('ROLLBACK');
      writer.close();
      live.close();
    }
  });

  test('an empty data directory and an untracked schema are refused, with nothing left behind', () => {
    const empty = mkdtempSync(join(tmpdir(), 'inspect-empty-'));
    dirs.push(empty);
    expect(() => openInspectionSnapshot(empty)).toThrow(InspectionRefusedError);

    const { dataDir, live } = fixture();
    live.close();
    const db = new Database(join(dataDir, DATA_FILES.main.file));
    db.run('DROP TABLE schema_migrations');
    db.close();
    const main = join(dataDir, DATA_FILES.main.file);
    const before = digest(main);
    let refusal: unknown;
    try {
      openInspectionSnapshot(dataDir).close();
    } catch (error) {
      refusal = error;
    }
    expect(refusal instanceof InspectionRefusedError ? refusal.code : refusal).toBe('schema_behind');
    expect(digest(main)).toBe(before);
  });

  test('the chats and messages commands read the copy and leave one audit row per read', () => {
    const { dataDir, live } = fixture();
    live.close();
    const previous = { dir: process.env.DATA_DIR, log: console.log, exit: process.exitCode };
    const lines: string[] = [];
    process.env.DATA_DIR = dataDir;
    console.log = (line: string) => { lines.push(line); };
    try {
      chatsCommand(['list'], true);
      messagesCommand(['search', 'الباقة'], true);
    } finally {
      console.log = previous.log;
      if (previous.dir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous.dir;
    }
    expect(process.exitCode ?? 0).toBe(0);
    process.exitCode = previous.exit;
    const [chats, messages] = lines.map((line) => JSON.stringify(JSON.parse(line)));
    // #1060: the phone number in a person's chat id is masked unless --show-phones is passed.
    expect(chats).not.toContain(CHAT);
    expect(chats).toContain(`${'•'.repeat(CHAT.indexOf('@') - 4)}${CHAT.slice(CHAT.indexOf('@') - 4)}`);
    expect(messages).toContain('m-1');
    const chain = new AuditChain({ dbPath: dataFilePath('auditChain', dataDir) });
    try {
      expect(chain.verify()).toEqual({ length: 2, ok: true });
    } finally {
      chain.close();
    }
  });
});
