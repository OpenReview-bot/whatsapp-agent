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
    expect(status.find((file) => file.file === 'fable_whatsapp.db')?.stores).toContainEqual({ store: 'memory.core', version: 25 });
    expect(status.find((file) => file.file === 'fable_whatsapp.db')?.stores).toContainEqual({ store: 'memory.polls', version: 1 });
    const db = new Database(join(dataDir, 'fable_whatsapp.db'), { readonly: true });
    expect(db.query("SELECT text FROM messages WHERE id = 'fixture-message-1'").get()).toEqual({ text: 'fixture message from 1.7.0' });
    db.close();
  }, 15000);

  it('upgrades a memory.core v3 hold database without inventing historical reply metrics', async () => {
    const dataDir = restoreFixture();
    await start(dataDir);
    const filename = join(dataDir, 'fable_whatsapp.db');
    const previous = new Database(filename);
    try {
      previous.exec(`
        DROP INDEX idx_chats_conversation_status;
        DROP INDEX idx_chats_assignee;
        INSERT INTO messages(id, chat_id, sender, text, timestamp, is_from_me, type)
          SELECT 'fixture-legacy-send', chat_id, 'me', 'legacy campaign', timestamp + 1000, 1, 'text'
          FROM messages WHERE id = 'fixture-message-1';
        DROP TABLE conversation_lifecycle_events;
        ALTER TABLE chats DROP COLUMN conversation_status;
        ALTER TABLE chats DROP COLUMN assignee;
        ALTER TABLE chats DROP COLUMN status_changed_at;
        ALTER TABLE chats DROP COLUMN resolved_at;
        ALTER TABLE chats DROP COLUMN reopened_at;
        ALTER TABLE chats DROP COLUMN reopen_count;
        ALTER TABLE chats DROP COLUMN lifecycle_version;
        ALTER TABLE chats DROP COLUMN first_inbound_at;
        ALTER TABLE chats DROP COLUMN first_response_at;
        ALTER TABLE chats DROP COLUMN first_response_kind;
        ALTER TABLE chats DROP COLUMN first_human_response_at;
        ALTER TABLE drafts DROP COLUMN claim_gate;
        ALTER TABLE messages DROP COLUMN native_choice_json;
        DELETE FROM schema_migrations WHERE store = 'memory.core' AND version > 3;
      `);
    } finally {
      previous.close();
    }
    expect(collectSchemaStatus(dataDir).find((file) => file.file === 'fable_whatsapp.db')?.stores)
      .toContainEqual({ store: 'memory.core', version: 3 });
    await start(dataDir);
    expect(collectSchemaStatus(dataDir).find((file) => file.file === 'fable_whatsapp.db')?.stores)
      .toContainEqual({ store: 'memory.core', version: 25 });
    const upgraded = new Database(filename, { readonly: true });
    try {
      expect(upgraded.query("SELECT name FROM pragma_table_info('drafts') WHERE name IN ('claim_gate','expires_at','hold','share_selection') ORDER BY name").all())
        .toEqual([{ name: 'claim_gate' }, { name: 'expires_at' }, { name: 'hold' }, { name: 'share_selection' }]);
      expect(upgraded.query("SELECT name FROM pragma_table_info('messages') WHERE name IN ('contact_json','location_json') ORDER BY name").all())
        .toEqual([{ name: 'contact_json' }, { name: 'location_json' }]);
      expect(upgraded.query("SELECT conversation_status, first_inbound_at, first_response_at FROM chats WHERE id = (SELECT chat_id FROM messages WHERE id = 'fixture-message-1')").get())
        .toEqual({ conversation_status: 'open', first_inbound_at: null, first_response_at: null });
      expect(upgraded.query("SELECT text FROM messages WHERE id = 'fixture-legacy-send'").get()).toEqual({ text: 'legacy campaign' });
      expect(upgraded.query("SELECT COUNT(*) AS count FROM conversation_lifecycle_events").get()).toEqual({ count: 0 });
    } finally {
      upgraded.close();
    }
  }, 15000);

  it('starts a second time with nothing left to migrate', async () => {
    const dataDir = restoreFixture();
    await start(dataDir);
    const first = collectSchemaStatus(dataDir);
    await start(dataDir);
    expect(collectSchemaStatus(dataDir)).toEqual(first);
  }, 15000);
});
