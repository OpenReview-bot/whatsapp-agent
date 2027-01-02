/**
 * #249 part 2: every table the runtime creates, and what it holds about a contact. The data-subject
 * service exports and erases a contact from this list, and a test scans the sources so a new table
 * cannot ship without a line here.
 */

/** A column that holds a contact key: a chat or alias JID, a directory contact id, or a phone number. */
export interface ContactColumn {
  readonly name: string;
  /** A phone number as typed (spaces, dashes, a leading +); compared by its digits. */
  readonly phone?: true;
}

/** Rows found through a parent table's key, for tables that hold no contact key of their own. */
export interface ParentLink {
  readonly parent: string;
  readonly parentKey: string;
  readonly columns: readonly string[];
  /** When keys are unique per brand only, the brand column both tables share. */
  readonly brandColumn?: string;
}

/**
 * Rows linked to the contact's rows through an edge table, and to nothing else: an order or a
 * ticket the contact's message created. A row another contact also links to stays.
 */
export interface ExclusiveNeighbors {
  readonly edges: string;
  readonly ends: readonly [string, string];
  readonly key: string;
  readonly brandColumn: string;
  /** Columns that may hold the contact's words on a row another contact also links to: cleared. */
  readonly clearWhenShared: readonly string[];
}

/** Sends still waiting when the contact is erased: failed, with an event, so the outbox skips them. */
export interface OpenSends {
  readonly stateColumn: string;
  readonly states: readonly string[];
  readonly failedState: string;
  readonly events: string;
  /** Attempts still open on a failed send are closed, so nothing counts them as in flight. */
  readonly attempts: string;
}

export type TableEntry =
  /** Rows about the contact: exported, then deleted. */
  | {
      readonly kind: 'contact';
      readonly columns?: readonly ContactColumn[];
      readonly via?: readonly ParentLink[];
      readonly neighbors?: ExclusiveNeighbors;
      /**
       * Columns erased with the contact but kept out of the privacy export:
       * secret-adjacent material (e.g. #579 media retrieval keys) follows the
       * session-key precedent — names and metadata export, key contents do not.
       */
      readonly redactColumns?: readonly string[];
      /**
       * Directory rows kept when the contact opted out of follow-ups: the opt-out is keyed by the
       * directory contact id, so the entry must stay for a returning number to find it.
       */
      readonly keepWhenOptedOut?: readonly string[];
    }
  /**
   * The send ledger: rows stay so counts and delivery state hold, but the text goes and the chat
   * and source ids become erasure markers.
   */
  | {
      readonly kind: 'ledger';
      readonly columns: readonly ContactColumn[];
      readonly idColumn: string;
      readonly keyColumn: string;
      readonly sourceColumn: string;
      readonly textColumns: readonly string[];
      readonly open: OpenSends;
    }
  /** A brand-wide notebook stored as text, with one section per contact: only those sections go. */
  | { readonly kind: 'notebook'; readonly textColumn: string; readonly typeColumn: string; readonly type: string }
  /** Kept on purpose after an erasure, so the contact is never messaged again. Exported. */
  | { readonly kind: 'suppression'; readonly columns: readonly ContactColumn[]; readonly reason: string }
  /** Team Coordinator and executive assistant data: team members, not customers. */
  | { readonly kind: 'team'; readonly reason: string }
  /** Holds nothing about a contact. */
  | { readonly kind: 'none'; readonly reason: string };

const cols = (...names: string[]): ContactColumn[] => names.map((name) => ({ name }));
const phone = (name: string): ContactColumn => ({ name, phone: true });
const none = (reason: string): TableEntry => ({ kind: 'none', reason });
const team = (reason: string): TableEntry => ({ kind: 'team', reason });

export const CONTACT_DATA_INVENTORY: Readonly<Record<string, TableEntry>> = {
  // fable_whatsapp.db: conversations
  agenda_reservations: { kind: 'contact', columns: cols('contact_id') },
  agenda_reservations_v2: { kind: 'contact', columns: cols('contact_id') },
  agenda_owner_schedules: none('Owner-configured service availability incl. optional provider person-filter ids; no customer identifiers'),
  agenda_calendar_bindings: none('Owner calendar binding; token env-var names and owner-configured provider person-filter ids only, no customer identifiers'),
  agenda_waitlist: { kind: 'contact', columns: cols('contact_id') },
  agenda_reminder_transports: none('Owner reminder transport config; env-var names only, no customer identifiers'),
  agenda_reminder_contacts: { kind: 'contact', columns: [...cols('contact_id'), phone('sms_phone')] },
  agenda_reminder_suppressions: { kind: 'contact', columns: [phone('address')] },
  agenda_reminder_deliveries: { kind: 'contact', columns: [...cols('contact_id'), phone('address')] },
  // Transient rebuild target of the v3 unification migration (renamed in place).
  agenda_reminder_deliveries_v3: { kind: 'contact', columns: [...cols('contact_id'), phone('address')] },
  agenda_reminder_optout_events: { kind: 'contact', columns: [phone('address')] },
  agenda_payment_config: none('Owner booking payment slot config; env-var names only, no customer identifiers'),
  agenda_payments: { kind: 'contact', columns: cols('contact_id') },
  // Transient rebuild target of the v2 deposit-split migration (renamed in place).
  agenda_payments_v2: { kind: 'contact', columns: cols('contact_id') },
  agenda_payment_events: none('Payment webhook replay ledger; provider event ids and booking references only, no customer identifiers'),
  // #461 public booking: pages are owner configuration; bookings carry the
  // visitor's name plus phone/email (matched by phone digits on erasure;
  // contact_id is a salted pub: hash, never a chat id).
  agenda_public_pages: none('Owner-configured public booking pages; service/provider ids and page copy only'),
  agenda_public_bookings: { kind: 'contact', columns: [phone('phone'), ...cols('email', 'contact_id')] },
  agenda_public_secrets: none('Per-brand manage-token signing secret; no contact identifiers'),
  // #461 public waitlist: visitor identity mirrors public bookings; offer
  // deliveries name the WhatsApp chat the claim link was sent to.
  agenda_public_waitlist: { kind: 'contact', columns: [phone('phone'), ...cols('email', 'contact_id')] },
  agenda_public_offer_deliveries: { kind: 'contact', columns: cols('chat_id') },
  agenda_public_offer_deliveries_v3: { kind: 'contact', columns: cols('chat_id') },
  // #461 template fallback: settings are owner configuration; outbound
  // rows name the WhatsApp chat each reminder/offer is owed to.
  agenda_message_settings: none('Owner-configured waitlist offer template; no customer identifiers'),
  agenda_outbound: { kind: 'contact', columns: cols('chat_id') },
  // #461 booking lane: in-chat offers name the WhatsApp chat they were sent to.
  agenda_booking_offers: { kind: 'contact', columns: cols('chat_id') },
  chats: { kind: 'contact', columns: [...cols('id'), phone('phone_number')] },
  messages: { kind: 'contact', columns: cols('chat_id', 'sender') },
  // #578: the FTS5 index over message text. Rows carry chat_id so erasure can
  // address them by contact; the messages delete trigger removes a row with
  // its message on every other deletion path.
  message_search_fts: { kind: 'contact', columns: cols('chat_id') },
  // #579: media descriptors describe the contact's media; retrieval material
  // (media keys, CDN paths) is redacted from exports like session keys, and
  // erasing the rows orphans the cached bytes for the cache sweep.
  media_descriptors: { kind: 'contact', columns: cols('chat_id'), redactColumns: ['retrieval_json'] },
  drafts: { kind: 'contact', columns: cols('chat_id') },
  // #321: per-turn rule traces name the chat whose reply they explain.
  rule_traces: { kind: 'contact', columns: cols('chat_id') },
  // #297: draft outcome labels name the chat; they store no message text, only
  // the gate features and an edit ratio, but they are still the contact's rows.
  draft_outcomes: { kind: 'contact', columns: cols('chat_id') },
  // #321: open continuous-rule windows name the chat they govern.
  rule_windows: { kind: 'contact', columns: cols('chat_id') },
  // #320: per-turn claim-gate verdicts name the chat whose reply they explain.
  claim_gate_traces: { kind: 'contact', columns: cols('chat_id') },
  // #320 backfill: run rows are counts only, but the resume cursor is a chat id.
  claim_backfill_runs: { kind: 'contact', columns: cols('cursor', 'next_cursor') },
  // #580: history coverage watermarks name the chat whose backfill they track.
  history_coverage: { kind: 'contact', columns: cols('chat_id') },
  contact_dossiers: { kind: 'contact', columns: [...cols('chat_id'), phone('phone')] },
  contact_memories: { kind: 'contact', columns: cols('jid') },
  chat_pre_resolved_context: { kind: 'contact', columns: cols('chat_id') },
  conversation_folds: { kind: 'contact', columns: cols('chat_id') },
  conversation_fold_messages: { kind: 'contact', columns: cols('chat_id') },
  conversation_fold_sources: {
    kind: 'contact',
    via: [{ parent: 'conversation_folds', parentKey: 'id', columns: ['tier_two_fold_id', 'source_fold_id'] }],
  },
  predictive_scores: { kind: 'contact', columns: cols('chat_id') },
  experience_trajectories: { kind: 'contact', columns: cols('chat_id') },
  learning_reflections: { kind: 'contact', columns: cols('chat_id') },
  // #419: lifecycle audit rows about one conversation (status, assignment, response times).
  conversation_lifecycle_events: { kind: 'contact', columns: cols('chat_id') },
  // #905: operator internal notes on a conversation; strictly internal (never sent or prompted).
  conversation_notes: { kind: 'contact', columns: cols('chat_id') },
  // #923: standing agreements are about one contact.
  contact_agreements: { kind: 'contact', columns: cols('chat_id') },
  // #961: anti-forward flags name the group and the flagged sender (metadata only).
  group_anti_forward_flags: { kind: 'contact', columns: cols('chat_id', 'sender') },
  // #902: auto-assignment strategy settings, roster rotation/opt-out state, and blind queue tickets.
  assignment_settings: none('Workspace assignment strategy setting; no contact identifiers'),
  assignment_roster_state: none('Roster rotation timestamps and opt-out flags; no contact identifiers'),
  assignment_queue_tickets: { kind: 'contact', columns: cols('chat_id') },
  // #899: SLA escalation ladder settings, per-chat state, and notification dedup ledger.
  conversation_sla_settings: none('Owner-configured SLA targets, caps, working hours, and auto-resume flags; no customer identifiers'),
  conversation_sla_state: { kind: 'contact', columns: cols('chat_id') },
  conversation_sla_notifications: { kind: 'contact', columns: cols('chat_id') },
  // #500: call log rows name the calling contact (chat id + raw caller jid).
  call_log: { kind: 'contact', columns: cols('chat_id', 'caller_jid') },
  // #495: edit/delete audit rows hold the contact's superseded message text.
  message_edits: { kind: 'contact', columns: cols('chat_id', 'actor') },
  // #501: a group snapshot is about its owner contact; member JIDs inside the
  // roster JSON are scrubbed by the roster step in data-subject.ts.
  group_metadata: { kind: 'contact', columns: cols('group_id', 'owner_jid') },
  // #501: invite audit rows name the invite recipient and ride their group.
  group_invite_audit: {
    kind: 'contact',
    columns: cols('target_chat_id'),
    via: [{ parent: 'group_metadata', parentKey: 'group_id', columns: ['group_id'] }],
  },
  // #501 slice 2: admin audit rows ride their group; target JIDs inside
  // targets_json are scrubbed by the JSON step in data-subject.ts.
  group_admin_audit: {
    kind: 'contact',
    via: [{ parent: 'group_metadata', parentKey: 'group_id', columns: ['group_id'] }],
  },
  // #501 slice 2: pending confirmations ride their group and expire in
  // minutes; participant JIDs inside payload_json are scrubbed the same way.
  group_action_approvals: {
    kind: 'contact',
    via: [{ parent: 'group_metadata', parentKey: 'group_id', columns: ['group_id'] }],
  },
  // #501 slice 3: a join-request row is about its requester; erasure deletes
  // the row outright (the queue entry is the contact's own request).
  group_join_requests: { kind: 'contact', columns: cols('participant_jid', 'participant_lid') },
  // #501 slice 4: a policy rides its group; allowlist/denylist JIDs inside
  // the JSON lists are scrubbed by the JSON step in data-subject.ts.
  group_join_policies: {
    kind: 'contact',
    via: [{ parent: 'group_metadata', parentKey: 'group_id', columns: ['group_id'] }],
  },
  // #625: dossier fact audit rows track one contact's fact lifecycle (ids/reasons only).
  dossier_fact_audit: { kind: 'contact', columns: cols('chat_id') },
  // #257: outbound budget rows name the contact a send went to (events,
  // signals, reply evidence); account/pause/refusal rows carry no contact id.
  outbound_accounts: none('Paired-number first-seen anchor for warm-up age; account key only'),
  outbound_events: { kind: 'contact', columns: cols('chat_id') },
  outbound_signals: { kind: 'contact', columns: cols('chat_id') },
  outbound_inbound_replies: { kind: 'contact', columns: cols('chat_id') },
  outbound_pause: none('Number-level proactive-send pause state; no contact identifiers'),
  outbound_refusals: none('Budget hold bookkeeping keyed by send intent; the text lives on the send intent'),
  // #904: read-only Meta Cloud analytics TTL cache (aggregated metrics & WABA billing currency).
  meta_analytics_cache: none('TTL cache of aggregated read-only Meta Cloud analytics and WABA billing currency; no contact identifiers'),
  // #493: verification rows name the contact by number, chat id, and captured LID.
  whatsapp_verification: { kind: 'contact', columns: [...cols('chat_id', 'lid_jid'), phone('phone_digits')] },
  // #497: poll definitions name their chat and creator; votes name each voter.
  polls: { kind: 'contact', columns: cols('chat_id', 'creator_jid') },
  poll_votes: { kind: 'contact', columns: cols('chat_id', 'voter_jid') },
  inbound_jobs: { kind: 'contact', columns: cols('chat_id') },
  inbound_job_clock: none('A single monotonic integer; no contact identifiers or messages'),
  webhook_archive_contacts: { kind: 'contact', columns: cols('chat_id') },
  webhook_archive: {
    kind: 'contact',
    via: [{ parent: 'webhook_archive_contacts', parentKey: 'archive_id', columns: ['id'] }],
  },
  inbound_job_events: { kind: 'contact', via: [{ parent: 'inbound_jobs', parentKey: 'id', columns: ['job_id'] }] },
  send_intents: {
    kind: 'ledger',
    columns: cols('chat_id'),
    idColumn: 'id',
    keyColumn: 'chat_id',
    sourceColumn: 'source_id',
    textColumns: ['payload_json'],
    open: {
      stateColumn: 'state',
      states: ['queued', 'attempting', 'uncertain'],
      failedState: 'failed',
      events: 'send_intent_events',
      attempts: 'send_attempts',
    },
  },
  send_attempts: none('timing and outcome of a send; the text lives on the send intent'),
  send_intent_events: none('state changes of a send; the text lives on the send intent'),
  send_receipt_buffer: { kind: 'contact', columns: cols('chat_id') },
  decision_envelopes: { kind: 'contact', columns: cols('chat_id') },
  ai_usage_records: none('model usage and cost per workspace (#215); no chat id, message text or contact'),
  budget_policies: none('owner budget limits per workspace (#215); no contact data'),
  budget_incidents: none('budget threshold incidents per workspace (#215); no contact data'),
  // fable_whatsapp.db: memory
  enterprise_memories: { kind: 'contact', columns: cols('scope_id') },
  enterprise_memory_events: {
    kind: 'contact',
    columns: cols('scope_id'),
    via: [{ parent: 'enterprise_memories', parentKey: 'id', columns: ['memory_id'] }],
  },
  memory_embeddings: { kind: 'contact', via: [{ parent: 'enterprise_memories', parentKey: 'id', columns: ['memory_id'] }] },
  memory_entities: { kind: 'contact', columns: cols('scope_id') },
  memory_relationships: { kind: 'contact', columns: cols('scope_id') },
  memory_exclusive_relations: { kind: 'contact', columns: cols('scope_id') },
  memory_graph_versions: { kind: 'contact', columns: cols('scope_id') },
  entity_aspects: { kind: 'contact', columns: cols('entity_id') },
  kg_entities: {
    kind: 'contact',
    columns: cols('external_key'),
    neighbors: { edges: 'kg_edges', ends: ['source_id', 'target_id'], key: 'id', brandColumn: 'brand_id', clearWhenShared: ['summary'] },
  },
  kg_edges: {
    kind: 'contact',
    via: [{ parent: 'kg_entities', parentKey: 'id', columns: ['source_id', 'target_id'], brandColumn: 'brand_id' }],
  },
  experience_cases: none('task patterns learned across chats, with no chat id'),
  learning_states: { kind: 'notebook', textColumn: 'content', typeColumn: 'state_type', type: 'notebook' },
  // fable_whatsapp.db: CRM and broadcasts
  crm_contact_tags: { kind: 'contact', columns: cols('chat_id') },
  crm_contact_merges: { kind: 'contact', columns: cols('survivor_chat_id', 'source_chat_id') },
  broadcast_recipients: { kind: 'contact', columns: [...cols('chat_id'), phone('phone_number')] },
  broadcast_opt_outs: {
    kind: 'suppression',
    columns: cols('chat_id'),
    reason: 'an opt-out must outlive the erasure, or the next campaign would message the contact again',
  },
  broadcast_campaigns: none('campaign settings'),
  status_posts: none('status post content and segment settings'),
  status_post_views: { kind: 'contact', columns: cols('viewer_jid') },
  meta_templates: none('Meta template approval statuses'),
  meta_template_sync_state: none('template sync bookkeeping'),
  meta_flows: none('Synced Meta WhatsApp Flow definitions and validation metadata'),
  meta_flow_sync_state: none('Meta flow sync bookkeeping'),
  meta_flow_submissions: { kind: 'contact', columns: cols('chat_id') },
  crm_api_keys: none('API keys'),
  crm_automations: none('automation rules'),
  crm_quick_replies: none('saved reply templates'),
  crm_tags: none('tag names'),
  // #502: label↔tag link rows hold label ids, tag ids, and names — no chat id.
  crm_label_links: none('WhatsApp label to CRM tag links; label and tag names, no chat id'),
  // #924: definitions are owner configuration; values and their
  // before/after events are contact data and erase with the contact.
  crm_custom_fields: none('custom field definitions; labels and options, no chat id'),
  crm_custom_field_values: { kind: 'contact', columns: cols('chat_id') },
  crm_custom_field_events: { kind: 'contact', columns: cols('chat_id') },
  crm_webhook_deliveries: { kind: 'contact', columns: cols('chat_id') },
  crm_webhook_alerts: none('operator alerts about webhook endpoints'),
  // #925: operator notices hold metadata only (phone-like text refused at write);
  // recipients name staff person ids, never a customer chat.
  operator_notices: none('operator notices, metadata only'),
  operator_notice_recipients: none('staff person ids and per-person read state'),
  crm_webhook_endpoints: none('webhook settings'),
  // #504: Chatwoot bridge. Mappings and the mirror outbox name the chat (the
  // outbox payload carries message text, so erasure must stop pending mirrors);
  // inbound webhook archives are found through the mapping's conversation id.
  chatwoot_mappings: { kind: 'contact', columns: cols('chat_id') },
  chatwoot_message_map: { kind: 'contact', columns: cols('chat_id') },
  chatwoot_outbox: { kind: 'contact', columns: cols('chat_id') },
  chatwoot_inbound: {
    kind: 'contact',
    via: [{ parent: 'chatwoot_mappings', parentKey: 'conversation_id', columns: ['conversation_id'], brandColumn: 'brand_id' }],
  },
  chatwoot_settings: none('owner bridge configuration; no contact identifiers'),
  chatwoot_bridge_state: none('bridge pause and sync bookkeeping; no contact identifiers'),
  // #504 depth: staged bytes are the contact's own media, so erasure
  // deletes them with the contact; audit rows name the chat (no content).
  chatwoot_media_stage: { kind: 'contact', columns: cols('chat_id') },
  chatwoot_sync_audit: { kind: 'contact', columns: cols('chat_id') },
  // #504 remainder: live mirror sessions carry the contact's own
  // coordinates, so they export and erase with the contact.
  chatwoot_live_sessions: { kind: 'contact', columns: cols('chat_id', 'sender_id') },
  // #504 remainder: owner live-share sessions name the chat they were
  // shared with (the coordinates are the owner's own trail); they
  // export and erase with that contact like the messages they anchor.
  live_share_sessions: { kind: 'contact', columns: cols('chat_id') },
  // Stored API responses can carry the contact's own words (a sent text, a
  // created dossier), so receipts about a contact export and erase with
  // them; receipts with no chat_id (API keys, webhooks, tags) hold no
  // contact data and never match.
  idempotency_receipts: { kind: 'contact', columns: cols('chat_id') },
  data_subject_erasures: none('the erasure audit itself: a hashed number and a date'),
  fast_decision_observations: none('Jev fast-decision verdicts, timing and cost only; no message text or chat id (#456)'),
  fast_decision_task_states: none('Jev fast-decision lifecycle states set by the owner (#456)'),
  schema_migrations: none('schema versions'),
  // #927: which first-run setup steps the owner skipped, and whether the wizard was closed.
  setup_progress: none('setup steps skipped per brand, with no contact fields'),
  // #929: the id a portable export carries, so a restore can tell this install's file from another's.
  portable_install: none('a random id for this install, with no contact fields'),
  // #1112: scoped dashboard client tokens, stored as a hash with a label and scopes.
  client_tokens: none('dashboard client tokens: a hash, a label, scopes and timestamps, with no contact fields'),
  transport_health: none('transport liveness timestamps and watchdog alert state, with no chat id'),
  transport_recycle_attempts: none('watchdog socket-recycle timestamps, with no chat id'),
  // agent-followups.sqlite
  engagement_triggers: { kind: 'contact', columns: cols('contact_id') },
  engagement_optouts: {
    kind: 'suppression',
    columns: cols('contact_id'),
    reason: 'an opt-out must outlive the erasure, or a follow-up would message the contact again',
  },
  // agent-customer.sqlite
  customer_facts: { kind: 'contact', columns: cols('contact_id') },
  customer_cases: { kind: 'contact', columns: cols('contact_id') },
  // agent-actions.sqlite
  agent_workflows: { kind: 'contact', columns: cols('contact_id') },
  agent_tool_runs: { kind: 'contact', via: [{ parent: 'agent_workflows', parentKey: 'workflow_id', columns: ['workflow_id'] }] },
  // sales
  sales_deals: { kind: 'contact', columns: cols('chat_id') },
  sales_stage_transitions: { kind: 'contact', columns: cols('chat_id') },
  sales_deal_events: { kind: 'contact', columns: cols('chat_id') },
  sales_next_action_proposals: { kind: 'contact', columns: cols('chat_id') },
  sales_deal_checklist_items: { kind: 'contact', columns: cols('chat_id') },
  sales_radar_alerts: { kind: 'contact', columns: cols('chat_id') },
  sales_radar_alert_events: { kind: 'contact', columns: cols('chat_id') },
  sales_pipeline_settings: none('pipeline forecast settings'),
  sales_loss_reasons: none('loss reason taxonomy'),
  sales_configs: none('sales settings'),
  sales_catalog: none('the product catalog'),
  catalog_feed_sources: none('catalog feed settings'),
  catalog_sync_runs: none('catalog sync run summaries'),
  store_connections: none('store webhook settings'),
  store_order_privacy_key: none('private key for order erasure markers'),
  store_erased_order_keys: none('keyed order digests kept to prevent reimport; no order or contact fields'),
  store_webhook_events: { kind: 'contact', columns: [{ name: 'chat_id' }, { name: 'phone', phone: true }] },
  sales_orders: { kind: 'contact', columns: [{ name: 'chat_id' }, { name: 'phone', phone: true }] },
  // #944: a customer's request to cancel one of their orders.
  sales_order_cancellation_requests: { kind: 'contact', columns: cols('chat_id') },
  // #969: the owner's delivery zones: area names and fees, about no one.
  // #945: a chat's live order capture (may hold the customer's name) and each chat order's delivery address.
  sales_chat_order_captures: { kind: 'contact', columns: cols('chat_id') },
  sales_chat_order_addresses: { kind: 'contact', columns: cols('chat_id') },
  // #1131: a customer's prepaid transfer reference for a chat order, waiting on the owner's check.
  sales_transfer_claims: { kind: 'contact', columns: cols('chat_id') },
  sales_transfer_claim_key: none('private key for keyed transfer reference digests'),
  sales_transfer_references_used: none('keyed digests of transfer references that paid an order, kept to prevent reuse; no order or contact fields'),
  sales_delivery_zones: none('owner-configured delivery zones: area names, fees and times; no contact fields'),
  // #462 commercial proposals: the document a customer is asked to accept, so it is about them.
  sales_proposals: { kind: 'contact', columns: cols('chat_id') },
  sales_proposal_items: {
    kind: 'contact',
    via: [{ parent: 'sales_proposals', parentKey: 'id', columns: ['proposal_id'] }],
  },
  sales_proposal_counters: none('per-brand proposal numbering, with no contact fields'),
  // prompt-versions.sqlite
  // fable_whatsapp.db, #221 slice 2
  integration_manifest_drafts: none('imported integration manifests and their risk reviews, with no contact fields'),
  integration_draft_verifications: none('sandbox verification runs of integration drafts, with no contact fields'),
  integration_revisions: none('approval and activation state of integration revisions, with no contact fields'),
  integration_published_tools: none('tools of active integration revisions, with no contact fields'),
  integration_audit: none('append-only audit of integration approvals and revocations, with no contact fields'),
  settings_audit_log: none('append-only audit of operator settings and resource changes, with allowlisted fields and no contact fields'),
  // #930: ids that name a person are kept only as a salted hash, and diffs are redacted.
  audit_chain: none('hash-chained audit of changes and sensitive reads: actors, actions, hashed ids and redacted diffs; no contact fields'),
  // #217: the account registry file sits outside every data directory and names business accounts only.
  // Salla SaaS control plane (docs/salla): merchants and their sealed tokens, and the webhook
  // receipts, whose payloads can carry a customer's order details; found by the customer's phone.
  salla_tenants: none('Salla merchants: store name and domain, plan, sync state and sealed OAuth tokens; no customer fields'),
  salla_webhook_receipts: { kind: 'contact', columns: [phone('customer_phone')] },
  salla_abandoned_carts: { kind: 'contact', columns: [phone('customer_phone_e164')] },
  salla_cod_confirmations: { kind: 'contact', columns: [phone('customer_phone_e164')] },
  salla_outbox: { kind: 'contact', columns: [phone('customer_phone_e164')] },
  salla_contact_optouts: { kind: 'suppression', columns: [phone('customer_phone_e164')], reason: 'a Salla customer who asked for no cart reminders stays opted out after an erasure' },
  salla_automation_settings: none('each Salla merchant\'s cart and COD automation switches; no customer fields'),
  salla_launch_tokens: none('hashes of single-use Salla merchant cockpit links, with expiry; no customer fields'),
  salla_merchant_profiles: none('each Salla merchant\'s cockpit settings: reply mode, tone and store policy text; no customer fields'),
  salla_refresh_leases: none('which process holds a Salla merchant token refresh, with expiry; no customer fields'),
  account_instances: none('registered WhatsApp account instances: label, transport, the business number served and its directories; no contact fields'),
  account_audit: none('append-only audit of account lifecycle changes, with no contact fields'),
  account_alias_history: none('retired account aliases, so an old alias never resolves to another account; no contact fields'),
  account_registry_settings: none('registry settings such as the default account id; no contact fields'),
  account_pairing_leases: none('per-account pairing leases with a process holder and expiry; no contact fields'),
  account_pairing_grants: none('owner approvals for one live pairing per account, with expiry; no contact fields'),
  account_audit_v2: none('transient copy of account_audit while schema v2 rebuilds it; renamed back in the same migration'),
  prompt_versions: none('immutable prompt layer versions, with no contact fields'),
  prompt_pointers: none('the version each scope currently resolves to, with no contact fields'),
  // attribution.sqlite
  attribution_touches: { kind: 'contact', columns: cols('chat_id') },
  attribution_conversions: { kind: 'contact', columns: cols('chat_id') },
  // #463 slice b: a pending funnel click names a contact only once bound; unbound
  // rows carry click ids under a hashed token and expire with the retention sweep.
  attribution_pending_clicks: { kind: 'contact', columns: cols('bound_chat_id') },
  // #463 remainders: owner rules settings carry no contact fields; Lead Ads
  // rows name the contact they intaken into.
  attribution_settings: none('per-brand attribution rules settings, with no contact fields'),
  attribution_lead_ads: { kind: 'contact', columns: cols('chat_id') },
  // proactive-intelligence.sqlite
  proactive_commitments: { kind: 'contact', columns: cols('chat_id', 'contact_id') },
  proactive_opportunities: { kind: 'contact', columns: cols('chat_id', 'contact_id') },
  proactive_playbook_configs: none('per-brand proactive playbook settings, with no contact fields'),
  proactive_knowledge_gaps: none('aggregated brand knowledge gap topics, with no contact fields'),
  proactive_learning_stats: none('aggregate bandit arm outcome counters, with no contact fields'),
  // #926: owner time rules, and the ledger of each firing for a contact.
  crm_time_rules: none('owner-authored time rules: conditions and internal actions, with no contact fields'),
  crm_time_rule_runs: { kind: 'contact', columns: cols('chat_id') },
  // #931: a client's deliverables and their approval rounds.
  crm_deliverables: { kind: 'contact', columns: cols('chat_id') },
  crm_deliverable_changes: { kind: 'contact', columns: cols('chat_id') },
  attribution_secret: none('private key for attribution proof hashes'),
  // other stores
  rsi_transitions: { kind: 'contact', columns: cols('chat_id') },
  rsi_generations: none('self-improvement generations, with no chat id'),
  rsi_world_weights: none('learned weights, with no chat id'),
  task_claims: { kind: 'contact', columns: cols('chat_id') },
  task_dependencies: { kind: 'contact', via: [{ parent: 'task_claims', parentKey: 'id', columns: ['task_id', 'depends_on_id'] }] },
  initiated_conversations: { kind: 'contact', columns: cols('chat_id') },
  inbound_planner_turns: { kind: 'contact', columns: cols('chat_id') },
  agent_evaluations: none('answer evaluations, keyed by a question hash'),
  // agent-flywheel.sqlite (#458)
  flywheel_verdicts: { kind: 'contact', columns: cols('chat_id') },
  flywheel_proposals: none('flywheel proposals cite turn ids as evidence, with no contact fields'),
  flywheel_proposals_v2: none('transient rebuild table for the #458 slice-2 proposals migration; renamed to flywheel_proposals in the same migration'),
  flywheel_lessons: none('applied flywheel lessons cite turn ids as evidence, with no contact fields'),
  flywheel_lesson_audit: none('flywheel lesson audit entries record owner actions, with no contact fields'),
  flywheel_retrieval_observations: none('retrieval score observations, with no contact fields'),
  flywheel_judge_runs: none('flywheel judge run accounting, with no contact fields'),
  flywheel_lessons_v3: none('transient rebuild table for the #458 slice-3 lessons migration; renamed to flywheel_lessons in the same migration'),
  flywheel_route_records: { kind: 'contact', columns: cols('chat_id') },
  flywheel_turn_events: { kind: 'contact', columns: cols('chat_id') },
  flywheel_grounding_traces: { kind: 'contact', columns: cols('chat_id') },
  brand_sheet_connectors: none('connector settings'),
  brand_sources: none('brand knowledge sources'),
  brand_source_versions: none('brand knowledge versions'),
  knowledge_chunks: none('brand knowledge text'),
  knowledge_fts: none('the search index over brand knowledge'),
  // contact-identity.sqlite
  identity_contacts: { kind: 'contact', columns: cols('id'), keepWhenOptedOut: ['id'] },
  identity_aliases: { kind: 'contact', columns: cols('jid', 'contact_id'), keepWhenOptedOut: ['contact_id'] },
  identity_direct_evidence: { kind: 'contact', columns: cols('jid') },
  identity_consent_aliases: { kind: 'contact', columns: cols('jid') },
  identity_consent_audit: { kind: 'contact', columns: cols('jid') },
  identity_merges: {
    kind: 'contact',
    columns: cols('primary_jid', 'related_jid', 'primary_contact_id', 'related_contact_id'),
    keepWhenOptedOut: ['primary_contact_id', 'related_contact_id'],
  },
  identity_reviews: { kind: 'contact', columns: cols('first_jid', 'second_jid') },
  // executive-ceo.sqlite and team-consensus.sqlite
  ceo_executive_settings: team('the owner’s assistant settings'),
  ceo_followup_threads: team('follow-ups with team members'),
  ceo_followup_threads_v5: team('follow-ups with team members'),
  ceo_pending_commands: team('commands from the owner to team members'),
  ceo_reply_routing: team('how team replies were routed to the owner'),
  // #305: completion claims a team member made and how the verifier decided them.
  ceo_completion_claims: team('completion claims by team members and their verification decisions'),
  followup_dispositions: team('why a scheduled follow-up was sent, held or dropped'),
  ceo_contract_audit: team('the audit trail of delegation contract edits'),
  ceo_reminders: team('reminders the owner asked the assistant to bring up'),
  ceo_priorities: team('the owner’s priorities that the digest ranks work by'),
  executive_draft_edits: team('the owner’s edits to messages for team members'),
  executive_preference_settings: team('the owner’s preferences'),
  executive_preferences: team('the owner’s preferences'),
  team_conflicts: team('conflicts between team members'),
  team_mediation_decisions: team('mediation between team members'),
  team_roster: team('the team roster'),
  team_consensus_proposals: team('team votes'),
  team_consensus_votes: team('team votes'),
  // External MCP client hub: server configs & OAuth state are owner-scoped; chat overrides reference chat_id.
  mcp_connections: none('owner-managed external MCP server configurations and sealed credentials; no contact data'),
  mcp_oauth_state: none('owner-managed external MCP OAuth 2.1 state and sealed tokens; no contact data'),
  mcp_chat_tool_overrides: { kind: 'contact', columns: cols('chat_id') },
  // Inbound commerce event webhooks: endpoint configs are owner-scoped; outbound queue rows carry recipient phone_e164.
  webhook_endpoints: none('owner-managed inbound commerce webhook endpoint configurations and templates; no contact data'),
  outbound_event_queue: { kind: 'contact', columns: [phone('phone_e164')] },
  // #226: created only inside the rollback drill's forced-failing migration, in a throwaway
  // drill directory, and rolled back with it; never exists in an operator data directory.
  drill_partial: none('A synthetic id in a throwaway drill directory; no contact identifiers or messages'),
};

/** Team Coordinator tables share a prefix; they hold workspace members and tasks, not customers. */
const TEAM_COORDINATOR_PREFIX = 'tc_';
/** SQLite keeps the search index over brand knowledge in shadow tables named after it. */
const KNOWLEDGE_INDEX_PREFIX = 'knowledge_fts_';
/** SQLite keeps the #578 message search index in shadow tables named after it. */
const MESSAGE_INDEX_PREFIX = 'message_search_fts_';

/** The entry for a table, or undefined for a table this build does not know. */
export function inventoryEntry(table: string): TableEntry | undefined {
  if (table.startsWith(TEAM_COORDINATOR_PREFIX)) return team('Team Coordinator workspace data');
  if (table.startsWith(KNOWLEDGE_INDEX_PREFIX)) return none('the search index over brand knowledge');
  // FTS5 segments are rewritten by the index itself when rows go; they hold no
  // addressable contact rows of their own, so erasure targets the index table.
  if (table.startsWith(MESSAGE_INDEX_PREFIX)) return none('FTS5 segments of the message search index; rows are erased with the index table');
  return CONTACT_DATA_INVENTORY[table];
}
