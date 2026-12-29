/**
 * #216 (AC-21): inventory of every account-isolation boundary in the runtime.
 *
 * Each scope names its owner (the code that creates or guards it), how account
 * identity enters it today, the migration risk of carrying it into a
 * multiplexed (multi-account) runtime, and the proof state of its isolation:
 *
 * - `proven`   — a negative test drives scope A and asserts scope B is denied
 *                or unaffected. Only proven scopes may join multiplexing.
 * - `partial`  — scoping exists in the data model (brand/chat/workspace keys)
 *                but no negative test proves cross-scope denial end to end.
 * - `unproven` — no account component in the keying at all today.
 *
 * `partial` and `unproven` scopes block multiplexing (AC-21). This module
 * records facts only; the scope-owner and multiplexing design picks belong to
 * #205 (typed principals) and #215 (scoped admission). The guard in
 * tests/account-isolation-inventory.test.ts fails when a new store, cache,
 * worker, queue, or table appears without an entry here.
 */

export type IsolationCategory =
  | 'transport-session'
  | 'store'
  | 'cache'
  | 'credential'
  | 'worker'
  | 'queue'
  | 'export';

export type IsolationProof = 'proven' | 'partial' | 'unproven';
export type MigrationRisk = 'low' | 'medium' | 'high';

export interface AccountIsolationScope {
  readonly id: string;
  readonly category: IsolationCategory;
  /** Code that owns the boundary today. */
  readonly ownerPaths: readonly string[];
  /** How account identity enters this scope today. */
  readonly scopeKey: string;
  readonly migrationRisk: MigrationRisk;
  readonly migrationNote: string;
  readonly proof: IsolationProof;
  /** `tests/<file> :: <test name>` for proven scopes; null otherwise. */
  readonly negativeTest: string | null;
}

export function multiplexingBlocked(scope: AccountIsolationScope): boolean {
  return scope.proof !== 'proven';
}

export const ACCOUNT_ISOLATION_INVENTORY: readonly AccountIsolationScope[] = [
  {
    id: 'baileys-session',
    category: 'transport-session',
    ownerPaths: ['src/transport/whatsapp-socket.ts', 'src/transport/session-ownership.ts', 'src/transport/paired-creds.ts'],
    scopeKey: 'One session directory per process; Baileys creds carry the paired account identity (creds.me.id).',
    migrationRisk: 'high',
    migrationNote: 'Multiplexing needs one owned session directory and socket lifecycle per account; credential files must never be shared or copied between accounts.',
    proof: 'proven',
    negativeTest: 'tests/session-ownership.test.ts :: rejects a competing process before socket construction, even through a symlink, while distinct sessions work',
  },
  {
    id: 'meta-cloud-transport',
    category: 'transport-session',
    ownerPaths: ['src/transport/meta-cloud-api.ts', 'src/transport/meta-inbound-media.ts', 'src/transport/egress-proxy.ts'],
    scopeKey: 'Single configured phoneNumberId; inbound webhooks are matched to it and sends stamp transportAccountId.',
    migrationRisk: 'medium',
    migrationNote: 'Per-account phoneNumberId routing and webhook fan-out; the transportAccountId stamp already exists on send intents.',
    proof: 'proven',
    negativeTest: 'tests/meta-runtime-composition.test.ts :: owner sends one native prompt and sees only the verified canonical selection (wrong transportAccountId rejected with 400)',
  },
  {
    id: 'sqlite-main-store',
    category: 'store',
    ownerPaths: ['src/domain/db.ts', 'src/domain/data-dir.ts', 'src/domain/media-descriptor-store.ts', 'src/domain/media-cache.ts', 'src/domain/outbound-budget.ts', 'src/domain/whatsapp-verification-store.ts', 'src/domain/status-store.ts', 'src/domain/poll-store.ts', 'src/domain/live-share-store.ts', 'src/domain/decision-trace-store.ts', 'src/domain/rule-window-store.ts', 'src/domain/contact-memory-store.ts', 'src/domain/learning-state-store.ts', 'src/domain/dossier-store.ts', 'src/domain/draft-store.ts', 'src/domain/history-coverage-store.ts', 'src/domain/conversation-lifecycle-store.ts', 'src/domain/conversation-notes-store.ts', 'src/domain/assignment-store.ts', 'src/domain/message-correction-store.ts', 'src/domain/chat-merge-store.ts', 'src/domain/store-maintenance.ts', 'src/domain/db-schema.ts', 'src/persistence/sqlite/datastore.ts', 'src/persistence/sqlite/migrations.ts', 'src/persistence/sqlite/data-files.ts', 'src/persistence/data-directory-use.ts', 'src/domain/conversation-sla-store.ts'],
    scopeKey: 'One data directory per process (DATA_DIR); chats/messages keyed by chat JID with no account column.',
    migrationRisk: 'high',
    migrationNote: 'Either one data directory per account or an account column plus backfill on every chat-keyed table; JIDs collide across accounts (same customer, two numbers).',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'draft-outcomes',
    category: 'store',
    ownerPaths: ['src/domain/draft-outcomes.ts'],
    scopeKey: 'Append-only outcome rows carry brand_id and chat_id; calibration and summary reads filter by brand_id.',
    migrationRisk: 'medium',
    migrationNote: 'Brand is not account: two accounts under one brand would pool calibration data. Needs an account key on outcome rows or a schema-per-account decision (#205).',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'postgres-store',
    category: 'store',
    ownerPaths: ['src/persistence/postgres/learning-store.ts', 'src/persistence/postgres/migrate.ts', 'src/persistence/postgres/runtime-selection.ts', 'src/persistence/postgres/sqlite-import.ts', 'src/persistence/postgres/action-journal.ts'],
    scopeKey: 'wa_agent schema; brand_id leads primary keys (PRIMARY KEY (brand_id, id)); no account column.',
    migrationRisk: 'high',
    migrationNote: 'Brand is not account: two accounts under one brand would share rows. Needs an account key or a schema-per-account decision (#205).',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'send-ledger',
    category: 'queue',
    ownerPaths: ['src/domain/send-ledger.ts', 'src/domain/send-ledger-types.ts', 'src/domain/send-ledger-core.ts', 'src/domain/send-ledger-lifecycle.ts', 'src/domain/send-ledger-schema.ts', 'src/domain/send-intent-service.ts'],
    scopeKey: 'Send intents stamp transportAccountId at creation; dispatch denies when the live transport account differs.',
    migrationRisk: 'medium',
    migrationNote: 'Dispatch must select the transport by the stamped account instead of comparing against the single live one.',
    proof: 'proven',
    negativeTest: 'tests/meta-runtime-composition.test.ts :: owner sends one native prompt and sees only the verified canonical selection (wrong transportAccountId rejected with 400)',
  },
  {
    id: 'inbound-jobs',
    category: 'queue',
    ownerPaths: ['src/domain/inbound-job-ledger.ts'],
    scopeKey: 'Jobs keyed by chat JID; the receiving account is implied by the single transport.',
    migrationRisk: 'medium',
    migrationNote: 'Job rows need the receiving account stamped at ingest so workers never process another account\'s inbound work.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'media-object-store',
    category: 'store',
    ownerPaths: ['src/domain/media-object-store.ts'],
    scopeKey: 'Optional S3-compatible mirror of the media cache (#506): one bucket and MEDIA_S3_PREFIX per deployment; objects are keyed by content sha256 with no account component.',
    migrationRisk: 'medium',
    migrationNote: 'Content addressing dedupes identical bytes across accounts, so deletion must stay reference-aware; per-account prefixes (or per-account buckets) are needed before one bucket serves several accounts so erasure in one cannot remove another account\'s copy.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'media-store',
    category: 'store',
    ownerPaths: ['src/media/media-store.ts'],
    scopeKey: 'Allowlisted roots are the single process data directory outbox (<dataDir>/media-outbox) plus owner-configured WHATSAPP_MEDIA_ROOTS; media refs are root-relative names with no account component.',
    migrationRisk: 'medium',
    migrationNote: 'Multiplexing needs per-account media roots and outbox namespacing so one account cannot reference or overwrite another account\'s media refs; admission already canonicalizes refs and hash-proves bytes before dispatch.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'broadcast',
    category: 'store',
    ownerPaths: ['src/domain/broadcast-store.ts', 'src/domain/broadcast-types.ts', 'src/domain/broadcast-schema.ts'],
    scopeKey: 'Campaigns and recipients carry brand_id and chat_id; opt-outs are chat-keyed.',
    migrationRisk: 'medium',
    migrationNote: 'Opt-outs and recipient eligibility are per sending number in WhatsApp policy; brand keying alone does not separate two numbers of one brand.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'enterprise-memory',
    category: 'store',
    ownerPaths: ['src/domain/enterprise-memory.ts', 'src/domain/enterprise-memory-schema.ts', 'src/domain/memory-store.ts', 'src/domain/aspect-memory.ts', 'src/domain/entity-graph.ts', 'src/domain/fold-repository.ts', 'src/domain/learning-memory.ts', 'src/agent/brand-knowledge.ts', 'src/agent/customer-context.ts'],
    scopeKey: 'brand_id + scope + scope_id on every memory row and index; credential screening fails closed before writes.',
    migrationRisk: 'medium',
    migrationNote: 'Brand-scoped today; account multiplexing needs the account folded into scope_id or a new key column, plus cache re-keying (see caches).',
    proof: 'proven',
    negativeTest: 'tests/enterprise-memory.test.ts :: isolates memories by brandId and scope and excludes expired memories',
  },
  {
    id: 'identity-directory',
    category: 'store',
    ownerPaths: ['src/identity/contact-directory.ts', 'src/identity/contact-directory-schema.ts'],
    scopeKey: 'brand_id on every table; UNIQUE(brand_id, jid) on aliases; resolution joins on brand.',
    migrationRisk: 'low',
    migrationNote: 'Brand keying is complete and enforced by constraints; account multiplexing maps account→brand or adds an account key beside brand_id.',
    proof: 'proven',
    negativeTest: 'tests/account-isolation-negative.test.ts :: identity directory: a JID observed under brand A does not resolve under brand B',
  },
  {
    id: 'crm',
    category: 'store',
    ownerPaths: ['src/crm/crm-store.ts', 'src/crm/crm-store-core.ts', 'src/crm/crm-store-webhooks.ts', 'src/crm/crm-store-rows.ts', 'src/crm/crm-schema.ts'],
    scopeKey: 'brand_id on contacts, tags, merges, automations, webhook endpoints; crm_api_keys hold per-brand credentials.',
    migrationRisk: 'medium',
    migrationNote: 'Brand-complete rows; API keys and webhook deliveries must additionally bind to the sending account before multiplexing.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'chatwoot-bridge',
    category: 'store',
    ownerPaths: ['src/integrations/chatwoot/chatwoot-store.ts', 'src/integrations/chatwoot/chatwoot-schema.ts'],
    scopeKey: 'brand_id on settings, bridge state, chat/conversation mappings, message map, outbox, and inbound deliveries; Chatwoot account_id/inbox_id are stored per brand and every query is brand-filtered.',
    migrationRisk: 'medium',
    migrationNote: 'Rows are brand-complete, but the bridge runtime serves one configured Chatwoot account/inbox per brand; reply-back sends and staged payloads must bind to the owning WhatsApp account before multiplexing.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'sales',
    category: 'store',
    ownerPaths: ['src/sales/catalog-store.ts', 'src/sales/catalog-schema.ts', 'src/sales/orders-store.ts', 'src/sales/pipeline-store.ts', 'src/sales/pipeline-core.ts', 'src/sales/pipeline-schema.ts', 'src/sales/proposal-store.ts', 'src/sales/predictive-scorer.ts', 'src/sales/store-webhooks.ts', 'src/sales/store-credentials.ts', 'src/sales/store-key-rotation.ts', 'src/cli-store-key-command.ts'],
    scopeKey: 'brand_id throughout orders, catalog, pipeline, and proposals.',
    migrationRisk: 'medium',
    migrationNote: 'Brand-complete; order confirmation sends must route through the owning account\'s transport (composes with send-ledger).',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'attribution',
    category: 'store',
    ownerPaths: ['src/attribution/store.ts', 'src/attribution/attribution-schema.ts', 'src/attribution/meta-capi.ts'],
    scopeKey: 'brand_id on touches and conversions; attribution_secret stores the per-brand signing secret.',
    migrationRisk: 'medium',
    migrationNote: 'Secrets are brand-keyed; conversion events must not be attributed across accounts sharing a brand.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'agenda',
    category: 'store',
    ownerPaths: ['src/agenda/reservations.ts', 'src/agenda/owner-agenda.ts', 'src/agenda/owner-agenda-core.ts', 'src/agenda/waitlist.ts', 'src/agenda/calendar-binding.ts', 'src/agenda/reminder-deliveries.ts', 'src/agenda/booking-payments.ts', 'src/agenda/public-booking.ts', 'src/agenda/public-booking-schema.ts', 'src/agenda/message-delivery.ts', 'src/agenda/booking-offers.ts'],
    scopeKey: 'brand_id on reservations, waitlist entries, calendar bindings, reminder transports/contacts/suppressions/deliveries, and booking payment config/payments/events, public pages/bookings/secrets, waitlist-offer message settings/outbound, and booking offers; owner schedules are single-owner rows.',
    migrationRisk: 'medium',
    migrationNote: 'Owner schedules assume one operator; multiplexing needs per-account owner rows or an account key.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'agenda-calendar-cache',
    category: 'cache',
    ownerPaths: ['src/agenda/calendar-listing-cache.ts'],
    scopeKey: 'Cache key is the requested time range only — no brand or account component.',
    migrationRisk: 'medium',
    migrationNote: 'Safe only while one calendar is served; the key must gain the calendar/account identity before a second account reads listings.',
    proof: 'unproven',
    negativeTest: null,
  },
  {
    id: 'budget-policies',
    category: 'store',
    ownerPaths: ['src/ai/budget-policy-store.ts'],
    scopeKey: 'Policy key is workspaceId:scopeType:scopeId:windowKind with scopeType workspace|account|channel.',
    migrationRisk: 'low',
    migrationNote: 'Account scope already exists in the key; policies and incidents persist in the main database (#215). Per-agent identity is #215\'s remaining surface, not an isolation gap.',
    proof: 'proven',
    negativeTest: 'tests/account-isolation-negative.test.ts :: budget policies: account A hard-stop does not deny account B',
  },
  {
    id: 'usage-ledger',
    category: 'store',
    ownerPaths: ['src/ai/usage-ledger.ts'],
    scopeKey: 'Every record carries accountId; spend and admission filter by it.',
    migrationRisk: 'low',
    migrationNote: 'Persists in the main database with no eviction (#215), so recorded spend survives restarts; account keying itself is complete.',
    proof: 'proven',
    negativeTest: 'tests/account-isolation-negative.test.ts :: usage ledger: account A spend never counts against account B',
  },
  {
    id: 'rate-limiter',
    category: 'queue',
    ownerPaths: ['src/domain/rate-limiter.ts'],
    scopeKey: 'Per-chat timestamp windows, duplicate hashes, and serialized send queues keyed by chatId.',
    migrationRisk: 'low',
    migrationNote: 'Chat keys must become account-qualified when two accounts can message the same JID; queue eviction already prevents unbounded growth.',
    proof: 'proven',
    negativeTest: 'tests/account-isolation-negative.test.ts :: rate limiter: chat A exhausting its quota and queue does not throttle chat B',
  },
  {
    id: 'execution-queue',
    category: 'queue',
    ownerPaths: ['src/agent/execution-queue.ts'],
    scopeKey: 'Per-key serialized execution ownership; keys are conversation-scoped by callers.',
    migrationRisk: 'medium',
    migrationNote: 'Key composition is caller-chosen; multiplexing needs account-qualified keys at every call site or the queue takes an account dimension.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'decision-queues',
    category: 'queue',
    ownerPaths: ['src/domain/decision-queues.ts'],
    scopeKey: 'Decision items keyed by chat/queue identity under the single owner session.',
    migrationRisk: 'medium',
    migrationNote: 'Human decisions must route to the owning account\'s operator surface; no account stamp on items today.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'reflection-worker',
    category: 'worker',
    ownerPaths: ['src/agent/reflection-worker.ts'],
    scopeKey: 'Per-chat activity map; brandId defaults to \'default\'; writes go through scoped memory consolidation.',
    migrationRisk: 'medium',
    migrationNote: 'Worker instances are per-process; multiplexing needs one worker (or account-stamped activity) per account so cold-thread reflection never crosses accounts.',
    proof: 'proven',
    negativeTest: 'tests/reflection-isolation.test.ts :: a foreign chatId in customerInsights never writes another customer profile, while valid same-chat facts still land',
  },
  {
    id: 'flywheel',
    category: 'store',
    ownerPaths: ['src/flywheel/flywheel-store.ts', 'src/flywheel/flywheel-schema.ts', 'src/flywheel/worker.ts', 'src/flywheel/apply.ts'],
    scopeKey: 'brand_id on flywheel verdicts, proposals, lessons, lesson audit, route records, turn events, grounding traces, retrieval observations, and judge runs; the worker sweeps one brand per run and apply writes lessons under the proposal brand.',
    migrationRisk: 'medium',
    migrationNote: 'Brand keying is complete in the store, but proposals, lessons, apply actions, and judge budgets must bind to the owning account before two accounts share a brand.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'proactive-workers',
    category: 'worker',
    ownerPaths: ['src/agent/proactive-coordinator.ts', 'src/agent/proactive-intelligence-store.ts', 'src/agent/proactive-intelligence-schema.ts', 'src/agent/follow-ups.ts', 'src/agent/conversation-initiator.ts', 'src/agent/inbound-planner.ts'],
    scopeKey: 'Follow-ups, initiations, and proactive detections keyed by brand/chat under the single transport.',
    migrationRisk: 'high',
    migrationNote: 'Autonomous sends are the highest-risk multiplexing surface: every scheduled action needs the owning account stamped and re-checked at dispatch.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'team-coordinator',
    category: 'store',
    ownerPaths: [
      'src/agent/team-coordinator/policy-store.ts', 'src/agent/team-coordinator/approval-store.ts',
      'src/agent/team-coordinator/schema.ts', 'src/agent/team-coordinator/activation-schema.ts',
      'src/agent/team-coordinator/approval-schema.ts', 'src/agent/team-coordinator/dependency-schema.ts',
      'src/agent/team-coordinator/draft-request-receipts.ts', 'src/agent/team-coordinator/draft-assignee-assignments.ts',
      'src/agent/team-coordinator/routing.ts', 'src/agent/team-coordinator/runtime-facts.ts',
      'src/agent/team-coordinator/production-host.ts',
      'src/agent/team-coordinator/production-participant-authorization.ts',
      'src/agent/team-coordinator/executive/ceo-priorities.ts', 'src/agent/team-coordinator/executive/ceo-reminders.ts',
      'src/agent/team-coordinator/executive/ceo-settings.ts', 'src/agent/team-coordinator/executive/ceo-settings-schema.ts',
      'src/agent/team-coordinator/executive/enrollment.ts',
      'src/agent/team-coordinator/executive/owner-challenge.ts', 'src/agent/team-coordinator/executive/owner-preferences.ts',
      'src/agent/team-coordinator/executive/room-binding.ts',
      'src/agent/team-coordinator/executive/team-bridge.ts', 'src/agent/team-coordinator/executive/team-consensus-engine.ts',
      'src/agent/team-coordinator/learning/reflection.ts', 'src/agent/team-coordinator/learning/repository.ts',
      'src/agent/team-coordinator/playbooks/repository.ts', 'src/agent/team-coordinator/playbooks/triggers.ts',
    ],
    scopeKey: 'Grants, approvals, and routing carry accountId; executive state is single-owner.',
    migrationRisk: 'medium',
    migrationNote: 'Policy/approval mechanics are account-aware; executive singletons (priorities, reminders, settings) need per-account rows.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'owner-credentials',
    category: 'credential',
    ownerPaths: ['src/server/dashboard-auth.ts', 'src/server/runtime-attach.ts'],
    scopeKey: 'One owner session per process; a process bound to a registered account names its session cookie after that account and signs attach grants over the account id (#219). A request that names another account is refused before any route runs.',
    migrationRisk: 'medium',
    migrationNote: 'Process per account (#505): each account keeps its own principals. Per-grant revocation and finer principal tiers stay with #205.',
    proof: 'proven',
    negativeTest: 'tests/account-scope.test.ts :: denies a read, a write, an export and an event stream addressed to another account',
  },
  {
    id: 'connector-credentials',
    category: 'credential',
    ownerPaths: ['src/agent/connector-settings.ts', 'src/security/secret-proposals.ts'],
    scopeKey: 'Connector settings and secret proposals stored per brand/connector in the main store.',
    migrationRisk: 'high',
    migrationNote: 'Provider keys (model, Meta, CRM) must bind to an account scope so one account\'s key is never spent or leaked by another.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'caches',
    category: 'cache',
    ownerPaths: ['src/domain/redis-cache.ts', 'src/domain/content-cached-retrieval.ts'],
    scopeKey: 'Content- and query-keyed caches; keys carry no account or brand component.',
    migrationRisk: 'medium',
    migrationNote: 'Cached retrieval can serve one account\'s content to another once two accounts share a process; keys must gain the scope identity.',
    proof: 'unproven',
    negativeTest: null,
  },
  {
    id: 'data-subject-exports',
    category: 'export',
    ownerPaths: ['src/persistence/data-subject/data-subject.ts', 'src/persistence/data-subject/inventory.ts', 'src/persistence/data-subject/notebook.ts', 'src/persistence/backup.ts'],
    scopeKey: 'Per-contact export/erase walks the contact-data inventory; backups are whole-data-directory snapshots under session ownership.',
    migrationRisk: 'medium',
    migrationNote: 'Export/erase is contact-scoped and proven; whole-directory backups must become per-account before a shared directory is possible.',
    proof: 'proven',
    negativeTest: 'tests/data-subject.test.ts :: exports every row about the contact and nothing about anyone else',
  },
  {
    id: 'transport-health',
    category: 'store',
    ownerPaths: ['src/transport/transport-health-store.ts'],
    scopeKey: 'Health and recycle state for the single live transport.',
    migrationRisk: 'low',
    migrationNote: 'Rows need the transport/account identity when more than one transport exists; no cross-account data is held.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'account-registry',
    category: 'store',
    ownerPaths: ['src/accounts/account-registry.ts', 'src/accounts/account-binding.ts'],
    scopeKey: 'Opaque account id (acct_ + UUID) per account instance; the JID or Meta phone number id is an attribute, never a key. One registry file outside every account data directory; each account owns a unique, non-nested data and session directory and runs in its own process (#217, #505).',
    migrationRisk: 'low',
    migrationNote: 'The registry holds no customer data. A process bound to an account starts only when that account is active and owns exactly its directories; a suspended, pending-delete or deleted account cannot attach.',
    proof: 'proven',
    negativeTest: 'tests/account-registry.test.ts :: two accounts with an identical JID keep independent data in their own directories (AC-22)',
  },
  {
    id: 'auxiliary-stores',
    category: 'store',
    ownerPaths: [
      'src/domain/assistant-settings-store.ts', 'src/domain/call-log-store.ts', 'src/domain/experience-ledger.ts',
      'src/domain/rsi-ledger.ts', 'src/domain/fable-patch-store.ts', 'src/domain/idempotency-receipts.ts',
      'src/domain/webhook-archive.ts', 'src/domain/meta-template-lifecycle.ts', 'src/prompts/prompt-versions.ts',
      'src/agent/quality-loop.ts', 'src/agent/task-switch-engine.ts', 'src/agent/tools.ts',
      'src/ai/fast-decision/observation-store.ts',
      'src/ai/decision-envelope.ts',
      'src/integrations/manifest-drafts.ts',
      'src/integrations/integration-lifecycle.ts',
    ],
    scopeKey: 'Settings, call log, ledgers, receipts, archives, and prompt versions keyed by chat, brand, or singleton rows under the single account.',
    migrationRisk: 'medium',
    migrationNote: 'Singleton settings and chat-keyed ledgers each need an account stamp or per-account instances; idempotency receipts must not dedupe across accounts.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'install-drills',
    category: 'store',
    ownerPaths: ['src/persistence/install-drills.ts'],
    scopeKey: 'Drills run only on throwaway directories created per run; no account identity enters, and the clean-install drill refuses a directory that already holds data.',
    migrationRisk: 'low',
    migrationNote: 'Drill directories are disposable and never join a live runtime; multiplexing is unaffected because drills open no operator store.',
    proof: 'proven',
    negativeTest: 'tests/install-drills.test.ts :: clean-install drill refuses a directory that already holds data',
  },
  {
    id: 'group-store',
    category: 'store',
    ownerPaths: ['src/domain/group-store.ts', 'src/domain/group-schema.ts'],
    scopeKey: 'Group metadata snapshots, invite audit, action audit, destructive-action approvals, the join-request queue, and join auto-policies keyed by group JID inside the single process data directory; no account column.',
    migrationRisk: 'medium',
    migrationNote: 'Group JIDs are account-relative (the same group seen from two numbers carries different self roles and invite generations); multiplexing needs an account key on group_metadata/group_invite_audit/group_admin_audit/group_action_approvals/group_join_requests/group_join_policies or one data directory per account.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'voice-samples',
    category: 'store',
    ownerPaths: ['src/ai/voice-sample-store.ts'],
    scopeKey: 'Retained voice-clone samples are encrypted per owner scope; AES-GCM additional data binds owner, voice id, and sample kind.',
    migrationRisk: 'high',
    migrationNote: 'Biometric samples: multiplexing needs per-account store directories and key custody, with retention consent bound to the owning account; ciphertext must never replay across owners.',
    proof: 'partial',
    negativeTest: null,
  },
  {
    id: 'meta-flows',
    category: 'store',
    ownerPaths: ['src/domain/meta-flow-store.ts', 'src/domain/meta-flow-ingest.ts'],
    scopeKey: 'Synced Meta flow definitions, sync bookkeeping, and submission audit receipts (keys/counts/status only) live in the single process data directory; sends stamp transportAccountId on the send ledger.',
    migrationRisk: 'medium',
    migrationNote: 'Multiplexing needs an account key on meta_flows and meta_flow_submissions (or one data directory per account) so synced flows and submission receipts never cross accounts.',
    proof: 'partial',
    negativeTest: null,
  },
];
