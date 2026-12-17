import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFableWhatsAppAgent } from '../src/index';
import { collectSchemaStatus } from '../src/persistence/sqlite/db-status';
import { closeTestRuntime } from './helpers/close-test-runtime';

// #248: a data directory written by release 1.7.0 starts on this release, every file then records
// its schema versions, and the rows already there are kept. The fixture is the SQL that
// scripts/dump-sqlite-fixture.ts wrote from a 1.7.0 run (see tests/fixtures/data-v1.7.0/README.md).
const FIXTURE = join(import.meta.dir, 'fixtures', 'data-v1.7.0');
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function restoreFixture(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-upgrade-170-'));
  homes.push(dataDir);
  for (const script of readdirSync(FIXTURE).filter((name) => name.endsWith('.sql'))) {
    const db = new Database(join(dataDir, script.slice(0, -'.sql'.length)));
    db.exec(readFileSync(join(FIXTURE, script), 'utf8'));
    db.close();
  }
  return dataDir;
}

async function start(dataDir: string): Promise<void> {
  const agent = await createFableWhatsAppAgent({ dataDir, autoConnect: false, capabilityToken: 'fixture-owner' });
  await closeTestRuntime(agent);
}

describe('upgrade from a 1.7.0 data directory (#248)', () => {
  it('starts, records a schema version in every file, and keeps the 1.7.0 rows', async () => {
    const dataDir = restoreFixture();
    expect(collectSchemaStatus(dataDir).every((file) => file.stores.length === 0)).toBe(true);

    await start(dataDir);

    const status = collectSchemaStatus(dataDir);
    expect(status.filter((file) => file.error)).toEqual([]);
    expect(status.filter((file) => file.stores.length === 0).map((file) => file.file)).toEqual([]);
    // memory.core v3 (#415) adds held-draft expiry/hold columns during the upgrade.
    expect(status.find((file) => file.file === 'fable_whatsapp.db')?.stores).toContainEqual({ store: 'memory.core', version: 3 });
    const db = new Database(join(dataDir, 'fable_whatsapp.db'), { readonly: true });
    expect(db.query("SELECT text FROM messages WHERE id = 'fixture-message-1'").get()).toEqual({ text: 'fixture message from 1.7.0' });
    db.close();
  }, 15000);

  it('starts a second time with nothing left to migrate', async () => {
    const dataDir = restoreFixture();
    await start(dataDir);
    const first = collectSchemaStatus(dataDir);
    await start(dataDir);
    expect(collectSchemaStatus(dataDir)).toEqual(first);
  }, 15000);
});
