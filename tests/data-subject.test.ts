import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { AgendaReservations } from '../src/agenda/reservations';
import { Database } from 'bun:sqlite';
import { closeSync, cpSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { probeEnvironment } from '../src/persistence/supported-versions';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { CONTACT_DATA_INVENTORY, inventoryEntry } from '../src/persistence/data-subject/inventory';
import { eraseContact, exportContact, resolveContactKeys, scrubLearningMirror } from '../src/persistence/data-subject/data-subject';
import { SessionOwnership } from '../src/transport/session-ownership';
import { DataDirectoryUse } from '../src/persistence/data-directory-use';

const A = '201000000001';
const B = '201000000002';
const A_JID = `${A}@s.whatsapp.net`;
const B_JID = `${B}@s.whatsapp.net`;
const A_LID = '99887766@lid';
const A_CONTACT = 'contact-a';
const B_CONTACT = 'contact-b';

const dirs: string[] = [];
let fixture = '';

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Inserts a row, filling every NOT NULL column without a default that the test does not care about. */
function insertRow(db: Database, table: string, values: Record<string, string | number>): void {
  const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown }, []>(`PRAGMA table_info("${table}")`).all();
  const row = new Map<string, string | number>();
  for (const column of columns) {
    const given = values[column.name];
    if (given !== undefined) {
      row.set(column.name, given);
    } else if (column.notnull === 1 && column.dflt_value === null) {
      row.set(column.name, /INT|REAL/i.test(column.type) ? 1 : `${table}-${column.name}-${Math.random()}`);
    }
  }
  const names = [...row.keys()];
  db.query(`INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...row.values());
}

function withDb(path: string, run: (db: Database) => void): void {
  const db = new Database(path);
  try {
    run(db);
  } finally {
    db.close();
  }
}

function seedContact(dataDir: string, jid: string, contactId: string, digits: string): void {
  withDb(join(dataDir, 'fable_whatsapp.db'), (db) => {
    insertRow(db, 'chats', { id: jid, name: `Customer ${digits}`, phone_number: digits === A ? '+20 100-000-0001' : `+${digits}` });
    insertRow(db, 'messages', { id: `m-${digits}`, chat_id: jid, sender: jid, text: `my address is street ${digits}` });
    insertRow(db, 'drafts', { id: `d-${digits}`, chat_id: jid, incoming_text: `hello from ${digits}`, proposed_reply: 'hi' });
    insertRow(db, 'contact_dossiers', { chat_id: jid, phone: digits });
    insertRow(db, 'enterprise_memories', { id: `mem-${digits}`, scope: 'contact', scope_id: jid, text_original: `likes blue ${digits}` });
    insertRow(db, 'memory_embeddings', { memory_id: `mem-${digits}` });
    insertRow(db, 'inbound_jobs', { id: `job-${digits}`, chat_id: jid });
    insertRow(db, 'inbound_job_events', { job_id: `job-${digits}` });
    insertRow(db, 'send_intents', { id: `intent-${digits}`, chat_id: jid, payload_json: JSON.stringify({ text: `see you ${digits}` }), state: 'sent' });
    insertRow(db, 'broadcast_opt_outs', { chat_id: jid });
  });
  withDb(join(dataDir, 'agent-followups.sqlite'), (db) => {
    insertRow(db, 'engagement_triggers', { trigger_id: `t-${digits}`, contact_id: contactId });
    insertRow(db, 'engagement_optouts', { brand_id: 'brand', contact_id: contactId });
  });
  withDb(join(dataDir, 'agent-actions.sqlite'), (db) => {
    insertRow(db, 'agent_workflows', { workflow_id: `wf-${digits}`, contact_id: contactId });
    insertRow(db, 'agent_tool_runs', { key: `run-${digits}`, workflow_id: `wf-${digits}` });
  });
  withDb(join(dataDir, 'contact-identity.sqlite'), (db) => {
    insertRow(db, 'identity_contacts', { id: contactId, brand_id: 'brand' });
    insertRow(db, 'identity_aliases', { id: `alias-${digits}`, brand_id: 'brand', jid, contact_id: contactId });
  });
}

function countWhere(dataDir: string, file: string, table: string, column: string, values: readonly string[]): number {
  const db = new Database(join(dataDir, file), { readonly: true });
  try {
    const row = db.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" IN (${values.map(() => '?').join(',')})`).get(...values);
    return row?.n ?? -1;
  } finally {
    db.close();
  }
}

function freshDataDir(): string {
  const dir = scratch('data-subject-');
  cpSync(fixture, dir, { recursive: true });
  seedContact(dir, A_JID, A_CONTACT, A);
  seedContact(dir, B_JID, B_CONTACT, B);
  // A also writes from a LID alias the directory links to the same contact.
  withDb(join(dir, 'contact-identity.sqlite'), (db) => {
    insertRow(db, 'identity_aliases', { id: 'alias-a-lid', brand_id: 'brand', jid: A_LID, contact_id: A_CONTACT });
  });
  withDb(join(dir, 'fable_whatsapp.db'), (db) => {
    insertRow(db, 'messages', { id: 'm-a-lid', chat_id: A_LID, sender: A_LID, text: 'from my other device' });
  });
  return dir;
}

function sourceFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
}

beforeAll(() => {
  fixture = scratch('data-subject-fixture-');
  const probe = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'persistence', 'supported-versions.ts')], {
    env: probeEnvironment(fixture),
    cwd: fixture,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (probe.exitCode !== 0) throw new Error(probe.stderr.toString());
  new ContactIdentityDirectory({ dbPath: join(fixture, 'contact-identity.sqlite') }).close();
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the contact data inventory (#249)', () => {
  it('classifies every table the sources create', () => {
    const created = new Set<string>();
    for (const file of sourceFiles(join(import.meta.dir, '..', 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/CREATE (?:VIRTUAL )?TABLE (?:IF NOT EXISTS )?["`]?([a-z_][a-z0-9_]*)/gi)) {
        created.add(match[1] ?? '');
      }
    }
    const missing = [...created].filter((table) => inventoryEntry(table) === undefined).toSorted();
    expect(missing).toEqual([]);
  });

  it('names only tables a store creates', () => {
    const created = new Set<string>();
    for (const file of sourceFiles(join(import.meta.dir, '..', 'src'))) {
      for (const match of readFileSync(file, 'utf8').matchAll(/CREATE (?:VIRTUAL )?TABLE (?:IF NOT EXISTS )?["`]?([a-z_][a-z0-9_]*)/gi)) {
        created.add(match[1] ?? '');
      }
    }
    const stale = Object.keys(CONTACT_DATA_INVENTORY).filter((table) => !created.has(table) && table !== 'data_subject_erasures');
    expect(stale).toEqual([]);
  });
});

describe('contact export and erasure (#249)', () => {
  it('resolves a phone number to its chat, its directory contact and every alias the directory links', () => {
    const dir = freshDataDir();
    const keys = resolveContactKeys(dir, '+20 100 000 0001');
    expect(keys.digits).toBe(A);
    expect(keys.keys).toEqual(expect.arrayContaining([A, A_JID, A_LID, A_CONTACT]));
    expect(keys.keys).not.toContain(B_JID);
    expect(keys.keys).not.toContain(B_CONTACT);
  });

  it('refuses something that is not a phone number', () => {
    expect(() => resolveContactKeys(freshDataDir(), 'everyone')).toThrow(/phone number/);
    expect(() => resolveContactKeys(freshDataDir(), '12')).toThrow(/phone number/);
  });

  it('exports every row about the contact and nothing about anyone else', () => {
    const dir = freshDataDir();
    const result = exportContact({ dataDir: dir, phone: A, now: 1_000 });
    const text = JSON.stringify(result);
    expect(result.contact.phone).toBe(`+${A}`);
    expect(result.tables['fable_whatsapp.db']?.messages?.map((row) => row.id).toSorted()).toEqual([`m-${A}`, 'm-a-lid']);
    expect(result.tables['fable_whatsapp.db']?.memory_embeddings).toHaveLength(1);
    expect(result.tables['agent-actions.sqlite']?.agent_tool_runs).toHaveLength(1);
    expect(result.tables['agent-followups.sqlite']?.engagement_optouts).toHaveLength(1);
    expect(text).toContain('my address is street 201000000001');
    expect(text).not.toContain(B);
  });

  it('erases the contact from every store, keeps the send counts and the opt-outs, and records a hashed audit row', () => {
    const dir = freshDataDir();
    const result = eraseContact({ dataDir: dir, phone: A, now: 5_000 });
    const keys = [A, A_JID, A_LID, A_CONTACT];
    for (const [table, entry] of Object.entries(CONTACT_DATA_INVENTORY)) {
      if (entry.kind !== 'contact' || !entry.columns) continue;
      // The directory entry stays for a contact who opted out; the fourth-review tests cover it.
      for (const file of ['fable_whatsapp.db', 'agent-followups.sqlite', 'agent-actions.sqlite']) {
        const db = new Database(join(dir, file), { readonly: true });
        const exists = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
        db.close();
        if (!exists) continue;
        for (const column of entry.columns) expect(countWhere(dir, file, table, column.name, keys)).toBe(0);
      }
    }
    expect(countWhere(dir, 'fable_whatsapp.db', 'memory_embeddings', 'memory_id', [`mem-${A}`])).toBe(0);
    expect(countWhere(dir, 'fable_whatsapp.db', 'inbound_job_events', 'job_id', [`job-${A}`])).toBe(0);
    expect(countWhere(dir, 'agent-actions.sqlite', 'agent_tool_runs', 'workflow_id', [`wf-${A}`])).toBe(0);

    // The other contact is untouched.
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [B_JID])).toBe(1);
    expect(countWhere(dir, 'agent-actions.sqlite', 'agent_tool_runs', 'workflow_id', [`wf-${B}`])).toBe(1);

    // The send ledger keeps the row, without the text or the number.
    const ledger = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const intent = ledger.query<{ chat_id: string; payload_json: string; state: string }, [string]>('SELECT chat_id, payload_json, state FROM send_intents WHERE id = ?').get(`intent-${A}`);
    const hash = createHash('sha256').update(A).digest('hex');
    expect(intent?.state).toBe('sent');
    expect(intent?.chat_id).toBe(`erased:${hash.slice(0, 16)}`);
    expect(intent?.payload_json).not.toContain('see you');
    const audit = ledger.query<{ contact_hash: string; erased_at: number; rows_json: string }, []>('SELECT contact_hash, erased_at, rows_json FROM data_subject_erasures').all();
    ledger.close();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.contact_hash).toBe(hash);
    expect(audit[0]?.erased_at).toBe(5_000);
    expect(JSON.stringify(audit)).not.toContain(A);

    // Opt-outs stay, so the contact is not messaged again.
    expect(countWhere(dir, 'fable_whatsapp.db', 'broadcast_opt_outs', 'chat_id', [A_JID])).toBe(1);
    expect(countWhere(dir, 'agent-followups.sqlite', 'engagement_optouts', 'contact_id', [A_CONTACT])).toBe(1);
    expect(result.contactHash).toBe(hash);
    expect(result.removed['fable_whatsapp.db/messages']).toBe(2);
    expect(result.wiped['fable_whatsapp.db/send_intents']).toBe(1);
    expect(result.kept['agent-followups.sqlite/engagement_optouts']).toBe(1);
  });

  it('matches a phone number stored with spaces, dashes or a plus', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'chats', { id: 'manual-entry', phone_number: '+20 (100) 000-0001' });
    });
    eraseContact({ dataDir: dir, phone: A, now: 1 });
    expect(countWhere(dir, 'fable_whatsapp.db', 'chats', 'id', ['manual-entry'])).toBe(0);
  });

  it('refuses a second run once only opt-outs are left', () => {
    const dir = freshDataDir();
    eraseContact({ dataDir: dir, phone: A, now: 1 });
    expect(() => eraseContact({ dataDir: dir, phone: A, now: 2 })).toThrow(/no data/i);
  });

  it('refuses while a running agent owns the session', () => {
    const dir = freshDataDir();
    const owner = SessionOwnership.acquire(join(dir, 'session'));
    try {
      expect(() => eraseContact({ dataDir: dir, phone: A, now: 1 })).toThrow(/already owned/i);
    } finally {
      owner.release();
    }
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [A_JID])).toBe(1);
  });

  it('lists a table it does not know instead of skipping it silently', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => db.run('CREATE TABLE newer_store (chat_id TEXT)'));
    expect(exportContact({ dataDir: dir, phone: A, now: 1 }).unclassified).toEqual(['fable_whatsapp.db/newer_store']);
    expect(eraseContact({ dataDir: dir, phone: A, now: 1 }).unclassified).toEqual(['fable_whatsapp.db/newer_store']);
  });
});

function cli(dataDir: string, ...args: string[]): { code: number | null; out: string } {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), ...args], {
    env: { ...probeEnvironment(dataDir) },
    cwd: dataDir,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: run.exitCode, out: `${run.stdout.toString()}${run.stderr.toString()}` };
}

describe('contact export and delete from the CLI (#249)', () => {
  it('deletes only with --yes', () => {
    const dir = freshDataDir();
    const refused = cli(dir, 'contact', 'delete', A);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('--yes');
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [A_JID])).toBe(1);
    const done = cli(dir, 'contact', 'delete', A, '--yes');
    expect(done.code).toBe(0);
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [A_JID])).toBe(0);
  });

  it('writes an export readable by this user only', () => {
    const dir = freshDataDir();
    const out = join(scratch('data-subject-out-'), 'contact.json');
    const run = cli(dir, 'contact', 'export', A, '--out', out);
    expect(run.code).toBe(0);
    const fd = openSync(out, 'r');
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
      expect(typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'format') : undefined).toBe('fable-whatsapp-contact-export');
    } finally {
      closeSync(fd);
    }
    expect(cli(dir, 'contact', 'export', A, '--out', out).code).toBe(1);
  });
});

describe('contact erasure: first review (#249)', () => {
  it('fails a queued send to the contact instead of leaving an outbox row it cannot read', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'send_intents', { id: 'queued-a', chat_id: A_JID, source_id: `${A_JID}:m1:part-1-of-1`, payload_json: JSON.stringify({ text: 'later' }), state: 'queued' });
    });
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const row = db.query<{ state: string; source_id: string }, [string]>('SELECT state, source_id FROM send_intents WHERE id = ?').get('queued-a');
    const event = db.query<{ to_state: string; reason: string }, [string]>('SELECT to_state, reason FROM send_intent_events WHERE intent_id = ? ORDER BY created_at DESC LIMIT 1').get('queued-a');
    const sent = db.query<{ state: string }, [string]>('SELECT state FROM send_intents WHERE id = ?').get(`intent-${A}`);
    db.close();
    expect(row?.state).toBe('failed');
    expect(event).toEqual({ to_state: 'failed', reason: 'contact_erased' });
    expect(sent?.state).toBe('sent');
    expect(row?.source_id).not.toContain(A);
  });

  it('takes the number out of the send ledger source ids', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      db.query('UPDATE send_intents SET source_id = ? WHERE id = ?').run(`${A_JID}:m-${A}:part-1-of-1`, `intent-${A}`);
    });
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const leftovers = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM send_intents WHERE source_id LIKE ?").get(`%${A_JID}%`);
    db.close();
    expect(leftovers?.n).toBe(0);
  });

  it('removes the contact from the learning notebook, on disk and in the database copy', () => {
    const dir = freshDataDir();
    const notebook = [
      '# NOTEBOOK: EPHEMERAL FACTS & USER CONTEXT PROFILES',
      '',
      '## [Active Thread Semantics & Context]',
      `- [${A_JID}] wants the blue sofa delivered Friday`,
      `- [${B_JID}] asked about returns`,
      '',
      '## [Customer Profiles & Ephemeral Facts]',
      `### ${A_JID}`,
      '- Stage: lead',
      '* lives near the stadium',
      `### ${B_JID}`,
      '- Stage: customer',
      '* prefers mornings',
      '',
      '## [Business & Market Insights Discovered]',
      '- weekends are busy',
      '',
    ].join('\n');
    mkdirSync(join(dir, 'learning'), { recursive: true });
    writeFileSync(join(dir, 'learning', 'notebook.md'), notebook);
    withDb(join(dir, 'fable_whatsapp.db'), (db) => insertRow(db, 'learning_states', { id: 'nb', brand_id: 'brand', state_type: 'notebook', content: notebook }));

    const exported = exportContact({ dataDir: dir, phone: A, now: 1 });
    expect(JSON.stringify(exported.files)).toContain('lives near the stadium');
    expect(JSON.stringify(exported.files)).not.toContain('prefers mornings');

    eraseContact({ dataDir: dir, phone: A, now: 9 });
    const onDisk = readFileSync(join(dir, 'learning', 'notebook.md'), 'utf8');
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const stored = db.query<{ content: string }, []>("SELECT content FROM learning_states WHERE state_type = 'notebook'").get()?.content ?? '';
    db.close();
    for (const text of [onDisk, stored]) {
      expect(text).not.toContain(A);
      expect(text).not.toContain('blue sofa');
      expect(text).not.toContain('stadium');
      expect(text).toContain('prefers mornings');
      expect(text).toContain('asked about returns');
      expect(text).toContain('weekends are busy');
    }
  });

  it('erases order and ticket entities that only the contact links to, and keeps shared ones', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'kg_entities', { id: 'cust-a', brand_id: 'brand', kind: 'customer', external_key: A_JID });
      insertRow(db, 'kg_entities', { id: 'cust-b', brand_id: 'brand', kind: 'customer', external_key: B_JID });
      insertRow(db, 'kg_entities', { id: 'order-a', brand_id: 'brand', kind: 'order', external_key: 'order:12345', summary: 'never arrived, 5 X street' });
      insertRow(db, 'kg_entities', { id: 'company', brand_id: 'brand', kind: 'company', external_key: 'company:acme' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-a', target_id: 'order-a', relation: 'placed' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-a', target_id: 'company', relation: 'works_at' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-b', target_id: 'company', relation: 'works_at' });
    });
    const exported = exportContact({ dataDir: dir, phone: A, now: 1 });
    expect(exported.tables['fable_whatsapp.db']?.kg_entities?.map((row) => row.id).toSorted()).toEqual(['cust-a', 'order-a']);
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    expect(countWhere(dir, 'fable_whatsapp.db', 'kg_entities', 'id', ['cust-a', 'order-a'])).toBe(0);
    expect(countWhere(dir, 'fable_whatsapp.db', 'kg_entities', 'id', ['cust-b', 'company'])).toBe(2);
    expect(countWhere(dir, 'fable_whatsapp.db', 'kg_edges', 'source_id', ['cust-b'])).toBe(1);
  });

  it('records the erasure before it starts and erases the directory last, so a failed run can be finished', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'rsi-ledger.sqlite'), (db) => insertRow(db, 'rsi_transitions', { id: 'rsi-a', chat_id: A_LID }));
    expect(() => eraseContact({
      dataDir: dir, phone: A, now: 9,
      beforeFile: (name) => { if (name === 'rsi-ledger.sqlite') throw new Error('database is locked'); },
    })).toThrow(/locked/);
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const audit = db.query<{ status: string }, []>('SELECT status FROM data_subject_erasures').all();
    db.close();
    expect(audit).toEqual([{ status: 'started' }]);
    expect(countWhere(dir, 'contact-identity.sqlite', 'identity_aliases', 'jid', [A_LID])).toBe(1);

    eraseContact({ dataDir: dir, phone: A, now: 10 });
    expect(countWhere(dir, 'rsi-ledger.sqlite', 'rsi_transitions', 'id', ['rsi-a'])).toBe(0);
    const after = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const statuses = after.query<{ status: string; erased_at: number; rows_json: string }, []>('SELECT status, erased_at, rows_json FROM data_subject_erasures').all();
    after.close();
    expect(statuses.map((row) => row.status)).toEqual(['done']);
    expect(statuses[0]?.erased_at).toBe(9);
    expect(JSON.parse(statuses[0]?.rows_json ?? '{}')).toHaveProperty('kept');
  });

  it('refuses a number written without its country code, and an erasure that finds nothing', () => {
    const dir = freshDataDir();
    expect(() => resolveContactKeys(dir, '01001234567')).toThrow(/country code/);
    expect(() => eraseContact({ dataDir: dir, phone: '+447700900123', now: 9 })).toThrow(/no data/i);
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const audit = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name = 'data_subject_erasures'").all();
    db.close();
    expect(audit).toEqual([]);
  });

  it('removes the contact’s session key files and lists them in the export by name only', () => {
    const dir = freshDataDir();
    const session = join(dir, 'session');
    mkdirSync(session, { recursive: true });
    for (const name of [`session-${A}.0.json`, `lid-mapping-${A}.json`, 'lid-mapping-99887766_reverse.json', `session-${B}.0.json`, 'creds.json']) {
      writeFileSync(join(session, name), JSON.stringify({ secret: `SIGNAL-KEY-${name}` }));
    }
    const exported = exportContact({ dataDir: dir, phone: A, now: 1 });
    expect(exported.sessionFiles.toSorted()).toEqual([`lid-mapping-${A}.json`, 'lid-mapping-99887766_reverse.json', `session-${A}.0.json`]);
    expect(JSON.stringify(exported)).not.toContain('SIGNAL-KEY');
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    expect(readdirSync(session).filter((name) => !name.startsWith('.')).toSorted()).toEqual(['creds.json', `session-${B}.0.json`]);
  });
});

describe('contact erasure: second review (#249)', () => {
  it('follows verified directory merges to the contact ids and aliases of the whole contact', () => {
    const dir = freshDataDir();
    const otherLid = '55443322@lid';
    withDb(join(dir, 'contact-identity.sqlite'), (db) => {
      insertRow(db, 'identity_contacts', { id: 'contact-a-lid', brand_id: 'brand' });
      insertRow(db, 'identity_aliases', { id: 'alias-a-lid-2', brand_id: 'brand', jid: otherLid, contact_id: 'contact-a-lid' });
      insertRow(db, 'identity_merges', {
        id: 'merge-a', brand_id: 'brand', primary_contact_id: 'contact-a-lid', related_contact_id: A_CONTACT,
        primary_jid: otherLid, related_jid: A_JID, verification_source: 'owner_verified', verified_at: 5, active: 1,
      });
      insertRow(db, 'identity_contacts', { id: 'contact-unverified', brand_id: 'brand' });
      insertRow(db, 'identity_aliases', { id: 'alias-unverified', brand_id: 'brand', jid: '11112222@lid', contact_id: 'contact-unverified' });
      insertRow(db, 'identity_merges', {
        id: 'merge-guess', brand_id: 'brand', primary_contact_id: A_CONTACT, related_contact_id: 'contact-unverified',
        primary_jid: A_JID, related_jid: '11112222@lid', verification_source: 'transport_observation', verified_at: 5, active: 1,
      });
    });
    const keys = resolveContactKeys(dir, A).keys;
    expect(keys).toEqual(expect.arrayContaining(['contact-a-lid', otherLid]));
    expect(keys).not.toContain('contact-unverified');
    expect(keys).not.toContain('11112222@lid');
  });

  it('refuses an erasure that finds only opt-outs', () => {
    const dir = scratch('data-subject-optout-');
    cpSync(fixture, dir, { recursive: true });
    withDb(join(dir, 'fable_whatsapp.db'), (db) => insertRow(db, 'broadcast_opt_outs', { chat_id: '201000000009@s.whatsapp.net' }));
    expect(() => eraseContact({ dataDir: dir, phone: '201000000009', now: 1 })).toThrow(/no data/i);
  });

  it('cleans the notebook and session files before the directory, so a run stopped there loses nothing', () => {
    const dir = freshDataDir();
    mkdirSync(join(dir, 'learning'), { recursive: true });
    writeFileSync(join(dir, 'learning', 'notebook.md'), [
      '## [Customer Profiles & Ephemeral Facts]', `### ${A_LID}`, '* uses the second phone', '',
    ].join('\n'));
    mkdirSync(join(dir, 'session'), { recursive: true });
    writeFileSync(join(dir, 'session', 'session-99887766_1.0.json'), '{}');
    expect(() => eraseContact({
      dataDir: dir, phone: A, now: 9,
      beforeFile: (name) => { if (name === 'contact-identity.sqlite') throw new Error('stopped'); },
    })).toThrow(/stopped/);
    expect(readFileSync(join(dir, 'learning', 'notebook.md'), 'utf8')).not.toContain('second phone');
    expect(readdirSync(join(dir, 'session'))).not.toContain('session-99887766_1.0.json');
  });

  it('clears the summary of an order another customer also links to, within the same brand only', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'kg_entities', { id: 'cust-a', brand_id: 'brand', kind: 'customer', external_key: A_JID });
      insertRow(db, 'kg_entities', { id: 'cust-b', brand_id: 'brand', kind: 'customer', external_key: B_JID, summary: 'B profile' });
      insertRow(db, 'kg_entities', { id: 'order-shared', brand_id: 'brand', kind: 'order', external_key: 'order:1', summary: 'A wrote: 5 X street' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-a', target_id: 'order-shared', relation: 'placed' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-b', target_id: 'order-shared', relation: 'placed' });
      // The same ids in another brand, where A's order is A's alone.
      insertRow(db, 'kg_entities', { id: 'cust-a', brand_id: 'other', kind: 'customer', external_key: A_JID });
      insertRow(db, 'kg_entities', { id: 'order-own', brand_id: 'other', kind: 'order', external_key: 'order:2', summary: 'A only' });
      insertRow(db, 'kg_entities', { id: 'order-own', brand_id: 'brand', kind: 'order', external_key: 'order:2', summary: 'B order' });
      insertRow(db, 'kg_edges', { brand_id: 'other', source_id: 'cust-a', target_id: 'order-own', relation: 'placed' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-b', target_id: 'order-own', relation: 'placed' });
    });
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const rows = db.query<{ brand_id: string; id: string; summary: string | null }, []>('SELECT brand_id, id, summary FROM kg_entities ORDER BY brand_id, id').all();
    db.close();
    expect(rows).toEqual([
      { brand_id: 'brand', id: 'cust-b', summary: 'B profile' },
      { brand_id: 'brand', id: 'order-own', summary: 'B order' },
      { brand_id: 'brand', id: 'order-shared', summary: null },
    ]);
  });

  it('matches a phone number stored with an international 00 prefix', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => insertRow(db, 'chats', { id: 'typed-by-hand', phone_number: '00201000000001' }));
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    expect(countWhere(dir, 'fable_whatsapp.db', 'chats', 'id', ['typed-by-hand'])).toBe(0);
  });

  it('counts rows, sends, notebooks and session files separately', () => {
    const dir = freshDataDir();
    mkdirSync(join(dir, 'session'), { recursive: true });
    writeFileSync(join(dir, 'session', `session-${A}.0.json`), '{}');
    const result = eraseContact({ dataDir: dir, phone: A, now: 9 });
    expect(result.sessionFiles).toBe(1);
    expect(result.notebooks).toBe(0);
    expect(Object.keys(result.removed).every((label) => label.includes('/'))).toBe(true);
    const run = cli(freshDataDir(), 'contact', 'delete', A, '--yes');
    expect(run.out).toMatch(/Deleted \d+ rows/);
    expect(run.out).toMatch(/1 sent message/);
  });
});

describe('contact erasure: third review (#249)', () => {
  it('refuses while a runtime has the data directory open, even with WhatsApp disconnected', () => {
    const dir = freshDataDir();
    const runtime = DataDirectoryUse.share(dir);
    try {
      expect(() => eraseContact({ dataDir: dir, phone: A, now: 1 })).toThrow(/in use by a running agent/);
    } finally {
      runtime.release();
    }
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [A_JID])).toBe(1);
  });

  it('keeps what a stopped run did in the audit row when a rerun finishes it', () => {
    const dir = freshDataDir();
    expect(() => eraseContact({
      dataDir: dir, phone: A, now: 9,
      beforeFile: (name) => { if (name === 'contact-identity.sqlite') throw new Error('stopped'); },
    })).toThrow(/stopped/);
    eraseContact({ dataDir: dir, phone: A, now: 10 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const audit = db.query<{ status: string; rows_json: string }, []>('SELECT status, rows_json FROM data_subject_erasures').all();
    db.close();
    expect(audit.map((row) => row.status)).toEqual(['done']);
    const rows: unknown = JSON.parse(audit[0]?.rows_json ?? '{}');
    const removed: unknown = typeof rows === 'object' && rows !== null ? Reflect.get(rows, 'removed') : undefined;
    expect(removed).toMatchObject({ 'fable_whatsapp.db/messages': 2, 'agent-actions.sqlite/agent_workflows': 1 });
  });

  it('finishes the audit row of a run that stopped after the directory, instead of saying nothing was found', () => {
    const dir = freshDataDir();
    expect(() => eraseContact({ dataDir: dir, phone: A, now: 9, afterApply: () => { throw new Error('killed'); } })).toThrow(/killed/);
    eraseContact({ dataDir: dir, phone: A, now: 10 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const audit = db.query<{ status: string }, []>('SELECT status FROM data_subject_erasures').all();
    db.close();
    expect(audit).toEqual([{ status: 'done' }]);
  });

  it('leaves no erased text in the database files or their write-ahead logs', () => {
    const dir = freshDataDir();
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    for (const name of readdirSync(dir).filter((file) => file.startsWith('fable_whatsapp.db'))) {
      expect(readFileSync(join(dir, name)).includes(Buffer.from('my address is street 201000000001'))).toBe(false);
    }
  });

  it('removes every line of a thread summary that runs over several lines', () => {
    const dir = freshDataDir();
    mkdirSync(join(dir, 'learning'), { recursive: true });
    writeFileSync(join(dir, 'learning', 'notebook.md'), [
      '## [Active Thread Semantics & Context]',
      `- [${A_JID}] Customer wants a refund`,
      'Address: 12 Tahrir St',
      `- [${B_JID}] asked about returns`,
      '',
      '## [Customer Profiles & Ephemeral Facts]',
      '_No customer profiles recorded yet._',
      '',
    ].join('\n'));
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    const text = readFileSync(join(dir, 'learning', 'notebook.md'), 'utf8');
    expect(text).not.toContain('Tahrir');
    expect(text).toContain('asked about returns');
  });

  it('exports the contact’s words on a record another customer shares, before they are cleared', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'kg_entities', { id: 'cust-a', brand_id: 'brand', kind: 'customer', external_key: A_JID });
      insertRow(db, 'kg_entities', { id: 'cust-b', brand_id: 'brand', kind: 'customer', external_key: B_JID });
      insertRow(db, 'kg_entities', { id: 'order-shared', brand_id: 'brand', kind: 'order', external_key: 'order:555', summary: 'A wrote: deliver to 9 Y street' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-a', target_id: 'order-shared', relation: 'placed' });
      insertRow(db, 'kg_edges', { brand_id: 'brand', source_id: 'cust-b', target_id: 'order-shared', relation: 'placed' });
    });
    const exported = exportContact({ dataDir: dir, phone: A, now: 1 });
    expect(JSON.stringify(exported.shared)).toContain('deliver to 9 Y street');
  });

  it('removes only per-contact session files, never a pre-key that happens to share the number', () => {
    const dir = scratch('data-subject-short-');
    cpSync(fixture, dir, { recursive: true });
    const short = '6834002';
    seedContact(dir, `${short}@s.whatsapp.net`, 'contact-short', short);
    mkdirSync(join(dir, 'session'), { recursive: true });
    for (const name of [`pre-key-${short}.json`, `session-${short}.0.json`, `device-list-${short}.json`, `app-state-sync-key-${short}.json`]) {
      writeFileSync(join(dir, 'session', name), '{}');
    }
    eraseContact({ dataDir: dir, phone: `+${short}`, now: 9 });
    expect(readdirSync(join(dir, 'session')).filter((name) => !name.startsWith('.')).toSorted()).toEqual([
      `app-state-sync-key-${short}.json`,
      `pre-key-${short}.json`,
    ]);
  });
});

describe('contact erasure: fourth review (#249)', () => {
  it('keeps the directory entry of a contact who opted out, so the opt-out still finds them when they write again', () => {
    const dir = freshDataDir();
    eraseContact({ dataDir: dir, phone: A, now: 9 });
    expect(countWhere(dir, 'agent-followups.sqlite', 'engagement_optouts', 'contact_id', [A_CONTACT])).toBe(1);
    expect(countWhere(dir, 'contact-identity.sqlite', 'identity_contacts', 'id', [A_CONTACT])).toBe(1);
    expect(countWhere(dir, 'contact-identity.sqlite', 'identity_aliases', 'jid', [A_JID, A_LID])).toBe(2);
    // B never opted out of follow-ups through the directory, so B's entry goes.
    withDb(join(dir, 'agent-followups.sqlite'), (db) => db.query('DELETE FROM engagement_optouts WHERE contact_id = ?').run(B_CONTACT));
    eraseContact({ dataDir: dir, phone: B, now: 10 });
    expect(countWhere(dir, 'contact-identity.sqlite', 'identity_contacts', 'id', [B_CONTACT])).toBe(0);
  });

  it('refuses to call an erasure done while a reader keeps the old rows in the write-ahead log', () => {
    const dir = freshDataDir();
    const reader = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    reader.run('BEGIN');
    reader.query('SELECT count(*) FROM messages').get();
    try {
      expect(() => eraseContact({ dataDir: dir, phone: A, now: 9 })).toThrow(/write-ahead log/);
    } finally {
      reader.run('COMMIT');
      reader.close();
    }
    eraseContact({ dataDir: dir, phone: A, now: 10 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const audit = db.query<{ status: string }, []>('SELECT status FROM data_subject_erasures').all();
    db.close();
    expect(audit).toEqual([{ status: 'done' }]);
  });

  it('refuses to export while an erasure or a restore has the directory', () => {
    const dir = freshDataDir();
    const maintenance = DataDirectoryUse.takeOver(dir);
    try {
      expect(() => exportContact({ dataDir: dir, phone: A, now: 1 })).toThrow(/maintenance/);
    } finally {
      maintenance.release();
    }
  });

  it('closes an attempt that was in flight when the send is failed', () => {
    const dir = freshDataDir();
    withDb(join(dir, 'fable_whatsapp.db'), (db) => {
      insertRow(db, 'send_intents', { id: 'flying', chat_id: A_JID, payload_json: '{}', state: 'attempting' });
      insertRow(db, 'send_attempts', { id: 'attempt-1', intent_id: 'flying', outcome: 'attempting' });
    });
    eraseContact({ dataDir: dir, phone: A, now: 77 });
    const db = new Database(join(dir, 'fable_whatsapp.db'), { readonly: true });
    const attempt = db.query<{ finished_at: number | null; failure_code: string | null }, [string]>('SELECT finished_at, failure_code FROM send_attempts WHERE id = ?').get('attempt-1');
    db.close();
    expect(attempt).toEqual({ finished_at: 77, failure_code: 'contact_erased' });
  });

  it('takes the contact out of the notebook in the Postgres learning mirror', async () => {
    const saved: { brandId: string; content: string }[] = [];
    const mirror = {
      getLearningState: async (brandId: string) => (brandId === 'default'
        ? { content: `## [Customer Profiles & Ephemeral Facts]\n### ${A_JID}\n* remote fact\n`, version: 3, updatedAt: 1 }
        : undefined),
      saveLearningState: async (brandId: string, _type: 'workbook' | 'notebook', content: string) => { saved.push({ brandId, content }); },
    };
    const edited = await scrubLearningMirror(mirror, ['default', 'other'], [A_JID]);
    expect(edited).toBe(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.content).not.toContain('remote fact');
  });

  it('takes the number wherever it stands among the flags', () => {
    const dir = freshDataDir();
    expect(cli(dir, 'contact', 'delete', '--yes', A).code).toBe(0);
    expect(countWhere(dir, 'fable_whatsapp.db', 'messages', 'chat_id', [A_JID])).toBe(0);
  });
});


it('exports and erases only the requested contact’s agenda reservations', () => {
  const dir = freshDataDir();
  const path = join(dir, 'fable_whatsapp.db');
  const now = 1_800_000_000_000;
  const common = {
    brandId: 'brand-a', providerId: 'staff-a', serviceId: 'consult', bufferBeforeMin: 0, bufferAfterMin: 0,
    startMs: now + 60_000, endMs: now + 120_000, holdExpiresAtMs: now + 30_000,
  };
  {
    using db = new Database(path);
    const agenda = new AgendaReservations(db);
    expect(agenda.reserve({ ...common, id: 'agenda-a', contactId: A_JID }, now)).toBeDefined();
    expect(agenda.reserve({ ...common, id: 'agenda-b', contactId: B_JID, providerId: 'staff-b' }, now)).toBeDefined();
  }
  const result = exportContact({ dataDir: dir, phone: A, now: now + 1 });
  expect(result.tables['fable_whatsapp.db']?.agenda_reservations?.map(row => row.id)).toEqual(['agenda-a']);
  eraseContact({ dataDir: dir, phone: A, now: now + 2 });
  using db = new Database(path, { readonly: true });
  expect(db.query('SELECT id FROM agenda_reservations ORDER BY id').all()).toEqual([{ id: 'agenda-b' }]);
});
