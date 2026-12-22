import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPgClient, migratePostgres, type PgClient, type PgTransaction } from './migrate';
import { isSqlRow, readPgInteger, readSqlRow } from './sql-values';
import { openReadOnlyDatabase } from '../sqlite/datastore';
import { DATA_FILES, type DataFileId, type DataFileSpec } from '../sqlite/data-files';

interface TableSpec {
  databaseFile: string;
  table: string;
  columns: readonly string[];
  primaryKey: readonly string[];
  addLegacyBrand?: boolean;
}
const table = (
  file: DataFileId, name: string, columns: string[], primaryKey: string[], addLegacyBrand = false
): TableSpec => ({ databaseFile: DATA_FILES[file].file, table: name, columns, primaryKey, addLegacyBrand });

export const SQLITE_TABLES: readonly TableSpec[] = [
  table('main', 'chats',
    ['id','name','phone_number','unread_count','last_message','last_timestamp','is_group','agent_mode','avatar_url','group_policy',
      'conversation_status','assignee','status_changed_at','resolved_at','reopened_at','reopen_count','lifecycle_version',
      'first_inbound_at','first_response_at','first_response_kind','first_human_response_at'], ['id'], true),
  table('main', 'conversation_lifecycle_events',
    ['id','chat_id','kind','from_status','to_status','assignee','actor','created_at'], ['id'], true),
  table('main', 'messages',
    ['id','chat_id','sender','sender_name','text','timestamp','is_from_me','type','reply_to_id','quoted_json','reactions_json','transcription','status','edited_at','edit_count','deleted_at','provenance','media_kind','media_mimetype','media_file_name','media_size_bytes','duration_seconds','waveform_present','location_json','contact_json','live_location_json'], ['id'], true),
  table('main', 'message_edits',
    ['id','chat_id','message_id','kind','previous_text','new_text','actor','edited_at','created_at'], ['id'], true),
  table('main', 'contact_dossiers',
    ['chat_id','name','phone','stage','facts_json','commitments_json','facts_meta_json','commitments_meta_json','preferred_tone','notes','updated_at'], ['chat_id'], true),
  table('main', 'dossier_fact_audit',
    ['id','chat_id','record_id','kind','action','detail_json','created_at'], ['id'], true),
  table('main', 'drafts',
    ['id','chat_id','incoming_message_id','incoming_text','proposed_reply','reasoning','confidence','status','created_at','intent','gate_json','poll_json','share_selection'], ['id'], true),
  table('main', 'contact_memories',
    ['id','brand_id','jid','content','created_at'], ['id']),
  table('main', 'webhook_archive',
    ['id','dedupe_key','provider','received_at','signature_valid','status','attempts','replay_count','dropped_count','last_error','reason_code','raw_body','truncated','headers_json','historical','next_attempt_at','processed_at','updated_at'], ['id'], true),
  table('main', 'webhook_archive_contacts',
    ['archive_id','chat_id'], ['archive_id','chat_id'], true),
  table('knowledge', 'brand_sources',
    ['source_id','brand_id','type','locator','authority','locale','retired'], ['source_id']),
  table('knowledge', 'brand_source_versions',
    ['version_id','source_id','hash','current','last_checked'], ['version_id']),
  table('knowledge', 'knowledge_chunks',
    ['id','source_id','version_id','content','location','embedding_json'], ['id']),
  table('actions', 'agent_workflows',
    ['workflow_id','brand_id','contact_id','goal','state','created_at','updated_at'], ['workflow_id']),
  table('actions', 'agent_tool_runs',
    ['brand_id','key','workflow_id','tool_name','input_hash','status','output_json','created_at','updated_at'], ['brand_id','key']),
  table('connectors', 'brand_sheet_connectors',
    ['brand_id','sheet_id','gid','enabled','updated_at'], ['brand_id']),
  table('customers', 'customer_facts',
    ['brand_id','contact_id','key','value','source_message_id','confidence','verified_at','expires_at'], ['brand_id','contact_id','key']),
  table('customers', 'customer_cases',
    ['case_id','brand_id','contact_id','intent','source_message_id','status','provider_receipt_id','updated_at'], ['case_id']),
  table('followups', 'engagement_triggers',
    ['trigger_id','brand_id','contact_id','reason','due_at','source_workflow_id','consent_ref','template_ref','status','receipt_id','updated_at'], ['trigger_id']),
  table('followups', 'engagement_optouts',
    ['brand_id','contact_id','created_at'], ['brand_id','contact_id']),
  table('quality', 'agent_evaluations',
    ['brand_id','scenario_id','intent','resolved','supported','missing_source','question_hash','created_at'], ['brand_id','scenario_id']),
  // #454: receipts migrate with the data so the 24h replay window survives
  // the cutover instead of re-executing writes clients already made.
  table('main', 'idempotency_receipts',
    ['scope','idempotency_key','request_hash','state','status_code','response_json','chat_id','reserved_at','created_at','expires_at'],
    ['scope','idempotency_key']),
  // #451: durable watchdog state migrates with the main store so the recycle
  // cap and alert dedupe survive a move to PostgreSQL.
  table('main', 'transport_health',
    ['id','state','state_changed_at','last_inbound_at','last_receipt_at','alert_active_since','alert_episode_started_at'], ['id']),
  table('main', 'transport_recycle_attempts',
    ['id','attempted_at','reason'], ['id']),
  // #500: the call log migrates with the main store so call history and
  // fallback cooldowns survive the cutover.
  table('main', 'call_log',
    ['call_id','chat_id','caller_jid','direction','is_video','is_group','status','offered_at','updated_at',
      'accepted_at','ended_at','reject_outcome','reject_error','fallback_outcome','fallback_reason',
      'fallback_intent_id','fallback_at'], ['call_id'], true),
  // #321: per-turn rule traces migrate with the main store so the dashboard
  // keeps showing which rules produced each sent reply after the cutover.
  table('main', 'rule_traces',
    ['inbound_message_id','chat_id','trace_json','created_at'], ['inbound_message_id'], true),
  // #501 slice 1: group snapshots and the invite audit migrate with the main
  // store so the invite generation fence survives the cutover.
  table('main', 'group_metadata',
    ['group_id','subject','description','owner_jid','announce','restrict','member_add_mode',
      'join_approval_mode','ephemeral_duration','participant_count','participants_json','self_role',
      'invite_code','invite_generation','invite_updated_at','fetched_at','updated_at'], ['group_id'], true),
  table('main', 'group_invite_audit',
    ['id','group_id','action','outcome','target_chat_id','intent_id','created_at'], ['id'], true),
  // #501 slice 2: mutation audit and pending confirmations migrate too, so
  // the audit trail and an in-flight owner confirmation survive the cutover.
  table('main', 'group_admin_audit',
    ['id','group_id','action','outcome','targets_json','detail','created_at'], ['id'], true),
  table('main', 'group_action_approvals',
    ['token_hash','group_id','action','payload_digest','payload_json','created_at','expires_at','consumed_at'], ['token_hash'], true),
  // #501 slice 3: the join-request queue migrates too, so pending requests,
  // generations, and decision claims survive the cutover.
  table('main', 'group_join_requests',
    ['group_id','participant_jid','participant_lid','method','status','source','generation',
      'requested_at','first_seen_at','last_seen_at','decided_at','decision_action','decided_by','last_error',
      'claim_action','claim_generation','claimed_at'], ['group_id','participant_jid'], true),
  // #501 slice 4: auto-policies migrate too, so an enabled policy (and its
  // revision) keeps governing the queue after the cutover.
  table('main', 'group_join_policies',
    ['group_id','enabled','auto_approve','auto_reject_denylist','approve_allowlist_json',
      'reject_denylist_json','approve_methods_json','max_auto_decisions_per_hour',
      'auto_approve_delay_ms','revision','updated_at','updated_by'], ['group_id'], true),
  // #297: draft outcome labels migrate with the main store so gate calibration
  // history survives the cutover. The SQLite rows already carry brand_id.
  table('main', 'draft_outcomes',
    ['id','dedupe_key','decision_key','draft_id','brand_id','chat_id','inbound_message_id','kind','intent',
      'model_confidence','gate_action','gate_reason','matched_rule_id','min_confidence','agent_mode',
      'features_json','outcome','edit_ratio','send_intent_id','native_message_id','reply_latency_ms',
      'source','decided_at','created_at'], ['id']),
  // #321: open continuous-rule windows migrate too, so a rule matched before
  // the cutover still governs the turns after it.
  table('main', 'rule_windows',
    ['chat_id','rule_id','turns_remaining','continuous_turns','last_fired_at','updated_at'], ['chat_id','rule_id'], true),
  // #320: per-turn claim-gate verdicts migrate too, so sent replies keep their gate evidence.
  table('main', 'claim_gate_traces',
    ['inbound_message_id','chat_id','trace_json','created_at'], ['inbound_message_id'], true),
  // #320 backfill: the run ledger migrates too, so the audit of what was paired survives.
  table('main', 'claim_backfill_runs',
    ['id','actor','dry_run','started_at','finished_at','batch_size','cursor','next_cursor','done','counts_json'], ['id'], true),
  // #579: media descriptors migrate with the main store so lazy retrieval
  // by message reference survives the cutover.
  table('main', 'media_descriptors',
    ['chat_id','message_id','kind','transport','state','mimetype','file_name','size_bytes','width','height',
      'duration_seconds','sha256','view_once','unavailable_reason','thumbnail_sha256','cached_sha256',
      'cached_bytes','last_access_at','retrieval_json','created_at','updated_at'],
    ['chat_id','message_id'], true),
  // #580: coverage watermarks and backfill anchors migrate with the main
  // store so a cutover keeps backfill progress and completeness proof.
  table('main', 'history_coverage',
    ['chat_id','oldest_message_id','oldest_message_at','newest_message_at','message_count','state','last_sync_at','last_source',
      'backfill_status','backfill_anchor_id','backfill_anchor_at','backfill_batches','backfill_fetched','backfill_updated_at','backfill_error'],
    ['chat_id'], true),
  // #257: outbound budget counters, signals, reply evidence, pause state and
  // refusals migrate with the main store so rolling windows, warm-up age and
  // an active pause survive the cutover instead of resetting the budget.
  table('main', 'outbound_accounts',
    ['account_key','first_seen_at'], ['account_key'], true),
  table('main', 'outbound_events',
    ['id','account_key','intent_key','chat_id','send_class','recorded_at'], ['id'], true),
  table('main', 'outbound_signals',
    ['id','account_key','kind','chat_id','recorded_at'], ['id'], true),
  table('main', 'outbound_inbound_replies',
    ['id','chat_id','recorded_at'], ['id'], true),
  table('main', 'outbound_pause',
    ['account_key','reason','paused_at','paused_by'], ['account_key'], true),
  table('main', 'outbound_refusals',
    ['id','account_key','intent_key','reason','window_name','recorded_at'], ['id'], true),
  // #493: the verification cache migrates with the main store so proven
  // not-on-WhatsApp verdicts keep gating sends after the cutover.
  table('main', 'whatsapp_verification',
    ['phone_digits','chat_id','status','lid_jid','source','checked_at','expires_at','check_count',
      'last_attempt_at','last_error_class','consecutive_failures','updated_at'], ['phone_digits'], true),
  // #499: Status posts and their per-viewer receipts migrate with the main
  // store so scheduled posts, claim leases and view statistics survive.
  table('main', 'status_posts',
    ['id','kind','text','media_url','background_color','font','audience_filter_json','status',
      'scheduled_at','posted_at','expires_at','native_message_id','audience_count','failure_reason',
      'revision','claim_owner','claim_expires_at','dispatch_started_at','intent_id','created_by',
      'created_at','updated_at'], ['id'], true),
  table('main', 'status_post_views',
    ['post_id','viewer_jid','delivered_at','viewed_at'], ['post_id','viewer_jid'], true),
  // #497: native polls migrate with the main store so open polls stay
  // votable (their decryption secret rides along) and tallies survive.
  table('main', 'polls',
    ['poll_message_id','chat_id','creator_jid','question','options_json','selectable_count','message_secret_b64',
      'state','source','intent_id','created_at','expires_at','closed_at','undecryptable_votes','invalid_votes'],
    ['poll_message_id'], true),
  table('main', 'poll_votes',
    ['poll_message_id','chat_id','voter_jid','voter_name','selected_json','voted_at_ms','updated_at'],
    ['poll_message_id','voter_jid'], true),
  // #502: label/tag links migrate with the main store so label identity and
  // rename snapshots survive the cutover instead of re-linking by name.
  table('main', 'crm_label_links',
    ['label_id','tag_id','label_name','tag_name','updated_at'], ['label_id'], true),
  // #504: Chatwoot bridge state migrates with the main store so identity
  // mappings, pending mirror deliveries, and reply-back dedupe survive
  // the cutover instead of re-mirroring history into duplicate conversations.
  table('main', 'chatwoot_settings',
    ['brand_id','enabled','base_url','account_id','inbox_id','default_agent_id','agent_map_json','media_mirror','labels_sync','assignment_sync','status_sync','inbox_routes_json','group_mirror','lid_mirror','snooze_sync','updated_at'], ['brand_id']),
  table('main', 'chatwoot_bridge_state',
    ['brand_id','paused_reason','paused_at','last_error','last_sync_at','bot_sender_id','updated_at'], ['brand_id']),
  table('main', 'chatwoot_mappings',
    ['brand_id','chat_id','contact_id','conversation_id','inbox_id','snooze_until','last_status','labels_json','labels_origin','assignee_local','assignee_origin','status_origin','created_at','updated_at'], ['brand_id','chat_id']),
  table('main', 'chatwoot_message_map',
    ['brand_id','wa_message_id','chatwoot_message_id','chat_id','origin','created_at'], ['brand_id','wa_message_id']),
  table('main', 'chatwoot_outbox',
    ['id','brand_id','idempotency_key','event','chat_id','payload_json','state','attempt_count','next_attempt_at',
      'claim_token','claim_until','last_error','enqueued_at','delivered_at','updated_at'], ['id']),
  table('main', 'chatwoot_inbound',
    ['id','brand_id','delivery_key','event','conversation_id','chatwoot_message_id','state','detail','body_json',
      'received_at','processed_at'], ['id']),
  // #504 depth: staged media (transient, TTL-bound) and the sync audit.
  table('main', 'chatwoot_media_stage',
    ['id','brand_id','chat_id','wa_message_id','kind','mime_type','file_name','bytes','byte_size','created_at','expires_at'], ['id']),
  table('main', 'chatwoot_sync_audit',
    ['id','brand_id','chat_id','kind','origin','detail','created_at'], ['id']),
  // #504 remainder: live mirror sessions migrate so ordering and the
  // rate bound survive the cutover mid-share.
  table('main', 'chatwoot_live_sessions',
    ['brand_id','chat_id','sender_id','direction','sender_name','anchor_wa_message_id','last_sequence','mirrored_latitude','mirrored_longitude',
      'last_latitude','last_longitude','last_mirrored_at','last_update_at','started_at','expires_at','ended_at','updated_at'],
    ['brand_id','chat_id','sender_id']),
  // #504 remainder: owner live-share sessions migrate so an active
  // share keeps its sequence discipline across the cutover.
  table('main', 'live_share_sessions',
    ['id','chat_id','anchor_message_id','state','caption','duration_seconds','started_at','expires_at','ended_at','end_reason',
      'last_sequence','last_client_sequence','last_latitude','last_longitude','last_sent_latitude','last_sent_longitude',
      'last_sent_at','last_update_at','source_kind','source_id','created_at','updated_at'], ['id']),
  // #461: the appointment agenda migrates with the main store so bookings,
  // waitlist offers, and calendar mirror state survive the cutover. The
  // blocked_* columns are generated on both sides and never copied.
  table('main', 'agenda_owner_schedules',
    ['brand_id','service_id','provider_id','config'], ['brand_id','service_id','provider_id']),
  table('main', 'agenda_reservations',
    ['brand_id','id','provider_id','service_id','contact_id','start_ms','end_ms','before_min','after_min',
      'expires_ms','status','sync_state','external_event_id','sync_attempts','outcome_at_ms',
      'meeting_state','meeting_url'],
    ['brand_id','id']),
  table('main', 'agenda_calendar_bindings',
    ['brand_id','provider_id','kind','calendar_id','token_env','write_enabled',
      'meeting_enabled','refresh_token_env','client_id_env','client_secret_env','microsoft_tenant','person_filter','updated_at_ms'],
    ['brand_id','provider_id']),
  table('main', 'agenda_waitlist',
    ['brand_id','id','service_id','provider_id','contact_id','earliest_ms','latest_ms','urgency','status',
      'offer_appointment_id','offer_expires_ms','offers_missed','created_at_ms','updated_at_ms'],
    ['brand_id','id']),
  // #461 remainder: reminder channel config (env names only), per-contact
  // addresses, opt-out suppressions, and the delivery audit ledger.
  table('main', 'agenda_reminder_transports',
    ['brand_id','config','updated_at_ms'], ['brand_id']),
  table('main', 'agenda_reminder_contacts',
    ['brand_id','contact_id','email','sms_phone','locale','updated_at_ms'], ['brand_id','contact_id']),
  table('main', 'agenda_reminder_suppressions',
    ['brand_id','channel','address','reason','source','created_at_ms','updated_at_ms'], ['brand_id','channel','address']),
  table('main', 'agenda_reminder_deliveries',
    ['brand_id','id','reservation_id','contact_id','channel','lead_min','start_ms','address',
      'state','attempts','next_attempt_ms','last_error','send_intent_id','send_revision',
      'kind','send_route','created_at_ms','updated_at_ms'],
    ['brand_id','id']),
  // #461 remainder: inbound opt-out audit events (STOP/START/unsubscribe).
  table('main', 'agenda_reminder_optout_events',
    ['brand_id','id','channel','address','action','source','keyword','provider_message_id','created_at_ms'],
    ['brand_id','id']),
  // #461 remainder: booking payment slot (env-name config, payment rows
  // with hosted checkout links, webhook replay ledger).
  table('main', 'agenda_payment_config',
    ['brand_id','config','updated_at_ms'], ['brand_id']),
  table('main', 'agenda_payments',
    ['brand_id','id','reservation_id','contact_id','service_id','provider_id','amount_minor','currency',
      'state','checkout_url','provider_ref','attempts','last_error','paid_at_ms','deposit_minor','balance_minor',
      'deposit_paid_at_ms','balance_checkout_url','balance_provider_ref','balance_attempts','balance_last_error',
      'balance_due_at_ms','refunded_minor','created_at_ms','updated_at_ms'],
    ['brand_id','id']),
  table('main', 'agenda_payment_events',
    ['brand_id','event_id','reservation_id','outcome','received_at_ms'], ['brand_id','event_id']),
  // #461 remainder: public booking pages/bookings and the token secret move
  // with the agenda so issued manage links survive the cutover.
  table('main', 'agenda_public_pages',
    ['brand_id','slug','service_id','provider_id','title','description','enabled','created_at_ms','updated_at_ms'],
    ['brand_id','slug']),
  table('main', 'agenda_public_bookings',
    ['brand_id','appointment_id','slug','name','phone','email','contact_id','token_version','consent_at_ms','created_at_ms'],
    ['brand_id','appointment_id']),
  table('main', 'agenda_public_secrets',
    ['brand_id','secret_hex'], ['brand_id']),
  // #461 remainder: public waitlist visitor records and offer deliveries.
  table('main', 'agenda_public_waitlist',
    ['brand_id','entry_id','slug','name','phone','email','contact_id','locale','token_version','consent_at_ms','created_at_ms'],
    ['brand_id','entry_id']),
  table('main', 'agenda_public_offer_deliveries',
    ['brand_id','entry_id','appointment_id','chat_id','claim_path','state','attempts','route','hold_reason','created_at_ms','updated_at_ms'],
    ['brand_id','entry_id','appointment_id']),
  // #461 remainder: Meta template fallback — owner message settings and the
  // reminder/internal-offer outbound queue move with the agenda.
  table('main', 'agenda_message_settings',
    ['brand_id','config'], ['brand_id']),
  table('main', 'agenda_outbound',
    ['brand_id','id','kind','appointment_id','entry_id','chat_id','due_ms','expires_ms','state','attempts',
      'route','hold_reason','consent_ref','opted_in_ms','created_at_ms','updated_at_ms'],
    ['brand_id','id']),
  // #461 remainder: in-chat booking offers move with the agenda so a live
  // offer (and the hold it claimed) survives the cutover.
  table('main', 'agenda_booking_offers',
    ['brand_id','id','chat_id','service_id','provider_id','mode','appointment_id','claimed_start_ms',
      'slots_json','state','expires_ms','created_at_ms','updated_at_ms'],
    ['brand_id','id']),
  // #221 slice 2: imported integration manifest drafts move with the main
  // store so revisions, supersede history and risk reviews survive cutover.
  table('main', 'integration_manifest_drafts',
    ['id','integration_id','revision','state','manifest_json','manifest_digest','source_digest','risk_json',
      'blocked','imported_by','created_at','superseded_at'],
    ['id']),
  // #222: sandbox verification runs move with their drafts.
  table('main', 'integration_draft_verifications',
    ['id','draft_id','manifest_digest','verdict','checks_json','run_by','started_at','finished_at'],
    ['id']),
  // #223: revision states, published tools and the append-only audit move together.
  table('main', 'integration_revisions',
    ['draft_id','scope_id','integration_id','revision','state','manifest_digest','risk_digest','approved_by','approved_at',
      'activated_at','revoked_at','revoke_reason'],
    ['draft_id']),
  table('main', 'integration_published_tools',
    ['scope_id','integration_id','tool_name','effect','draft_id','manifest_digest'],
    ['scope_id','integration_id','tool_name']),
  table('main', 'integration_audit',
    ['id','scope_id','integration_id','draft_id','action','actor','manifest_digest','detail','at'],
    ['id'])
];

const AGENDA_TABLES = new Set([
  'agenda_owner_schedules', 'agenda_reservations', 'agenda_calendar_bindings', 'agenda_waitlist',
  'agenda_public_pages', 'agenda_public_bookings', 'agenda_public_secrets',
  'agenda_public_waitlist', 'agenda_public_offer_deliveries',
  'agenda_message_settings', 'agenda_outbound', 'agenda_booking_offers',
]);
// #461 remainder: booking-offer tables arrived with the moderator booking
// lane (agenda.booking_offers), so an older source without them is
// pre-booking-lane, not damaged.
const BOOKING_OFFERS_TABLES = new Set([
  'agenda_booking_offers',
]);
// #221 slice 2: a source the app opened before integration drafts existed has
// no table and no integrations.manifest_drafts version; that is not damage.
const INTEGRATION_DRAFT_TABLES = new Set([
  'integration_manifest_drafts',
]);
// #222: verification runs arrived with integrations.manifest_drafts version 2.
const INTEGRATION_VERIFICATION_TABLES = new Set([
  'integration_draft_verifications',
]);
// #223: lifecycle tables arrived with the integrations.lifecycle store.
const INTEGRATION_LIFECYCLE_TABLES = new Set([
  'integration_revisions', 'integration_published_tools', 'integration_audit',
]);
// #461 remainder: message-delivery tables arrived with the template
// fallback (agenda.message_delivery), so an older source without them is
// pre-template-fallback, not damaged.
const MESSAGE_DELIVERY_TABLES = new Set([
  'agenda_message_settings', 'agenda_outbound',
]);
// #461 remainder: public-booking tables postdate the agenda itself, so a
// source whose agenda ran before they existed is pre-public-booking, not
// damaged; a recorded agenda.public_booking version without them is damage.
const PUBLIC_BOOKING_TABLES = new Set([
  'agenda_public_pages', 'agenda_public_bookings', 'agenda_public_secrets',
]);
const REMINDER_TABLES = new Set([
  'agenda_reminder_transports', 'agenda_reminder_contacts',
  'agenda_reminder_suppressions', 'agenda_reminder_deliveries',
  'agenda_reminder_optout_events',
]);
const PAYMENT_TABLES = new Set([
  'agenda_payment_config', 'agenda_payments', 'agenda_payment_events',
]);
// #461 remainder: public-waitlist tables arrived at agenda.public_booking
// v2, so a v1 source without them is pre-public-waitlist, not damaged.
const PUBLIC_WAITLIST_TABLES = new Set([
  'agenda_public_waitlist', 'agenda_public_offer_deliveries',
]);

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
const ALLOWED_TABLES = new Set(SQLITE_TABLES.map(s => s.table));
const ALLOWED_COLUMNS = new Set([
  ...SQLITE_TABLES.flatMap(s => [...s.columns, ...s.primaryKey]),
  'brand_id'
]);

function quoted(name: string): string {
  if (!ALLOWED_TABLES.has(name) && !ALLOWED_COLUMNS.has(name)) {
    throw new Error(`Unrecognized SQL identifier: ${name}`);
  }
  return '"' + name + '"';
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
  chatwoot_settings: ['enabled','account_id','inbox_id','default_agent_id','media_mirror','labels_sync','assignment_sync','status_sync','group_mirror','lid_mirror','snooze_sync','updated_at'],
  chatwoot_bridge_state: ['paused_at','last_sync_at','bot_sender_id','updated_at'],
  chatwoot_mappings: ['contact_id','conversation_id','inbox_id','snooze_until','created_at','updated_at'],
  chatwoot_message_map: ['chatwoot_message_id','created_at'],
  chatwoot_outbox: ['attempt_count','next_attempt_at','claim_until','enqueued_at','delivered_at','updated_at'],
  chatwoot_inbound: ['conversation_id','chatwoot_message_id','received_at','processed_at'],
  chatwoot_media_stage: ['byte_size','created_at','expires_at'],
  chatwoot_sync_audit: ['created_at'],
  chatwoot_live_sessions: ['last_sequence','mirrored_latitude','mirrored_longitude','last_latitude','last_longitude','last_mirrored_at','last_update_at','started_at','expires_at','ended_at','updated_at'],
  live_share_sessions: ['duration_seconds','started_at','expires_at','ended_at','last_sequence','last_client_sequence','last_latitude','last_longitude','last_sent_latitude','last_sent_longitude','last_sent_at','last_update_at','created_at','updated_at']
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
const LEGACY_CHAT_DEFAULTS: Readonly<Partial<Record<string, string>>> = {
  conversation_status: "'open'",
  reopen_count: '0',
  lifecycle_version: '0',
};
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
function sourceColumns(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query(`PRAGMA table_info(${quoted(tableName)})`).all()
      .map((value) => readSqlRow(value).name)
      .filter((name): name is string => typeof name === 'string'),
  );
}
function* getSourceRows(db: Database, spec: TableSpec): Iterable<Record<string, unknown>> {
  if (!ALLOWED_TABLES.has(spec.table)) {
    throw new Error(`Table not allowed: ${spec.table}`);
  }
  const existing = sourceColumns(db, spec.table);
  if (spec.table === 'conversation_lifecycle_events' && existing.size === 0 && isPreLifecycleSource(db)) return;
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
  if (spec.table.startsWith('outbound_') && existing.size === 0 && isPreOutboundBudgetSource(db)) return;
  if (spec.table === 'whatsapp_verification' && existing.size === 0 && isPreVerificationSource(db)) return;
  if ((spec.table === 'status_posts' || spec.table === 'status_post_views') && existing.size === 0 && isPreStatusSource(db)) return;
  if ((spec.table === 'polls' || spec.table === 'poll_votes') && existing.size === 0 && isPrePollSource(db)) return;
  if (spec.table === 'crm_label_links' && existing.size === 0 && isPreLabelLinkSource(db)) return;
  if (spec.table.startsWith('chatwoot_') && existing.size === 0 && isPreChatwootSource(db)) return;
  if ((spec.table === 'chatwoot_media_stage' || spec.table === 'chatwoot_sync_audit') && existing.size === 0 && isPreChatwootDepthSource(db)) return;
  if (spec.table === 'chatwoot_live_sessions' && existing.size === 0 && isPreChatwootLiveSource(db)) return;
  if (spec.table === 'live_share_sessions' && existing.size === 0 && isPreLiveShareSource(db)) return;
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
function isPreLifecycleSource(db: Database): boolean {
  const columns = sourceColumns(db, 'chats');
  return columns.size > 0 && Object.keys(LEGACY_CHAT_DEFAULTS).every(name => !columns.has(name));
}
function isPreRuleTraceSource(db: Database): boolean {
  // A source the #321 app never opened records memory.core below version 7
  // (or has no version record at all); version 7 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 7;
}
function isPreEditDeleteSource(db: Database): boolean {
  // A source the #495 app never opened records memory.core below version 9
  // (or has no version record at all); version 9 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 9;
}
function isPreGroupAdminSource(db: Database): boolean {
  // A source the #501 app never opened has neither the tables nor their
  // schema version record; a recorded groups.admin version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreGroupAdminActionsSource(db: Database): boolean {
  // A slice-1 source recorded groups.admin v1 but never opened the slice-2
  // tables; a recorded v2 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 2").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreGroupJoinRequestsSource(db: Database): boolean {
  // A slice-1/2 source recorded groups.admin below v3 but never opened the
  // slice-3 queue table; a recorded v3 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 3").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreGroupJoinPoliciesSource(db: Database): boolean {
  // A slice-1/2/3 source recorded groups.admin below v4 but never opened the
  // slice-4 policy table; a recorded v4 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'groups.admin' AND version >= 4").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreDraftOutcomeSource(db: Database): boolean {
  // A source the #297 app never opened records memory.core below version 12
  // (or has no version record at all); version 12 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 12;
}
function isPreRuleWindowsSource(db: Database): boolean {
  // A source the #321 app never opened records memory.core below version 13
  // (or has no version record at all); version 13 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 13;
}
function isPreClaimGateTraceSource(db: Database): boolean {
  // Same ledger logic as the rule traces: memory.core below version 14 never had
  // the claim-gate table; version 14 without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 14;
}
function isPreClaimBackfillSource(db: Database): boolean {
  // Same ledger logic as the claim-gate traces: memory.core below version 15 never
  // had the backfill run ledger; version 15 without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 15;
}
function isPreMediaDescriptorSource(db: Database): boolean {
  // A source the #579 app never opened records memory.core below version 18
  // (or has no version record at all); version 18 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 18;
}
function isPreDossierProvenanceSource(db: Database): boolean {
  // A source the #625 app never opened records memory.core below version 19
  // (or has no version record at all); version 19 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 19;
}
function isPreHistoryCoverageSource(db: Database): boolean {
  // A source the #580 app never opened records memory.core below version 20
  // (or has no version record at all); version 20 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 20;
}
function isPreOutboundBudgetSource(db: Database): boolean {
  // A source the #257 app never opened has neither the tables nor their
  // schema version record; a recorded version without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.outbound_budget'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreVerificationSource(db: Database): boolean {
  // A source the #493 app never opened has neither the table nor its schema
  // version record; a recorded whatsapp.verification version without the
  // table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'whatsapp.verification'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreStatusSource(db: Database): boolean {
  // A source the #499 app never opened has neither the tables nor their
  // schema version record; a recorded memory.status_posts version without
  // the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.status_posts'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPrePollSource(db: Database): boolean {
  // A source the #497 app never opened has neither the poll tables nor their
  // schema version record; a recorded memory.polls version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'memory.polls'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreLabelLinkSource(db: Database): boolean {
  // A source the #502 app never opened records crm below version 4 (or has
  // no version record at all); version 4 without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'crm'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 4;
}
function isPreChatwootSource(db: Database): boolean {
  // A source the #504 app never opened has neither the bridge tables nor a
  // chatwoot schema version record; a recorded chatwoot version without the
  // tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'chatwoot'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreChatwootDepthSource(db: Database): boolean {
  // A slice-1 source records chatwoot schema version 1; the depth tables
  // arrive with version 2. Version 2 without the tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 2;
}
function isPreChatwootLiveSource(db: Database): boolean {
  // Live sessions arrive with chatwoot schema version 4; an earlier
  // recorded version without the table is a pre-live source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'chatwoot'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 4;
}
function isPreLiveShareSource(db: Database): boolean {
  // Owner share sessions arrive with memory.core version 24; an earlier
  // recorded version without the table is a pre-share source, not damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'memory.core'").get();
  if (!isSqlRow(row)) return true;
  const version = Object.values(row)[0];
  return version === null || Number(version) < 24;
}
function isPreAgendaSource(db: Database): boolean {
  // The agenda tables exist only after the owner agenda first ran; a source
  // with no agenda.* schema version record predates it, while a recorded
  // version without its table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store LIKE 'agenda.%'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreOptoutSource(db: Database): boolean {
  // Opt-out events arrive with agenda.reminders v2; a source recorded at
  // v1 (or with no reminder store at all) predates the table, while a v2
  // record without it is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations WHERE store = 'agenda.reminders'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) < 2;
}
function isPrePaymentSource(db: Database): boolean {
  // Payment tables arrive with the agenda.payments store; a source whose
  // agenda ran before that store existed has no version record for it,
  // while a recorded version without its tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.payments'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreReminderSource(db: Database): boolean {
  // Reminder tables arrive with the agenda.reminders store; a source whose
  // agenda ran before that store existed has no version record for it,
  // while a recorded version without its tables is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.reminders'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPrePublicBookingSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.public_booking'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPrePublicWaitlistSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations WHERE store = 'agenda.public_booking'").get();
  return isSqlRow(row) && Number(Object.values(row)[0] ?? 0) < 2;
}
function isPreMessageDeliverySource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.message_delivery'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreBookingOffersSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'agenda.booking_offers'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreIntegrationDraftSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.manifest_drafts'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreIntegrationVerificationSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.manifest_drafts' AND version >= 2").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreIntegrationLifecycleSource(db: Database): boolean {
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'integrations.lifecycle'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function isPreCallLogSource(db: Database): boolean {
  // A source the #500 app never opened has neither the table nor its schema
  // version record; a recorded calls.log version without the table is damage.
  const ledger = db.query("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!isSqlRow(ledger) || Number(Object.values(ledger)[0]) === 0) return true;
  const row = db.query("SELECT COUNT(*) AS c FROM schema_migrations WHERE store = 'calls.log'").get();
  return isSqlRow(row) && Number(Object.values(row)[0]) === 0;
}
function assertSourceTables(db: Database, filename: string): void {
  const names = db.query("SELECT name FROM sqlite_master WHERE type='table'").all();
  const found = new Set(names.map(value => {
    const { name } = readSqlRow(value);
    if (typeof name !== 'string') throw new Error(`Invalid SQLite table name in ${filename}`);
    return name;
  }));
  const known = new Set(SQLITE_TABLES.filter(t => t.databaseFile === filename).map(t => t.table));
  for (const expected of known) {
    if (expected === 'conversation_lifecycle_events' && !found.has(expected) && isPreLifecycleSource(db)) continue;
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
    if (expected.startsWith('outbound_') && !found.has(expected) && isPreOutboundBudgetSource(db)) continue;
    if (expected === 'whatsapp_verification' && !found.has(expected) && isPreVerificationSource(db)) continue;
    if ((expected === 'status_posts' || expected === 'status_post_views') && !found.has(expected) && isPreStatusSource(db)) continue;
    if ((expected === 'polls' || expected === 'poll_votes') && !found.has(expected) && isPrePollSource(db)) continue;
    if (expected === 'crm_label_links' && !found.has(expected) && isPreLabelLinkSource(db)) continue;
    if (expected.startsWith('chatwoot_') && !found.has(expected) && isPreChatwootSource(db)) continue;
    if ((expected === 'chatwoot_media_stage' || expected === 'chatwoot_sync_audit') && !found.has(expected) && isPreChatwootDepthSource(db)) continue;
    if (expected === 'chatwoot_live_sessions' && !found.has(expected) && isPreChatwootLiveSource(db)) continue;
    if (expected === 'live_share_sessions' && !found.has(expected) && isPreLiveShareSource(db)) continue;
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
      (name === 'message_search_fts' || name.startsWith('message_search_fts_')))
  );
  if (unknown.length) {
    throw new Error(`Unaccounted SQLite tables in ${filename}: ${unknown.toSorted().join(', ')}; extend the PostgreSQL schema and importer before migration`);
  }
}
/** A store's data under its older file name, from the data file registry. */
const REGISTERED_FILES: readonly DataFileSpec[] = Object.values(DATA_FILES);
const SOURCE_ALIASES: Record<string, string> = Object.fromEntries(
  REGISTERED_FILES.flatMap((spec) => spec.legacyName ? [[spec.file, spec.legacyName] as const] : [])
);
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
