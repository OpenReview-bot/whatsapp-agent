import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { FollowUpStore } from '../src/agent/follow-ups';
import { createBackup, restoreBackup, verifyBackup } from '../src/persistence/backup';
import { DATA_DIRECTORIES, dataFilePath } from '../src/persistence/sqlite/data-files';
import { collectSchemaStatus } from '../src/persistence/sqlite/db-status';
import { SessionOwnership } from '../src/transport/session-ownership';
import { DataDirectoryUse } from '../src/persistence/data-directory-use';
import { probeEnvironment, supportedSchemaVersions } from '../src/persistence/supported-versions';
import { openSecretJson, resolveMcpSecretBox, sealSecretJson } from '../src/mcp/mcp-secret-box';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const CHAT = '201000000001@s.whatsapp.net';

/** A data directory with chats, a draft, a follow-up, learned rules and a paired session. */
function seed(dataDir: string): void {
  const memory = new MemoryStore({ dataDir });
  for (let index = 0; index < 5; index += 1) {
    memory.addMessage({ id: `m${index}`, chatId: CHAT, sender: CHAT, text: `رسالة ${index}`, timestamp: 1_700_000_000_000 + index, isFromMe: false, type: 'text' });
  }
  memory.saveDraft({
    id: 'draft-1', chatId: CHAT, incomingMessageId: 'm4', incomingText: 'رسالة 4', proposedReply: 'أهلا بيك',
    confidence: 0.9, reasoning: 'test', status: 'pending', createdAt: 1_700_000_000_100
  });
  memory.close();
  const followups = new FollowUpStore({ dbPath: dataFilePath('followups', dataDir) });
  followups.optOut('brand-a', 'contact-a');
  followups.close();
  const session = join(dataDir, DATA_DIRECTORIES.session.dir);
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'creds.json'), '{"me":{"id":"201000000002"}}');
  mkdirSync(join(session, '.wa-session-owner'), { recursive: true, mode: 0o700 });
  writeFileSync(join(session, '.wa-session-owner', 'lease.sqlite'), 'lease');
  mkdirSync(join(dataDir, DATA_DIRECTORIES.learning.dir), { recursive: true });
  writeFileSync(join(dataDir, DATA_DIRECTORIES.learning.dir, 'workbook.md'), '- قاعدة');
}

function supported(dataDir: string) {
  return collectSchemaStatus(dataDir).flatMap((status) => status.stores);
}

describe('backup and restore (#249)', () => {
  it('backs up every registered file and the session, then restores them into a clean directory', () => {
    const source = scratch('backup-src-');
    seed(source);
    const archive = join(scratch('backup-out-'), 'archive');
    const manifest = createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0', now: 1_700_000_000_000 });

    expect(manifest.includesSession).toBe(true);
    const paths = manifest.entries.map((entry) => entry.path);
    expect(paths).toContain('data/fable_whatsapp.db');
    expect(paths).toContain('data/agent-followups.sqlite');
    expect(paths).toContain('data/session/creds.json');
    expect(paths).toContain('data/learning/workbook.md');
    expect(paths.some((path) => path.includes('.wa-session-owner'))).toBe(false);
    expect(manifest.entries.find((entry) => entry.path === 'data/fable_whatsapp.db')?.stores?.length).toBeGreaterThan(0);

    const target = scratch('backup-dst-');
    restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) });

    const memory = new MemoryStore({ dataDir: target });
    expect(memory.getMessages(CHAT, 50)).toHaveLength(5);
    expect(memory.getPendingDrafts(CHAT).map((draft) => draft.id)).toEqual(['draft-1']);
    memory.close();
    const followups = new FollowUpStore({ dbPath: dataFilePath('followups', target) });
    expect(followups.isOptedOut('brand-a', 'contact-a')).toBe(true);
    followups.close();
    expect(readFileSync(join(target, 'session', 'creds.json'), 'utf8')).toContain('201000000002');
    expect(readFileSync(join(target, 'learning', 'workbook.md'), 'utf8')).toBe('- قاعدة');
  });

  it('takes a consistent snapshot while another connection is writing', () => {
    const source = scratch('backup-live-');
    seed(source);
    const writer = new Database(join(source, 'fable_whatsapp.db'));
    writer.run('PRAGMA journal_mode = WAL');
    writer.run('BEGIN IMMEDIATE');
    writer.run("INSERT INTO messages (id, chat_id, sender, text, timestamp, is_from_me, type) VALUES ('uncommitted', ?, ?, 'x', 1, 0, 'text')", [CHAT, CHAT]);
    const archive = join(scratch('backup-live-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    writer.run('COMMIT');
    writer.close();

    const snapshot = new Database(join(archive, 'data', 'fable_whatsapp.db'), { readonly: true });
    expect(snapshot.query("SELECT COUNT(*) AS n FROM messages WHERE id = 'uncommitted'").get()).toEqual({ n: 0 });
    expect(snapshot.query('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 5 });
    snapshot.close();
  });

  it('leaves the session out on request and keeps credentials private', () => {
    const source = scratch('backup-nosession-');
    seed(source);
    const archive = join(scratch('backup-nosession-out-'), 'archive');
    const manifest = createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0', includeSession: false });
    expect(manifest.includesSession).toBe(false);
    expect(manifest.entries.some((entry) => entry.path.startsWith('data/session/'))).toBe(false);

    const withSession = join(scratch('backup-mode-'), 'archive');
    createBackup({ dataDir: source, outDir: withSession, appVersion: '1.10.0' });
    expect(statSync(withSession).mode & 0o777).toBe(0o700);
    expect(statSync(join(withSession, 'data', 'session', 'creds.json')).mode & 0o777).toBe(0o600);
  });

  it('carries the MCP vault key so restored connector credentials still decrypt', () => {
    const source = scratch('backup-vault-');
    seed(source);
    const box = resolveMcpSecretBox({ env: {}, dataDir: source });
    const sealed = sealSecretJson(box, 'srv:secrets', { bearerToken: 'kept' });
    const archive = join(scratch('backup-vault-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const target = scratch('backup-vault-dst-');
    restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) });
    expect(statSync(join(target, 'mcp-vault.key')).mode & 0o777).toBe(0o600);
    const restored = resolveMcpSecretBox({ env: {}, dataDir: target });
    expect(openSecretJson(restored, 'srv:secrets', sealed)).toEqual({ bearerToken: 'kept' });
  });

  it('refuses an archive whose files changed after the backup', () => {
    const source = scratch('backup-tamper-');
    seed(source);
    const archive = join(scratch('backup-tamper-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    writeFileSync(join(archive, 'data', 'learning', 'workbook.md'), '- قاعدة مختلفة');
    expect(() => verifyBackup(archive)).toThrow(/checksum/i);
    expect(() => restoreBackup({ archiveDir: archive, dataDir: scratch('backup-tamper-dst-'), supportedVersions: () => supported(source) })).toThrow(/checksum/i);
  });

  it('refuses an archive from a newer schema version', () => {
    const source = scratch('backup-newer-');
    seed(source);
    const archive = join(scratch('backup-newer-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const older = supported(source).map(({ store, version }) => ({ store, version: store === 'followups' ? version - 1 : version }));
    const target = scratch('backup-newer-dst-');
    expect(() => restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => older })).toThrow(/followups.*newer/i);
    expect(existsSync(join(target, 'fable_whatsapp.db'))).toBe(false);
  });

  it('refuses to restore over existing data', () => {
    const source = scratch('backup-occupied-');
    seed(source);
    const archive = join(scratch('backup-occupied-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    expect(() => restoreBackup({ archiveDir: archive, dataDir: source, supportedVersions: () => supported(source) })).toThrow(/not empty/i);
  });

  it('refuses to restore while a running agent owns the session', () => {
    const source = scratch('backup-owned-');
    seed(source);
    const archive = join(scratch('backup-owned-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const target = scratch('backup-owned-dst-');
    const owner = SessionOwnership.acquire(join(target, 'session'));
    try {
      expect(() => restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) })).toThrow(/already owned/i);
    } finally {
      owner.release();
    }
  });

  it('refuses an archive entry that points outside the data directory', () => {
    const source = scratch('backup-escape-');
    seed(source);
    const archive = join(scratch('backup-escape-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const manifestPath = join(archive, 'manifest.json');
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (typeof manifest !== 'object' || manifest === null) throw new Error('manifest is not an object');
    const entries: unknown = Reflect.get(manifest, 'entries');
    const first: unknown = Array.isArray(entries) ? entries[0] : undefined;
    if (typeof first !== 'object' || first === null) throw new Error('manifest has no entries');
    Reflect.set(first, 'path', 'data/../../escaped.db');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => verifyBackup(archive)).toThrow(/outside/i);
  });

  it('refuses to write into an archive folder that already has files', () => {
    const source = scratch('backup-exists-');
    seed(source);
    const archive = scratch('backup-exists-out-');
    writeFileSync(join(archive, 'old.txt'), 'x');
    expect(() => createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' })).toThrow(/not empty/i);
  });
});

describe('the schema versions this build writes (#249)', () => {
  it('come from a fresh runtime, so restore can refuse a newer archive', () => {
    const versions = supportedSchemaVersions();
    const stores = new Map(versions.map(({ store, version }) => [store, version]));
    expect(stores.get('memory.core')).toBeGreaterThanOrEqual(1);
    expect(stores.get('followups')).toBeGreaterThanOrEqual(1);
  });
});

describe('backup and restore: review findings (#249)', () => {
  it('treats a leftover write-ahead log as data and refuses to restore over it', () => {
    const source = scratch('backup-wal-');
    seed(source);
    const archive = join(scratch('backup-wal-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const target = scratch('backup-wal-dst-');
    writeFileSync(join(target, 'fable_whatsapp.db-wal'), 'stale');
    expect(() => restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) })).toThrow(/not empty/i);
  });

  it('skips a session file that disappears during the copy and leaves temporary files out', () => {
    const source = scratch('backup-vanish-');
    seed(source);
    writeFileSync(join(source, 'learning', 'workbook.md.tmp'), 'half');
    const archive = join(scratch('backup-vanish-out-'), 'archive');
    const manifest = createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => { if (path.endsWith('creds.json')) rmSync(path); }
    });
    expect(manifest.entries.some((entry) => entry.path.endsWith('creds.json'))).toBe(false);
    expect(manifest.entries.some((entry) => entry.path.endsWith('.tmp'))).toBe(false);
    expect(manifest.includesSession).toBe(false);
  });

  it('copies a JSON state file again when the first copy caught it half-written', () => {
    const source = scratch('backup-torn-');
    seed(source);
    const creds = join(source, 'session', 'creds.json');
    let writes = 0;
    const archive = join(scratch('backup-torn-out-'), 'archive');
    createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => {
        if (path !== creds || writes === 2) return;
        writes += 1;
        writeFileSync(creds, writes === 1 ? '{"me":' : '{"me":{"id":"201000000002"}}');
      }
    });
    expect(JSON.parse(readFileSync(join(archive, 'data', 'session', 'creds.json'), 'utf8'))).toEqual({ me: { id: '201000000002' } });
  });

  it('removes a half-written backup folder when the backup fails', () => {
    const source = scratch('backup-fail-');
    seed(source);
    const archive = join(scratch('backup-fail-out-'), 'archive');
    expect(() => createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => { if (path.endsWith('workbook.md')) throw new Error('disk full'); }
    })).toThrow(/disk full/);
    expect(existsSync(archive)).toBe(false);
  });

  it('checks the schema of the archived files, not only what the manifest says', () => {
    const source = scratch('backup-manifest-');
    seed(source);
    const archive = join(scratch('backup-manifest-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const manifestPath = join(archive, 'manifest.json');
    const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const entries: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'entries') : undefined;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (typeof entry === 'object' && entry !== null) Reflect.deleteProperty(entry, 'stores');
    }
    writeFileSync(manifestPath, JSON.stringify(raw));
    const older = supported(source).map(({ store, version }) => ({ store, version: store === 'followups' ? version - 1 : version }));
    expect(() => restoreBackup({ archiveDir: archive, dataDir: scratch('backup-manifest-dst-'), supportedVersions: () => older })).toThrow(/followups.*newer/i);
  });

  it('removes what it copied when a restore fails halfway', () => {
    const source = scratch('backup-half-');
    seed(source);
    const archive = join(scratch('backup-half-out-'), 'archive');
    createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
    const target = scratch('backup-half-dst-');
    expect(() => restoreBackup({
      archiveDir: archive, dataDir: target, supportedVersions: () => supported(source),
      beforeCopy: (path) => { if (path.endsWith('workbook.md')) throw new Error('disk full'); }
    })).toThrow(/disk full/);
    expect(existsSync(join(target, 'fable_whatsapp.db'))).toBe(false);
    restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) });
    expect(existsSync(join(target, 'fable_whatsapp.db'))).toBe(true);
  });

  it('starts the schema probe without the database, MCP or transport settings of the caller', () => {
    const env = probeEnvironment('/tmp/probe-data', {
      PATH: '/usr/bin',
      HOME: '/home/owner',
      TMPDIR: '/tmp',
      DATABASE_URL: 'postgres://example.invalid/db',
      MCP_SERVERS: 'live',
      WHATSAPP_TRANSPORT: 'meta-cloud',
      DATA_DIR: '/srv/live-data',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/owner', TMPDIR: '/tmp', DATA_DIR: '/tmp/probe-data' });
  });
});

function archiveOf(prefix: string): { source: string; archive: string } {
  const source = scratch(`${prefix}-`);
  seed(source);
  const archive = join(scratch(`${prefix}-out-`), 'archive');
  createBackup({ dataDir: source, outDir: archive, appVersion: '1.10.0' });
  return { source, archive };
}

function manifestEntries(archive: string): { raw: unknown; entries: unknown[] } {
  const raw: unknown = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8'));
  const entries: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'entries') : undefined;
  return { raw, entries: Array.isArray(entries) ? entries : [] };
}

function sha(path: string): string {
  return new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex');
}

function unexpectedProbe(): never {
  throw new Error('the schema probe ran');
}

describe('backup and restore: second review (#249)', () => {
  it('never overwrites a file that appears in the data directory during the restore', () => {
    const { source, archive } = archiveOf('backup-race');
    const target = scratch('backup-race-dst-');
    const agentFile = join(target, 'fable_whatsapp.db');
    expect(() => restoreBackup({
      archiveDir: archive, dataDir: target, supportedVersions: () => supported(source),
      beforeCopy: (path) => { if (path === agentFile) writeFileSync(agentFile, 'opened by an agent'); }
    })).toThrow(/exists/i);
    expect(readFileSync(agentFile, 'utf8')).toBe('opened by an agent');
  });

  it('removes a half-copied file, so the restore can run again', () => {
    const { source, archive } = archiveOf('backup-partial');
    const target = scratch('backup-partial-dst-');
    const db = join(target, 'fable_whatsapp.db');
    expect(() => restoreBackup({
      archiveDir: archive, dataDir: target, supportedVersions: () => supported(source),
      beforeCopy: (path) => {
        if (path !== db) return;
        writeFileSync(db, 'half');
        throw new Error('no space left on device');
      }
    })).toThrow(/no space/);
    expect(existsSync(db)).toBe(false);
    restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) });
    expect(existsSync(db)).toBe(true);
  });

  it('copies the session folder again when a key file changes while it is being copied', () => {
    const source = scratch('backup-session-');
    seed(source);
    const keyFile = join(source, 'session', 'app-state-sync-key-1.json');
    writeFileSync(keyFile, JSON.stringify({ key: 'old' }));
    let rotated = false;
    const archive = join(scratch('backup-session-out-'), 'archive');
    createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => {
        if (rotated || !path.endsWith('creds.json')) return;
        rotated = true;
        writeFileSync(keyFile, JSON.stringify({ key: 'rotated-key' }));
      }
    });
    expect(JSON.parse(readFileSync(join(archive, 'data', 'session', 'app-state-sync-key-1.json'), 'utf8'))).toEqual({ key: 'rotated-key' });
    expect(() => verifyBackup(archive)).not.toThrow();
  });

  it('lists the stores whose version this build could not check', () => {
    const { source, archive } = archiveOf('backup-unchecked');
    const known = supported(source).filter(({ store }) => store !== 'followups');
    const result = restoreBackup({ archiveDir: archive, dataDir: scratch('backup-unchecked-dst-'), supportedVersions: () => known });
    expect(result.uncheckedStores).toContain('followups');
  });

  it('keeps a backup folder the user made when the backup fails', () => {
    const source = scratch('backup-premade-');
    seed(source);
    const outDir = scratch('backup-premade-out-');
    expect(() => createBackup({
      dataDir: source, outDir, appVersion: '1.10.0',
      beforeCopy: (path) => { if (path.endsWith('workbook.md')) throw new Error('disk full'); }
    })).toThrow(/disk full/);
    expect(existsSync(outDir)).toBe(true);
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('refuses a manifest that lists one store under both its current and its old file name', () => {
    const { archive } = archiveOf('backup-dup');
    const knowledge = join(archive, 'data', 'agent-knowledge.sqlite');
    new Database(knowledge).close();
    const copy = join(archive, 'data', 'brand-knowledge.sqlite');
    writeFileSync(copy, readFileSync(knowledge));
    const { raw, entries } = manifestEntries(archive);
    entries.push(
      { path: 'data/agent-knowledge.sqlite', kind: 'database', bytes: statSync(knowledge).size, sha256: sha(knowledge) },
      { path: 'data/brand-knowledge.sqlite', kind: 'database', bytes: statSync(copy).size, sha256: sha(copy) },
    );
    writeFileSync(join(archive, 'manifest.json'), JSON.stringify(raw));
    expect(() => verifyBackup(archive)).toThrow(/more than once/i);
  });

  it('runs the schema probe only after the cheap checks pass', () => {
    const { archive } = archiveOf('backup-lazy');
    expect(() => restoreBackup({ archiveDir: join(archive, 'missing'), dataDir: scratch('backup-lazy-dst-'), supportedVersions: unexpectedProbe })).toThrow(/manifest/);
    const occupied = scratch('backup-lazy-occupied-');
    seed(occupied);
    expect(() => restoreBackup({ archiveDir: archive, dataDir: occupied, supportedVersions: unexpectedProbe })).toThrow(/not empty/);
  });

  it('ignores a database file that is in the archive folder but not in the manifest', () => {
    const { source, archive } = archiveOf('backup-unlisted');
    writeFileSync(join(archive, 'data', 'rsi-ledger.sqlite'), 'not a database');
    const target = scratch('backup-unlisted-dst-');
    restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) });
    expect(existsSync(join(target, 'rsi-ledger.sqlite'))).toBe(false);
  });
});

describe('backup and restore: third review (#249)', () => {
  it('backs up a session that keeps changing for several passes, copying again only what changed', () => {
    const source = scratch('backup-busy-');
    seed(source);
    const creds = join(source, 'session', 'creds.json');
    let copies = 0;
    const archive = join(scratch('backup-busy-out-'), 'archive');
    createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => {
        if (path !== creds) return;
        copies += 1;
        if (copies <= 5) writeFileSync(creds, JSON.stringify({ me: { id: '201000000002' }, counter: copies }));
      }
    });
    expect(JSON.parse(readFileSync(join(archive, 'data', 'session', 'creds.json'), 'utf8'))).toEqual({ me: { id: '201000000002' }, counter: 5 });
  });

  it('leaves out a session file that was deleted after an earlier pass copied it', () => {
    const source = scratch('backup-stray-');
    seed(source);
    const oldKey = join(source, 'session', 'app-state-sync-key-9.json');
    writeFileSync(oldKey, JSON.stringify({ key: 'old' }));
    const archive = join(scratch('backup-stray-out-'), 'archive');
    createBackup({
      dataDir: source, outDir: archive, appVersion: '1.10.0',
      beforeCopy: (path) => { if (path.endsWith('creds.json') && existsSync(oldKey)) rmSync(oldKey); }
    });
    expect(existsSync(join(archive, 'data', 'session', 'app-state-sync-key-9.json'))).toBe(false);
    expect(() => verifyBackup(archive)).not.toThrow();
  });

  it('refuses to back up a data directory that does not exist or holds no data', () => {
    const missing = join(scratch('backup-missing-'), 'nope');
    expect(() => createBackup({ dataDir: missing, outDir: join(scratch('backup-missing-out-'), 'a'), appVersion: '1.10.0' })).toThrow(/does not exist/);
    const empty = scratch('backup-empty-');
    expect(() => createBackup({ dataDir: empty, outDir: join(scratch('backup-empty-out-'), 'a'), appVersion: '1.10.0' })).toThrow(/no data/);
  });

  it('refuses a listed database whose schema cannot be read', () => {
    const { source, archive } = archiveOf('backup-unreadable');
    const followups = join(archive, 'data', 'agent-followups.sqlite');
    writeFileSync(followups, 'damaged');
    const { raw, entries } = manifestEntries(archive);
    for (const entry of entries) {
      if (typeof entry === 'object' && entry !== null && Reflect.get(entry, 'path') === 'data/agent-followups.sqlite') {
        Reflect.set(entry, 'sha256', sha(followups));
        Reflect.set(entry, 'bytes', statSync(followups).size);
      }
    }
    writeFileSync(join(archive, 'manifest.json'), JSON.stringify(raw));
    expect(() => restoreBackup({ archiveDir: archive, dataDir: scratch('backup-unreadable-dst-'), supportedVersions: () => supported(source) })).toThrow(/agent-followups.sqlite.*could not be read/);
  });

  it('creates no missing parent folders for the backup and leaves a folder the user made at its mode', () => {
    const source = scratch('backup-parent-');
    seed(source);
    const parent = join(scratch('backup-parent-out-'), 'not-there');
    expect(() => createBackup({ dataDir: source, outDir: join(parent, 'a'), appVersion: '1.10.0' })).toThrow(/parent folder/);
    expect(existsSync(parent)).toBe(false);
    const premade = scratch('backup-mode-');
    chmodSync(premade, 0o755);
    expect(() => createBackup({
      dataDir: source, outDir: premade, appVersion: '1.10.0',
      beforeCopy: (path) => { if (path.endsWith('workbook.md')) throw new Error('disk full'); }
    })).toThrow(/disk full/);
    expect(statSync(premade).mode & 0o777).toBe(0o755);
  });
});

describe('backup and restore: runtimes on the target (#249)', () => {
  it('refuses to restore while a runtime has the target directory open', () => {
    const { source, archive } = archiveOf('backup-runtime');
    const target = scratch('backup-runtime-dst-');
    const runtime = DataDirectoryUse.share(target);
    try {
      expect(() => restoreBackup({ archiveDir: archive, dataDir: target, supportedVersions: () => supported(source) })).toThrow(/in use by a running agent/);
    } finally {
      runtime.release();
    }
  });
});

