/**
 * #204 (decision 2A): every MCP tool names the capability category it belongs to, without
 * renaming any tool. A category that matches an agent capability id (sales, knowledge, planner)
 * means that capability; the others are tool-only groupings. #206 scopes discovery by these
 * categories. The lists are exhaustive: tests/mcp-tool-categories.test.ts fails when a tool is
 * advertised without a category, listed twice, or listed without being advertised.
 */

export const MCP_TOOL_CATEGORY_DESCRIPTIONS = {
  agenda: 'Appointments, booking pages, waitlists and reminders',
  broadcasts: 'Broadcast campaigns and Meta templates',
  chats: 'Reading chats, messages, history, media and conversation state',
  connection: 'WhatsApp connection, pairing and outbound health',
  contacts: 'Contact lookup, dossiers, verification and scores',
  crm: 'Tags, automations, pipeline stages and CRM overview',
  groups: 'WhatsApp group administration',
  integrations: 'Webhooks, Chatwoot, external MCP servers and funnels',
  knowledge: 'BrandBrain knowledge sources and retrieval',
  learning: 'Learning rules, calibration, reflection and claim traces',
  memory: 'Context folds and long-term memory',
  messaging: 'Sending messages, drafts, quick replies and polls',
  operations: 'Operational state, usage, inbound recovery and API keys',
  planner: 'The agent planner and its tool list',
  sales: 'Sales catalog, orders, pipeline and radar',
  settings: 'Persona and voice settings',
  status_posts: 'WhatsApp status posts',
  team: 'Team coordination and the executive assistant',
} as const;

export type McpToolCategory = keyof typeof MCP_TOOL_CATEGORY_DESCRIPTIONS;

export const MCP_TOOL_CATEGORIES: Readonly<Record<McpToolCategory, readonly string[]>> = {
  agenda: [
    'whatsapp_book_appointment', 'whatsapp_cancel_appointment', 'whatsapp_configure_public_booking_page',
    'whatsapp_find_free_slots', 'whatsapp_get_agenda_message_settings', 'whatsapp_get_booking_payments',
    'whatsapp_get_reminder_channels', 'whatsapp_join_waitlist', 'whatsapp_list_agenda_consent_aliases',
    'whatsapp_list_appointments', 'whatsapp_list_booking_offers', 'whatsapp_list_public_booking_pages',
    'whatsapp_list_public_waitlist', 'whatsapp_list_reminder_deliveries', 'whatsapp_list_reminder_optouts',
    'whatsapp_manage_booking_payment', 'whatsapp_manage_reminder_suppression', 'whatsapp_offer_booking_slots',
    'whatsapp_remove_public_booking_page', 'whatsapp_remove_public_waitlist_entry',
    'whatsapp_reschedule_appointment', 'whatsapp_revoke_agenda_consent_alias',
    'whatsapp_set_agenda_message_settings', 'whatsapp_set_booking_payments',
    'whatsapp_set_public_waitlist_urgency', 'whatsapp_set_reminder_channels',
    'whatsapp_test_reminder_channel',
  ],
  broadcasts: [
    'whatsapp_control_broadcast', 'whatsapp_create_broadcast', 'whatsapp_get_broadcast',
    'whatsapp_list_broadcasts', 'whatsapp_list_meta_templates', 'whatsapp_preview_broadcast_audience',
    'whatsapp_sync_meta_templates', 'whatsapp_tick_broadcast_followups',
  ],
  chats: [
    'whatsapp_assign_conversation', 'whatsapp_clear_chat_messages', 'whatsapp_delete_chat',
    'whatsapp_download_media', 'whatsapp_fetch_older_history', 'whatsapp_get_chat_history_coverage',
    'whatsapp_get_conversation_lifecycle', 'whatsapp_get_conversation_metrics',
    'whatsapp_get_message_context', 'whatsapp_get_messages', 'whatsapp_list_calls', 'whatsapp_list_chats',
    'whatsapp_search_messages', 'whatsapp_set_chat_mode', 'whatsapp_set_chat_style',
    'whatsapp_set_conversation_status',
  ],
  connection: [
    'whatsapp_connect_whatsapp', 'whatsapp_disconnect_whatsapp', 'whatsapp_get_outbound_health',
    'whatsapp_get_pairing', 'whatsapp_get_runtime_capabilities', 'whatsapp_get_status',
    'whatsapp_list_accounts', 'whatsapp_pause_outbound', 'whatsapp_resolve_account', 'whatsapp_resume_outbound',
  ],
  contacts: [
    'whatsapp_get_contact_chats', 'whatsapp_get_contact_dossier', 'whatsapp_get_contact_verification',
    'whatsapp_get_last_interaction', 'whatsapp_get_predictive_scores', 'whatsapp_get_verification_stats',
    'whatsapp_list_verification_records', 'whatsapp_recheck_whatsapp_number', 'whatsapp_recompute_predictive_scores',
    'whatsapp_resolve_contact', 'whatsapp_update_contact_dossier',
  ],
  crm: [
    'whatsapp_create_automation', 'whatsapp_create_tag', 'whatsapp_delete_automation', 'whatsapp_delete_tag',
    'whatsapp_get_contact_custom_fields', 'whatsapp_get_crm_overview', 'whatsapp_list_automations',
    'whatsapp_list_crm_contacts', 'whatsapp_list_custom_fields',
    'whatsapp_list_tags', 'whatsapp_manage_contact_tags', 'whatsapp_rename_tag', 'whatsapp_toggle_automation',
    'whatsapp_update_contact_stage',
  ],
  groups: [
    'whatsapp_group_anti_forward_flag_resolve', 'whatsapp_group_anti_forward_flags',
    'whatsapp_group_audit', 'whatsapp_group_create', 'whatsapp_group_invite_get',
    'whatsapp_group_invite_revoke', 'whatsapp_group_invite_send', 'whatsapp_group_join_policy_get',
    'whatsapp_group_join_policy_update', 'whatsapp_group_join_request_decide', 'whatsapp_group_join_requests',
    'whatsapp_group_leave', 'whatsapp_group_metadata', 'whatsapp_group_participants_update',
    'whatsapp_group_update_description', 'whatsapp_group_update_picture', 'whatsapp_group_update_settings',
    'whatsapp_group_update_subject',
  ],
  integrations: [
    'whatsapp_acknowledge_webhook_alert', 'whatsapp_call_external_mcp_tool', 'whatsapp_chatwoot_redrive_dead',
    'whatsapp_chatwoot_status', 'whatsapp_connect_google_sheets', 'whatsapp_create_webhook',
    'whatsapp_delete_webhook', 'whatsapp_funnel_scatter_gather', 'whatsapp_get_integration_draft',
    'whatsapp_get_webhook_deliveries', 'whatsapp_label_sync_status', 'whatsapp_list_external_mcp',
    'whatsapp_list_funnel_methods', 'whatsapp_list_integration_drafts', 'whatsapp_list_published_integration_tools',
    'whatsapp_list_webhook_alerts', 'whatsapp_list_webhooks', 'whatsapp_reconcile_labels',
    'whatsapp_redrive_webhook_delivery', 'whatsapp_reset_funnel_circuit_breaker', 'whatsapp_resume_webhook',
    'whatsapp_test_webhook', 'whatsapp_update_webhook_events',
  ],
  knowledge: [
    'whatsapp_add_brand_source', 'whatsapp_delete_brand_source', 'whatsapp_get_brand_quality',
    'whatsapp_list_brand_conflicts', 'whatsapp_list_brand_sources', 'whatsapp_preview_brand_artifacts',
    'whatsapp_preview_brand_chunks',
    'whatsapp_retrieve_brand_knowledge',
  ],
  learning: [
    'whatsapp_add_learning_rule', 'whatsapp_apply_flywheel_proposal', 'whatsapp_backfill_claim_traces',
    'whatsapp_claim_backfill_status', 'whatsapp_compact_learning', 'whatsapp_get_draft_calibration',
    'whatsapp_get_fast_decision_tasks', 'whatsapp_get_flywheel_gaps', 'whatsapp_get_flywheel_routes',
    'whatsapp_get_grounding_trace', 'whatsapp_get_learning_state', 'whatsapp_get_rsi_status',
    'whatsapp_get_shadow_calibration', 'whatsapp_revert_flywheel_lesson', 'whatsapp_rollback_rsi_generation',
    'whatsapp_search_learning_harness', 'whatsapp_set_fast_decision_state', 'whatsapp_trigger_reflection',
  ],
  memory: [
    'whatsapp_compress_context_now', 'whatsapp_consolidate_memory', 'whatsapp_context_find',
    'whatsapp_context_inspect', 'whatsapp_decompress_fold', 'whatsapp_experience_recall',
    'whatsapp_experience_stats', 'whatsapp_get_chat_folds', 'whatsapp_get_context_status',
    'whatsapp_get_memory_graph', 'whatsapp_manage_memory', 'whatsapp_memory_consolidate',
    'whatsapp_memory_history', 'whatsapp_memory_search_federated', 'whatsapp_memory_smart_search',
    'whatsapp_plan_retrieval', 'whatsapp_search_chat_memory', 'whatsapp_search_enterprise_memory',
  ],
  messaging: [
    'whatsapp_approve_draft', 'whatsapp_chat_initiate', 'whatsapp_check_reply_window', 'whatsapp_close_poll',
    'whatsapp_create_quick_reply', 'whatsapp_delete_quick_reply', 'whatsapp_get_poll_results',
    'whatsapp_list_drafts', 'whatsapp_list_quick_replies', 'whatsapp_list_shareable_sources',
    'whatsapp_live_location_start', 'whatsapp_live_location_stop', 'whatsapp_live_location_update',
    'whatsapp_reject_draft', 'whatsapp_render_quick_reply', 'whatsapp_retry_send_intent',
    'whatsapp_send_contact', 'whatsapp_send_file', 'whatsapp_send_interactive', 'whatsapp_send_location',
    'whatsapp_send_message', 'whatsapp_send_poll', 'whatsapp_send_reaction',
    'whatsapp_send_shareable_contact', 'whatsapp_send_shareable_location', 'whatsapp_send_voice_note',
    'whatsapp_update_quick_reply',
  ],
  operations: [
    'whatsapp_audit_key_transparency', 'whatsapp_cancel_operation', 'whatsapp_check_temporal_freshness',
    'whatsapp_clean_workspace', 'whatsapp_create_api_key', 'whatsapp_delete_api_key',
    'whatsapp_get_ai_traffic', 'whatsapp_get_budget_state', 'whatsapp_get_current_time', 'whatsapp_get_operation',
    'whatsapp_get_usage_summary', 'whatsapp_get_workspace_stats', 'whatsapp_inbound_archive_requeue',
    'whatsapp_inbound_archive_status', 'whatsapp_inbound_job_requeue', 'whatsapp_list_api_keys',
    'whatsapp_list_notices', 'whatsapp_mark_notice_read', 'whatsapp_query_sql_readonly',
    'whatsapp_raise_notice', 'whatsapp_reset_workspace',
  ],
  planner: [
    'whatsapp_list_agent_tools', 'whatsapp_run_agent_plan',
  ],
  sales: [
    'whatsapp_apply_catalog_feed', 'whatsapp_catalog_sync_health', 'whatsapp_delete_sales_product',
    'whatsapp_get_pipeline_intelligence', 'whatsapp_get_radar_alerts', 'whatsapp_get_sales_config',
    'whatsapp_get_sales_pipeline', 'whatsapp_list_catalog_feed_sources', 'whatsapp_list_sales_catalog',
    'whatsapp_list_sales_orders', 'whatsapp_order_timeline', 'whatsapp_plan_catalog_feed',
    'whatsapp_simulate_sales', 'whatsapp_store_event_log', 'whatsapp_update_radar_alert_settings',
    'whatsapp_update_sales_config', 'whatsapp_update_sales_deal', 'whatsapp_upsert_sales_product',
  ],
  settings: [
    'whatsapp_clone_voice', 'whatsapp_create_designed_voice', 'whatsapp_delete_designed_voice',
    'whatsapp_design_voice_ai', 'whatsapp_erase_voice_samples', 'whatsapp_get_persona_settings',
    'whatsapp_list_designed_voices', 'whatsapp_reclone_voice', 'whatsapp_rename_designed_voice',
    'whatsapp_revoke_designed_voice_consent', 'whatsapp_simulate_reply', 'whatsapp_update_persona_settings',
  ],
  status_posts: [
    'whatsapp_status_cancel', 'whatsapp_status_create', 'whatsapp_status_delete', 'whatsapp_status_get',
    'whatsapp_status_list', 'whatsapp_status_preview_audience', 'whatsapp_status_repost',
    'whatsapp_status_reschedule',
  ],
  team: [
    'whatsapp_get_ceo_settings', 'whatsapp_task_switch', 'whatsapp_team_consensus',
    'whatsapp_update_ceo_settings',
  ],
};

const BY_TOOL = new Map<string, McpToolCategory>();
function isCategory(name: string): name is McpToolCategory {
  return Object.hasOwn(MCP_TOOL_CATEGORY_DESCRIPTIONS, name);
}
for (const [category, tools] of Object.entries(MCP_TOOL_CATEGORIES)) {
  if (!isCategory(category)) continue;
  for (const tool of tools) {
    if (BY_TOOL.has(tool)) throw new Error(`MCP tool ${tool} is listed in two categories`);
    BY_TOOL.set(tool, category);
  }
}

/** The category a tool belongs to, or undefined for a name no category lists. */
export function mcpToolCategory(tool: string): McpToolCategory | undefined {
  return BY_TOOL.get(tool);
}
