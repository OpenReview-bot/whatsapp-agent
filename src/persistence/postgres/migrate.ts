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

const VERSION = 18;
const INITIAL_SQL = readFileSync(new URL('./migrations/001_initial.sql', import.meta.url), 'utf8');
const LEARNING_SQL = readFileSync(new URL('./migrations/002_learning_memory.sql', import.meta.url), 'utf8');
const WEBHOOK_ARCHIVE_SQL = readFileSync(new URL('./migrations/003_webhook_archive.sql', import.meta.url), 'utf8');
const IDEMPOTENCY_SQL = readFileSync(new URL('./migrations/004_idempotency_receipts.sql', import.meta.url), 'utf8');

const TRANSPORT_HEALTH_SQL = readFileSync(new URL('./migrations/005_transport_health.sql', import.meta.url), 'utf8');

const CONVERSATION_LIFECYCLE_SQL = readFileSync(new URL('./migrations/006_conversation_lifecycle.sql', import.meta.url), 'utf8');

const CALL_LOG_SQL = readFileSync(new URL('./migrations/007_call_log.sql', import.meta.url), 'utf8');
const RULE_TRACES_SQL = readFileSync(new URL('./migrations/008_rule_traces.sql', import.meta.url), 'utf8');
const CHAT_LIST_DISCOVERY_SQL = readFileSync(new URL('./migrations/009_chat_list_discovery.sql', import.meta.url), 'utf8');

const MESSAGE_EDIT_DELETE_SQL = readFileSync(new URL('./migrations/009_message_edit_delete.sql', import.meta.url), 'utf8');
const CHATWOOT_BRIDGE_SQL = readFileSync(new URL('./migrations/013_chatwoot_bridge.sql', import.meta.url), 'utf8');
const CHATWOOT_DEPTH_SQL = readFileSync(new URL('./migrations/014_chatwoot_depth.sql', import.meta.url), 'utf8');
const CHATWOOT_FINAL_SQL = readFileSync(new URL('./migrations/015_chatwoot_final.sql', import.meta.url), 'utf8');

const SHAREABLE_SOURCES_SQL = readFileSync(new URL('./migrations/016_shareable_sources.sql', import.meta.url), 'utf8');
const LIVE_LOCATION_SQL = readFileSync(new URL('./migrations/017_live_location.sql', import.meta.url), 'utf8');
const LIVE_SHARE_SESSIONS_SQL = readFileSync(new URL('./migrations/018_live_share_sessions.sql', import.meta.url), 'utf8');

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
    ...getMigrationStatements(CHATWOOT_BRIDGE_SQL),
    ...getMigrationStatements(CHATWOOT_DEPTH_SQL),
    ...getMigrationStatements(CHATWOOT_FINAL_SQL),
    ...getMigrationStatements(SHAREABLE_SOURCES_SQL),
    ...getMigrationStatements(LIVE_LOCATION_SQL),
    ...getMigrationStatements(LIVE_SHARE_SESSIONS_SQL),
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
    // Version 13 adds the Chatwoot bridge tables (issue #504); versions 11-12 are claimed by sibling stacks (#690 draft outcomes, #645 group admin).
    if (!versions.includes(13)) {
      for (const stmt of getMigrationStatements(CHATWOOT_BRIDGE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [13, Date.now()]);
      applied = true;
    }
    // Version 14 adds the Chatwoot depth tables/columns (issue #504).
    if (!versions.includes(14)) {
      for (const stmt of getMigrationStatements(CHATWOOT_DEPTH_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [14, Date.now()]);
    }
    // Version 15 adds the Chatwoot final columns (issue #504).
    if (!versions.includes(15)) {
      for (const stmt of getMigrationStatements(CHATWOOT_FINAL_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [15, Date.now()]);
      applied = true;
    }
    // Version 16 adds shareable-source columns (issue #622).
    if (!versions.includes(16)) {
      for (const stmt of getMigrationStatements(SHAREABLE_SOURCES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [16, Date.now()]);
      applied = true;
    }
    // Version 17 adds live-location state (issue #504).
    if (!versions.includes(17)) {
      for (const stmt of getMigrationStatements(LIVE_LOCATION_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [17, Date.now()]);
    }
    // Version 18 adds owner live-share sessions (issue #504 remainder).
    if (!versions.includes(18)) {
      for (const stmt of getMigrationStatements(LIVE_SHARE_SESSIONS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [18, Date.now()]);
      applied = true;
    }
    return { applied, version: VERSION };
  });
}
