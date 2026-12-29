import type { Database } from 'bun:sqlite';
import { isSqlRow, readSqlRow } from './sql-values';
import { DATA_FILES, type DataFileSpec } from '../sqlite/data-files';
import {
  AGENDA_TABLES,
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
  quoted,
} from './sqlite-import-tables';

/** #270: the pre-migration source detectors and assertSourceTables, split out of sqlite-import.ts. */

export const LEGACY_CHAT_DEFAULTS: Readonly<Partial<Record<string, string>>> = {
  conversation_status: "'open'",
  reopen_count: '0',
  lifecycle_version: '0',
};

export function sourceColumns(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query(`PRAGMA table_info(${quoted(tableName)})`).all()
      .map((value) => readSqlRow(value).name)
      .filter((name): name is string => typeof name === 'string'),
  );
}

export function isPreLifecycleSource(db: Database): boolean {
  const columns = sourceColumns(db, 'chats');
  return columns.size > 0 && Object.keys(LEGACY_CHAT_DEFAULTS).every(name => !columns.has(name));
}
export function isPreRuleTraceSource(db: Database): boolean {
  // A source the #321 app never opened records memory.core below version 7
  // (or has no version record at all); version 7 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 7;
}
export function isPreEditDeleteSource(db: Database): boolean {
  // A source the #495 app never opened records memory.core below version 9
  // (or has no version record at all); version 9 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 9;
}
export function isPreGroupAdminSource(db: Database): boolean {
  // A source the #501 app never opened has neither the tables nor their
  // schema version record; a recorded groups.admin version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreGroupAdminActionsSource(db: Database): boolean {
  // A slice-1 source recorded groups.admin v1 but never opened the slice-2
  // tables; a recorded v2 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 2").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreGroupJoinRequestsSource(db: Database): boolean {
  // A slice-1/2 source recorded groups.admin below v3 but never opened the
  // slice-3 queue table; a recorded v3 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 3").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreGroupJoinPoliciesSource(db: Database): boolean {
  // A slice-1/2/3 source recorded groups.admin below v4 but never opened the
  // slice-4 policy table; a recorded v4 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 4").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreDraftOutcomeSource(db: Database): boolean {
  // A source the #297 app never opened records memory.core below version 12
  // (or has no version record at all); version 12 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 12;
}
export function isPreRuleWindowsSource(db: Database): boolean {
  // A source the #321 app never opened records memory.core below version 13
  // (or has no version record at all); version 13 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 13;
}
export function isPreClaimGateTraceSource(db: Database): boolean {
  // Same ledger logic as the rule traces: memory.core below version 14 never had
  // the claim-gate table; version 14 without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 14;
}
export function isPreClaimBackfillSource(db: Database): boolean {
  // Same ledger logic as the claim-gate traces: memory.core below version 15 never
  // had the backfill run ledger; version 15 without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 15;
}
export function isPreMediaDescriptorSource(db: Database): boolean {
  // A source the #579 app never opened records memory.core below version 18
  // (or has no version record at all); version 18 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 18;
}
export function isPreDossierProvenanceSource(db: Database): boolean {
  // A source the #625 app never opened records memory.core below version 19
  // (or has no version record at all); version 19 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 19;
}
export function isPreHistoryCoverageSource(db: Database): boolean {
  // A source the #580 app never opened records memory.core below version 20
  // (or has no version record at all); version 20 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 20;
}
export function isPreOutboundBudgetSource(db: Database): boolean {
  // A source the #257 app never opened has neither the tables nor their
  // schema version record; a recorded version without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.outbound_budget'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreVerificationSource(db: Database): boolean {
  // A source the #493 app never opened has neither the table nor its schema
  // version record; a recorded whatsapp.verification version without the
  // table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'whatsapp.verification'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreStatusSource(db: Database): boolean {
  // A source the #499 app never opened has neither the tables nor their
  // schema version record; a recorded memory.status_posts version without
  // the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.status_posts'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPrePollSource(db: Database): boolean {
  // A source the #497 app never opened has neither the poll tables nor their
  // schema version record; a recorded memory.polls version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.polls'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreLabelLinkSource(db: Database): boolean {
  // A source the #502 app never opened records crm below version 4 (or has
  // no version record at all); version 4 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'crm'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 4;
}
export function isPreCustomFieldSource(db: Database): boolean {
  // A source the #924 app never opened records crm below version 5 (or has
  // no version record at all); version 5 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'crm'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 5;
}
export function isPreChatwootSource(db: Database): boolean {
  // A source the #504 app never opened has neither the bridge tables nor a
  // chatwoot schema version record; a recorded chatwoot version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'chatwoot'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreChatwootDepthSource(db: Database): boolean {
  // A slice-1 source records chatwoot schema version 1; the depth tables
  // arrive with version 2. Version 2 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 2;
}
export function isPreChatwootLiveSource(db: Database): boolean {
  // Live sessions arrive with chatwoot schema version 4; an earlier
  // recorded version without the table is a pre-live source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 4;
}
export function isPreLiveShareSource(db: Database): boolean {
  // Owner share sessions arrive with memory.core version 24; an earlier
  // recorded version without the table is a pre-share source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 24;
}
export function isPreConversationNotesSource(db: Database): boolean {
  // Operator internal notes arrive with memory.core version 26; an earlier
  // recorded version without the table is a pre-notes source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 26;
}
export function isPreGroupAntiForwardSource(db: Database): boolean {
  // Anti-forward flags arrive with memory.core version 28; an earlier
  // recorded version without the table is a pre-flags source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 28;
}
export function isPreContactAgreementsSource(db: Database): boolean {
  // Contact agreements arrive with memory.core version 29; an earlier
  // recorded version without the table is a pre-agreements source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 29;
}
export function isPreAgendaSource(db: Database): boolean {
  // The agenda tables exist only after the owner agenda first ran; a source
  // with no agenda.* schema version record predates it, while a recorded
  // version without its table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store LIKE 'agenda.%'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreOptoutSource(db: Database): boolean {
  // Opt-out events arrive with agenda.reminders v2; a source recorded at
  // v1 (or with no reminder store at all) predates the table, while a v2
  // record without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations WHERE store = 'agenda.reminders'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) < 2;
}
export function isPrePaymentSource(db: Database): boolean {
  // Payment tables arrive with the agenda.payments store; a source whose
  // agenda ran before that store existed has no version record for it,
  // while a recorded version without its tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.payments'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreReminderSource(db: Database): boolean {
  // Reminder tables arrive with the agenda.reminders store; a source whose
  // agenda ran before that store existed has no version record for it,
  // while a recorded version without its tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.reminders'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPrePublicBookingSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.public_booking'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPrePublicWaitlistSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'agenda.public_booking'").get();
  return isSqlRow(row) && Number(Object.values(row)[0] ?? 0) < 2;
}
export function isPreMessageDeliverySource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.message_delivery'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreBookingOffersSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.booking_offers'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreIntegrationDraftSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.manifest_drafts'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreIntegrationVerificationSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.manifest_drafts' AND version >= 2").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreAutoAssignmentSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.assignment'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreIntegrationLifecycleSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.lifecycle'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreExternalMcpSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'mcp.connections'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreInboundWebhookSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'inbound_event_webhooks'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreSettingsAuditSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'settings_audit'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreNoticeSource(db: Database): boolean {
  // A source the #925 app never opened has neither the notice tables nor
  // their schema version record; a recorded operator-notices version
  // without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'operator-notices'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreCallLogSource(db: Database): boolean {
  // A source the #500 app never opened has neither the table nor its schema
  // version record; a recorded calls.log version without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'calls.log'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreMetaFlowSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.meta-flows'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
export function isPreConversationSlaSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 27;
}
export function assertSourceTables(db: Database, filename: string): void {
  const names = db.query("SELECT name FROM sqlite_master WHERE type='table'").all();
  const found = new Set(names.map(value => {
    const { name } = readSqlRow(value);
    if (typeof name !== 'string') throw new Error(`Invalid SQLite table name in ${filename}`);
    return name;
  }));
  const known = new Set(SQLITE_TABLES.filter(t => t.databaseFile === filename).map(t => t.table));
  for (const expected of known) {
    if (expected === 'conversation_lifecycle_events' && !found.has(expected) && isPreLifecycleSource(db)) continue;
    if (CONVERSATION_SLA_TABLES.has(expected) && !found.has(expected) && isPreConversationSlaSource(db)) continue;
    if (META_FLOW_TABLES.has(expected) && !found.has(expected) && isPreMetaFlowSource(db)) continue;
    if (expected === 'call_log' && !found.has(expected) && isPreCallLogSource(db)) continue;
    if (expected === 'rule_traces' && !found.has(expected) && isPreRuleTraceSource(db)) continue;
    if (expected === 'message_edits' && !found.has(expected) && isPreEditDeleteSource(db)) continue;
    if ((expected === 'group_metadata' || expected === 'group_invite_audit') && !found.has(expected) && isPreGroupAdminSource(db)) continue;
    if ((expected === 'group_admin_audit' || expected === 'group_action_approvals') && !found.has(expected) && isPreGroupAdminActionsSource(db)) continue;
    if (expected === 'group_join_requests' && !found.has(expected) && isPreGroupJoinRequestsSource(db)) continue;
    if (expected === 'group_join_policies' && !found.has(expected) && isPreGroupJoinPoliciesSource(db)) continue;
    if (expected === 'draft_outcomes' && !found.has(expected) && isPreDraftOutcomeSource(db)) continue;
    if (expected === 'rule_windows' && !found.has(expected) && isPreRuleWindowsSource(db)) continue;
    if (expected === 'claim_gate_traces' && !found.has(expected) && isPreClaimGateTraceSource(db)) continue;
    if (expected === 'claim_backfill_runs' && !found.has(expected) && isPreClaimBackfillSource(db)) continue;
    if (expected === 'media_descriptors' && !found.has(expected) && isPreMediaDescriptorSource(db)) continue;
    if (expected === 'dossier_fact_audit' && !found.has(expected) && isPreDossierProvenanceSource(db)) continue;
    if (expected === 'history_coverage' && !found.has(expected) && isPreHistoryCoverageSource(db)) continue;
    if (INBOUND_WEBHOOK_TABLES.has(expected) && !found.has(expected) && isPreInboundWebhookSource(db)) continue;
    if (EXTERNAL_MCP_TABLES.has(expected) && !found.has(expected) && isPreExternalMcpSource(db)) continue;
    if (expected.startsWith('outbound_') && !found.has(expected) && isPreOutboundBudgetSource(db)) continue;
    if (expected === 'whatsapp_verification' && !found.has(expected) && isPreVerificationSource(db)) continue;
    if ((expected === 'status_posts' || expected === 'status_post_views') && !found.has(expected) && isPreStatusSource(db)) continue;
    if ((expected === 'polls' || expected === 'poll_votes') && !found.has(expected) && isPrePollSource(db)) continue;
    if (expected === 'crm_label_links' && !found.has(expected) && isPreLabelLinkSource(db)) continue;
    if (expected.startsWith('crm_custom_field') && !found.has(expected) && isPreCustomFieldSource(db)) continue;
    if (expected.startsWith('chatwoot_') && !found.has(expected) && isPreChatwootSource(db)) continue;
    if ((expected === 'chatwoot_media_stage' || expected === 'chatwoot_sync_audit') && !found.has(expected) && isPreChatwootDepthSource(db)) continue;
    if (expected === 'chatwoot_live_sessions' && !found.has(expected) && isPreChatwootLiveSource(db)) continue;
    if (expected === 'live_share_sessions' && !found.has(expected) && isPreLiveShareSource(db)) continue;
    if (expected === 'conversation_notes' && !found.has(expected) && isPreConversationNotesSource(db)) continue;
    if (expected === 'group_anti_forward_flags' && !found.has(expected) && isPreGroupAntiForwardSource(db)) continue;
    if (expected === 'contact_agreements' && !found.has(expected) && isPreContactAgreementsSource(db)) continue;
    if (AGENDA_TABLES.has(expected) && !found.has(expected) && isPreAgendaSource(db)) continue;
    if (REMINDER_TABLES.has(expected) && !found.has(expected) && isPreReminderSource(db)) continue;
    if (expected === 'agenda_reminder_optout_events' && !found.has(expected) && isPreOptoutSource(db)) continue;
    if (PAYMENT_TABLES.has(expected) && !found.has(expected) && isPrePaymentSource(db)) continue;
    if (PUBLIC_BOOKING_TABLES.has(expected) && !found.has(expected) && isPrePublicBookingSource(db)) continue;
    if (PUBLIC_WAITLIST_TABLES.has(expected) && !found.has(expected) && isPrePublicWaitlistSource(db)) continue;
    if (MESSAGE_DELIVERY_TABLES.has(expected) && !found.has(expected) && isPreMessageDeliverySource(db)) continue;
    if (BOOKING_OFFERS_TABLES.has(expected) && !found.has(expected) && isPreBookingOffersSource(db)) continue;
    if (INTEGRATION_DRAFT_TABLES.has(expected) && !found.has(expected) && isPreIntegrationDraftSource(db)) continue;
    if (INTEGRATION_VERIFICATION_TABLES.has(expected) && !found.has(expected) && isPreIntegrationVerificationSource(db)) continue;
    if (INTEGRATION_LIFECYCLE_TABLES.has(expected) && !found.has(expected) && isPreIntegrationLifecycleSource(db)) continue;
    if (SETTINGS_AUDIT_TABLES.has(expected) && !found.has(expected) && isPreSettingsAuditSource(db)) continue;
    if (AUTO_ASSIGNMENT_TABLES.has(expected) && !found.has(expected) && isPreAutoAssignmentSource(db)) continue;
    if ((expected === 'operator_notices' || expected === 'operator_notice_recipients') && !found.has(expected) && isPreNoticeSource(db)) continue;
    if (!found.has(expected)) throw new Error(`Missing expected SQLite table ${filename} / ${expected}`);
  }
  // An import receipt must account for every durable source table, even a
  // newly introduced one that has zero rows. Only SQLite bookkeeping, the schema
  // version record and the rebuildable FTS5 virtual tables/shadow tables are
  // exempt: knowledge_fts (#578: message_search_fts too — the Postgres side
  // rebuilds its vector from messages in migration 009).
  const unknown = [...found].filter(name =>
    !known.has(name) && !name.startsWith('sqlite_') && name !== 'schema_migrations' &&
    !(filename === DATA_FILES.knowledge.file &&
      (name === 'knowledge_fts' || name.startsWith('knowledge_fts_'))) &&
    !(filename === DATA_FILES.main.file &&
      (name === 'message_search_fts' || name.startsWith('message_search_fts_'))) &&
    // #904: TTL cache of read-only Meta Cloud analytics is rebuildable from Graph.
    !(filename === DATA_FILES.main.file && name === 'meta_analytics_cache')
  );
  if (unknown.length) {
    throw new Error(`Unaccounted SQLite tables in ${filename}: ${unknown.toSorted().join(', ')}; extend the PostgreSQL schema and importer before migration`);
  }
}
/** A store's data under its older file name, from the data file registry. */
export const REGISTERED_FILES: readonly DataFileSpec[] = Object.values(DATA_FILES);
export const SOURCE_ALIASES: Record<string, string> = Object.fromEntries(
  REGISTERED_FILES.flatMap((spec) => spec.legacyName ? [[spec.file, spec.legacyName] as const] : [])
);
