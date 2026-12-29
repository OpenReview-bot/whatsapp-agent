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

const VERSION = 51;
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
const SENDER_INDEX_SQL = readFileSync(new URL('./migrations/020_sender_index.sql', import.meta.url), 'utf8');

const MESSAGE_EDIT_DELETE_SQL = readFileSync(new URL('./migrations/009_message_edit_delete.sql', import.meta.url), 'utf8');
const GROUP_ADMIN_SQL = readFileSync(new URL('./migrations/011_group_admin.sql', import.meta.url), 'utf8');
const GROUP_ADMIN_ACTIONS_SQL = readFileSync(new URL('./migrations/012_group_admin_actions.sql', import.meta.url), 'utf8');
const GROUP_JOIN_REQUESTS_SQL = readFileSync(new URL('./migrations/013_group_join_requests.sql', import.meta.url), 'utf8');
const GROUP_JOIN_POLICIES_SQL = readFileSync(new URL('./migrations/014_group_join_policies.sql', import.meta.url), 'utf8');
const RULE_WINDOWS_SQL = readFileSync(new URL('./migrations/016_rule_windows.sql', import.meta.url), 'utf8');
const CLAIM_GATE_TRACES_SQL = readFileSync(new URL('./migrations/017_claim_gate_traces.sql', import.meta.url), 'utf8');
const CLAIM_BACKFILL_RUNS_SQL = readFileSync(new URL('./migrations/018_claim_backfill_runs.sql', import.meta.url), 'utf8');
const MESSAGE_SEARCH_SQL = readFileSync(new URL('./migrations/019_message_search.sql', import.meta.url), 'utf8');
const MEDIA_DESCRIPTORS_SQL = readFileSync(new URL('./migrations/021_media_descriptors.sql', import.meta.url), 'utf8');
const DOSSIER_PROVENANCE_SQL = readFileSync(new URL('./migrations/022_dossier_fact_provenance.sql', import.meta.url), 'utf8');
const HISTORY_COVERAGE_SQL = readFileSync(new URL('./migrations/023_history_coverage.sql', import.meta.url), 'utf8');
const OUTBOUND_BUDGET_SQL = readFileSync(new URL('./migrations/024_outbound_budget.sql', import.meta.url), 'utf8');
const WHATSAPP_VERIFICATION_SQL = readFileSync(new URL('./migrations/025_whatsapp_verification.sql', import.meta.url), 'utf8');
const STATUS_POSTS_SQL = readFileSync(new URL('./migrations/026_status_posts.sql', import.meta.url), 'utf8');
const POLLS_SQL = readFileSync(new URL('./migrations/027_polls.sql', import.meta.url), 'utf8');
const LABEL_LINKS_SQL = readFileSync(new URL('./migrations/028_label_links.sql', import.meta.url), 'utf8');
const CHATWOOT_BRIDGE_SQL = readFileSync(new URL('./migrations/029_chatwoot_bridge.sql', import.meta.url), 'utf8');
const CHATWOOT_DEPTH_SQL = readFileSync(new URL('./migrations/030_chatwoot_depth.sql', import.meta.url), 'utf8');
const CHATWOOT_FINAL_SQL = readFileSync(new URL('./migrations/031_chatwoot_final.sql', import.meta.url), 'utf8');
const AGENDA_SQL = readFileSync(new URL('./migrations/035_agenda.sql', import.meta.url), 'utf8');
const AGENDA_PUBLIC_BOOKING_SQL = readFileSync(new URL('./migrations/036_agenda_public_booking.sql', import.meta.url), 'utf8');
const BOOKING_OFFERS_SQL = readFileSync(new URL('./migrations/037_agenda_booking_offers.sql', import.meta.url), 'utf8');
const INTEGRATION_DRAFTS_SQL = readFileSync(new URL('./migrations/038_integration_manifest_drafts.sql', import.meta.url), 'utf8');
const INTEGRATION_VERIFICATIONS_SQL = readFileSync(new URL('./migrations/039_integration_verifications.sql', import.meta.url), 'utf8');
const INTEGRATION_LIFECYCLE_SQL = readFileSync(new URL('./migrations/040_integration_lifecycle.sql', import.meta.url), 'utf8');
const CONVERSATION_NOTES_SQL = readFileSync(new URL('./migrations/041_conversation_notes.sql', import.meta.url), 'utf8');
const SETTINGS_AUDIT_SQL = readFileSync(new URL('./migrations/043_settings_audit.sql', import.meta.url), 'utf8');
const CONVERSATION_SLA_SQL = readFileSync(new URL('./migrations/044_conversation_sla.sql', import.meta.url), 'utf8');
const EXTERNAL_MCP_SQL = readFileSync(new URL('./migrations/045_external_mcp_connections.sql', import.meta.url), 'utf8');
const OPERATOR_NOTICES_SQL = readFileSync(new URL('./migrations/048_operator_notices.sql', import.meta.url), 'utf8');
const INBOUND_WEBHOOKS_SQL = readFileSync(new URL('./migrations/046_inbound_event_webhooks.sql', import.meta.url), 'utf8');
const CUSTOM_FIELDS_SQL = readFileSync(new URL('./migrations/047_custom_fields.sql', import.meta.url), 'utf8');
const META_FLOWS_SQL = readFileSync(new URL('./migrations/050_meta_flows.sql', import.meta.url), 'utf8');
const CONTACT_AGREEMENTS_SQL = readFileSync(new URL('./migrations/051_contact_agreements.sql', import.meta.url), 'utf8');

const SHAREABLE_SOURCES_SQL = readFileSync(new URL('./migrations/032_shareable_sources.sql', import.meta.url), 'utf8');
const LIVE_LOCATION_SQL = readFileSync(new URL('./migrations/033_live_location.sql', import.meta.url), 'utf8');
const LIVE_SHARE_SESSIONS_SQL = readFileSync(new URL('./migrations/034_live_share_sessions.sql', import.meta.url), 'utf8');
const AUTO_ASSIGNMENT_SQL = readFileSync(new URL('./migrations/042_auto_assignment.sql', import.meta.url), 'utf8');
const GROUP_ANTI_FORWARD_SQL = readFileSync(new URL('./migrations/049_group_anti_forward_flags.sql', import.meta.url), 'utf8');

const DRAFT_OUTCOMES_SQL = readFileSync(new URL('./migrations/015_draft_outcomes.sql', import.meta.url), 'utf8');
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
    ...getMigrationStatements(GROUP_ADMIN_SQL),
    ...getMigrationStatements(GROUP_ADMIN_ACTIONS_SQL),
    ...getMigrationStatements(GROUP_JOIN_REQUESTS_SQL),
    ...getMigrationStatements(GROUP_JOIN_POLICIES_SQL),
    ...getMigrationStatements(DRAFT_OUTCOMES_SQL),
    ...getMigrationStatements(RULE_WINDOWS_SQL),
    ...getMigrationStatements(CLAIM_GATE_TRACES_SQL),
    ...getMigrationStatements(CLAIM_BACKFILL_RUNS_SQL),
    ...getMigrationStatements(MESSAGE_SEARCH_SQL),
    ...getMigrationStatements(SENDER_INDEX_SQL),
    ...getMigrationStatements(MEDIA_DESCRIPTORS_SQL),
    ...getMigrationStatements(DOSSIER_PROVENANCE_SQL),
    ...getMigrationStatements(HISTORY_COVERAGE_SQL),
    ...getMigrationStatements(OUTBOUND_BUDGET_SQL),
    ...getMigrationStatements(WHATSAPP_VERIFICATION_SQL),
    ...getMigrationStatements(STATUS_POSTS_SQL),
    ...getMigrationStatements(POLLS_SQL),
    ...getMigrationStatements(LABEL_LINKS_SQL),
    ...getMigrationStatements(CHATWOOT_BRIDGE_SQL),
    ...getMigrationStatements(CHATWOOT_DEPTH_SQL),
    ...getMigrationStatements(CHATWOOT_FINAL_SQL),
    ...getMigrationStatements(SHAREABLE_SOURCES_SQL),
    ...getMigrationStatements(LIVE_LOCATION_SQL),
    ...getMigrationStatements(LIVE_SHARE_SESSIONS_SQL),
    ...getMigrationStatements(AGENDA_SQL),
    ...getMigrationStatements(AGENDA_PUBLIC_BOOKING_SQL),
    ...getMigrationStatements(BOOKING_OFFERS_SQL),
    ...getMigrationStatements(INTEGRATION_DRAFTS_SQL),
    ...getMigrationStatements(INTEGRATION_VERIFICATIONS_SQL),
    ...getMigrationStatements(INTEGRATION_LIFECYCLE_SQL),
    ...getMigrationStatements(CONVERSATION_NOTES_SQL),
    ...getMigrationStatements(AUTO_ASSIGNMENT_SQL),
    ...getMigrationStatements(SETTINGS_AUDIT_SQL),
    ...getMigrationStatements(CONVERSATION_SLA_SQL),
    ...getMigrationStatements(EXTERNAL_MCP_SQL),
    ...getMigrationStatements(OPERATOR_NOTICES_SQL),
    ...getMigrationStatements(GROUP_ANTI_FORWARD_SQL),
    ...getMigrationStatements(INBOUND_WEBHOOKS_SQL),
    ...getMigrationStatements(CUSTOM_FIELDS_SQL),
    ...getMigrationStatements(META_FLOWS_SQL),
    ...getMigrationStatements(CONTACT_AGREEMENTS_SQL),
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

const VERSIONED_MIGRATIONS: ReadonlyArray<{ version: number; sql: string; marksApplied?: boolean }> = [
  { version: 2, sql: LEARNING_SQL },
  { version: 3, sql: WEBHOOK_ARCHIVE_SQL },
  { version: 4, sql: IDEMPOTENCY_SQL },
  { version: 5, sql: TRANSPORT_HEALTH_SQL },
  { version: 6, sql: CONVERSATION_LIFECYCLE_SQL },
  { version: 7, sql: CALL_LOG_SQL },
  { version: 8, sql: RULE_TRACES_SQL },
  { version: 9, sql: MESSAGE_EDIT_DELETE_SQL },
  { version: 10, sql: CHAT_LIST_DISCOVERY_SQL },
  { version: 11, sql: GROUP_ADMIN_SQL },
  { version: 12, sql: GROUP_ADMIN_ACTIONS_SQL },
  { version: 13, sql: GROUP_JOIN_REQUESTS_SQL },
  { version: 14, sql: GROUP_JOIN_POLICIES_SQL },
  { version: 15, sql: DRAFT_OUTCOMES_SQL },
  { version: 16, sql: RULE_WINDOWS_SQL },
  { version: 17, sql: CLAIM_GATE_TRACES_SQL },
  { version: 18, sql: CLAIM_BACKFILL_RUNS_SQL },
  { version: 19, sql: MESSAGE_SEARCH_SQL },
  { version: 20, sql: SENDER_INDEX_SQL },
  { version: 21, sql: MEDIA_DESCRIPTORS_SQL },
  { version: 22, sql: DOSSIER_PROVENANCE_SQL },
  { version: 23, sql: HISTORY_COVERAGE_SQL },
  { version: 24, sql: OUTBOUND_BUDGET_SQL },
  { version: 25, sql: WHATSAPP_VERIFICATION_SQL },
  { version: 26, sql: STATUS_POSTS_SQL },
  { version: 27, sql: POLLS_SQL },
  { version: 28, sql: LABEL_LINKS_SQL },
  { version: 29, sql: CHATWOOT_BRIDGE_SQL },
  { version: 30, sql: CHATWOOT_DEPTH_SQL, marksApplied: false },
  { version: 31, sql: CHATWOOT_FINAL_SQL },
  { version: 32, sql: SHAREABLE_SOURCES_SQL },
  { version: 33, sql: LIVE_LOCATION_SQL, marksApplied: false },
  { version: 34, sql: LIVE_SHARE_SESSIONS_SQL },
  { version: 35, sql: AGENDA_SQL },
  { version: 36, sql: AGENDA_PUBLIC_BOOKING_SQL },
  { version: 37, sql: BOOKING_OFFERS_SQL },
  { version: 38, sql: INTEGRATION_DRAFTS_SQL },
  { version: 39, sql: INTEGRATION_VERIFICATIONS_SQL },
  { version: 40, sql: INTEGRATION_LIFECYCLE_SQL },
  { version: 41, sql: CONVERSATION_NOTES_SQL },
  { version: 42, sql: AUTO_ASSIGNMENT_SQL },
  { version: 43, sql: SETTINGS_AUDIT_SQL },
  { version: 44, sql: CONVERSATION_SLA_SQL },
  { version: 45, sql: EXTERNAL_MCP_SQL },
  { version: 46, sql: INBOUND_WEBHOOKS_SQL },
  { version: 47, sql: CUSTOM_FIELDS_SQL },
  { version: 48, sql: OPERATOR_NOTICES_SQL },
  { version: 49, sql: GROUP_ANTI_FORWARD_SQL },
  { version: 50, sql: META_FLOWS_SQL },
  { version: 51, sql: CONTACT_AGREEMENTS_SQL },
];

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
    for (const migration of VERSIONED_MIGRATIONS) {
      if (versions.includes(migration.version)) continue;
      for (const stmt of getMigrationStatements(migration.sql)) await tx.unsafe(stmt);
      await tx.unsafe(
        'INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)',
        [migration.version, Date.now()],
      );
      if (migration.marksApplied !== false) applied = true;
    }
    return { applied, version: VERSION };
  });
}
