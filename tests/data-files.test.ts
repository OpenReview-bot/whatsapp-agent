import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DATA_DIRECTORIES, DATA_FILES, dataFilePath, existingDataFilePath, registeredDataFile, STATE_FILES } from '../src/persistence/sqlite/data-files';
import { createCapabilities } from '../src/agent/capabilities-api';
import { FablePatchSnapshotStore } from '../src/domain/fable-patch-store';
import { collectSchemaStatus } from '../src/persistence/sqlite/db-status';
import { createFableWhatsAppAgent } from '../src/index';
import { closeTestRuntime } from './helpers/close-test-runtime';

// #247 part 2: every runtime data file is named once, in one registry, so a backup (#249), a
// privacy export and `db status` know the whole data directory.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-data-files-'));
  dirs.push(dir);
  return dir;
}

describe('the data file registry (#247)', () => {
  it('names each file once, with its owner and what it holds', () => {
    const files = Object.values(DATA_FILES).map((spec) => spec.file);
    expect(new Set(files).size).toBe(files.length);
    expect(files).toContain('fable_whatsapp.db');
    expect(files).toContain('executive-ceo.sqlite');
    for (const spec of Object.values(DATA_FILES)) {
      expect(spec.owner.length).toBeGreaterThan(0);
      expect(spec.holds.length).toBeGreaterThan(0);
    }
    expect(DATA_DIRECTORIES.session.dir).toBe('session');
  });

  it('points each file at a module that exists', () => {
    const root = join(import.meta.dir, '..');
    for (const spec of Object.values(DATA_FILES)) {
      const module = spec.owner.split(' ')[0] ?? '';
      expect(existsSync(join(root, module))).toBe(true);
    }
  });

  it('resolves a file inside the data directory and keeps :memory: for tests', () => {
    expect(dataFilePath('main', '/srv/data')).toBe(join('/srv/data', 'fable_whatsapp.db'));
    expect(dataFilePath('main', ':memory:')).toBe(':memory:');
  });

  it('recognises a registered file, and its older name, by path relative to the data directory', () => {
    expect(registeredDataFile('executive-ceo.sqlite')).toBe('executive');
    expect(registeredDataFile('brand-knowledge.sqlite')).toBe('knowledge');
    expect(registeredDataFile('agent-customer-context.sqlite')).toBe('customers');
    expect(registeredDataFile('stray.sqlite')).toBeUndefined();
  });

  it('keeps using a file under its older name when only that one exists', () => {
    const dataDir = home();
    expect(existingDataFilePath('knowledge', dataDir)).toBe(join(dataDir, 'agent-knowledge.sqlite'));
    writeFileSync(join(dataDir, 'brand-knowledge.sqlite'), '');
    expect(existingDataFilePath('knowledge', dataDir)).toBe(join(dataDir, 'brand-knowledge.sqlite'));
    expect(existingDataFilePath('knowledge', ':memory:')).toBe(':memory:');
  });

  it('lets the running app keep a store under its older name', () => {
    const dataDir = home();
    writeFileSync(join(dataDir, 'brand-knowledge.sqlite'), '');
    writeFileSync(join(dataDir, 'agent-customer-context.sqlite'), '');
    createCapabilities(dataDir).close();
    expect(existsSync(join(dataDir, 'agent-knowledge.sqlite'))).toBe(false);
    expect(existsSync(join(dataDir, 'agent-customer.sqlite'))).toBe(false);
  });

  it('lists the state files that are not SQLite and writes them where it says', () => {
    expect(STATE_FILES.fablePatchSnapshots.file).toBe('fable-patch-snapshots.json');
    const dataDir = home();
    new FablePatchSnapshotStore(dataDir).save({ label: 'before', config: {} });
    expect(existsSync(join(dataDir, STATE_FILES.fablePatchSnapshots.file))).toBe(true);
  });

  it('refuses to pick one when the file exists under both names', () => {
    const dataDir = home();
    writeFileSync(join(dataDir, 'brand-knowledge.sqlite'), '');
    writeFileSync(join(dataDir, 'agent-knowledge.sqlite'), '');
    expect(() => existingDataFilePath('knowledge', dataDir)).toThrow(/Both agent-knowledge\.sqlite and brand-knowledge\.sqlite/);
  });

  it('no source or script file outside the registry names a data file or state directory itself', () => {
    const root = join(import.meta.dir, '..');
    // A quoted file name, a literal passed to resolveDataPath, or a state directory joined or
    // written into a path by hand.
    const NAMES_A_FILE = new RegExp([
      String.raw`[\w.-]+\.(?:sqlite|sqlite3|db)['"\`]`,
      String.raw`['"\`]fable-patch-snapshots\.json['"\`]`,
      String.raw`resolveDataPath\(\s*['"\`]`,
      String.raw`join\([^)]*['"\`](?:session|learning|assistant-config)['"\`]`,
      String.raw`\}/(?:session|learning|assistant-config)\b`,
    ].join('|'));
    // The session lease is a lock inside the WhatsApp session directory, not a data file.
    const allowed = new Set([
      join('src', 'persistence', 'sqlite', 'data-files.ts'),
      join('src', 'transport', 'session-ownership.ts'),
    ]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && path.endsWith('.ts') && !allowed.has(relative(root, path)) &&
          NAMES_A_FILE.test(readFileSync(path, 'utf8'))) offenders.push(relative(root, path));
      }
    };
    walk(join(root, 'src'));
    walk(join(root, 'scripts'));
    expect(offenders).toEqual([]);
  });

  it('covers every file a fresh runtime writes', async () => {
    const dataDir = home();
    const agent = await createFableWhatsAppAgent({ dataDir, autoConnect: false, capabilityAutopilotBrandId: 'store' });
    await closeTestRuntime(agent);
    // Files that a tool opens only on first use are held to the registry by the test above.
    const written = collectSchemaStatus(dataDir).map((status) => status.file);
    expect(written.length).toBeGreaterThan(5);
    expect(written.filter((file) => registeredDataFile(file) === undefined)).toEqual([]);
  });
});
