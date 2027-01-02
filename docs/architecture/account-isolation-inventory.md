# Account isolation inventory (#216, AC-21)

Baseline: `e4fdc74` (upstream main, 2026-12-20). Source of truth:
`src/persistence/account-isolation-inventory.ts` — this doc is its human
projection, and `tests/account-isolation-inventory.test.ts` fails when a
scope is missing here, when a new store/cache/worker/queue/table appears
uninventoried, or when a scope claimed proven cites no existing negative test.

AC-21: every scope has an owner, a migration risk, and a negative test;
unproven scopes block multiplexing. This inventory records facts only — the
scope-owner and multiplexing design picks belong to #205 (typed principals)
and #215 (scoped admission and budgets).

## Verdict at baseline

- Scopes inventoried: 42
- Proven by negative test: 14
- Blocking multiplexing (partial or unproven): 28

Multiplexing (more than one WhatsApp account in one runtime) is **blocked**
today: the session, credential, store, worker, and cache scopes below marked
blocked must each gain an account key and a negative test first. The proven
scopes are the ones whose keying already separates accounts or brands and
whose denial is exercised by a test.

## Scopes

| Scope | Category | Proof | Migration risk | Multiplexing |
|---|---|---|---|---|
| baileys-session | transport-session | proven | high | ready |
| meta-cloud-transport | transport-session | proven | medium | ready |
| sqlite-main-store | store | partial | high | blocked |
| draft-outcomes | store | partial | medium | blocked |
| postgres-store | store | partial | high | blocked |
| send-ledger | queue | proven | medium | ready |
| inbound-jobs | queue | partial | medium | blocked |
| media-object-store | store | partial | medium | blocked |
| media-store | store | partial | medium | blocked |
| broadcast | store | partial | medium | blocked |
| enterprise-memory | store | proven | medium | ready |
| identity-directory | store | proven | low | ready |
| crm | store | partial | medium | blocked |
| sales | store | partial | medium | blocked |
| attribution | store | partial | medium | blocked |
| agenda | store | partial | medium | blocked |
| agenda-calendar-cache | cache | unproven | medium | blocked |
| budget-policies | store | proven | low | ready |
| usage-ledger | store | proven | low | ready |
| rate-limiter | queue | proven | low | ready |
| execution-queue | queue | partial | medium | blocked |
| decision-queues | queue | partial | medium | blocked |
| reflection-worker | worker | proven | medium | ready |
| flywheel | store | partial | medium | blocked |
| proactive-workers | worker | partial | high | blocked |
| team-coordinator | store | partial | medium | blocked |
| owner-credentials | credential | proven | medium | ready |
| connector-credentials | credential | partial | high | blocked |
| dashboard-client-tokens | credential | partial | medium | blocked |
| caches | cache | unproven | medium | blocked |
| data-subject-exports | export | proven | medium | ready |
| transport-health | store | partial | low | blocked |
| media-store | store | partial | medium | blocked |
| account-registry | store | proven | low | ready |
| auxiliary-stores | store | partial | medium | blocked |
| group-store | store | partial | medium | blocked |
| voice-samples | store | partial | high | blocked |
| external-mcp-connections | store | partial | medium | blocked |
| inbound-event-webhooks | worker | partial | medium | blocked |
| meta-flows | store | partial | medium | blocked |
| meta-analytics-cache | cache | proven | low | ready |
| chatwoot-bridge | store | partial | medium | blocked |
| install-drills | store | proven | low | ready |
| settings-audit | store | partial | medium | blocked |
| salla-control-plane | credential | proven | medium | ready |

## Per-scope detail

### baileys-session

- Owner: `src/transport/whatsapp-socket.ts`, `src/transport/session-ownership.ts`, `src/transport/paired-creds.ts`
- Scope key today: One session directory per process; Baileys creds carry the paired account identity (creds.me.id).
- Migration risk: high — Multiplexing needs one owned session directory and socket lifecycle per account; credential files must never be shared or copied between accounts.
- Proof: proven — negative test: `tests/session-ownership.test.ts :: rejects a competing process before socket construction, even through a symlink, while distinct sessions work`

### meta-cloud-transport

- Owner: `src/transport/meta-cloud-api.ts`, `src/transport/meta-cloud-core.ts`, `src/transport/meta-inbound-media.ts`, `src/transport/egress-proxy.ts`
- Scope key today: Single configured phoneNumberId; inbound webhooks are matched to it and sends stamp transportAccountId.
- Migration risk: medium — Per-account phoneNumberId routing and webhook fan-out; the transportAccountId stamp already exists on send intents.
- Proof: proven — negative test: `tests/meta-runtime-composition.test.ts :: owner sends one native prompt and sees only the verified canonical selection (wrong transportAccountId rejected with 400)`

### sqlite-main-store

- Owner: `src/domain/db.ts`, `src/domain/data-dir.ts`, `src/domain/media-descriptor-store.ts`, `src/domain/media-cache.ts`, `src/domain/outbound-budget.ts`, `src/domain/whatsapp-verification-store.ts`, `src/domain/status-store.ts`, `src/domain/poll-store.ts`, `src/domain/live-share-store.ts`, `src/domain/decision-trace-store.ts`, `src/domain/rule-window-store.ts`, `src/domain/contact-memory-store.ts`, `src/domain/learning-state-store.ts`, `src/domain/dossier-store.ts`, `src/domain/draft-store.ts`, `src/domain/history-coverage-store.ts`, `src/domain/conversation-lifecycle-store.ts`, `src/domain/conversation-notes-store.ts`, `src/domain/assignment-store.ts`, `src/domain/message-correction-store.ts`, `src/domain/chat-merge-store.ts`, `src/domain/store-maintenance.ts`, `src/domain/db-schema.ts`, `src/persistence/sqlite/datastore.ts`, `src/persistence/sqlite/migrations.ts`, `src/persistence/sqlite/data-files.ts`, `src/persistence/data-directory-use.ts`, `src/domain/conversation-sla-store.ts`
- Scope key today: One data directory per process (DATA_DIR); chats/messages keyed by chat JID with no account column.
- Migration risk: high — Either one data directory per account or an account column plus backfill on every chat-keyed table; JIDs collide across accounts (same customer, two numbers).
- Proof: partial — no negative test yet; blocks multiplexing

### draft-outcomes

- Owner: `src/domain/draft-outcomes.ts`
- Scope key today: Append-only outcome rows carry brand_id and chat_id; calibration and summary reads filter by brand_id.
- Migration risk: medium — Brand is not account: two accounts under one brand would pool calibration data. Needs an account key on outcome rows or a schema-per-account decision (#205).
- Proof: partial — no negative test yet; blocks multiplexing

### postgres-store

- Owner: `src/persistence/postgres/learning-store.ts`, `src/persistence/postgres/migrate.ts`, `src/persistence/postgres/runtime-selection.ts`, `src/persistence/postgres/sqlite-import.ts`, `src/persistence/postgres/action-journal.ts`
- Scope key today: wa_agent schema; brand_id leads primary keys (PRIMARY KEY (brand_id, id)); no account column.
- Migration risk: high — Brand is not account: two accounts under one brand would share rows. Needs an account key or a schema-per-account decision (#205).
- Proof: partial — no negative test yet; blocks multiplexing

### send-ledger

- Owner: `src/domain/send-ledger.ts`, `src/domain/send-ledger-types.ts`, `src/domain/send-ledger-core.ts`, `src/domain/send-ledger-lifecycle.ts`, `src/domain/send-ledger-schema.ts`, `src/domain/send-intent-service.ts`
- Scope key today: Send intents stamp transportAccountId at creation; dispatch denies when the live transport account differs.
- Migration risk: medium — Dispatch must select the transport by the stamped account instead of comparing against the single live one.
- Proof: proven — negative test: `tests/meta-runtime-composition.test.ts :: owner sends one native prompt and sees only the verified canonical selection (wrong transportAccountId rejected with 400)`

### inbound-jobs

- Owner: `src/domain/inbound-job-ledger.ts`
- Scope key today: Jobs keyed by chat JID; the receiving account is implied by the single transport.
- Migration risk: medium — Job rows need the receiving account stamped at ingest so workers never process another account's inbound work.
- Proof: partial — no negative test yet; blocks multiplexing

### media-object-store

- Owner: `src/domain/media-object-store.ts`
- Scope key today: Optional S3-compatible mirror of the media cache (#506): one bucket and `MEDIA_S3_PREFIX` per deployment; objects are keyed by content sha256 with no account component.
- Migration risk: medium — Content addressing dedupes identical bytes across accounts, so deletion must stay reference-aware; per-account prefixes (or per-account buckets) are needed before one bucket serves several accounts so erasure in one cannot remove another account's copy.
- Proof: partial — no negative test yet; blocks multiplexing

### media-store

- Owner: `src/media/media-store.ts`
- Scope key today: Allowlisted roots are the single process data directory outbox (`<dataDir>/media-outbox`) plus owner-configured `WHATSAPP_MEDIA_ROOTS`; media refs are root-relative names with no account component.
- Migration risk: medium — Multiplexing needs per-account media roots and outbox namespacing so one account cannot reference or overwrite another account's media refs; admission already canonicalizes refs and hash-proves bytes before dispatch.
- Proof: partial — no negative test yet; blocks multiplexing

### broadcast

- Owner: `src/domain/broadcast-store.ts`, `src/domain/broadcast-types.ts`, `src/domain/broadcast-schema.ts`
- Scope key today: Campaigns and recipients carry brand_id and chat_id; opt-outs are chat-keyed.
- Migration risk: medium — Opt-outs and recipient eligibility are per sending number in WhatsApp policy; brand keying alone does not separate two numbers of one brand.
- Proof: partial — no negative test yet; blocks multiplexing

### enterprise-memory

- Owner: `src/domain/enterprise-memory.ts`, `src/domain/enterprise-memory-schema.ts`, `src/domain/memory-store.ts`, `src/domain/aspect-memory.ts`, `src/domain/entity-graph.ts`, `src/domain/fold-repository.ts`, `src/domain/learning-memory.ts`, `src/agent/brand-knowledge.ts`, `src/agent/customer-context.ts`
- Scope key today: brand_id + scope + scope_id on every memory row and index; credential screening fails closed before writes.
- Migration risk: medium — Brand-scoped today; account multiplexing needs the account folded into scope_id or a new key column, plus cache re-keying (see caches).
- Proof: proven — negative test: `tests/enterprise-memory.test.ts :: isolates memories by brandId and scope and excludes expired memories`

### identity-directory

- Owner: `src/identity/contact-directory.ts`, `src/identity/contact-directory-schema.ts`
- Scope key today: brand_id on every table; UNIQUE(brand_id, jid) on aliases; resolution joins on brand.
- Migration risk: low — Brand keying is complete and enforced by constraints; account multiplexing maps account→brand or adds an account key beside brand_id.
- Proof: proven — negative test: `tests/account-isolation-negative.test.ts :: identity directory: a JID observed under brand A does not resolve under brand B`

### crm

- Owner: `src/crm/crm-store.ts`, `src/crm/crm-store-core.ts`, `src/crm/crm-store-webhooks.ts`, `src/crm/crm-store-custom-fields.ts`, `src/crm/crm-store-rows.ts`, `src/crm/crm-schema.ts`
- Scope key today: brand_id on contacts, tags, merges, automations, webhook endpoints, custom field definitions/values/events (#924); crm_api_keys hold per-brand credentials.
- Migration risk: medium — Brand-complete rows; API keys and webhook deliveries must additionally bind to the sending account before multiplexing.
- Proof: partial — no negative test yet; blocks multiplexing

### chatwoot-bridge

- Owner: `src/integrations/chatwoot/chatwoot-store.ts`, `src/integrations/chatwoot/chatwoot-schema.ts`
- Scope key today: brand_id on settings, bridge state, chat/conversation mappings, message map, outbox, and inbound deliveries; Chatwoot account_id/inbox_id are stored per brand and every query is brand-filtered.
- Migration risk: medium — Rows are brand-complete, but the bridge runtime serves one configured Chatwoot account/inbox per brand; reply-back sends and staged payloads must bind to the owning WhatsApp account before multiplexing.
- Proof: partial — no negative test yet; blocks multiplexing

### sales

- Owner: `src/sales/catalog-store.ts`, `src/sales/catalog-schema.ts`, `src/sales/orders-store.ts`, `src/sales/transfer-claims.ts`, `src/sales/pipeline-store.ts`, `src/sales/pipeline-core.ts`, `src/sales/pipeline-schema.ts`, `src/sales/proposal-store.ts`, `src/sales/predictive-scorer.ts`, `src/sales/store-webhooks.ts`, `src/sales/store-credentials.ts`
- Scope key today: brand_id throughout orders, catalog, pipeline, and proposals.
- Migration risk: medium — Brand-complete; order confirmation sends must route through the owning account's transport (composes with send-ledger).
- Proof: partial — no negative test yet; blocks multiplexing

### attribution

- Owner: `src/attribution/store.ts`, `src/attribution/attribution-schema.ts`, `src/attribution/meta-capi.ts`
- Scope key today: brand_id on touches and conversions; attribution_secret stores the per-brand signing secret.
- Migration risk: medium — Secrets are brand-keyed; conversion events must not be attributed across accounts sharing a brand.
- Proof: partial — no negative test yet; blocks multiplexing

### agenda

- Owner: `src/agenda/reservations.ts`, `src/agenda/owner-agenda.ts`, `src/agenda/owner-agenda-core.ts`, `src/agenda/waitlist.ts`, `src/agenda/calendar-binding.ts`, `src/agenda/public-booking.ts`, `src/agenda/public-booking-core.ts`, `src/agenda/public-booking-schema.ts`, `src/agenda/message-delivery.ts`
- Scope key today: brand_id on reservations, waitlist entries, calendar bindings, public pages/bookings/secrets, and message settings/outbound; owner schedules are single-owner rows.
- Migration risk: medium — Owner schedules assume one operator; multiplexing needs per-account owner rows or an account key.
- Proof: partial — no negative test yet; blocks multiplexing

### agenda-calendar-cache

- Owner: `src/agenda/calendar-listing-cache.ts`
- Scope key today: Cache key is the requested time range only — no brand or account component.
- Migration risk: medium — Safe only while one calendar is served; the key must gain the calendar/account identity before a second account reads listings.
- Proof: unproven — no negative test yet; blocks multiplexing

### budget-policies

- Owner: `src/ai/budget-policy-store.ts`
- Scope key today: Policy key is workspaceId:scopeType:scopeId:windowKind with scopeType workspace|account|channel.
- Migration risk: low — Account scope already exists in the key; durability and per-agent identity are #215's surface, not an isolation gap.
- Proof: proven — negative test: `tests/account-isolation-negative.test.ts :: budget policies: account A hard-stop does not deny account B`

### usage-ledger

- Owner: `src/ai/usage-ledger.ts`
- Scope key today: Every record carries accountId; spend and admission filter by it.
- Migration risk: low — In-memory and bounded (eviction lowers recorded spend — #215); account keying itself is complete.
- Proof: proven — negative test: `tests/account-isolation-negative.test.ts :: usage ledger: account A spend never counts against account B`

### rate-limiter

- Owner: `src/domain/rate-limiter.ts`
- Scope key today: Per-chat timestamp windows, duplicate hashes, and serialized send queues keyed by chatId.
- Migration risk: low — Chat keys must become account-qualified when two accounts can message the same JID; queue eviction already prevents unbounded growth.
- Proof: proven — negative test: `tests/account-isolation-negative.test.ts :: rate limiter: chat A exhausting its quota and queue does not throttle chat B`

### execution-queue

- Owner: `src/agent/execution-queue.ts`
- Scope key today: Per-key serialized execution ownership; keys are conversation-scoped by callers.
- Migration risk: medium — Key composition is caller-chosen; multiplexing needs account-qualified keys at every call site or the queue takes an account dimension.
- Proof: partial — no negative test yet; blocks multiplexing

### decision-queues

- Owner: `src/domain/decision-queues.ts`
- Scope key today: Decision items keyed by chat/queue identity under the single owner session.
- Migration risk: medium — Human decisions must route to the owning account's operator surface; no account stamp on items today.
- Proof: partial — no negative test yet; blocks multiplexing

### reflection-worker

- Owner: `src/agent/reflection-worker.ts`
- Scope key today: Per-chat activity map; brandId defaults to 'default'; writes go through scoped memory consolidation.
- Migration risk: medium — Worker instances are per-process; multiplexing needs one worker (or account-stamped activity) per account so cold-thread reflection never crosses accounts.
- Proof: proven — negative test: `tests/reflection-isolation.test.ts :: a foreign chatId in customerInsights never writes another customer profile, while valid same-chat facts still land`

### flywheel

- Owner: `src/flywheel/flywheel-store.ts`, `src/flywheel/flywheel-schema.ts`, `src/flywheel/worker.ts`, `src/flywheel/apply.ts`
- Scope key today: brand_id on flywheel verdicts, proposals, lessons, lesson audit, route records, turn events, grounding traces, retrieval observations, and judge runs; the worker sweeps one brand per run and apply writes lessons under the proposal brand.
- Migration risk: medium — Brand keying is complete in the store, but proposals, lessons, apply actions, and judge budgets must bind to the owning account before two accounts share a brand.
- Proof: partial — no negative test yet; blocks multiplexing

### proactive-workers

- Owner: `src/agent/proactive-coordinator.ts`, `src/agent/proactive-intelligence-store.ts`, `src/agent/proactive-intelligence-schema.ts`, `src/agent/follow-ups.ts`, `src/agent/conversation-initiator.ts`, `src/agent/inbound-planner.ts`
- Scope key today: Follow-ups, initiations, and proactive detections keyed by brand/chat under the single transport.
- Migration risk: high — Autonomous sends are the highest-risk multiplexing surface: every scheduled action needs the owning account stamped and re-checked at dispatch.
- Proof: partial — no negative test yet; blocks multiplexing

### team-coordinator

- Owner: `src/agent/team-coordinator/policy-store.ts`, `src/agent/team-coordinator/approval-store.ts`, `src/agent/team-coordinator/schema.ts`, `src/agent/team-coordinator/activation-schema.ts`, `src/agent/team-coordinator/approval-schema.ts`, `src/agent/team-coordinator/dependency-schema.ts`, `src/agent/team-coordinator/draft-request-receipts.ts`, `src/agent/team-coordinator/routing.ts`, `src/agent/team-coordinator/runtime-facts.ts`, `src/agent/team-coordinator/production-host.ts`, `src/agent/team-coordinator/production-participant-authorization.ts`, `src/agent/team-coordinator/executive/ceo-priorities.ts`, `src/agent/team-coordinator/executive/ceo-reminders.ts`, `src/agent/team-coordinator/executive/ceo-settings.ts`, `src/agent/team-coordinator/executive/ceo-settings-schema.ts`, `src/agent/team-coordinator/executive/enrollment.ts`, `src/agent/team-coordinator/executive/owner-challenge.ts`, `src/agent/team-coordinator/executive/owner-preferences.ts`, `src/agent/team-coordinator/executive/room-binding.ts`, `src/agent/team-coordinator/executive/team-bridge.ts`, `src/agent/team-coordinator/executive/team-consensus-engine.ts`, `src/agent/team-coordinator/learning/reflection.ts`, `src/agent/team-coordinator/learning/repository.ts`, `src/agent/team-coordinator/playbooks/repository.ts`, `src/agent/team-coordinator/playbooks/triggers.ts`
- Scope key today: Grants, approvals, and routing carry accountId; executive state is single-owner.
- Migration risk: medium — Policy/approval mechanics are account-aware; executive singletons (priorities, reminders, settings) need per-account rows.
- Proof: partial — no negative test yet; blocks multiplexing

### owner-credentials

- Owner: `src/server/dashboard-auth.ts`, `src/server/runtime-attach.ts`
- Scope key today: One owner session per process; a process bound to a registered account names its session cookie after that account and signs attach grants over the account id (#219). A request that names another account is refused before any route runs.
- Migration risk: medium — Process per account (#505): each account keeps its own principals. Per-grant revocation and finer principal tiers stay with #205.
- Proof: proven — negative test: `tests/account-scope.test.ts :: denies a read, a write, an export and an event stream addressed to another account`

### connector-credentials

- Owner: `src/agent/connector-settings.ts`, `src/security/secret-proposals.ts`
- Scope key today: Connector settings and secret proposals stored per brand/connector in the main store.
- Migration risk: high — Provider keys (model, Meta, CRM) must bind to an account scope so one account's key is never spent or leaked by another.
- Proof: partial — no negative test yet; blocks multiplexing

### dashboard-client-tokens

- Owner: `src/security/client-token-store.ts`
- Scope key today: Scoped dashboard client tokens (#1112) in the main store, each optionally bound to one account id.
- Migration risk: medium — A token bound to an account must only ever reach that account's data once enforcement lands; an unbound token stays install-wide.
- Proof: partial — no negative test yet; blocks multiplexing

### caches

- Owner: `src/domain/redis-cache.ts`, `src/domain/content-cached-retrieval.ts`
- Scope key today: Content- and query-keyed caches; keys carry no account or brand component.
- Migration risk: medium — Cached retrieval can serve one account's content to another once two accounts share a process; keys must gain the scope identity.
- Proof: unproven — no negative test yet; blocks multiplexing

### data-subject-exports

- Owner: `src/persistence/data-subject/data-subject.ts`, `src/persistence/data-subject/inventory.ts`, `src/persistence/data-subject/notebook.ts`, `src/persistence/backup.ts`
- Scope key today: Per-contact export/erase walks the contact-data inventory; backups are whole-data-directory snapshots under session ownership.
- Migration risk: medium — Export/erase is contact-scoped and proven; whole-directory backups must become per-account before a shared directory is possible.
- Proof: proven — negative test: `tests/data-subject.test.ts :: exports every row about the contact and nothing about anyone else`

### transport-health

- Owner: `src/transport/transport-health-store.ts`
- Scope key today: Health and recycle state for the single live transport.
- Migration risk: low — Rows need the transport/account identity when more than one transport exists; no cross-account data is held.
- Proof: partial — no negative test yet; blocks multiplexing

### account-registry

- Owner: `src/accounts/account-registry.ts`, `src/accounts/account-binding.ts`
- Scope key today: Opaque account id (acct_ + UUID) per account instance; the JID or Meta phone number id is an attribute, never a key. One registry file outside every account data directory; each account owns a unique, non-nested data and session directory and runs in its own process (#217, #505).
- Migration risk: low — The registry holds no customer data. A process bound to an account starts only when that account is active and owns exactly its directories; a suspended, pending-delete or deleted account cannot attach.
- Proof: proven — negative test: `tests/account-registry.test.ts :: two accounts with an identical JID keep independent data in their own directories (AC-22)`

### auxiliary-stores

- Owner: `src/domain/assistant-settings-store.ts`, `src/domain/call-log-store.ts`, `src/domain/experience-ledger.ts`, `src/domain/rsi-ledger.ts`, `src/domain/fable-patch-store.ts`, `src/domain/idempotency-receipts.ts`, `src/domain/webhook-archive.ts`, `src/domain/meta-template-lifecycle.ts`, `src/prompts/prompt-versions.ts`, `src/agent/quality-loop.ts`, `src/agent/task-switch-engine.ts`, `src/agent/tools.ts`, `src/ai/fast-decision/observation-store.ts`, `src/ai/decision-envelope.ts`, `src/integrations/manifest-drafts.ts`, `src/integrations/integration-lifecycle.ts`
- Scope key today: Settings, call log, ledgers, receipts, archives, and prompt versions keyed by chat, brand, or singleton rows under the single account.
- Migration risk: medium — Singleton settings and chat-keyed ledgers each need an account stamp or per-account instances; idempotency receipts must not dedupe across accounts.
- Proof: partial — no negative test yet; blocks multiplexing

### install-drills

- Owner: `src/persistence/install-drills.ts`
- Scope key today: Drills run only on throwaway directories created per run; no account identity enters, and the clean-install drill refuses a directory that already holds data.
- Migration risk: low — Drill directories are disposable and never join a live runtime; multiplexing is unaffected because drills open no operator store.
- Proof: proven — negative test: `tests/install-drills.test.ts :: clean-install drill refuses a directory that already holds data`

### group-store

- Owner: `src/domain/group-store.ts`, `src/domain/group-schema.ts`
- Scope key today: Group metadata snapshots, invite audit, action audit, destructive-action approvals, the join-request queue, and join auto-policies keyed by group JID inside the single process data directory; no account column.
- Migration risk: medium — Group JIDs are account-relative (the same group seen from two numbers carries different self roles and invite generations); multiplexing needs an account key on group_metadata/group_invite_audit/group_admin_audit/group_action_approvals/group_join_requests/group_join_policies or one data directory per account.
- Proof: partial — no negative test yet; blocks multiplexing

### voice-samples

- Owner: `src/ai/voice-sample-store.ts`
- Scope key today: Retained voice-clone samples are encrypted per owner scope; AES-GCM additional data binds owner, voice id, and sample kind.
- Migration risk: high — Biometric samples: multiplexing needs per-account store directories and key custody, with retention consent bound to the owning account; ciphertext must never replay across owners.
- Proof: partial — no negative test yet; blocks multiplexing

### external-mcp-connections

- Owner: `src/mcp/mcp-connection-store.ts`, `src/mcp/mcp-store-helpers.ts`
- Scope key today: External MCP server configs, AES-256-GCM sealed credentials/OAuth tokens, and per-chat tool overrides live inside the single process data directory.
- Migration risk: medium — Multiplexing needs per-account store directories or an account column on mcp_connections, mcp_oauth_state, and mcp_chat_tool_overrides so external credentials never cross accounts.
- Proof: partial — no negative test yet; blocks multiplexing

### meta-flows

- Owner: `src/domain/meta-flow-store.ts`, `src/domain/meta-flow-ingest.ts`
- Scope key today: Synced Meta flow definitions, sync bookkeeping, and submission audit receipts (keys/counts/status only) live in the single process data directory; sends stamp transportAccountId on the send ledger.
- Migration risk: medium — Multiplexing needs an account key on meta_flows and meta_flow_submissions (or one data directory per account) so synced flows and submission receipts never cross accounts.
- Proof: partial — no negative test yet; blocks multiplexing

### inbound-event-webhooks

- Owner: `src/webhooks/inbound-webhook-store.ts`, `src/webhooks/outbound-worker.ts`
- Scope key today: Inbound commerce webhook endpoints, encrypted HMAC secrets, and the persistent outbound event queue run per process data directory.
- Migration risk: medium — Multiplexing needs per-account store directories or an account column on webhook_endpoints and outbound_event_queue so proactive sends dispatch only through the owning account transport.
- Proof: partial — no negative test yet; blocks multiplexing

### meta-analytics-cache

- Owner: `src/domain/meta-analytics-cache.ts`
- Scope key today: `PRIMARY KEY (waba_id, kind, cache_key)`; every lookup and write is scoped by WABA ID; fallback currencies and failures are never cached.
- Migration risk: low — WABA ID already partitions every cache row; multiplexing adds no cross-account leakage risk.
- Proof: proven — negative test: `tests/meta-analytics.test.ts :: account isolation: cached analytics for WABA A are never served to WABA B`

### settings-audit

- Owner: `src/observability/settings-audit-store.ts`
- Scope key today: Append-only settings_audit_log table inside the single process data directory; rows record actor, resource type/id, action, and allowlisted diffs with no account column.
- Migration risk: medium — Safe under process-per-account isolation (#505); shared-database multiplexing needs an account column on settings_audit_log so operator audit feeds never mix accounts.
- Proof: partial — no negative test yet; blocks multiplexing

### salla-control-plane

- Owner: `src/salla/db/repository.ts`, `src/salla/db/schema.ts`, `src/salla/db/tenant-row.ts`, `src/salla/db/receipt-queue.ts`, `src/salla/security/token-vault.ts`, `src/salla/webhooks/worker.ts`, `src/salla/db/commerce-repository.ts`, `src/salla/tenant-stores.ts`, `src/salla/db/merchant-repository.ts`, `src/salla/ui-merchant/session.ts`, `src/salla/ui-merchant/merchant-api.ts`
- Scope key today: One row per Salla merchant id mapped to one Fable account and brand; each sealed token is bound to its merchant id through AES-GCM additional data, and every merchant route takes the tenant only from the signed session cookie.
- Migration risk: medium — Each merchant's chats stay in that merchant's own account directory and process (#505); the shared host holds only routing, sealed tokens and the revenue-loop rows, each keyed by merchant id.
- Proof: proven — negative test: `tests/salla/e2e-merchant-flow.test.ts :: 2. a merchant can never read another merchant's draft or store`

## How to extend

Adding a store, cache, worker, queue, or table: add its owner file to an
existing scope or add a scope entry (owner, scope key, migration risk), mark
it proven only with a negative test that drives scope A and asserts scope B
is denied or unaffected, and regenerate this doc's table from the inventory
module. The guard test enforces all three.
