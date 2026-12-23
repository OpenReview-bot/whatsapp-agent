import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountRegistry } from '../src/accounts/account-registry';
import { planAccountMigration, runAccountMigration } from '../src/accounts/account-migration';
import { MemoryStore } from '../src/domain/memory-store';
import { DataDirectoryUse } from '../src/persistence/data-directory-use';
import { combinedDigest, dataDirDigest } from '../src/persistence/install-drills';
import { DATA_DIRECTORIES } from '../src/persistence/sqlite/data-files';
import { collectSchemaStatus } from '../src/persistence/sqlite/db-status';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CHAT = '201000000001@s.whatsapp.net';
const PAIRED = '201000000002@s.whatsapp.net';

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'wa-migrate-220-'));
  roots.push(root);
  return root;
}

/** Today's single-session install: chats, a learned rule and a paired session. */
function seedSource(dataDir: string): void {
  const memory = new MemoryStore({ dataDir });
  for (let index = 0; index < 4; index += 1) {
    memory.addMessage({ id: `m${index}`, chatId: CHAT, sender: CHAT, text: `رسالة ${index}`, timestamp: 1_700_000_000_000 + index, isFromMe: false, type: 'text' });
  }
  memory.close();
  const session = join(dataDir, DATA_DIRECTORIES.session.dir);
  mkdirSync(session, { recursive: true, mode: 0o700 });
  writeFileSync(join(session, 'creds.json'), JSON.stringify({ me: { id: '201000000002:7@s.whatsapp.net' } }));
  mkdirSync(join(dataDir, DATA_DIRECTORIES.learning.dir), { recursive: true });
  writeFileSync(join(dataDir, DATA_DIRECTORIES.learning.dir, 'workbook.md'), '- قاعدة');
}

/** Every file under a directory with its size and modification time. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    for (const name of readdirSync(path).toSorted()) {
      const full = join(path, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else out.push(`${full}:${info.size}:${info.mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

/**
 * The runtime-use lock and SQLite's side files are not data: a read refreshes the shared-memory
 * index, and closing the last connection may remove an empty write-ahead log. The row content is
 * checked separately through the fingerprint.
 */
function dataOnly(line: string): boolean {
  return !line.includes('.wa-runtime-use.lock') && !/-(?:shm|wal|journal):/.test(line);
}

function setup() {
  const root = scratch();
  const source = join(root, 'single');
  seedSource(source);
  const registry = new AccountRegistry(new Database(':memory:'));
  const created = registry.create({
    label: 'Sales', transport: 'baileys', brandId: 'default', dataDir: join(root, 'acct-sales'), sessionDir: join(root, 'acct-sales', 'session'),
  }, 'owner', 1_000);
  if (!created.ok) throw new Error(created.refusal);
  const supported = () => collectSchemaStatus(source).flatMap((status) => status.stores);
  let clock = 10_000;
  const base = { registry, accountId: created.value.id, sourceDataDir: source, workDir: join(root, 'work'), appVersion: 'test', supportedVersions: supported, now: () => (clock += 1) };
  return { root, source, registry, account: created.value, base };
}

describe('account migration dry-run (#220 AC-25)', () => {
  it('reports stores, the paired number and the fingerprint without writing anything', () => {
    const { source, registry, account } = setup();
    const before = snapshot(source).filter(dataOnly);
    const plan = planAccountMigration({ registry, accountId: account.id, sourceDataDir: source });
    expect(plan.blockers).toEqual([]);
    expect(plan.sessionPaired).toBe(true);
    expect(plan.pairedNumber).toBe(PAIRED);
    expect(plan.stores.length).toBeGreaterThan(0);
    expect(plan.sourceFingerprint).toBe(combinedDigest(dataDirDigest(source)));
    expect(snapshot(source).filter(dataOnly)).toEqual(before);
    expect(existsSync(account.dataDir)).toBe(false);
    // Deterministic: a second plan is the same report.
    expect(planAccountMigration({ registry, accountId: account.id, sourceDataDir: source })).toEqual(plan);
  });

  it('refuses a missing source, a filled target, an inactive account and a number another account serves', () => {
    const { root, source, registry, account } = setup();
    expect(planAccountMigration({ registry, accountId: account.id, sourceDataDir: join(root, 'nowhere') }).blockers).toContain('source_missing');
    expect(planAccountMigration({ registry, accountId: 'acct_00000000-0000-4000-8000-000000000000', sourceDataDir: source }).blockers).toContain('account_not_found');

    mkdirSync(account.dataDir, { recursive: true });
    writeFileSync(join(account.dataDir, 'stray.txt'), 'x');
    expect(planAccountMigration({ registry, accountId: account.id, sourceDataDir: source }).blockers).toContain('target_not_empty');
    rmSync(join(account.dataDir, 'stray.txt'));

    const other = registry.create({
      label: 'Support', transport: 'baileys', brandId: 'default', dataDir: join(root, 'acct-support'), sessionDir: join(root, 'acct-support', 'session'), numberAttribute: PAIRED,
    }, 'owner', 2_000);
    expect(other.ok).toBe(true);
    expect(planAccountMigration({ registry, accountId: account.id, sourceDataDir: source }).blockers).toContain('number_conflict');

    registry.suspend(account.id, 'owner', 'paused', 3_000);
    expect(planAccountMigration({ registry, accountId: account.id, sourceDataDir: source }).blockers).toContain('account_not_active');
  });

  it('refuses an account whose session folder sits outside its data folder', () => {
    const root = scratch();
    const source = join(root, 'single');
    seedSource(source);
    const registry = new AccountRegistry(new Database(':memory:'));
    const created = registry.create({ label: 'Ops', transport: 'baileys', brandId: 'default', dataDir: join(root, 'ops-data'), sessionDir: join(root, 'ops-session') }, 'owner', 1_000);
    if (!created.ok) throw new Error(created.refusal);
    expect(planAccountMigration({ registry, accountId: created.value.id, sourceDataDir: source }).blockers).toContain('session_outside_data_dir');
  });
});

describe('journaled account migration (#220 AC-25)', () => {
  it('copies into the account folder, verifies the fingerprint and leaves the source untouched', () => {
    const { source, account, base } = setup();
    const before = snapshot(source).filter(dataOnly);
    const outcome = runAccountMigration(base);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    expect(outcome.ranPhases).toEqual(['backup', 'copy', 'verify', 'switch']);
    expect(Object.keys(outcome.journal.phases)).toEqual(['plan', 'backup', 'copy', 'verify', 'switch']);
    expect(combinedDigest(dataDirDigest(account.dataDir))).toBe(outcome.journal.sourceFingerprint);
    expect(readFileSync(join(account.dataDir, 'session', 'creds.json'), 'utf8')).toContain('201000000002');
    expect(snapshot(source).filter(dataOnly)).toEqual(before);
    expect(combinedDigest(dataDirDigest(source))).toBe(outcome.journal.sourceFingerprint);
    // Rerunning a finished migration does nothing.
    const again = runAccountMigration(base);
    expect(again.ok && again.ranPhases).toEqual([]);
  });

  it('resumes after an interruption in any phase and repeats only the phase that was cut short', () => {
    for (const phase of ['backup', 'copy', 'verify', 'switch'] as const) {
      const { account, base } = setup();
      expect(() => runAccountMigration({ ...base, beforePhase: (p) => { if (p === phase) throw new Error('power cut'); } })).toThrow('power cut');
      const resumed = runAccountMigration(base);
      if (!resumed.ok) throw new Error(JSON.stringify(resumed));
      expect(resumed.ranPhases[0]).toBe(phase);
      expect(combinedDigest(dataDirDigest(account.dataDir))).toBe(resumed.journal.sourceFingerprint);
    }
  });

  it('moves a partial copy aside instead of deleting it, then copies again', () => {
    const { root, account, base } = setup();
    expect(() => runAccountMigration({ ...base, beforePhase: (p) => { if (p === 'copy') throw new Error('stop'); } })).toThrow('stop');
    mkdirSync(account.dataDir, { recursive: true });
    writeFileSync(join(account.dataDir, 'half-written.sqlite'), 'partial');
    const resumed = runAccountMigration(base);
    if (!resumed.ok) throw new Error(JSON.stringify(resumed));
    expect(resumed.journal.quarantined).toHaveLength(1);
    const aside = resumed.journal.quarantined[0] ?? '';
    expect(aside.startsWith(join(root, 'work'))).toBe(true);
    expect(readFileSync(join(aside, 'half-written.sqlite'), 'utf8')).toBe('partial');
    expect(existsSync(join(account.dataDir, 'half-written.sqlite'))).toBe(false);
  });

  it('stops when the source changed after the plan or an agent is running on it', () => {
    const { source, base } = setup();
    expect(() => runAccountMigration({ ...base, beforePhase: (p) => { if (p === 'backup') throw new Error('stop'); } })).toThrow('stop');
    const memory = new MemoryStore({ dataDir: source });
    memory.addMessage({ id: 'late', chatId: CHAT, sender: CHAT, text: 'after the plan', timestamp: 1_800_000_000_000, isFromMe: false, type: 'text' });
    memory.close();
    expect(runAccountMigration(base)).toMatchObject({ ok: false, reason: 'source_changed' });

    const fresh = setup();
    const running = DataDirectoryUse.share(fresh.source);
    try {
      expect(runAccountMigration(fresh.base)).toMatchObject({ ok: false, reason: 'source_in_use' });
    } finally {
      running.release();
    }
  });

  it('refuses a work folder that holds another migration\'s journal, and a blocked plan', () => {
    const { root, base } = setup();
    expect(runAccountMigration({ ...base, sourceDataDir: join(root, 'nowhere') })).toMatchObject({ ok: false, reason: 'blocked', blockers: ['source_missing'] });
    const done = runAccountMigration(base);
    expect(done.ok).toBe(true);
    const other = setup();
    expect(runAccountMigration({ ...other.base, workDir: base.workDir })).toMatchObject({ ok: false, reason: 'journal_mismatch' });
  });
});
