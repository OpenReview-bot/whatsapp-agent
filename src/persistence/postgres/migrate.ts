import { SQL } from 'bun';
import { readFileSync } from 'node:fs';
import { readPgInteger, readSqlRows } from './sql-values';

export interface PgTransaction {
  unsafe(statement: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}
export interface PgClient {
  begin<T>(callback: (tx: PgTransaction) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

const VERSION = 15;
const INITIAL_SQL = readFileSync(new URL('./migrations/001_initial.sql', import.meta.url), 'utf8');
const LEARNING_SQL = readFileSync(new URL('./migrations/002_learning_memory.sql', import.meta.url), 'utf8');
const WEBHOOK_ARCHIVE_SQL = readFileSync(new URL('./migrations/003_webhook_archive.sql', import.meta.url), 'utf8');
const IDEMPOTENCY_SQL = readFileSync(new URL('./migrations/004_idempotency_receipts.sql', import.meta.url), 'utf8');

const TRANSPORT_HEALTH_SQL = readFileSync(new URL('./migrations/005_transport_health.sql', import.meta.url), 'utf8');

const CONVERSATION_LIFECYCLE_SQL = readFileSync(new URL('./migrations/006_conversation_lifecycle.sql', import.meta.url), 'utf8');

const CALL_LOG_SQL = readFileSync(new URL('./migrations/007_call_log.sql', import.meta.url), 'utf8');
const RULE_TRACES_SQL = readFileSync(new URL('./migrations/008_rule_traces.sql', import.meta.url), 'utf8');
const CHAT_LIST_DISCOVERY_SQL = readFileSync(new URL('./migrations/009_chat_list_discovery.sql', import.meta.url), 'utf8');
// Version 12 follows the #578 message-search lane (11); merge order keeps it ahead of this one.
const SENDER_INDEX_SQL = readFileSync(new URL('./migrations/012_sender_index.sql', import.meta.url), 'utf8');

const MESSAGE_EDIT_DELETE_SQL = readFileSync(new URL('./migrations/009_message_edit_delete.sql', import.meta.url), 'utf8');
const MESSAGE_SEARCH_SQL = readFileSync(new URL('./migrations/011_message_search.sql', import.meta.url), 'utf8');
const MEDIA_DESCRIPTORS_SQL = readFileSync(new URL('./migrations/013_media_descriptors.sql', import.meta.url), 'utf8');
const DOSSIER_PROVENANCE_SQL = readFileSync(new URL('./migrations/014_dossier_fact_provenance.sql', import.meta.url), 'utf8');

const HISTORY_COVERAGE_SQL = readFileSync(new URL('./migrations/015_history_coverage.sql', import.meta.url), 'utf8');

export function getMigrationStatements(sql: string = INITIAL_SQL): string[] {
  // The versioned DDL deliberately has no procedural blocks or embedded semicolons.
  const withoutComments = sql.split(/\r?\n/)
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n');
  return withoutComments.split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
}

/** Every version's statements, in application order. */
export function getAllMigrationStatements(): string[] {
  return [
    ...getMigrationStatements(INITIAL_SQL),
    ...getMigrationStatements(LEARNING_SQL),
    ...getMigrationStatements(WEBHOOK_ARCHIVE_SQL),
    ...getMigrationStatements(IDEMPOTENCY_SQL),
    ...getMigrationStatements(TRANSPORT_HEALTH_SQL),
    ...getMigrationStatements(CONVERSATION_LIFECYCLE_SQL),
    ...getMigrationStatements(CALL_LOG_SQL),
    ...getMigrationStatements(RULE_TRACES_SQL),
    ...getMigrationStatements(MESSAGE_EDIT_DELETE_SQL),
    ...getMigrationStatements(CHAT_LIST_DISCOVERY_SQL),
    ...getMigrationStatements(MESSAGE_SEARCH_SQL),
    ...getMigrationStatements(SENDER_INDEX_SQL),
    ...getMigrationStatements(MEDIA_DESCRIPTORS_SQL),
    ...getMigrationStatements(DOSSIER_PROVENANCE_SQL),
    ...getMigrationStatements(HISTORY_COVERAGE_SQL),
  ];
}

export function createPgClient(url: string): PgClient {
  if (!/^postgres(?:ql)?:\/\//i.test(url)) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection string');
  }
  const sql = new SQL(url);
  return {
    begin: callback => sql.begin(tx => callback({
      unsafe: async (statement, params) => readSqlRows(await tx.unsafe(statement, params))
    })),
    close: () => sql.close()
  };
}

export async function migratePostgres(client: PgClient): Promise<{ applied: boolean; version: number }> {
  return client.begin(async tx => {
    await tx.unsafe('SELECT pg_advisory_xact_lock(20261106, 1)');
    const statements = getMigrationStatements();
    // A fresh target needs its own migration ledger before version lookup.
    for (const stmt of statements.slice(0, 3)) await tx.unsafe(stmt);
    const versions = (await tx.unsafe('SELECT version FROM wa_agent.schema_migrations ORDER BY version DESC'))
      .map(row => readPgInteger(row.version, 'version'));
    if (versions.some(version => version > VERSION)) {
      throw new Error('Database schema is newer than this application');
    }
    let applied = false;
    if (!versions.includes(1)) {
      for (const stmt of statements.slice(3)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [1, Date.now()]);
      applied = true;
    }
    // Version 2 adds the learning tables used by PostgresLearningStore.
    if (!versions.includes(2)) {
      for (const stmt of getMigrationStatements(LEARNING_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [2, Date.now()]);
      applied = true;
    }
    // Version 3 adds the durable raw inbound archive (issue #450).
    if (!versions.includes(3)) {
      for (const stmt of getMigrationStatements(WEBHOOK_ARCHIVE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [3, Date.now()]);
      applied = true;
    }
    if (!versions.includes(4)) {
      for (const stmt of getMigrationStatements(IDEMPOTENCY_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [4, Date.now()]);
      applied = true;
    }
    if (!versions.includes(5)) {
      for (const stmt of getMigrationStatements(TRANSPORT_HEALTH_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [5, Date.now()]);
      applied = true;
    }
    if (!versions.includes(6)) {
      for (const stmt of getMigrationStatements(CONVERSATION_LIFECYCLE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [6, Date.now()]);
      applied = true;
    }
    // Version 7 adds the inbound call log (issue #500).
    if (!versions.includes(7)) {
      for (const stmt of getMigrationStatements(CALL_LOG_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [7, Date.now()]);
      applied = true;
    }
    // Version 8 adds the per-turn rule traces (issue #321).
    if (!versions.includes(8)) {
      for (const stmt of getMigrationStatements(RULE_TRACES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [8, Date.now()]);
      applied = true;
    }
    // Version 9 adds message edit/delete awareness (issue #495).
    if (!versions.includes(9)) {
      for (const stmt of getMigrationStatements(MESSAGE_EDIT_DELETE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [9, Date.now()]);
      applied = true;
    }
    // Version 10 adds chat-list discovery keys (issue #585).
    if (!versions.includes(10)) {
      for (const stmt of getMigrationStatements(CHAT_LIST_DISCOVERY_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [10, Date.now()]);
      applied = true;
    }
    // Version 11 adds Arabic-normalized message search (issue #578).
    if (!versions.includes(11)) {
      for (const stmt of getMigrationStatements(MESSAGE_SEARCH_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [11, Date.now()]);
      applied = true;
    }
    // Version 12 adds the sender index for contact-centric retrieval (issue #582).
    if (!versions.includes(12)) {
      for (const stmt of getMigrationStatements(SENDER_INDEX_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [12, Date.now()]);
      applied = true;
    }
    // Version 13 adds the durable media descriptors (issue #579).
    if (!versions.includes(13)) {
      for (const stmt of getMigrationStatements(MEDIA_DESCRIPTORS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [13, Date.now()]);
      applied = true;
    }
    // Version 14 adds dossier fact provenance (issue #625).
    if (!versions.includes(14)) {
      for (const stmt of getMigrationStatements(DOSSIER_PROVENANCE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [14, Date.now()]);
      applied = true;
    }
    // Version 15 adds the history coverage watermark (issue #580).
    if (!versions.includes(15)) {
      for (const stmt of getMigrationStatements(HISTORY_COVERAGE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [15, Date.now()]);
      applied = true;
    }
    return { applied, version: VERSION };
  });
}
