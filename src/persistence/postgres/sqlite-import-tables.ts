import { DATA_FILES, type DataFileId } from '../sqlite/data-files';

/** #270: the SQLite-to-Postgres import table list and the table families it gates on, split out of sqlite-import.ts. */

export interface TableSpec {
  databaseFile: string;
  table: string;
  columns: readonly string[];
  primaryKey: readonly string[];
  addLegacyBrand?: boolean;
}
export const table = (
  file: DataFileId, name: string, columns: string[], primaryKey: string[], addLegacyBrand = false
): TableSpec => ({ databaseFile: DATA_FILES[file].file, table: name, columns, primaryKey, addLegacyBrand });

export const SQLITE_TABLES: readonly TableSpec[] = [
  table('main', 'chats',
    ['id','name','phone_number','unread_count','last_message','last_timestamp','is_group','agent_mode','avatar_url','group_policy',
      'conversation_status','assignee','status_changed_at','resolved_at','reopened_at','reopen_count','lifecycle_version',
      'first_inbound_at','first_response_at','first_response_kind','first_human_response_at'], ['id'], true),
  table('main', 'conversation_lifecycle_events',
    ['id','chat_id','kind','from_status','to_status','assignee','actor','created_at'], ['id'], true),
  table('main', 'conversation_sla_settings',
    ['id','enabled','pickup_target_minutes','first_response_target_minutes','resolution_target_minutes','escalation_target_minutes','escalation_step_minutes','expiry_target_minutes','max_escalations','max_notifications_per_cycle','time_zone','working_start_hour','working_end_hour','auto_resume_autopilot','auto_resume_kill_switch','updated_at'],
    ['id'], true),
  table('main', 'conversation_sla_state',
    ['chat_id','cycle_id','source_reason','started_at','anchor_message_at','anchor_message_id','last_human_reply_at','pickup_due_at','first_response_due_at','resolution_due_at','escalation_due_at','expiry_due_at','picked_up_at','first_responded_at','resolved_at','stage','breaches_json','escalation_count','last_escalated_at','last_notified_at','auto_resumed_at','updated_at'],
    ['chat_id'], true),
  table('main', 'conversation_sla_notifications',
    ['dedup_key','chat_id','cycle_id','rung','recipient_kind','created_at'],
    ['dedup_key'], true),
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
  // #924: custom field definitions, values and before/after events migrate
  // with the main store so typed contact data and its history survive.
  table('main', 'crm_custom_fields',
    ['id','key','label','type','help_text','required','options_json','position','archived_at','created_at','updated_at'],
    ['id'], true),
  table('main', 'crm_custom_field_values',
    ['chat_id','field_id','value_json','updated_at'], ['chat_id','field_id'], true),
  table('main', 'crm_custom_field_events',
    ['id','chat_id','field_id','field_key','before_json','after_json','actor','created_at'], ['id'], true),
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
  // #905: operator internal conversation notes (strictly internal; never prompted or sent).
  table('main', 'conversation_notes',
    ['id','chat_id','author_id','body','created_at','updated_at'], ['id']),
  // #923: owner-authored standing agreements per contact.
  table('main', 'contact_agreements',
    ['id','chat_id','kind','body','author_id','status','created_at','closed_at','closed_by'], ['id']),
  // #961: group anti-forward owner-review flags (metadata only).
  table('main', 'group_anti_forward_flags',
    ['id','chat_id','message_id','sender','mode','reason','signals_json','newsletter_jid',
      'newsletter_name','server_message_id','status','resolution','resolved_by','resolved_at','created_at'], ['id']),
  // #902: auto-assignment strategies, roster rotation/opt-out state, and blind pick-next queue tickets.
  table('main', 'assignment_settings', ['scope','strategy','updated_at'], ['scope']),
  table('main', 'assignment_roster_state', ['member_id','last_assigned_at','opted_out','updated_at'], ['member_id']),
  table('main', 'assignment_queue_tickets', ['chat_id','ticket_id','created_at'], ['chat_id']),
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
    ['id']),
  // External MCP client hub: connections, OAuth state, and per-chat tool overrides.
  table('main', 'mcp_connections',
    ['id','name','preset_id','transport','enabled','brand_id','url','command','args_json','cwd',
      'auth_mode','approval_policy','sealed_secrets','default_risk','timeout_ms','connect_timeout_ms',
      'tool_policies_json','session_id','last_event_id','created_at','updated_at'],
    ['id']),
  table('main', 'mcp_oauth_state',
    ['server_id','expected_issuer','sealed_client_info','sealed_tokens','sealed_verifier',
      'pending_state','pending_auth_url','updated_at'],
    ['server_id']),
  table('main', 'mcp_chat_tool_overrides',
    ['chat_id','forced_tools_json','updated_at'],
    ['chat_id']),
  // Inbound commerce event webhooks and persistent anti-ban outbound trigger queue.
  table('main', 'webhook_endpoints',
    ['id','name','source_type','secret_token','hmac_secret_enc','event_rules_json','enabled','created_at','updated_at'],
    ['id']),
  table('main', 'outbound_event_queue',
    ['id','endpoint_id','idempotency_key','phone_e164','event_type','normalized_payload_json',
      'rendered_message','scheduled_at','status','attempts','last_error','created_at','sent_at'],
    ['id']),
  // #903: unified append-only audit diffs for settings and operator resources.
  table('main', 'settings_audit_log',
    ['id','created_at','actor','resource_type','resource_id','action','diffs_json','summary'],
    ['id']),
  // #925: operator notices and per-person read state migrate with the main
  // store so dedup keys and the inbox survive the cutover.
  table('main', 'operator_notices',
    ['id','dedup_key','kind','severity','title','body','created_at','expires_at','resolved_at'],
    ['id'], true),
  table('main', 'operator_notice_recipients',
    ['notice_id','person_id','role','read_at'],
    ['notice_id','person_id'], true),
  // #900: WhatsApp Flows definitions, sync bookkeeping, and submission receipts.
  table('main', 'meta_flows',
    ['flow_id','name','status','provider_status','categories_json','validation_errors_json','entry_screen',
      'screens_json','structure_valid','structure_errors_json','target_record','field_map_json',
      'last_synced_at','missing_since'], ['flow_id'], true),
  table('main', 'meta_flow_sync_state',
    ['id','last_sync_at','last_sync_complete','flow_count','last_error','last_error_at'], ['id'], true),
  table('main', 'meta_flow_submissions',
    ['id','chat_id','native_message_id','flow_id','flow_token_hash','target_record','target_id',
      'field_keys_json','field_count','dropped_fields','status','reason','received_at'], ['id'], true)
];

export const AGENDA_TABLES = new Set([
  'agenda_owner_schedules', 'agenda_reservations', 'agenda_calendar_bindings', 'agenda_waitlist',
  'agenda_public_pages', 'agenda_public_bookings', 'agenda_public_secrets',
  'agenda_public_waitlist', 'agenda_public_offer_deliveries',
  'agenda_message_settings', 'agenda_outbound', 'agenda_booking_offers',
]);
// #900: a source opened before WhatsApp Flows has neither these tables nor a
// memory.meta-flows version; that is not damage.
export const META_FLOW_TABLES = new Set(['meta_flows', 'meta_flow_sync_state', 'meta_flow_submissions']);
export const CONVERSATION_SLA_TABLES = new Set([
  'conversation_sla_settings', 'conversation_sla_state', 'conversation_sla_notifications',
]);
// #461 remainder: booking-offer tables arrived with the moderator booking
// lane (agenda.booking_offers), so an older source without them is
// pre-booking-lane, not damaged.
export const BOOKING_OFFERS_TABLES = new Set([
  'agenda_booking_offers',
]);
// #221 slice 2: a source the app opened before integration drafts existed has
// no table and no integrations.manifest_drafts version; that is not damage.
export const INTEGRATION_DRAFT_TABLES = new Set([
  'integration_manifest_drafts',
]);
// #222: verification runs arrived with integrations.manifest_drafts version 2.
export const INTEGRATION_VERIFICATION_TABLES = new Set([
  'integration_draft_verifications',
]);
// #223: lifecycle tables arrived with the integrations.lifecycle store.
export const INTEGRATION_LIFECYCLE_TABLES = new Set([
  'integration_revisions', 'integration_published_tools', 'integration_audit',
]);
export const EXTERNAL_MCP_TABLES = new Set([
  'mcp_connections', 'mcp_oauth_state', 'mcp_chat_tool_overrides',
]);
export const INBOUND_WEBHOOK_TABLES = new Set([
  'webhook_endpoints', 'outbound_event_queue',
]);
// #903: unified settings audit arrived with the settings_audit store.
export const SETTINGS_AUDIT_TABLES = new Set([
  'settings_audit_log',
]);
// #461 remainder: message-delivery tables arrived with the template
// fallback (agenda.message_delivery), so an older source without them is
// pre-template-fallback, not damaged.
export const MESSAGE_DELIVERY_TABLES = new Set([
  'agenda_message_settings', 'agenda_outbound',
]);
// #461 remainder: public-booking tables postdate the agenda itself, so a
// source whose agenda ran before they existed is pre-public-booking, not
// damaged; a recorded agenda.public_booking version without them is damage.
export const PUBLIC_BOOKING_TABLES = new Set([
  'agenda_public_pages', 'agenda_public_bookings', 'agenda_public_secrets',
]);
export const REMINDER_TABLES = new Set([
  'agenda_reminder_transports', 'agenda_reminder_contacts',
  'agenda_reminder_suppressions', 'agenda_reminder_deliveries',
  'agenda_reminder_optout_events',
]);
export const PAYMENT_TABLES = new Set([
  'agenda_payment_config', 'agenda_payments', 'agenda_payment_events',
]);
// #461 remainder: public-waitlist tables arrived at agenda.public_booking
// v2, so a v1 source without them is pre-public-waitlist, not damaged.
export const PUBLIC_WAITLIST_TABLES = new Set([
  'agenda_public_waitlist', 'agenda_public_offer_deliveries',
]);
// #902: auto-assignment tables arrived with memory.assignment v1, so an older
// source without them is pre-auto-assignment, not damaged.
export const AUTO_ASSIGNMENT_TABLES = new Set([
  'assignment_settings', 'assignment_roster_state', 'assignment_queue_tickets',
]);

/** Every SQL identifier the import writes must come from SQLITE_TABLES. */
export const ALLOWED_TABLES = new Set(SQLITE_TABLES.map(s => s.table));
const ALLOWED_COLUMNS = new Set([
  ...SQLITE_TABLES.flatMap(s => s.columns.concat(s.primaryKey)),
  'brand_id'
]);

export function quoted(name: string): string {
  if (!ALLOWED_TABLES.has(name) && !ALLOWED_COLUMNS.has(name)) {
    throw new Error(`Unrecognized SQL identifier: ${name}`);
  }
  return '"' + name + '"';
}
