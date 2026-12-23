import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openReadOnlyDatabase } from '../sqlite/datastore';
import { DATA_DIRECTORIES, DATA_FILE_IDS, type DataFileId, existingDataFilePath } from '../sqlite/data-files';
import { type ContactColumn, type ExclusiveNeighbors, inventoryEntry, type ParentLink, type TableEntry } from './inventory';
import type { ContactKeys } from './data-subject';

/** #270: contact key resolution and the per-table row matchers used by export and erasure, split out of data-subject.ts. */

export const MIN_DIGITS = 7;
export const MAX_DIGITS = 15;
export const DIRECTORY_FILE: DataFileId = 'contactIdentity';
export const SESSION_GUARD = '.wa-session-owner';

/** Digits of a phone number typed with spaces, dashes, brackets, a + or a leading 00. */
export function phoneDigits(input: string): string {
  const compact = input.trim().replaceAll(/[\s().-]/g, '');
  const digits = compact.startsWith('+') ? compact.slice(1) : compact.startsWith('00') ? compact.slice(2) : compact;
  if (!/^[1-9]\d+$/.test(digits) || digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) {
    throw new Error(`"${input}" is not a phone number with its country code; give it like +201001234567`);
  }
  return digits;
}

export function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(',');
}

export function tableNames(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

export function columnNames(db: Database, table: string): Set<string> {
  return new Set(db.query<{ name: string }, []>(`PRAGMA table_info("${table}")`).all().map((row) => row.name));
}

/** The merges the directory itself trusts: verified by the owner or the provider, and still active. */
export const VERIFIED_MERGE = [
  'active = 1',
  "verification_source IN ('owner_verified', 'provider_verified')",
  "typeof(verified_at) = 'integer'",
].join(' AND ');

/** Every contact id joined to these by verified merges, the same way the directory finds a contact's root. */
export function mergedContacts(db: Database, start: readonly string[]): string[] {
  const found = new Set(start);
  let frontier = [...start];
  while (frontier.length > 0) {
    const rows = db
      .query<{ a: string; b: string }, string[]>(
        `SELECT primary_contact_id AS a, related_contact_id AS b FROM identity_merges WHERE ${VERIFIED_MERGE} AND (primary_contact_id IN (${placeholders(frontier)}) OR related_contact_id IN (${placeholders(frontier)}))`
      )
      .all(...frontier, ...frontier);
    frontier = rows.flatMap((row) => [row.a, row.b]).filter((id) => !found.has(id));
    for (const id of frontier) found.add(id);
  }
  return [...found];
}

export interface DirectoryKeys {
  readonly contactIds: string[];
  readonly aliases: string[];
}

/** Directory aliases and contact ids linked to any of the number's own JIDs, across verified merges. */
export function directoryKeys(dataDir: string, jids: readonly string[]): DirectoryKeys {
  const none: DirectoryKeys = { contactIds: [], aliases: [] };
  const path = existingDataFilePath(DIRECTORY_FILE, dataDir);
  if (!existsSync(path)) return none;
  const db = openReadOnlyDatabase(path);
  try {
    if (!tableNames(db).includes('identity_aliases')) return none;
    const contactIds = db
      .query<{ contact_id: string }, string[]>(`SELECT DISTINCT contact_id FROM identity_aliases WHERE jid IN (${placeholders(jids)})`)
      .all(...jids)
      .map((row) => row.contact_id);
    if (contactIds.length === 0) return none;
    const component = tableNames(db).includes('identity_merges') ? mergedContacts(db, contactIds) : contactIds;
    const aliases = db
      .query<{ jid: string }, string[]>(`SELECT DISTINCT jid FROM identity_aliases WHERE contact_id IN (${placeholders(component)})`)
      .all(...component)
      .map((row) => row.jid);
    return { contactIds: component, aliases };
  } finally {
    db.close();
  }
}

export function resolveContactKeys(dataDir: string, phone: string): ContactKeys {
  const digits = phoneDigits(phone);
  const jids = [`${digits}@s.whatsapp.net`, `${digits}@c.us`];
  const directory = directoryKeys(dataDir, jids);
  const keys = new Set([digits, `+${digits}`, ...jids, ...directory.contactIds, ...directory.aliases]);
  return { digits, keys: [...keys], contactIds: directory.contactIds };
}

/** A SQL condition and its values for the rows of one table that point at the contact. */
export interface Match {
  readonly sql: string;
  readonly values: string[];
}

export function joinMatches(parts: readonly Match[]): Match | undefined {
  if (parts.length === 0) return undefined;
  return { sql: parts.map((part) => `(${part.sql})`).join(' OR '), values: parts.flatMap((part) => part.values) };
}

/** The phone column with formatting stripped, so "+20 (100) 000-0001" compares as digits. */
export function digitsOf(column: string): string {
  const stripped = ['+', ' ', '-', '(', ')', '.'].reduce((expression, symbol) => `replace(${expression}, '${symbol}', '')`, `"${column}"`);
  return `(CASE WHEN ${stripped} LIKE '00%' THEN substr(${stripped}, 3) ELSE ${stripped} END)`;
}

export function columnMatch(columns: readonly ContactColumn[], present: Set<string>, contact: ContactKeys): Match[] {
  return columns
    .filter((column) => present.has(column.name))
    .map((column) =>
      column.phone
        ? { sql: `${digitsOf(column.name)} = ?`, values: [contact.digits] }
        : { sql: `"${column.name}" IN (${placeholders(contact.keys)})`, values: [...contact.keys] }
    );
}

/** A table's own rows for the contact, by its contact columns only. */
export function ownMatch(db: Database, table: string, tables: Set<string>, contact: ContactKeys): Match | undefined {
  const entry = inventoryEntry(table);
  if (!tables.has(table) || entry?.kind !== 'contact' || !entry.columns) return undefined;
  return joinMatches(columnMatch(entry.columns, columnNames(db, table), contact));
}

export function parentMatch(db: Database, link: ParentLink, present: Set<string>, tables: Set<string>, contact: ContactKeys): Match[] {
  const parent = ownMatch(db, link.parent, tables, contact);
  if (!parent) return [];
  const brand = link.brandColumn !== undefined && present.has(link.brandColumn) ? link.brandColumn : undefined;
  return link.columns
    .filter((column) => present.has(column))
    .map((column) => ({
      sql: brand
        ? `("${brand}", "${column}") IN (SELECT "${brand}", "${link.parentKey}" FROM "${link.parent}" WHERE ${parent.sql})`
        : `"${column}" IN (SELECT "${link.parentKey}" FROM "${link.parent}" WHERE ${parent.sql})`,
      values: parent.values,
    }));
}

/**
 * Rows linked to the contact's own rows through the edge table, in the same brand. `exclusive`
 * links to nothing else and goes with the contact; `shared` is also linked to someone else, so it
 * stays with the contact's words cleared.
 */
export function neighborMatches(db: Database, table: string, neighbors: ExclusiveNeighbors, tables: Set<string>, contact: ContactKeys) {
  const own = ownMatch(db, table, tables, contact);
  if (!own || !tables.has(neighbors.edges)) return undefined;
  const [from, to] = neighbors.ends;
  const { edges, key, brandColumn: brand } = neighbors;
  const row = `("${brand}", "${key}")`;
  const core = `SELECT "${brand}", "${key}" FROM "${table}" WHERE ${own.sql}`;
  const linked = `SELECT "${brand}", "${to}" FROM "${edges}" WHERE ("${brand}", "${from}") IN (${core}) UNION SELECT "${brand}", "${from}" FROM "${edges}" WHERE ("${brand}", "${to}") IN (${core})`;
  const elsewhere = `SELECT "${brand}", "${to}" FROM "${edges}" WHERE ("${brand}", "${from}") NOT IN (${core}) UNION SELECT "${brand}", "${from}" FROM "${edges}" WHERE ("${brand}", "${to}") NOT IN (${core})`;
  const values = [...own.values, ...own.values, ...own.values, ...own.values];
  return {
    exclusive: { sql: `${row} IN (${linked}) AND ${row} NOT IN (${elsewhere})`, values },
    shared: { sql: `${row} IN (${linked}) AND ${row} IN (${elsewhere}) AND NOT (${own.sql})`, values: [...values, ...own.values] },
  };
}

export function tableMatch(db: Database, table: string, entry: TableEntry, tables: Set<string>, contact: ContactKeys, keep: readonly string[]): Match | undefined {
  if (entry.kind === 'team' || entry.kind === 'none' || entry.kind === 'notebook') return undefined;
  const present = columnNames(db, table);
  const parts = [...columnMatch(entry.columns ?? [], present, contact)];
  if (entry.kind === 'contact') {
    parts.push(...(entry.via ?? []).flatMap((link) => parentMatch(db, link, present, tables, contact)));
    const neighbors = entry.neighbors ? neighborMatches(db, table, entry.neighbors, tables, contact) : undefined;
    if (neighbors) parts.push(neighbors.exclusive);
  }
  const match = joinMatches(parts);
  const kept = entry.kind === 'contact' ? (entry.keepWhenOptedOut ?? []).filter((column) => present.has(column)) : [];
  if (!match || keep.length === 0 || kept.length === 0) return match;
  const spared = kept.map((column) => `"${column}" IN (${placeholders(keep)})`).join(' OR ');
  return { sql: `(${match.sql}) AND NOT (${spared})`, values: [...match.values, ...kept.flatMap(() => keep)] };
}

export interface DataFileHandle {
  readonly name: string;
  readonly path: string;
}

/** Every data file that exists, with the contact directory last: its aliases find the contact. */
export function existingDataFiles(dataDir: string): DataFileHandle[] {
  const ordered = [...DATA_FILE_IDS.filter((id) => id !== DIRECTORY_FILE), DIRECTORY_FILE];
  return ordered
    .map((id) => existingDataFilePath(id, dataDir))
    .filter((path) => existsSync(path))
    .map((path) => ({ name: basename(path), path }));
}

/** The user part of every JID key, plus the digits: the tokens Baileys puts in session file names. */
export function sessionTokens(contact: ContactKeys): Set<string> {
  const tokens = new Set([contact.digits]);
  for (const key of contact.keys) {
    const at = key.indexOf('@');
    if (at > 0) tokens.add(key.slice(0, at));
  }
  return tokens;
}

/**
 * Baileys names a per-contact key file `<kind>-<address>.json`. Only these kinds hold a contact's
 * keys; pre-keys and app state are the account's own, whatever number their id happens to be.
 */
export const PER_CONTACT_SESSION_FILES = ['session-', 'device-list-', 'lid-mapping-', 'sender-key-'];

export function sessionFilesOf(dataDir: string, contact: ContactKeys): string[] {
  const dir = join(dataDir, DATA_DIRECTORIES.session.dir);
  if (!existsSync(dir)) return [];
  const tokens = sessionTokens(contact);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== SESSION_GUARD)
    .map((entry) => entry.name)
    .filter((name) => {
      const kind = PER_CONTACT_SESSION_FILES.find((prefix) => name.startsWith(prefix) && !name.startsWith(`${prefix}memory-`));
      if (!kind) return false;
      const address = name.slice(kind.length).replace(/\.json$/, '');
      return address.split(/[._:@-]+/).some((part) => tokens.has(part));
    })
    .toSorted();
}
