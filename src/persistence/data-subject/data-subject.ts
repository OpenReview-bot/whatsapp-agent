import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { SessionOwnership } from '../../transport/session-ownership';
import { DataDirectoryUse } from '../data-directory-use';
import { openDatabase, openReadOnlyDatabase } from '../sqlite/datastore';
import {
  DATA_DIRECTORIES,
  type DataFileId,
  dataFileSpec,
  existingDataFilePath,
} from '../sqlite/data-files';
import { runMigrations } from '../sqlite/migrations';
import { inventoryEntry, type TableEntry } from './inventory';
import { scrubNotebook } from './notebook';
import {
  DIRECTORY_FILE,
  type DataFileHandle,
  type Match,
  columnNames,
  existingDataFiles,
  neighborMatches,
  placeholders,
  resolveContactKeys,
  sessionFilesOf,
  tableMatch,
  tableNames,
} from './contact-match';
export { resolveContactKeys } from './contact-match';

/**
 * #249 part 2: export and erase one contact across every data file, as the inventory describes.
 * A contact is named by a phone number; its keys are that number, its chat JIDs, every alias the
 * contact directory links to it (a LID, say) and its directory contact ids.
 *
 * Erasure plans first: it finds every row in every file before it changes anything, records the
 * erasure as started, then changes the files one by one with the contact directory last, so a run
 * that stops halfway can be run again and still finds the contact's aliases.
 */

const ERASED_TEXT = '{"erased":true}';
const AUDIT_STORE = 'privacy.erasures';
const MAIN_FILE: DataFileId = 'main';
const FOLLOWUPS_FILE: DataFileId = 'followups';
const DIRECTORY_NAME = dataFileSpec(DIRECTORY_FILE).file;
/** SQLite's limit on bound values is far above this; chunks keep each statement small. */
const ROWS_PER_STATEMENT = 500;
const NOTEBOOK_FILE = 'notebook.md';

export interface ContactKeys {
  /** The number as digits only, with no + or leading 00. */
  readonly digits: string;
  /** Every value a store may use to point at the contact. */
  readonly keys: readonly string[];
  /** The directory contact ids among the keys. */
  readonly contactIds: readonly string[];
}

export type ExportedRow = Record<string, unknown>;

export interface ContactExport {
  readonly format: 'fable-whatsapp-contact-export';
  readonly formatVersion: 1;
  readonly exportedAt: number;
  readonly contact: { readonly phone: string; readonly keys: readonly string[] };
  /** Rows by data file, then by table. */
  readonly tables: Record<string, Record<string, ExportedRow[]>>;
  /** The contact's lines from brand-wide documents, by where they were found. */
  readonly files: Record<string, readonly string[]>;
  /**
   * Records another contact also links to (an order two customers mention), with only the columns
   * that may hold this contact's words: an erasure clears them. By data file, then by table.
   */
  readonly shared: Record<string, Record<string, ExportedRow[]>>;
  /** Names of the contact's WhatsApp session key files; their contents are keys and stay out. */
  readonly sessionFiles: readonly string[];
  /** `file/table` for tables this build does not know, so a reader can check them by hand. */
  readonly unclassified: string[];
}

export interface ErasureResult {
  /** SHA-256 of the number's digits, as written to the audit row. */
  readonly contactHash: string;
  /** Rows deleted, by `file/table`. */
  readonly removed: Record<string, number>;
  /** Send ledger rows kept with their text and number taken out, by `file/table`. */
  readonly wiped: Record<string, number>;
  /** Opt-out rows kept on purpose, by `file/table`. */
  readonly kept: Record<string, number>;
  /** Rows other contacts also link to, kept with the contact's words cleared, by `file/table`. */
  readonly cleared: Record<string, number>;
  /** Learning notebooks edited: files on disk and their copies in the database. */
  readonly notebooks: number;
  /** WhatsApp session key files removed. */
  readonly sessionFiles: number;
  readonly unclassified: string[];
  /** The keys the erasure looked for, for copies outside the data directory (the learning mirror). */
  readonly keys: readonly string[];
}

function notebookPaths(dataDir: string): string[] {
  const dir = join(dataDir, DATA_DIRECTORIES.learning.dir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name === NOTEBOOK_FILE)
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted();
}

type NotebookEntry = Extract<TableEntry, { kind: 'notebook' }>;
type LedgerEntry = Extract<TableEntry, { kind: 'ledger' }>;

interface NotebookRow {
  readonly rowid: number;
  readonly text: string;
}

function notebookRows(db: Database, table: string, entry: NotebookEntry): NotebookRow[] {
  const present = columnNames(db, table);
  if (!present.has(entry.textColumn) || !present.has(entry.typeColumn)) return [];
  return db
    .query<{ rid: number; text: unknown }, [string]>(`SELECT rowid AS rid, "${entry.textColumn}" AS text FROM "${table}" WHERE "${entry.typeColumn}" = ?`)
    .all(entry.type)
    .flatMap((row) => (typeof row.text === 'string' ? [{ rowid: row.rid, text: row.text }] : []));
}

/** What one data file holds about the contact, found before anything changes. */
interface FilePlan {
  readonly file: DataFileHandle;
  readonly unclassified: string[];
  readonly tables: { readonly table: string; readonly entry: TableEntry; readonly rowids: number[] }[];
  readonly notebooks: { readonly table: string; readonly entry: NotebookEntry; readonly rows: NotebookRow[] }[];
  readonly cleared: { readonly table: string; readonly columns: readonly string[]; readonly rowids: number[] }[];
  /** #501: group_metadata rows whose roster JSON names the contact; scrubbed, not deleted. */
  readonly rosters: { readonly rowid: number; readonly removed: string[]; readonly scrubbed: string }[];
  /** #501 slice 2: JSON columns naming the contact inside shared rows; scrubbed, not deleted. */
  readonly jsonScrubs: { readonly table: string; readonly column: string; readonly rowid: number; readonly scrubbed: string }[];
}

/** Roster entries naming the contact: exact key, or the phone user part of a JID. */
function rosterRemovals(participantsJson: string, keySet: ReadonlySet<string>, digits: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(participantsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const removed: string[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue;
    const jid = Reflect.get(entry, 'jid');
    if (typeof jid !== 'string') continue;
    const userPart = jid.split('@')[0]?.split(':')[0];
    if (keySet.has(jid) || userPart === digits) removed.push(jid);
  }
  return removed;
}

function jidNamesContact(jid: string, keySet: ReadonlySet<string>, digits: string): boolean {
  const userPart = jid.split('@')[0]?.split(':')[0];
  return keySet.has(jid) || userPart === digits;
}

/** #501 slice 2: a JSON array of JIDs (group_admin_audit.targets_json) minus the contact. */
function scrubJidArray(json: string, keySet: ReadonlySet<string>, digits: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const kept = parsed.filter((entry) => typeof entry !== 'string' || !jidNamesContact(entry, keySet, digits));
  return kept.length === parsed.length ? undefined : JSON.stringify(kept);
}

/** #501 slice 2: an approval payload's participants array minus the contact. */
function scrubApprovalPayload(json: string, keySet: ReadonlySet<string>, digits: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const participants = Reflect.get(parsed, 'participants');
  if (!Array.isArray(participants)) return undefined;
  const kept = participants.filter((entry) => typeof entry !== 'string' || !jidNamesContact(entry, keySet, digits));
  if (kept.length === participants.length) return undefined;
  return JSON.stringify({ ...parsed, participants: kept });
}

function scrubRoster(participantsJson: string, keySet: ReadonlySet<string>, digits: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(participantsJson);
  } catch {
    return participantsJson;
  }
  if (!Array.isArray(parsed)) return participantsJson;
  const removed = new Set(rosterRemovals(participantsJson, keySet, digits));
  return JSON.stringify(parsed.filter((entry) => {
    if (entry === null || typeof entry !== 'object') return true;
    const jid = Reflect.get(entry, 'jid');
    return typeof jid !== 'string' || !removed.has(jid);
  }));
}

function selectRowids(db: Database, table: string, match: Match): number[] {
  return db
    // Aliased: an INTEGER PRIMARY KEY table reports its rowid under the PK
    // column's name, which would silently turn every rowid undefined (#501).
    .query<{ rid: number }, string[]>(`SELECT rowid AS rid FROM "${table}" WHERE ${match.sql}`)
    .all(...match.values)
    .map((row) => row.rid);
}

/** Finds what one data file holds about the contact, on a connection the caller opened. */
function planFile(db: Database, file: DataFileHandle, contact: ContactKeys, keySet: ReadonlySet<string>, keep: readonly string[] = []): FilePlan {
  const names = tableNames(db);
  const present = new Set(names);
  const plan: FilePlan = { file, unclassified: [], tables: [], notebooks: [], cleared: [], rosters: [], jsonScrubs: [] };
  for (const table of names) {
    const entry = inventoryEntry(table);
    if (!entry) {
      plan.unclassified.push(`${file.name}/${table}`);
      continue;
    }
    if (entry.kind === 'notebook') {
      const rows = notebookRows(db, table, entry).filter((row) => scrubNotebook(row.text, keySet).removed.length > 0);
      if (rows.length > 0) plan.notebooks.push({ table, entry, rows });
      continue;
    }
    const match = tableMatch(db, table, entry, present, contact, keep);
    if (!match) continue;
    const rowids = selectRowids(db, table, match);
    if (rowids.length > 0) plan.tables.push({ table, entry, rowids });
    const shared = entry.kind === 'contact' && entry.neighbors ? neighborMatches(db, table, entry.neighbors, present, contact)?.shared : undefined;
    if (shared && entry.kind === 'contact' && entry.neighbors) {
      const sharedRows = selectRowids(db, table, shared);
      if (sharedRows.length > 0) plan.cleared.push({ table, columns: entry.neighbors.clearWhenShared, rowids: sharedRows });
    }
    // #501: a group roster is shared state — the contact's entries come out,
    // the group snapshot stays. Rows already matched for deletion are skipped.
    if (table === 'group_metadata' && columnNames(db, table).has('participants_json')) {
      const deleted = new Set(plan.tables.filter((planned) => planned.table === table).flatMap((planned) => planned.rowids));
      const rows = db.query<{ rid: number; participants_json: string }, []>(
        'SELECT rowid AS rid, participants_json FROM "group_metadata"',
      ).all();
      for (const row of rows) {
        if (deleted.has(row.rid)) continue;
        const removed = rosterRemovals(row.participants_json, keySet, contact.digits);
        if (removed.length > 0) {
          plan.rosters.push({ rowid: row.rid, removed, scrubbed: scrubRoster(row.participants_json, keySet, contact.digits) });
        }
      }
    }
    // #501 slice 2: admin-audit targets and approval payloads name contacts
    // inside JSON; take the contact out, keep the shared rows.
    const jsonTargets: Array<{ table: string; column: string; scrub: (json: string) => string | undefined }> = [
      { table: 'group_admin_audit', column: 'targets_json', scrub: (json) => scrubJidArray(json, keySet, contact.digits) },
      { table: 'group_action_approvals', column: 'payload_json', scrub: (json) => scrubApprovalPayload(json, keySet, contact.digits) },
      // #501 slice 4: policy allowlist/denylist JSON names contacts the same way.
      { table: 'group_join_policies', column: 'approve_allowlist_json', scrub: (json) => scrubJidArray(json, keySet, contact.digits) },
      { table: 'group_join_policies', column: 'reject_denylist_json', scrub: (json) => scrubJidArray(json, keySet, contact.digits) },
    ];
    for (const target of jsonTargets) {
      if (table !== target.table || !columnNames(db, table).has(target.column)) continue;
      const deleted = new Set(plan.tables.filter((planned) => planned.table === table).flatMap((planned) => planned.rowids));
      const rows = db.query<{ rid: number; payload: string }, []>(
        `SELECT rowid AS rid, "${target.column}" AS payload FROM "${table}"`,
      ).all();
      for (const row of rows) {
        if (deleted.has(row.rid)) continue;
        const scrubbed = target.scrub(row.payload);
        if (scrubbed !== undefined) {
          plan.jsonScrubs.push({ table, column: target.column, rowid: row.rid, scrubbed });
        }
      }
    }
  }
  return plan;
}

/** Plans a file on its own read-only connection. */
function planDataFile(file: DataFileHandle, contact: ContactKeys, keySet: ReadonlySet<string>, keep: readonly string[]): FilePlan {
  const db = openReadOnlyDatabase(file.path);
  try {
    return planFile(db, file, contact, keySet, keep);
  } finally {
    db.close();
  }
}

function rowsByRowid(db: Database, table: string, rowids: readonly number[]): ExportedRow[] {
  const rows: ExportedRow[] = [];
  for (let start = 0; start < rowids.length; start += ROWS_PER_STATEMENT) {
    const chunk = rowids.slice(start, start + ROWS_PER_STATEMENT);
    rows.push(...db.query<ExportedRow, number[]>(`SELECT * FROM "${table}" WHERE rowid IN (${placeholders(chunk)})`).all(...chunk));
  }
  // #579: secret-adjacent columns (media retrieval keys) never leave in an
  // export; the rows still erase with the contact.
  const entry = inventoryEntry(table);
  if (entry?.kind === 'contact' && entry.redactColumns && entry.redactColumns.length > 0) {
    for (const row of rows) {
      for (const column of entry.redactColumns) {
        if (column in row) row[column] = '[redacted]';
      }
    }
  }
  return rows;
}

function columnsByRowid(db: Database, table: string, columns: readonly string[], rowids: readonly number[]): ExportedRow[] {
  const list = columns.map((column) => `"${column}"`).join(', ');
  const rows: ExportedRow[] = [];
  for (let start = 0; start < rowids.length; start += ROWS_PER_STATEMENT) {
    const chunk = rowids.slice(start, start + ROWS_PER_STATEMENT);
    rows.push(...db.query<ExportedRow, number[]>(`SELECT ${list} FROM "${table}" WHERE rowid IN (${placeholders(chunk)})`).all(...chunk));
  }
  return rows;
}

export function exportContact(options: { dataDir: string; phone: string; now?: number }): ContactExport {
  // Shared like a runtime: an erasure or a restore cannot change the files halfway through.
  const use = DataDirectoryUse.share(options.dataDir);
  try {
    return exportShared(options);
  } finally {
    use.release();
  }
}

function exportShared(options: { dataDir: string; phone: string; now?: number }): ContactExport {
  const { dataDir } = options;
  const contact = resolveContactKeys(dataDir, options.phone);
  const keySet = new Set(contact.keys);
  const tables: Record<string, Record<string, ExportedRow[]>> = {};
  const shared: Record<string, Record<string, ExportedRow[]>> = {};
  const files: Record<string, readonly string[]> = {};
  const unclassified: string[] = [];
  for (const file of existingDataFiles(dataDir)) {
    const db = openReadOnlyDatabase(file.path);
    try {
      // One read transaction: the rows found and the rows read come from the same snapshot,
      // even while the agent writes.
      db.run('BEGIN');
      const plan = planFile(db, file, contact, keySet);
      unclassified.push(...plan.unclassified);
      const byTable: Record<string, ExportedRow[]> = {};
      for (const { table, rowids } of plan.tables) byTable[table] = rowsByRowid(db, table, rowids);
      // #501: group snapshots whose roster names the contact are part of the export.
      if (plan.rosters.length > 0) {
        const already = new Set((byTable.group_metadata ?? []).map((row) => row.group_id));
        const rosterRows = rowsByRowid(db, 'group_metadata', plan.rosters.map((roster) => roster.rowid))
          .filter((row) => !already.has(row.group_id));
        byTable.group_metadata = [...(byTable.group_metadata ?? []), ...rosterRows];
      }
      if (Object.keys(byTable).length > 0) tables[file.name] = byTable;
      const sharedByTable: Record<string, ExportedRow[]> = {};
      for (const { table, columns, rowids } of plan.cleared) sharedByTable[table] = columnsByRowid(db, table, columns, rowids);
      if (Object.keys(sharedByTable).length > 0) shared[file.name] = sharedByTable;
      for (const { table, rows } of plan.notebooks) {
        for (const row of rows) files[`${file.name}/${table}#${row.rowid}`] = scrubNotebook(row.text, keySet).removed;
      }
      db.run('COMMIT');
    } finally {
      db.close();
    }
  }
  for (const path of notebookPaths(dataDir)) {
    const { removed } = scrubNotebook(readFileSync(path, 'utf8'), keySet);
    if (removed.length > 0) files[relative(dataDir, path)] = removed;
  }
  return {
    format: 'fable-whatsapp-contact-export',
    formatVersion: 1,
    exportedAt: options.now ?? Date.now(),
    contact: { phone: `+${contact.digits}`, keys: contact.keys },
    tables,
    shared,
    files,
    sessionFiles: sessionFilesOf(dataDir, contact),
    unclassified,
  };
}

function openAudit(dataDir: string): Database {
  const db = openDatabase(existingDataFilePath(MAIN_FILE, dataDir));
  runMigrations(db, AUDIT_STORE, [
    {
      version: 1,
      name: 'erasure audit',
      up: (migrating) =>
        migrating.run(
          'CREATE TABLE IF NOT EXISTS data_subject_erasures (id TEXT PRIMARY KEY, contact_hash TEXT NOT NULL, erased_at INTEGER NOT NULL, status TEXT NOT NULL, rows_json TEXT NOT NULL)'
        ),
    },
  ]);
  return db;
}

function emptyTally(): Tally {
  return { removed: {}, wiped: {}, kept: {}, cleared: {}, notebooks: 0, sessionFiles: 0 };
}

function countsOf(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}

/** The counts a stopped run recorded, so a rerun adds to them. */
function tallyFrom(json: string): Tally {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return emptyTally();
  }
  if (typeof raw !== 'object' || raw === null) return emptyTally();
  const field = (name: string): unknown => Reflect.get(raw, name);
  const number = (name: string): number => (typeof field(name) === 'number' ? Number(field(name)) : 0);
  return {
    removed: countsOf(field('removed')),
    wiped: countsOf(field('wiped')),
    kept: countsOf(field('kept')),
    cleared: countsOf(field('cleared')),
    notebooks: number('notebooks'),
    sessionFiles: number('sessionFiles'),
  };
}

interface AuditRow {
  readonly id: string;
  readonly tally: Tally;
}

/** A run that stopped before finishing: its audit row is picked up, not started again. */
function openAuditRow(dataDir: string, contactHash: string): AuditRow | undefined {
  const path = existingDataFilePath(MAIN_FILE, dataDir);
  if (!existsSync(path)) return undefined;
  const db = openReadOnlyDatabase(path);
  try {
    if (!tableNames(db).includes('data_subject_erasures')) return undefined;
    const row = db
      .query<{ id: string; rows_json: string }, [string]>(
        "SELECT id, rows_json FROM data_subject_erasures WHERE contact_hash = ? AND status = 'started' ORDER BY erased_at LIMIT 1"
      )
      .get(contactHash);
    return row ? { id: row.id, tally: tallyFrom(row.rows_json) } : undefined;
  } finally {
    db.close();
  }
}

function auditStarted(dataDir: string, contactHash: string, now: number): AuditRow {
  const db = openAudit(dataDir);
  try {
    const id = randomUUID();
    db.query("INSERT INTO data_subject_erasures (id, contact_hash, erased_at, status, rows_json) VALUES (?, ?, ?, 'started', '{}')").run(id, contactHash, now);
    return { id, tally: emptyTally() };
  } finally {
    db.close();
  }
}

/** Written after each step, so a run that stops halfway leaves what it did in the audit row. */
function auditProgress(dataDir: string, id: string, tally: Tally, status: 'started' | 'done'): void {
  const db = openAudit(dataDir);
  try {
    db.query('UPDATE data_subject_erasures SET status = ?, rows_json = ? WHERE id = ?').run(status, JSON.stringify(tally), id);
  } finally {
    db.close();
  }
}

function deleteRows(db: Database, table: string, rowids: readonly number[]): number {
  let changes = 0;
  for (let start = 0; start < rowids.length; start += ROWS_PER_STATEMENT) {
    const chunk = rowids.slice(start, start + ROWS_PER_STATEMENT);
    changes += db.query(`DELETE FROM "${table}" WHERE rowid IN (${placeholders(chunk)})`).run(...chunk).changes;
  }
  return changes;
}

/** A send still waiting goes to its failed state, with an event, so the outbox never picks it up. */
function failOpenSend(db: Database, table: string, entry: LedgerEntry, row: { rowid: number; id: string; state: string }, now: number): void {
  const { open } = entry;
  if (!open.states.includes(row.state)) return;
  if (columnNames(db, table).has('updated_at')) {
    db.query(`UPDATE "${table}" SET "${open.stateColumn}" = ?, updated_at = ? WHERE rowid = ?`).run(open.failedState, now, row.rowid);
  } else {
    db.query(`UPDATE "${table}" SET "${open.stateColumn}" = ? WHERE rowid = ?`).run(open.failedState, row.rowid);
  }
  const tables = tableNames(db);
  if (tables.includes(open.events)) {
    db.query(`INSERT INTO "${open.events}" (id, intent_id, from_state, to_state, reason, created_at) VALUES (?, ?, ?, ?, 'contact_erased', ?)`)
      .run(randomUUID(), row.id, row.state, open.failedState, now);
  }
  if (tables.includes(open.attempts)) {
    // An attempt left open may have reached WhatsApp: it closes as uncertain, never as sent.
    db.query(`UPDATE "${open.attempts}" SET outcome = 'uncertain', failure_code = 'contact_erased', finished_at = ? WHERE intent_id = ? AND finished_at IS NULL`)
      .run(now, row.id);
  }
}

function wipeLedger(db: Database, table: string, entry: LedgerEntry, rowids: readonly number[], marker: string, now: number): number {
  let wiped = 0;
  const sets = [`"${entry.keyColumn}" = ?`, `"${entry.sourceColumn}" = ?`, ...entry.textColumns.map((column) => `"${column}" = ?`)].join(', ');
  for (const rowid of rowids) {
    const row = db
      .query<{ id: string; state: string }, [number]>(`SELECT "${entry.idColumn}" AS id, "${entry.open.stateColumn}" AS state FROM "${table}" WHERE rowid = ?`)
      .get(rowid);
    if (!row) continue;
    failOpenSend(db, table, entry, { rowid, ...row }, now);
    // The source id embeds the chat JID; the row id keeps it unique once the JID is gone.
    db.query(`UPDATE "${table}" SET ${sets} WHERE rowid = ?`).run(marker, `${marker}:${row.id}`, ...entry.textColumns.map(() => ERASED_TEXT), rowid);
    wiped += 1;
  }
  return wiped;
}

function add(counts: Record<string, number>, label: string, n: number): void {
  counts[label] = (counts[label] ?? 0) + n;
}

interface Tally {
  readonly removed: Record<string, number>;
  readonly wiped: Record<string, number>;
  readonly kept: Record<string, number>;
  readonly cleared: Record<string, number>;
  notebooks: number;
  sessionFiles: number;
}

function applyPlan(plan: FilePlan, keySet: ReadonlySet<string>, marker: string, now: number, tally: Tally): void {
  const db = openDatabase(plan.file.path);
  try {
    // Overwrite freed pages, so erased text cannot be read back from the file.
    db.run('PRAGMA secure_delete = ON');
    db.transaction(() => {
      for (const { table, entry, rowids } of plan.tables) {
        const label = `${plan.file.name}/${table}`;
        if (entry.kind === 'contact') add(tally.removed, label, deleteRows(db, table, rowids));
        else if (entry.kind === 'ledger') add(tally.wiped, label, wipeLedger(db, table, entry, rowids, marker, now));
        else if (entry.kind === 'suppression') tally.kept[label] = rowids.length;
      }
      for (const { table, columns, rowids } of plan.cleared) {
        const sets = columns.map((column) => `"${column}" = NULL`).join(', ');
        for (const rowid of rowids) db.query(`UPDATE "${table}" SET ${sets} WHERE rowid = ?`).run(rowid);
        add(tally.cleared, `${plan.file.name}/${table}`, rowids.length);
      }
      for (const { table, entry, rows } of plan.notebooks) {
        for (const row of rows) {
          db.query(`UPDATE "${table}" SET "${entry.textColumn}" = ? WHERE rowid = ?`).run(scrubNotebook(row.text, keySet).text, row.rowid);
        }
        tally.notebooks += rows.length;
      }
      // #501: take the contact out of group rosters; the snapshot itself stays.
      for (const { rowid, scrubbed } of plan.rosters) {
        const updated = db.query('UPDATE "group_metadata" SET participants_json = ? WHERE rowid = ?')
          .run(scrubbed, rowid);
        if (updated.changes > 0) add(tally.cleared, `${plan.file.name}/group_metadata`, 1);
      }
      // #501 slice 2: same for audit targets and approval payloads.
      for (const { table, column, rowid, scrubbed } of plan.jsonScrubs) {
        const updated = db.query(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`)
          .run(scrubbed, rowid);
        if (updated.changes > 0) add(tally.cleared, `${plan.file.name}/${table}`, 1);
      }
    }).immediate();
  } finally {
    db.close();
  }
}

const CHECKPOINT_TRIES = 5;
const CHECKPOINT_PAUSE_MS = 100;

/**
 * Copies every change into the data files and empties their write-ahead logs, which still hold the
 * old rows. A reader (a backup, an export) can keep the log in use; the erasure is not done then.
 */
function checkpointAll(files: readonly DataFileHandle[]): void {
  for (const file of files) {
    const db = openDatabase(file.path);
    try {
      // A short wait per try: a reader holding the log is reported, not waited out.
      db.run(`PRAGMA busy_timeout = ${CHECKPOINT_PAUSE_MS}`);
      for (let attempt = 1; ; attempt += 1) {
        const result = db.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (!result || (result.busy === 0 && result.log === result.checkpointed)) break;
        if (attempt === CHECKPOINT_TRIES) {
          throw new Error(
            `Could not empty the write-ahead log of ${file.name}: a backup, an export or another reader has it open. Run the erasure again once it finishes`
          );
        }
        Bun.sleepSync(CHECKPOINT_PAUSE_MS);
      }
    } finally {
      db.close();
    }
  }
}

/**
 * Deletes every row about the contact, keeps send ledger rows with the text and number taken out
 * (failing sends still waiting), keeps opt-outs, takes the contact out of the learning notebook,
 * removes the contact's session key files and writes an audit row with the number's hash. It holds
 * the session lease, so it refuses while an agent is running; stop the agent first.
 */
export function eraseContact(options: {
  dataDir: string;
  phone: string;
  now?: number;
  /** Test hooks: before each data file, and after everything but the audit's last update. */
  beforeFile?: (name: string) => void;
  afterApply?: () => void;
}): ErasureResult {
  const { dataDir } = options;
  const now = options.now ?? Date.now();
  const use = DataDirectoryUse.takeOver(dataDir);
  let ownership: SessionOwnership | undefined;
  try {
    ownership = SessionOwnership.acquire(join(dataDir, DATA_DIRECTORIES.session.dir));
    return erase(dataDir, options.phone, now, options);
  } finally {
    ownership?.release();
    use.release();
  }
}

/** Whether the contact opted out of follow-ups: the opt-out names a directory contact id. */
function optedOut(dataDir: string, contact: ContactKeys): boolean {
  const path = existingDataFilePath(FOLLOWUPS_FILE, dataDir);
  if (contact.contactIds.length === 0 || !existsSync(path)) return false;
  const db = openReadOnlyDatabase(path);
  try {
    if (!tableNames(db).includes('engagement_optouts')) return false;
    const ids = contact.contactIds;
    return db.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM engagement_optouts WHERE contact_id IN (${placeholders(ids)})`).get(...ids)?.n !== 0;
  } finally {
    db.close();
  }
}

/** The learning notebook copies outside the data directory: the optional Postgres mirror. */
export interface LearningMirror {
  getLearningState(brandId: string, stateType: 'workbook' | 'notebook'): Promise<{ content: string } | undefined>;
  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): Promise<void>;
}

/** Takes the contact out of each brand's notebook in the mirror; returns how many it edited. */
export async function scrubLearningMirror(mirror: LearningMirror, brandIds: readonly string[], keys: readonly string[]): Promise<number> {
  const keySet = new Set(keys);
  let edited = 0;
  for (const brandId of brandIds) {
    const state = await mirror.getLearningState(brandId, 'notebook');
    if (!state) continue;
    const scrub = scrubNotebook(state.content, keySet);
    if (scrub.removed.length === 0) continue;
    await mirror.saveLearningState(brandId, 'notebook', scrub.text);
    edited += 1;
  }
  return edited;
}

function erase(dataDir: string, phone: string, now: number, hooks: { beforeFile?: (name: string) => void; afterApply?: () => void }): ErasureResult {
  const contact = resolveContactKeys(dataDir, phone);
  const keySet = new Set(contact.keys);
  const contactHash = createHash('sha256').update(contact.digits).digest('hex');
  const marker = `erased:${contactHash.slice(0, 16)}`;
  const keep = optedOut(dataDir, contact) ? contact.contactIds : [];
  const files = existingDataFiles(dataDir);
  const plans = files.map((file) => planDataFile(file, contact, keySet, keep));
  const notebooks = notebookPaths(dataDir).flatMap((path) => {
    const scrub = scrubNotebook(readFileSync(path, 'utf8'), keySet);
    return scrub.removed.length > 0 ? [{ path, text: scrub.text }] : [];
  });
  const sessionFiles = sessionFilesOf(dataDir, contact);
  const unclassified = plans.flatMap((plan) => plan.unclassified);
  const resumed = openAuditRow(dataDir, contactHash);
  // Opt-outs alone are not the contact's data to erase: they stay either way.
  const erasable = plans.some((plan) => plan.tables.some(({ entry }) => entry.kind !== 'suppression') || plan.notebooks.length > 0 || plan.cleared.length > 0);
  if (!erasable && notebooks.length === 0 && sessionFiles.length === 0) {
    if (!resumed) throw new Error(`No data found for +${contact.digits}; nothing was erased`);
    // A run stopped after its last change and before its audit row said so.
    checkpointAll(files);
    auditProgress(dataDir, resumed.id, resumed.tally, 'done');
    return { contactHash, ...resumed.tally, unclassified, keys: contact.keys };
  }

  const audit = resumed ?? auditStarted(dataDir, contactHash, now);
  const tally = audit.tally;
  // The directory goes last: until then a rerun still finds the contact's aliases.
  const directory = plans.filter((plan) => plan.file.name === DIRECTORY_NAME);
  for (const plan of plans.filter((item) => item.file.name !== DIRECTORY_NAME)) {
    hooks.beforeFile?.(plan.file.name);
    applyPlan(plan, keySet, marker, now, tally);
    auditProgress(dataDir, audit.id, tally, 'started');
  }
  for (const { path, text } of notebooks) writeAtomically(path, text);
  tally.notebooks += notebooks.length;
  for (const name of sessionFiles) rmSync(join(dataDir, DATA_DIRECTORIES.session.dir, name), { force: true });
  tally.sessionFiles += sessionFiles.length;
  auditProgress(dataDir, audit.id, tally, 'started');
  for (const plan of directory) {
    hooks.beforeFile?.(plan.file.name);
    applyPlan(plan, keySet, marker, now, tally);
  }
  auditProgress(dataDir, audit.id, tally, 'started');
  checkpointAll(files);
  hooks.afterApply?.();
  auditProgress(dataDir, audit.id, tally, 'done');
  return { contactHash, ...tally, unclassified, keys: contact.keys };
}

/** Written beside the target and renamed over it, so a crash never leaves a half-written notebook. */
function writeAtomically(path: string, text: string): void {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}
