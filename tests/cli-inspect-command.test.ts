import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { formatInspectionStatus, inspectCommand, readInspectionStatus } from '../src/cli-inspect-command';
import { openInspectionSnapshot } from '../src/persistence/inspection-snapshot';
import { dataFilePath } from '../src/persistence/sqlite/data-files';

const DIRECT = '201001234567@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'inspect-status-'));
  dirs.push(dataDir);
  const memory = new MemoryStore({ dataDir });
  memory.addMessage({ id: 'm-1', chatId: DIRECT, sender: DIRECT, senderName: 'Mona', text: 'سعر الباقة كام', timestamp: Date.UTC(2026, 11, 30, 9), isFromMe: false, type: 'text' });
  memory.addMessage({ id: 'm-2', chatId: GROUP, sender: DIRECT, senderName: 'Mona', text: 'hello group', timestamp: Date.UTC(2026, 11, 31, 8), isFromMe: false, type: 'text' });
  memory.close();
  return dataDir;
}

function capture(run: () => void): string[] {
  const lines: string[] = [];
  const previous = { log: console.log, error: console.error };
  console.log = (line: string) => { lines.push(line); };
  console.error = (line: string) => { lines.push(line); };
  try {
    run();
  } finally {
    console.log = previous.log;
    console.error = previous.error;
  }
  return lines;
}

describe('inspect status (#1060)', () => {
  test('counts chats and messages from the copy, and shows no customer data', () => {
    const snapshot = openInspectionSnapshot(fixture());
    try {
      const status = readInspectionStatus(snapshot);
      expect(status.chats.direct + status.chats.groups).toBe(2);
      expect(status.messages).toEqual({ total: 2, newestAt: '2026-12-31T08:00:00.000Z' });
      expect(status.schema.length).toBeGreaterThan(0);
      const text = `${JSON.stringify(status)}\n${formatInspectionStatus(status).join('\n')}`;
      for (const secret of ['Mona', '201001234567', 'الباقة', 'hello group']) expect(text).not.toContain(secret);
    } finally {
      snapshot.close();
    }
  });

  test('the command prints one JSON result, writes no audit row, and refuses other words', () => {
    const dataDir = fixture();
    const previous = { dir: process.env.DATA_DIR, exit: process.exitCode };
    process.env.DATA_DIR = dataDir;
    try {
      const [line] = capture(() => inspectCommand(['status'], true));
      const parsed: unknown = JSON.parse(line ?? '');
      expect(parsed).toMatchObject({ ok: true, command: 'inspect', data: { status: { messages: { total: 2 } } } });
      expect(process.exitCode ?? 0).toBe(0);
      expect(existsSync(dataFilePath('auditChain', dataDir))).toBe(false);
      capture(() => inspectCommand(['dossier'], false));
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = previous.exit;
      if (previous.dir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous.dir;
    }
  });
});
