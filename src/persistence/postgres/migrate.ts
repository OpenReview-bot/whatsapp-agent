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

const VERSION = 44;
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

const SHAREABLE_SOURCES_SQL = readFileSync(new URL('./migrations/032_shareable_sources.sql', import.meta.url), 'utf8');
const LIVE_LOCATION_SQL = readFileSync(new URL('./migrations/033_live_location.sql', import.meta.url), 'utf8');
const LIVE_SHARE_SESSIONS_SQL = readFileSync(new URL('./migrations/034_live_share_sessions.sql', import.meta.url), 'utf8');
const AUTO_ASSIGNMENT_SQL = readFileSync(new URL('./migrations/042_auto_assignment.sql', import.meta.url), 'utf8');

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
    // Version 11 adds group metadata + invite lifecycle (issue #501 slice 1).
    if (!versions.includes(11)) {
      for (const stmt of getMigrationStatements(GROUP_ADMIN_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [11, Date.now()]);
      applied = true;
    }
    // Version 12 adds the group-admin action audit + confirmations (#501 slice 2).
    if (!versions.includes(12)) {
      for (const stmt of getMigrationStatements(GROUP_ADMIN_ACTIONS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [12, Date.now()]);
      applied = true;
    }
    // Version 13 adds the group join-request queue (#501 slice 3).
    if (!versions.includes(13)) {
      for (const stmt of getMigrationStatements(GROUP_JOIN_REQUESTS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [13, Date.now()]);
      applied = true;
    }
    // Version 14 adds join-request auto-approve/reject policies (#501 slice 4).
    if (!versions.includes(14)) {
      for (const stmt of getMigrationStatements(GROUP_JOIN_POLICIES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [14, Date.now()]);
      applied = true;
    }
    // Version 15 adds the draft outcome labels (issue #297; renumbered from 11 at integration).
    if (!versions.includes(15)) {
      for (const stmt of getMigrationStatements(DRAFT_OUTCOMES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [15, Date.now()]);
      applied = true;
    }
    // Version 16 adds the continuous rule windows (issue #321).
    if (!versions.includes(16)) {
      for (const stmt of getMigrationStatements(RULE_WINDOWS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [16, Date.now()]);
      applied = true;
    }

    // Version 17 adds the per-turn claim-gate traces (issue #320).
    if (!versions.includes(17)) {
      for (const stmt of getMigrationStatements(CLAIM_GATE_TRACES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [17, Date.now()]);
      applied = true;
    }
    // Version 18 adds the claim-gate backfill run ledger (issue #320).
    if (!versions.includes(18)) {
      for (const stmt of getMigrationStatements(CLAIM_BACKFILL_RUNS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [18, Date.now()]);
      applied = true;
    }
    // Version 19 adds Arabic-normalized message search (issue #578).
    if (!versions.includes(19)) {
      for (const stmt of getMigrationStatements(MESSAGE_SEARCH_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [19, Date.now()]);
      applied = true;
    }
    // Version 20 adds the sender index for contact-centric retrieval (issue #582).
    if (!versions.includes(20)) {
      for (const stmt of getMigrationStatements(SENDER_INDEX_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [20, Date.now()]);
      applied = true;
    }
    // Version 21 adds the durable media descriptors (issue #579).
    if (!versions.includes(21)) {
      for (const stmt of getMigrationStatements(MEDIA_DESCRIPTORS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [21, Date.now()]);
      applied = true;
    }
    // Version 22 adds dossier fact provenance (issue #625).
    if (!versions.includes(22)) {
      for (const stmt of getMigrationStatements(DOSSIER_PROVENANCE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [22, Date.now()]);
      applied = true;
    }
    // Version 23 adds the history coverage watermark (issue #580).
    if (!versions.includes(23)) {
      for (const stmt of getMigrationStatements(HISTORY_COVERAGE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [23, Date.now()]);
      applied = true;
    }
    // Version 24 adds the outbound budget tables (issue #257).
    if (!versions.includes(24)) {
      for (const stmt of getMigrationStatements(OUTBOUND_BUDGET_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [24, Date.now()]);
      applied = true;
    }
    // Version 25 adds the onWhatsApp verification cache (issue #493).
    if (!versions.includes(25)) {
      for (const stmt of getMigrationStatements(WHATSAPP_VERIFICATION_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [25, Date.now()]);
      applied = true;
    }
    // Version 26 adds WhatsApp Status posts and their view receipts (#499).
    if (!versions.includes(26)) {
      for (const stmt of getMigrationStatements(STATUS_POSTS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [26, Date.now()]);
      applied = true;
    }
    // Version 27 adds native polls and their votes (issue #497).
    if (!versions.includes(27)) {
      for (const stmt of getMigrationStatements(POLLS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [27, Date.now()]);
      applied = true;
    }
    // Version 28 adds the WhatsApp label to CRM tag links (issue #502).
    if (!versions.includes(28)) {
      for (const stmt of getMigrationStatements(LABEL_LINKS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [28, Date.now()]);
      applied = true;
    }
    // Version 29 adds the Chatwoot bridge tables (issue #504).
    if (!versions.includes(29)) {
      for (const stmt of getMigrationStatements(CHATWOOT_BRIDGE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [29, Date.now()]);
      applied = true;
    }
    // Version 30 adds the Chatwoot depth tables/columns (issue #504).
    if (!versions.includes(30)) {
      for (const stmt of getMigrationStatements(CHATWOOT_DEPTH_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [30, Date.now()]);
    }
    // Version 31 adds the Chatwoot final columns (issue #504).
    if (!versions.includes(31)) {
      for (const stmt of getMigrationStatements(CHATWOOT_FINAL_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [31, Date.now()]);
      applied = true;
    }
    // Version 32 adds shareable-source columns (issue #622).
    if (!versions.includes(32)) {
      for (const stmt of getMigrationStatements(SHAREABLE_SOURCES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [32, Date.now()]);
      applied = true;
    }
    // Version 33 adds live-location state (issue #504).
    if (!versions.includes(33)) {
      for (const stmt of getMigrationStatements(LIVE_LOCATION_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [33, Date.now()]);
    }
    // Version 34 adds owner live-share sessions (issue #504 remainder).
    if (!versions.includes(34)) {
      for (const stmt of getMigrationStatements(LIVE_SHARE_SESSIONS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [34, Date.now()]);
      applied = true;
    }
    // Version 35 adds the appointment agenda tables (issue #461).
    if (!versions.includes(35)) {
      for (const stmt of getMigrationStatements(AGENDA_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [35, Date.now()]);
      applied = true;
    }
    // Version 36 adds public booking pages and visitor bookings (issue #461).
    if (!versions.includes(36)) {
      for (const stmt of getMigrationStatements(AGENDA_PUBLIC_BOOKING_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [36, Date.now()]);
      applied = true;
    }
    // Version 37 adds the in-chat booking offers (issue #461 booking lane; renumbered from 12 at integration).
    if (!versions.includes(37)) {
      for (const stmt of getMigrationStatements(BOOKING_OFFERS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [37, Date.now()]);
      applied = true;
    }
    // Version 38 adds imported integration manifest drafts (issue #221 slice 2).
    if (!versions.includes(38)) {
      for (const stmt of getMigrationStatements(INTEGRATION_DRAFTS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [38, Date.now()]);
      applied = true;
    }
    // Version 39 adds sandbox verification runs of integration drafts (issue #222).
    if (!versions.includes(39)) {
      for (const stmt of getMigrationStatements(INTEGRATION_VERIFICATIONS_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [39, Date.now()]);
      applied = true;
    }
    // Version 40 adds approval, activation and revocation of integration revisions (issue #223).
    if (!versions.includes(40)) {
      for (const stmt of getMigrationStatements(INTEGRATION_LIFECYCLE_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [40, Date.now()]);
      applied = true;
    }
    // Version 41 adds operator internal conversation notes (issue #905).
    if (!versions.includes(41)) {
      for (const stmt of getMigrationStatements(CONVERSATION_NOTES_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [41, Date.now()]);
      applied = true;
    }
    // Version 42 adds auto-assignment strategies and blind pick-next queue state (issue #902).
    if (!versions.includes(42)) {
      for (const stmt of getMigrationStatements(AUTO_ASSIGNMENT_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [42, Date.now()]);
      applied = true;
    }
    // Version 43 adds unified append-only settings audit diffs (issue #903).
    if (!versions.includes(43)) {
      for (const stmt of getMigrationStatements(SETTINGS_AUDIT_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [43, Date.now()]);
      applied = true;
    }
    // Version 44 adds conversation SLA escalation ladder tables (issue #899).
    if (!versions.includes(44)) {
      for (const stmt of getMigrationStatements(CONVERSATION_SLA_SQL)) await tx.unsafe(stmt);
      await tx.unsafe('INSERT INTO wa_agent.schema_migrations(version, applied_at) VALUES ($1, $2)', [44, Date.now()]);
      applied = true;
    }
    return { applied, version: VERSION };
  });
}
