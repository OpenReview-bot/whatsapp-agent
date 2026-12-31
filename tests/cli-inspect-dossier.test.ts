import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { inspectCommand } from '../src/cli-inspect-command';
import { dossierTarget, formatDossier, projectDossier } from '../src/cli-inspect-dossier';
import type { ContactDossier } from '../src/domain/dossier-types';
import { AuditChain } from '../src/security/audit-chain';
import { dataFilePath } from '../src/persistence/sqlite/data-files';

const CHAT = '201001234567@s.whatsapp.net';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const dossier: ContactDossier = {
  chatId: CHAT, name: '+201001234567', phone: '+201001234567', stage: 'lead',
  facts: ['prefers evening delivery'], commitments: ['send the price list'], preferredTone: 'warm',
  factRecords: [
    { id: 'f1', text: 'prefers evening delivery', sourceMessageIds: ['m-1'], provenance: 'extraction', status: 'active', createdAt: 1, updatedAt: 1 },
    { id: 'f2', text: 'old address', sourceMessageIds: ['m-0'], provenance: 'extraction', status: 'retracted', createdAt: 1, updatedAt: 2 },
  ],
  updatedAt: Date.UTC(2026, 11, 31, 10),
};

function fixture(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'inspect-dossier-'));
  dirs.push(dataDir);
  const memory = new MemoryStore({ dataDir });
  memory.addMessage({ id: 'm-1', chatId: CHAT, sender: CHAT, senderName: 'Mona', text: 'hi', timestamp: Date.UTC(2026, 11, 31, 9), isFromMe: false, type: 'text' });
  memory.saveDossier(dossier);
  memory.close();
  return dataDir;
}

function run(dataDir: string, args: string[]): { lines: string[]; exit: number } {
  const lines: string[] = [];
  const previous = { log: console.log, error: console.error, dir: process.env.DATA_DIR, exit: process.exitCode };
  console.log = (line: string) => { lines.push(line); };
  console.error = (line: string) => { lines.push(line); };
  process.env.DATA_DIR = dataDir;
  process.exitCode = 0;
  try {
    inspectCommand(args, true);
  } finally {
    console.log = previous.log;
    console.error = previous.error;
    if (previous.dir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous.dir;
  }
  const exit = process.exitCode ?? 0;
  process.exitCode = previous.exit;
  return { lines, exit };
}

describe('inspect dossier (#1060)', () => {
  test('the projection masks phone numbers and counts inactive records instead of showing them', () => {
    const view = projectDossier(dossier);
    const text = `${JSON.stringify(view)}\n${formatDossier(view).join('\n')}`;
    expect(text).not.toContain('2010012');
    expect(text).not.toContain('old address');
    expect(view.facts).toEqual(['prefers evening delivery']);
    expect(view.inactive).toEqual({ facts: 1, commitments: 0 });
    expect(projectDossier(dossier, true).phone).toBe('+201001234567');
  });

  test('--chat and --phone name the same contact; both or neither is refused', () => {
    expect(dossierTarget(['--chat', CHAT])).toBe(CHAT);
    expect(dossierTarget(['--phone', '+20 100 123 4567'])).toBe(CHAT);
    expect(dossierTarget(['--chat', CHAT, '--phone', '+201001234567'])).toBeUndefined();
    expect(dossierTarget([])).toBeUndefined();
    expect(dossierTarget(['--chat'])).toBeUndefined();
  });

  test('the command reads the copy, prints one JSON result and leaves one audit row', () => {
    const dataDir = fixture();
    const { lines, exit } = run(dataDir, ['dossier', '--phone', '+201001234567']);
    expect(exit).toBe(0);
    expect(lines).toHaveLength(1);
    const result: unknown = JSON.parse(lines[0] ?? '{}');
    expect(result).toMatchObject({ ok: true, data: { dossier: { facts: ['prefers evening delivery'] } } });
    expect(lines[0]).not.toContain('2010012');
    const chain = new AuditChain({ dbPath: dataFilePath('auditChain', dataDir) });
    try {
      expect(chain.verify()).toEqual({ length: 1, ok: true });
    } finally {
      chain.close();
    }
  });

  test('an unknown contact is a structured error, and bad flags print the usage', () => {
    const dataDir = fixture();
    const missing = run(dataDir, ['dossier', '--chat', '209999999999@s.whatsapp.net']);
    expect(missing.exit).toBe(2);
    expect(JSON.parse(missing.lines[0] ?? '{}')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const bad = run(dataDir, ['dossier']);
    expect(bad.exit).toBe(2);
    expect(bad.lines.join('\n')).toContain('inspect dossier --chat');
  });
});
