import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPgClient, migratePostgres, type PgClient, type PgTransaction } from './migrate';
import { isSqlRow, readPgInteger, readSqlRow } from './sql-values';
import { openReadOnlyDatabase } from '../sqlite/datastore';
import {
  AGENDA_TABLES,
  ALLOWED_TABLES,
  AUTO_ASSIGNMENT_TABLES,
  BOOKING_OFFERS_TABLES,
  CONVERSATION_SLA_TABLES,
  META_FLOW_TABLES,
  EXTERNAL_MCP_TABLES,
  INBOUND_WEBHOOK_TABLES,
  INTEGRATION_DRAFT_TABLES,
  INTEGRATION_LIFECYCLE_TABLES,
  INTEGRATION_VERIFICATION_TABLES,
  SETTINGS_AUDIT_TABLES,
  MESSAGE_DELIVERY_TABLES,
  PAYMENT_TABLES,
  PUBLIC_BOOKING_TABLES,
  PUBLIC_WAITLIST_TABLES,
  REMINDER_TABLES,
  SQLITE_TABLES,
  type TableSpec,
  quoted,
} from './sqlite-import-tables';
import {
  LEGACY_CHAT_DEFAULTS,
  SOURCE_ALIASES,
  assertSourceTables,
  isPreAgendaSource,
  isPreAutoAssignmentSource,
  isPreBookingOffersSource,
  isPreCallLogSource,
  isPreChatwootDepthSource,
  isPreChatwootLiveSource,
  isPreChatwootSource,
  isPreClaimBackfillSource,
  isPreClaimGateTraceSource,
  isPreConversationNotesSource,
  isPreConversationSlaSource,
  isPreGroupAntiForwardSource,
  isPreContactAgreementsSource,
  isPreMetaFlowSource,
  isPreDossierProvenanceSource,
  isPreDraftOutcomeSource,
  isPreEditDeleteSource,
  isPreGroupAdminActionsSource,
  isPreGroupAdminSource,
  isPreGroupJoinPoliciesSource,
  isPreGroupJoinRequestsSource,
  isPreHistoryCoverageSource,
  isPreIntegrationDraftSource,
  isPreIntegrationLifecycleSource,
  isPreExternalMcpSource,
  isPreInboundWebhookSource,
  isPreIntegrationVerificationSource,
  isPreSettingsAuditSource,
  isPreCustomFieldSource,
  isPreLabelLinkSource,
  isPreLifecycleSource,
  isPreLiveShareSource,
  isPreMediaDescriptorSource,
  isPreMessageDeliverySource,
  isPreNoticeSource,
  isPreOptoutSource,
  isPreOutboundBudgetSource,
  isPrePaymentSource,
  isPrePollSource,
  isPrePublicBookingSource,
  isPrePublicWaitlistSource,
  isPreReminderSource,
  isPreRuleTraceSource,
  isPreRuleWindowsSource,
  isPreStatusSource,
  isPreVerificationSource,
  sourceColumns,
} from './sqlite-import-source-checks';
export { SQLITE_TABLES } from './sqlite-import-tables';

export interface ImportManifest {
  dataDir: string;
  legacyBrand: string;
  sources: { file: string; actualFile: string; exists: boolean }[];
  tables: { table: string; count: number; sha256: string }[];
}
export interface ImportResult { applied: boolean; fingerprint: string; manifest: ImportManifest }

function requireBrand(brand: string): void {
  const hasControlChar = Array.from(brand).some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (!brand || brand.length > 128 || hasControlChar || brand.trim() !== brand) {
    throw new Error('Explicit valid --legacy-brand is required for legacy conversations');
  }
}
function columnNames(spec: TableSpec): string[] {
  return spec.addLegacyBrand ? ['brand_id', ...spec.columns] : [...spec.columns];
}
function numericSafe(value: unknown): unknown {
  // #504: BLOB/BYTEA values (staged media) normalize to base64 so the
  // SQLite source digest and the PostgreSQL read-back digest compare the
  // same bytes regardless of the driver's binary representation.
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (typeof value === 'bigint') {
    const converted = Number(value);
    if (!Number.isSafeInteger(converted)) throw new Error('Unsafe integer in database; aborting import');
    return converted;
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error('Unsafe integer in database; aborting import');
  }
  return value;
}
const NUMERIC_COLUMNS: Record<string, readonly string[]> = {
  chats: ['unread_count','last_timestamp','is_group','status_changed_at','resolved_at','reopened_at','reopen_count','lifecycle_version','first_inbound_at','first_response_at','first_human_response_at'],
  conversation_lifecycle_events: ['created_at'],
  conversation_sla_settings: ['id','enabled','pickup_target_minutes','first_response_target_minutes','resolution_target_minutes','escalation_target_minutes','escalation_step_minutes','expiry_target_minutes','max_escalations','max_notifications_per_cycle','working_start_hour','working_end_hour','auto_resume_autopilot','auto_resume_kill_switch','updated_at'],
  conversation_sla_state: ['started_at','anchor_message_at','last_human_reply_at','pickup_due_at','first_response_due_at','resolution_due_at','escalation_due_at','expiry_due_at','picked_up_at','first_responded_at','resolved_at','escalation_count','last_escalated_at','last_notified_at','auto_resumed_at','updated_at'],
  conversation_sla_notifications: ['created_at'],
  meta_flows: ['structure_valid','last_synced_at','missing_since'],
  meta_flow_sync_state: ['id','last_sync_at','last_sync_complete','flow_count','last_error_at'],
  meta_flow_submissions: ['field_count','dropped_fields','received_at'],
  messages: ['timestamp','is_from_me','edited_at','edit_count','deleted_at'],
  message_edits: ['edited_at','created_at'],
  contact_dossiers: ['updated_at'],
  dossier_fact_audit: ['created_at'],
  drafts: ['confidence','created_at'],
  rule_traces: ['created_at'],
  draft_outcomes: ['model_confidence','min_confidence','edit_ratio','reply_latency_ms','decided_at','created_at'],
  rule_windows: ['turns_remaining','continuous_turns','last_fired_at','updated_at'],
  claim_backfill_runs: ['dry_run','started_at','finished_at','batch_size','done'],
  media_descriptors: ['size_bytes','width','height','duration_seconds','view_once','cached_bytes','last_access_at','created_at','updated_at'],
  history_coverage: ['oldest_message_at','newest_message_at','message_count','last_sync_at','backfill_anchor_at','backfill_batches','backfill_fetched','backfill_updated_at'],
  contact_memories: ['created_at'],
  brand_sources: ['retired'],
  brand_source_versions: ['current','last_checked'],
  knowledge_chunks: ['id'],
  integration_manifest_drafts: ['revision','blocked','created_at','superseded_at'],
  integration_draft_verifications: ['started_at','finished_at'],
  integration_revisions: ['revision','approved_at','activated_at','revoked_at'],
  integration_audit: ['at'],
  settings_audit_log: ['created_at'],
  agent_workflows: ['created_at','updated_at'],
  agent_tool_runs: ['created_at','updated_at'],
  brand_sheet_connectors: ['enabled','updated_at'],
  customer_facts: ['confidence','verified_at','expires_at'],
  customer_cases: ['updated_at'],
  engagement_triggers: ['due_at','updated_at'],
  engagement_optouts: ['created_at'],
  agent_evaluations: ['resolved','supported','created_at'],
  idempotency_receipts: ['status_code','reserved_at','created_at','expires_at'],
  transport_health: ['id','state_changed_at','last_inbound_at','last_receipt_at','alert_active_since','alert_episode_started_at'],
  transport_recycle_attempts: ['attempted_at'],
  call_log: ['is_video','is_group','offered_at','updated_at','accepted_at','ended_at','fallback_at'],
  group_metadata: ['announce','restrict','member_add_mode','join_approval_mode','ephemeral_duration','participant_count','invite_generation','invite_updated_at','fetched_at','updated_at'],
  group_invite_audit: ['id','created_at'],
  group_admin_audit: ['id','created_at'],
  group_action_approvals: ['created_at','expires_at','consumed_at'],
  group_join_requests: ['generation','requested_at','first_seen_at','last_seen_at','decided_at','claim_generation','claimed_at'],
  group_join_policies: ['enabled','auto_reject_denylist','max_auto_decisions_per_hour','auto_approve_delay_ms','revision','updated_at'],
  outbound_accounts: ['first_seen_at'],
  outbound_events: ['recorded_at'],
  outbound_signals: ['recorded_at'],
  outbound_inbound_replies: ['recorded_at'],
  outbound_pause: ['paused_at'],
  outbound_refusals: ['recorded_at'],
  whatsapp_verification: ['checked_at','expires_at','check_count','last_attempt_at','consecutive_failures','updated_at'],
  status_posts: ['font','scheduled_at','posted_at','expires_at','audience_count','revision','claim_expires_at','dispatch_started_at','created_at','updated_at'],
  status_post_views: ['delivered_at','viewed_at'],
  polls: ['selectable_count','created_at','expires_at','closed_at','undecryptable_votes','invalid_votes'],
  poll_votes: ['voted_at_ms','updated_at'],
  crm_label_links: ['updated_at'],
  crm_custom_fields: ['required','position','archived_at','created_at','updated_at'],
  crm_custom_field_values: ['updated_at'],
  crm_custom_field_events: ['created_at'],
  chatwoot_settings: ['enabled','account_id','inbox_id','default_agent_id','media_mirror','labels_sync','assignment_sync','status_sync','group_mirror','lid_mirror','snooze_sync','updated_at'],
  chatwoot_bridge_state: ['paused_at','last_sync_at','bot_sender_id','updated_at'],
  chatwoot_mappings: ['contact_id','conversation_id','inbox_id','snooze_until','created_at','updated_at'],
  chatwoot_message_map: ['chatwoot_message_id','created_at'],
  chatwoot_outbox: ['attempt_count','next_attempt_at','claim_until','enqueued_at','delivered_at','updated_at'],
  chatwoot_inbound: ['conversation_id','chatwoot_message_id','received_at','processed_at'],
  chatwoot_media_stage: ['byte_size','created_at','expires_at'],
  chatwoot_sync_audit: ['created_at'],
  chatwoot_live_sessions: ['last_sequence','mirrored_latitude','mirrored_longitude','last_latitude','last_longitude','last_mirrored_at','last_update_at','started_at','expires_at','ended_at','updated_at'],
  live_share_sessions: ['duration_seconds','started_at','expires_at','ended_at','last_sequence','last_client_sequence','last_latitude','last_longitude','last_sent_latitude','last_sent_longitude','last_sent_at','last_update_at','created_at','updated_at'],
  conversation_notes: ['created_at','updated_at'],
  group_anti_forward_flags: ['server_message_id','resolved_at','created_at'],
  contact_agreements: ['created_at','closed_at'],
  assignment_settings: ['updated_at'],
  assignment_roster_state: ['last_assigned_at','opted_out','updated_at'],
  assignment_queue_tickets: ['created_at'],
  mcp_connections: ['enabled','timeout_ms','connect_timeout_ms','created_at','updated_at'],
  mcp_oauth_state: ['updated_at'],
  mcp_chat_tool_overrides: ['updated_at'],
  webhook_endpoints: ['enabled','created_at','updated_at'],
  outbound_event_queue: ['scheduled_at','attempts','created_at','sent_at']
};
function pgField(spec: TableSpec, column: string, value: unknown): unknown {
  if (typeof value === 'string' && NUMERIC_COLUMNS[spec.table]?.includes(column)) {
    const number = Number(value);
    if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
      throw new Error(`Unsafe numeric value from PostgreSQL in ${spec.table}.${column}`);
    }
    return number;
  }
  return numericSafe(value);
}
function hashRow(hash: ReturnType<typeof createHash>, values: unknown[]): void {
  hash.update(JSON.stringify(values.map(numericSafe)) + '\n');
}
function sourceValues(spec: TableSpec, row: Record<string, unknown>, brand: string): unknown[] {
  return columnNames(spec).map(col => col === 'brand_id' && spec.addLegacyBrand ? brand : numericSafe(row[col]));
}
// #504 depth: a slice-1 (chatwoot v1) source lacks the depth columns; the
// PG columns are NOT NULL, so the import supplies the same defaults the
// SQLite migration would have written.
const CHATWOOT_DEPTH_DEFAULTS: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>> = {
  chatwoot_settings: {
    default_agent_id: '0', agent_map_json: "'{}'",
    media_mirror: '1', labels_sync: '1', assignment_sync: '1', status_sync: '1',
    // #504 final: a pre-final source lacks the routing/toggle columns.
    inbox_routes_json: "'[]'", group_mirror: '0', lid_mirror: '1', snooze_sync: '1',
  },
  // #504 remainder: a pre-direction source mirrors only incoming shares.
  chatwoot_live_sessions: { direction: "'incoming'" },
};
function* getSourceRows(db: Database, spec: TableSpec): Iterable<Record<string, unknown>> {
  if (!ALLOWED_TABLES.has(spec.table)) {
    throw new Error(`Table not allowed: ${spec.table}`);
  }
  const existing = sourceColumns(db, spec.table);
  if (spec.table === 'conversation_lifecycle_events' && existing.size === 0 && isPreLifecycleSource(db)) return;
  if (CONVERSATION_SLA_TABLES.has(spec.table) && existing.size === 0 && isPreConversationSlaSource(db)) return;
  if (META_FLOW_TABLES.has(spec.table) && existing.size === 0 && isPreMetaFlowSource(db)) return;
  if (spec.table === 'call_log' && existing.size === 0 && isPreCallLogSource(db)) return;
  if (spec.table === 'rule_traces' && existing.size === 0 && isPreRuleTraceSource(db)) return;
  if (spec.table === 'message_edits' && existing.size === 0 && isPreEditDeleteSource(db)) return;
  if ((spec.table === 'group_metadata' || spec.table === 'group_invite_audit') && existing.size === 0 && isPreGroupAdminSource(db)) return;
  if ((spec.table === 'group_admin_audit' || spec.table === 'group_action_approvals') && existing.size === 0 && isPreGroupAdminActionsSource(db)) return;
  if (spec.table === 'group_join_requests' && existing.size === 0 && isPreGroupJoinRequestsSource(db)) return;
  if (spec.table === 'group_join_policies' && existing.size === 0 && isPreGroupJoinPoliciesSource(db)) return;
  if (spec.table === 'draft_outcomes' && existing.size === 0 && isPreDraftOutcomeSource(db)) return;
  if (spec.table === 'rule_windows' && existing.size === 0 && isPreRuleWindowsSource(db)) return;
  if (spec.table === 'claim_gate_traces' && existing.size === 0 && isPreClaimGateTraceSource(db)) return;
  if (spec.table === 'claim_backfill_runs' && existing.size === 0 && isPreClaimBackfillSource(db)) return;
  if (spec.table === 'media_descriptors' && existing.size === 0 && isPreMediaDescriptorSource(db)) return;
  if (spec.table === 'dossier_fact_audit' && existing.size === 0 && isPreDossierProvenanceSource(db)) return;
  if (spec.table === 'history_coverage' && existing.size === 0 && isPreHistoryCoverageSource(db)) return;
  if (INBOUND_WEBHOOK_TABLES.has(spec.table) && existing.size === 0 && isPreInboundWebhookSource(db)) return;
  if (EXTERNAL_MCP_TABLES.has(spec.table) && existing.size === 0 && isPreExternalMcpSource(db)) return;
  if (spec.table.startsWith('outbound_') && existing.size === 0 && isPreOutboundBudgetSource(db)) return;
  if (spec.table === 'whatsapp_verification' && existing.size === 0 && isPreVerificationSource(db)) return;
  if ((spec.table === 'status_posts' || spec.table === 'status_post_views') && existing.size === 0 && isPreStatusSource(db)) return;
  if ((spec.table === 'polls' || spec.table === 'poll_votes') && existing.size === 0 && isPrePollSource(db)) return;
  if (spec.table === 'crm_label_links' && existing.size === 0 && isPreLabelLinkSource(db)) return;
  if (spec.table.startsWith('crm_custom_field') && existing.size === 0 && isPreCustomFieldSource(db)) return;
  if (spec.table.startsWith('chatwoot_') && existing.size === 0 && isPreChatwootSource(db)) return;
  if ((spec.table === 'chatwoot_media_stage' || spec.table === 'chatwoot_sync_audit') && existing.size === 0 && isPreChatwootDepthSource(db)) return;
  if (spec.table === 'chatwoot_live_sessions' && existing.size === 0 && isPreChatwootLiveSource(db)) return;
  if (spec.table === 'live_share_sessions' && existing.size === 0 && isPreLiveShareSource(db)) return;
  if (spec.table === 'conversation_notes' && existing.size === 0 && isPreConversationNotesSource(db)) return;
  if (spec.table === 'group_anti_forward_flags' && existing.size === 0 && isPreGroupAntiForwardSource(db)) return;
  if (spec.table === 'contact_agreements' && existing.size === 0 && isPreContactAgreementsSource(db)) return;
  if (AGENDA_TABLES.has(spec.table) && existing.size === 0 && isPreAgendaSource(db)) return;
  if (REMINDER_TABLES.has(spec.table) && existing.size === 0 && isPreReminderSource(db)) return;
  if (spec.table === 'agenda_reminder_optout_events' && existing.size === 0 && isPreOptoutSource(db)) return;
  if (PAYMENT_TABLES.has(spec.table) && existing.size === 0 && isPrePaymentSource(db)) return;
  if (PUBLIC_BOOKING_TABLES.has(spec.table) && existing.size === 0 && isPrePublicBookingSource(db)) return;
  if (PUBLIC_WAITLIST_TABLES.has(spec.table) && existing.size === 0 && isPrePublicWaitlistSource(db)) return;
  if (MESSAGE_DELIVERY_TABLES.has(spec.table) && existing.size === 0 && isPreMessageDeliverySource(db)) return;
  if (BOOKING_OFFERS_TABLES.has(spec.table) && existing.size === 0 && isPreBookingOffersSource(db)) return;
  if (INTEGRATION_DRAFT_TABLES.has(spec.table) && existing.size === 0 && isPreIntegrationDraftSource(db)) return;
  if (INTEGRATION_VERIFICATION_TABLES.has(spec.table) && existing.size === 0 && isPreIntegrationVerificationSource(db)) return;
  if (INTEGRATION_LIFECYCLE_TABLES.has(spec.table) && existing.size === 0 && isPreIntegrationLifecycleSource(db)) return;
  if (SETTINGS_AUDIT_TABLES.has(spec.table) && existing.size === 0 && isPreSettingsAuditSource(db)) return;
  if (AUTO_ASSIGNMENT_TABLES.has(spec.table) && existing.size === 0 && isPreAutoAssignmentSource(db)) return;
  if ((spec.table === 'operator_notices' || spec.table === 'operator_notice_recipients') && existing.size === 0 && isPreNoticeSource(db)) return;
  const columns = spec.columns.map((col) => {
    if (existing.has(col)) return quoted(col);
    // Pre-v4 reminder sources have no kind column: every legacy row is a
    // reminder (test rows arrive with v4), so default instead of NULL.
    const fallback = spec.table === 'chats' ? LEGACY_CHAT_DEFAULTS[col]
      : CHATWOOT_DEPTH_DEFAULTS[spec.table]?.[col] !== undefined ? CHATWOOT_DEPTH_DEFAULTS[spec.table]?.[col]
      : spec.table === 'agenda_reminder_deliveries' && col === 'kind' ? "'reminder'"
      // Pre-deposit payment sources lack the split columns: full-amount
      // rows carry zero balance/attempts/refunded, never NULL.
      : spec.table === 'agenda_payments' &&
        (col === 'balance_minor' || col === 'balance_attempts' || col === 'refunded_minor') ? '0'
      : undefined;
    return `${fallback ?? 'NULL'} AS ${quoted(col)}`;
  }).join(', ');
  const keys = spec.primaryKey.map(quoted).join(', ');
  const selectQuery = `SELECT ${columns} FROM ${quoted(spec.table)} ORDER BY ${keys}`;
  for (const row of db.query(selectQuery).iterate()) yield readSqlRow(row);
}
function sourceTableDigest(db: Database, spec: TableSpec, brand: string): { count: number; sha256: string } {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of getSourceRows(db, spec)) {
    hashRow(hash, sourceValues(spec, row, brand));
    count++;
  }
  return { count, sha256: hash.digest('hex') };
}
function openReadonly(dataDir: string, filename: string): Database {
  const sourcePath = join(dataDir, filename);
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new Error(`SQLite source disappeared: ${filename}`);
  }
  const db = openReadOnlyDatabase(sourcePath);
  const check = db.query('PRAGMA quick_check').get();
  if (!isSqlRow(check) || Object.values(check)[0] !== 'ok') {
    db.close();
    throw new Error(`SQLite integrity check failed: ${filename}`);
  }
  const violations = db.query('PRAGMA foreign_key_check').all();
  if (violations.length) {
    db.close();
    throw new Error(`SQLite foreign key check failed: ${filename}`);
  }
  return db;
}
function resolveSource(dataDir: string, file: string): ImportManifest['sources'][number] {
  const alias = SOURCE_ALIASES[file];
  const canonicalExists = existsSync(join(dataDir, file));
  const aliasExists = Boolean(alias && existsSync(join(dataDir, alias)));
  if (canonicalExists && aliasExists) {
    throw new Error(`Ambiguous SQLite sources: both ${file} and ${alias} exist; inspect and consolidate them before migration`);
  }
  const actualFile = alias && aliasExists ? alias : file;
  return {file, actualFile, exists: canonicalExists || aliasExists};
}
export function inspectSqliteSources({ dataDir, legacyBrand }: {dataDir: string; legacyBrand: string}): ImportManifest {
  requireBrand(legacyBrand);
  const directory = resolve(dataDir);
  const files = [...new Set(SQLITE_TABLES.map(t => t.databaseFile))];
  const knownFilenames = new Set([...files, ...Object.values(SOURCE_ALIASES)]);
  const unknownFiles = readdirSync(directory).filter(filename =>
    /\.(?:db|sqlite)$/i.test(filename) && !knownFilenames.has(filename)
  );
  if (unknownFiles.length) {
    throw new Error(`Unaccounted SQLite source files: ${unknownFiles.toSorted().join(', ')}; extend the importer before migration`);
  }
  const sources = files.map(file => resolveSource(directory, file));
  if (!sources.some(source => source.exists)) throw new Error('No existing SQLite source databases found');
  const summaries: ImportManifest['tables'] = [];
  for (const source of sources) {
    if (!source.exists) {
      for (const spec of SQLITE_TABLES.filter(t => t.databaseFile === source.file)) {
        summaries.push({table: spec.table, count: 0, sha256: createHash('sha256').digest('hex')});
      }
      continue;
    }
    const db = openReadonly(directory, source.actualFile);
    try {
      db.run('BEGIN');
      assertSourceTables(db, source.file);
      for (const spec of SQLITE_TABLES.filter(t => t.databaseFile === source.file)) {
        summaries.push({table: spec.table, ...sourceTableDigest(db, spec, legacyBrand)});
      }
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  return { dataDir: directory, legacyBrand, sources, tables: summaries };
}
export function getImportFingerprint(manifest: ImportManifest, maxDepth = 1): string {
  if (maxDepth < 1) return '';
  // A fingerprint must be portable between directories on different hosts.
  return createHash('sha256').update(JSON.stringify({
    brand: manifest.legacyBrand,
    sources: manifest.sources,
    tables: manifest.tables
  })).digest('hex');
}
function sameTableDigests(a: ImportManifest, b: ImportManifest): boolean {
  return getImportFingerprint(a) === getImportFingerprint(b);
}
async function targetDigest(tx: PgTransaction, spec: TableSpec): Promise<{count: number; sha256: string}> {
  const cols = columnNames(spec).map(quoted).join(', ');
  const keys = [...(spec.addLegacyBrand ? ['brand_id'] : []), ...spec.primaryKey];
  // SQLite default BINARY comparison follows UTF-8 byte order; PostgreSQL's
  // "C" collation keeps the same ordering for deterministic fingerprints.
  const order = keys.map(key => NUMERIC_COLUMNS[spec.table]?.includes(key)
    ? quoted(key) : `${quoted(key)} COLLATE "C"`).join(', ');
  const hash = createHash('sha256');
  let count = 0;
  let cursor: unknown[] | undefined;
  const PAGE = 250;
  while (true) {
    const params = cursor ? [...cursor, PAGE] : [PAGE];
    const where = cursor
      ? `WHERE (${order}) > (${cursor.map((_, i) => '$' + (i + 1)).join(', ')}) `
      : '';
    const rows = await tx.unsafe(
      `SELECT ${cols} FROM wa_agent.${quoted(spec.table)} ${where}ORDER BY ${order} LIMIT $${params.length}`,
      params
    );
    for (const row of rows) {
      hashRow(hash, columnNames(spec).map(name => pgField(spec, name, row[name])));
      count++;
    }
    if (rows.length < PAGE) break;
    const lastRow = rows[rows.length - 1];
    if (!lastRow) break;
    cursor = keys.map(key => lastRow[key]);
  }
  return { count, sha256: hash.digest('hex') };
}
async function writeSource(tx: PgTransaction, spec: TableSpec, dataDir: string, brand: string, filename: string): Promise<void> {
  const db = openReadonly(dataDir, filename);
  try {
    db.run('BEGIN');
    const columns = columnNames(spec);
    const batch: unknown[][] = [];
    const insertBatch = async () => {
      if (!batch.length) return;
      const placeholders: string[] = [];
      const params: unknown[] = [];
      for (const row of batch) {
        placeholders.push('(' + row.map(value => {
          params.push(value);
          return '$' + params.length;
        }).join(', ') + ')');
      }
      await tx.unsafe(
        `INSERT INTO wa_agent.${quoted(spec.table)} (${columns.map(quoted).join(', ')}) VALUES ${placeholders.join(', ')}`,
        params
      );
      batch.length = 0;
    };
    for (const row of getSourceRows(db, spec)) {
      // Digests compare base64 (numericSafe); the INSERT binds real bytes
      // for BYTEA columns so PostgreSQL stores the media, not its encoding.
      const values = sourceValues(spec, row, brand).map((value, index) =>
        spec.table === 'chatwoot_media_stage' && columns[index] === 'bytes' && typeof value === 'string'
          ? Buffer.from(value, 'base64')
          : value);
      batch.push(values);
      if (batch.length === 100) await insertBatch();
    }
    await insertBatch();
    db.run('COMMIT');
  } catch (error) {
    db.run('ROLLBACK');
    throw error;
  } finally { db.close(); }
}
export async function importSqliteToPostgres(options: {
  dataDir: string; legacyBrand: string; apply: boolean; client?: PgClient; databaseUrl?: string;
}): Promise<ImportResult> {
  const manifest = inspectSqliteSources(options);
  const fingerprint = getImportFingerprint(manifest);
  if (!options.apply) return {applied: false, fingerprint, manifest};
  const client = options.client ?? createPgClient(options.databaseUrl ?? process.env.DATABASE_URL ?? '');
  const ownsClient = !options.client;
  try {
    await migratePostgres(client);
    await client.begin(async tx => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(20261106, 2)');
      const previous = await tx.unsafe('SELECT fingerprint FROM wa_agent.data_imports LIMIT 1');
      if (previous.length) throw new Error('Target already contains a data import; refusing to overwrite');
      for (const spec of SQLITE_TABLES) {
        const rows = await tx.unsafe(`SELECT COUNT(*) AS count FROM wa_agent.${quoted(spec.table)}`);
        if (readPgInteger(rows[0]?.count, 'count') !== 0) {
          throw new Error(`Target table ${spec.table} is not empty; refusing to overwrite`);
        }
      }
      for (const spec of SQLITE_TABLES) {
        const source = manifest.sources.find(s => s.file === spec.databaseFile);
        if (source?.exists) {
          await writeSource(tx, spec, manifest.dataDir, manifest.legacyBrand, source.actualFile);
        }
      }
      // Explicit IDs were imported into an identity column; advance its next value.
      await tx.unsafe(`SELECT setval(pg_get_serial_sequence('wa_agent.knowledge_chunks', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM wa_agent.knowledge_chunks), 0), 1), true)`);
      const after = inspectSqliteSources(options);
      if (!sameTableDigests(manifest, after)) {
        throw new Error('SQLite sources changed during import; stop all writers and retry');
      }
      for (const expected of manifest.tables) {
        const spec = SQLITE_TABLES.find(t => t.table === expected.table);
        if (!spec) throw new Error(`Unknown SQLite table spec: ${expected.table}`);
        const actual = await targetDigest(tx, spec);
        if (actual.count !== expected.count || actual.sha256 !== expected.sha256) {
          throw new Error(`PostgreSQL verification mismatch for ${expected.table}`);
        }
      }
      await tx.unsafe(
        'INSERT INTO wa_agent.data_imports(fingerprint, legacy_brand_id, manifest_json, imported_at) VALUES ($1,$2,$3,$4)',
        [fingerprint, manifest.legacyBrand, JSON.stringify({sources:manifest.sources,tables:manifest.tables}), Date.now()]
      );
    });
    return {applied: true, fingerprint, manifest};
  } finally {
    if (ownsClient) await client.close?.();
  }
}
