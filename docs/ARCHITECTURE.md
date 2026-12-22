# `whatsapp-agent` — Architectural Design Document

> **Scope:** Authoritative code-to-docs specification of the **implemented, high-value systems** in `whatsapp-agent`. Non-core or unwired islands are explicitly isolated in [Section 8](#8-architectural-gaps--enterprise-saas-consolidation-blueprint).

---

## 1. System Overview & Core Topology

`whatsapp-agent` is an autonomous WhatsApp conversational AI platform built on **Bun**, **SQLite (WAL)** as the local-first authoritative operational store, **PostgreSQL / Supabase** as an optional write-behind learning mirror (`wa_agent.*`), and **Redis** as an optional L2 semantic memory cache.

```mermaid
flowchart TD
    subgraph Ingress ["1. Transport Ingress"]
        B["WhatsAppSocketClient (Baileys v7)"] -->|"onMessage"| HI["handleInboundMessage (src/index.ts)"]
        M["MetaCloudApi (/webhooks/meta)"] -->|"HMAC-SHA256 verified"| HI
    end

    subgraph Durability ["2. Ingress Durability & Fusion"]
        HI -->|"BEGIN IMMEDIATE"| IJL["InboundJobLedger (inbound_jobs)"]
        HI -->|"2s window / max 6 msgs"| BA["BurstAccumulator"]
        BA -->|"onBurst"| EQ["ExecutionQueue (per-chat FIFO, 45s)"]
    end

    subgraph Pipeline ["3. Turn Coordinator & AI Pipeline"]
        EQ -->|"5-Gate Precedence"| ATC["AgentTurnCoordinator"]
        ATC -->|"Gate 1"| CEO["CeoCommandHandler"]
        ATC -->|"Gate 2 (opt-in)"| IP["InboundPlanner"]
        ATC -->|"Gate 3 (opt-in)"| SA["SalesAgent"]
        ATC -->|"Gate 4 (SKU regex)"| AO["AutonomousOperator"]
        ATC -->|"Gate 5 (Default)"| MA["ModeratorAgent"]
    end

    subgraph Outbound ["4. Policy & Outbound Delivery"]
        MA -->|"auditTemporalAnswer + PermissionEngine"| DEC{"Mode / Action"}
        DEC -->|"copilot / draft"| DR["AgentDraft (SSE new_draft)"]
        DEC -->|"autopilot + reply"| RL["HumanRateLimiter + MessageSplitter"]
        RL -->|"createTextBatch / sendVoice"| SIS["SendIntentService (SendLedger)"]
        SIS -->|"dispatch"| B
        SIS -->|"dispatch"| M
    end

    subgraph Control ["5. Control Plane & Background Workers"]
        API["Hono API Server + SSEBroadcaster"] --- UI["React Cockpit (ui/)"]
        RW["ReflectionWorker (15m cold sweep)"] -->|"DualMemoryManager"| PG["PostgresLearningStore (wa_agent.*)"]
        CFE["ContextFoldEngine (Tier 1/2/3)"] -->|"FoldRepository"| DB["SqliteStore (WAL)"]
    end
```

### Runtime & Storage Stack

| Layer | Technology | Backing / Location | Role |
| :--- | :--- | :--- | :--- |
| **Runtime** | Bun (`>= 1.3`) | `src/index.ts` | Single-process server, `bun:sqlite`, native `RedisClient`, native `SQL` |
| **Primary Operational DB** | SQLite (`WAL`, `NORMAL`) | `SqliteStore` (`src/domain/db.ts`) | Chats, messages, dossiers, drafts, `InboundJobLedger`, `SendLedger`, CRM, Broadcast |
| **Domain Sub-Stores** | SQLite (dedicated DBs) | `src/agent/`, `src/sales/` | `BrandKnowledgeStore`, `SalesCatalogStore`, `SalesPipelineStore`, `CeoExecutiveSettingsStore` |
| **Learning Mirror** | PostgreSQL / Supabase | `PostgresLearningStore` (`src/persistence/postgres/`) | Optional async write-behind mirror (`wa_agent.learning_states`, `learning_reflections`) |
| **L2 Memory Cache** | Redis | `RedisMemoryCache` (`src/domain/redis-cache.ts`) | Optional L2 cache (`wa:mem:`, 1800s TTL) with fail-open fallback to L1/SQLite |
| **LLM & Voice** | Vertex AI / Gemini + TTS | `GeminiClient`, `VoiceSynthesizer` | `gemini-4-hydrogen` / `argon` / `carbon` / `neon` / `3.8-flash-tts`, Cloud TTS, `ffmpeg` Opus |
| **Tooling Protocol** | MCP (`stdio` / `sse` / `http`) | `McpClientManager` (`src/mcp/client-manager.ts`) | Brand-isolated external tools guarded by per-server `CircuitBreaker` |

---

## 2. Transport & Protocol Layer

### 2.1 Baileys Client (`src/transport/whatsapp-socket.ts` & `patch-baileys.mjs`)

`WhatsAppSocketClient` wraps `@whiskeysockets/baileys` (`^7.`) with strict concurrency and session-safety invariants:

- **Generation Fencing & Mutex**: `startMutex` serializes socket creation; every socket instance carries a monotonic `socketGeneration` checked via `assertCurrentSocket()` before and after typing/recording delays. Stale sockets throw `WHATSAPP_NOT_CONNECTED`; missing native message IDs throw `WHATSAPP_ACCEPTANCE_AMBIGUOUS`.
- **Disconnect Classification (`classifyDisconnect`)**:
  - `401`, `403`, `440` → `'terminal'` (`401` clears session; `403`/`440` transition state to `'failed'`).
  - `408`, `515`, `500` → `'qr_cycle'` (`MAX_QR_CYCLES = 20`).
  - All others → `'transient'` (`MAX_RECONNECT_ATTEMPTS = 8`, jittered exponential backoff `500ms..15_000ms`).
- **Post-Pairing & Logging Invariants**:
  - Never auto-purges auth credentials when `creds.me` is populated and `creds.registered === false` (session purge is restricted to explicit `401` logout or manual refresh).
  - Pino logger defaults to `BAILEYS_LOG_LEVEL || 'warn'` (never `'silent'`).
- **Protocol Patcher (`patch-baileys.mjs`)**:
  - Patches `lib/Utils/validate-connection.js` (`passive: false, pull: true`, strips `lidDbMigrated: false`) and `lib/Socket/socket.js` (`offline_batch` `count` raised dynamically to `Math.max(100, offline_preview.count)`) so undrained offline queues do not stall live inbound events.
- **Canonicalization & Media Caps**:
  - `canonicalizeJid()` resolves `@lid` addresses via `authState.keys.get('lid-mapping', [lid + '_reverse'])`.
  - `unwrapMessage()` recursively unwraps `ephemeralMessage`, `viewOnceMessage`/`V2`, `documentWithCaptionMessage`, and `editedMessage`.
  - Inbound audio streams are capped at `MAX_AUDIO_BYTES = 16 MB` via `readStreamWithCap()`. Bounded FIFO caches cap `MAX_RAW_MESSAGES = 500` and `MAX_TRANSPORT_JIDS = 1000`.

### 2.2 Meta Cloud API (`src/transport/meta-cloud-api.ts` & `src/server/meta-cloud-routes.ts`)

`MetaCloudApi` provides a stateless official WhatsApp Business Cloud transport:

- **Webhook Security**: `GET /webhooks/meta` verifies hub challenge via HMAC-normalized `timingSafeEqual`. `POST /webhooks/meta` caps payload at `MAX_WEBHOOK_BYTES = 1_048_576`, validates `x-hub-signature-256` (HMAC-SHA256 over raw unparsed bytes before `JSON.parse`), asserts `entry.id === businessAccountId` and `metadata.phone_number_id === phoneNumberId`, caps at `MAX_WEBHOOK_EVENTS = 500`, serializes `onEvent` via `dispatchTail`, and deduplicates via bounded `recentlyHandled` (`10_000` entries).
- **Policy Enforcement**: Enforces `SERVICE_WINDOW_MS = 24h` on `sendText`/`sendRichMedia`, requires explicit opt-in + template validation on `sendTemplate`, and enforces `AbortSignal.timeout(20_000)` + `wamid.*` acceptance validation.

---

## 3. Ingress Durability, Burst Fusion & Outbound Delivery

### 3.1 Inbound Durability (`InboundJobLedger`)

`MemoryStore.saveInboundMessageWithJob()` (`src/domain/memory-store.ts` → `src/domain/db.ts`) persists the inbound message and its work record inside a single `BEGIN IMMEDIATE` SQLite transaction (`inbound_jobs`, `inbound_job_events`):

- **Job Key**: `jobIdFor(chatId, messageId) = "${chatId}:${messageId}"`.
- **States**: `'pending' | 'claimed' | 'completed' | 'failed'`.
- **Lease & Recovery**: Default claim lease is `30_000ms`; `failAttempt` retries up to `maxAttempts = 3` (`retryDelayMs = 5_000`). A 5-second background sweep (`recoverInboundJobs()` in `src/index.ts`) reclaims expired leases (`limit = 1000`).

### 3.2 Burst Fusion & Per-Chat Serialization

1. **`BurstAccumulator` (`src/domain/burst-accumulator.ts`)**: Buffers rapid consecutive user messages (`windowMs = 2000`, `maxBurstMessages = 6`), fuses text lines with `\n`, preserves the latest `quotedMessage`/`replyToId`, and supports graceful shutdown via `stopIntake()` + `drain({ deadlineMs })`.
2. **`ExecutionQueue` (`src/agent/execution-queue.ts`)**: Serializes turns per `chatId` (`timeoutMs = 45_000`, `maxKeys = 1000`, `maxQueuedPerKey = 16`). Rejects overflow/timeouts with `ConversationQueueError` (`'admission_full' | 'wait_timeout'`). Expired callers never execute while preserving promise-chain ordering for successors.

### 3.3 Outbound Delivery (`SendIntentService` & `SendLedger`)

```mermaid
stateDiagram-v2
    [*] --> queued : "createTextBatch / sendVoice"
    queued --> attempting : "claimIntent (30s lease)"
    attempting --> queued : "requeueFencedPreNetwork (lease expired before socket)"
    attempting --> accepted : "native messageId returned"
    attempting --> uncertain : "WHATSAPP_ACCEPTANCE_AMBIGUOUS / timeout"
    attempting --> failed : "terminal error or maxAttempts (3)"
    uncertain --> accepted : "lateAcceptance (supersedes retries)"
    accepted --> delivered : "advanceReceipt"
    delivered --> read : "advanceReceipt"
```

- **Idempotency**: `send_intents` enforces `UNIQUE(source_kind, source_id, source_revision, action_kind)` with `payload_hash` verification (throwing `SendIntentConflictError` on mismatched replay).
- **Ordered Splitting & Pacing**: `MessageSplitter` (`src/domain/message-splitter.ts`) splits replies `>= 75` chars on `|||`, `\n\n`, `\n`, or sentence boundaries (merging segments `<= 140` chars, max 3 bubbles). `HumanRateLimiter` (`src/domain/rate-limiter.ts`) paces bubbles (`minDelayMs = 1500`, `maxDelayMs = 4500`, `30 chars/sec`, `maxMessagesPerMinute = 20`) with a 30s duplicate-message guard.
- **Pre-Network Fencing**: `fenceNetworkStart()` verifies the claim lease immediately before touching the socket (`tryMarkNetworkStarted` vs `requeueFencedPreNetwork`), preventing double-sends after process stalls.

---

## 4. AI Turn Pipeline & Decision Precedence

### 4.1 `AgentTurnCoordinator` (`src/agent/turn-coordinator.ts`)

`AgentTurnCoordinator.process()` ignores `historical` / `replayed` deliveries (`intent: 'replay'`) and evaluates 5 sequential gates under a `45_000ms` `Promise.race` turn budget:

| Gate | Handler | Activation Condition | Behavior |
| :--- | :--- | :--- | :--- |
| **1** | `CeoCommandHandler.tryHandle()` | Non-`fromMe` text/audio from verified CEO or active follow-up employee | Executes/drafts executive commands, answers status inquiries, resolves `A`/`B` conflicts, or classifies employee replies |
| **2** | `InboundPlanner.process()` | `AGENT_PLANNER_INBOUND=1`, matching `brandId`, `autopilot`, non-group text | Bounded plan execution; fails closed to `provider_unknown` |
| **3** | `SalesAgent.handleTurn()` | Valid `brandId`, `SalesPipelineStore.enabled === true`, non-`human`, non-group text with sales signal or active deal | Runs consultative/closer sales loop (`SalesCatalogStore` + `BrandKnowledgeStore`) |
| **4** | `AutonomousOperator.resolve()` | `AGENT_CAPABILITIES_AUTOPILOT=1`, `autopilot`, non-group text matching `/\bSKU[-_][A-Za-z0-9_-]{1,80}\b/i` | Read-only SKU lookup via `inventory.lookup`; replies only when `provider` evidence confirms |
| **5** | `ModeratorAgent.processInboundMessage()` | Default fallback | Full conversational copilot/autopilot pipeline |

### 4.2 `ModeratorAgent` Execution Flow (`src/ai/moderator-agent.ts`)

1. **Safety & Boundaries**:
   - `DignityGuardian.evaluateTurn()` updates per-chat `disgustScore` (`0..100`) and enforces `WARM (<40)` / `COLD (>=40)` / `WARNED (>=70)` / `BLOCKED (>=100)`.
   - `detectPromptInjection()` checks 10 EN/AR injection rules; on match, auto-switches chat mode to `'human'` and emits `security_alert` via SSE.
2. **Context Assembly**: Compiles `TemporalEnvelope`, `ContextFoldEngine` budget + folds, `ContactDossier`, `UserMemoryManager` explicit memories, `EnterpriseMemoryStore.search()` + entity neighbors, `EntityGraphStore` 1-hop context, `detectConversationStyle()`, `DualMemoryManager` active rules/notebook, `planConversation()`, and `compileHumanRealismLayer()` (Arabic dialect, anti-slop directives, `|||` bubble splitting).
3. **Model Routing & Generation**:
   - Optional `routeTurnModel()` (`src/ai/model-router.ts`) calls TypeSafe System One (`https://api.typesafe.ai/v1/systemone`, `jev-latest`) with PII-scrubbed metadata when `TYPESAFE_API_KEY` + `JEV_EXTERNAL_ROUTING_ALLOWED=true` are set; otherwise bypasses fail-open.
   - `orchestrateModel()` (`src/ai/model-orchestrator.ts`) deterministically selects tier (`gemini-4-hydrogen` for trivial `<= 48` char greetings, `gemini-4-neon` for media, `gemini-4-carbon` for `HIGH_STAKES_PATTERN`, `gemini-4-argon` default/deep threads) and computes `fallbackChain`.
   - Executes either `executeGeminiToolLoop()` (when `agentMode !== 'human'` and `McpClientManager` has tools) or `executeWithModelFallback()` (`GeminiClient.generateContent()` with `responseMimeType: 'application/json'`).
   - Atomically persists `extractedFacts`, `extractedCommitments`, and `contactStage` via `MemoryStore.updateDossierExtracts()` + `consolidateMemory()`.
4. **Temporal Audit & Policy**:
   - `auditTemporalAnswer()` (`src/ai/temporal-guard.ts`) validates time-sensitive claims against `TemporalEnvelope` (`STATIC|VERSIONED|VOLATILE|LIVE`) and evidence markers (1 bounded retry; persistent `block` downgrades `reply` → `draft`).
   - `evaluatePermission()` (`src/domain/permission-engine.ts`) enforces `minConfidence` (`0.75`), policy rules, and `applyModelCeiling()`.
   - Optional `JepaWorldModel` (`src/ai/jepa-world-model.ts`) attaches 4D `[engagement, rapport, risk, progress]` outcome predictions (`worldPrediction`).
5. **Mode Dispatch**: `human` suppresses output; `copilot` or `draft` saves `AgentDraft` (emitting `new_draft` SSE); `autopilot` + `reply` dispatches immediately via `SendIntentService`. Triggers `contextFoldEngine.triggerFoldCheck(chatId)` asynchronously.

### 4.3 Voice Synthesis (`src/ai/voice-synthesizer.ts`)

`VoiceSynthesizer` selects a sticky voice profile per `chatId` via SHA-256 hash (`selectVoiceProfile()`), strips markdown/emojis, synthesizes via Gemini TTS (`gemini-3.8-flash-tts`), and transcodes WAV → OGG Opus (`ffmpeg`, `libopus`, `24k`, `voip`) for Baileys PTT delivery. Falls back to Google Cloud TTS (`ar-XA-Chirp3-HD-Fenrir`) unless `vertexOnly`, profile-scoped, or `401/403`.

---

## 5. Memory, Context Folding & Continual Learning

`whatsapp-agent` implements a multi-tier memory architecture across SQLite, Redis, and PostgreSQL:

| Subsystem | Backing Store | Mechanism & Invariants |
| :--- | :--- | :--- |
| **`ContextFoldEngine`** (`src/domain/context-fold-engine.ts`) | SQLite `FoldRepository` | LSM-style Tier 1/2/3 background coalescing (`keepRecentCount` 10–15, `minRawCount >= 15`, `idleThresholdMs = 2h`). Bounded queue (`2` concurrent, `64` queued), credential-scrubbed before summarization, verifies Tier 1 facts against source messages. |
| **`ContactDossier`** (`src/domain/db.ts`) | SQLite `contact_dossiers` | Canonical CRM contact record (`stage`: `lead \| qualified \| negotiation \| customer \| vip \| archived`, `facts_json`, `commitments_json`, `preferred_tone`). |
| **`UserMemoryManager`** (`src/domain/user-memory.ts`) | SQLite `contact_memories` | Explicit EN/AR memory commands (`save`, `list`, `delete`, `clear`). Rejects credentials (`rejected_credential`), caps at `500` chars and `30` memories per contact. |
| **`EnterpriseMemoryStore`** (`src/domain/enterprise-memory.ts`) | SQLite + L1 LRU (`512`) + L2 `RedisMemoryCache` | AUDN consolidation (`ADD \| UPDATE \| DELETE \| NOOP`) using lexical similarity (`0.55` Jaccard + `0.45` trigram Dice) + optional `AUDNResolver`. Search fuses Arabic-aware `BM25+` (`1.0`), `memory_relationships` graph (`0.85`), and cosine (`1.1`) via Reciprocal Rank Fusion (`k = 60`). |
| **`EntityGraphStore`** (`src/domain/entity-graph.ts`) | SQLite `kg_entities`, `kg_edges`, `chat_pre_resolved_context` | `preResolveAtIngest()` extracts companies, `#ORD-`, `#TKT-` entities via regex on message arrival and caches 1-hop context for $O(1)$ prompt lookup. |
| **`DualMemoryManager` & `ReflectionWorker`** (`src/domain/learning-memory.ts`, `src/agent/reflection-worker.ts`) | Local `.md` (`workbook.md`, `notebook.md`) + SQLite + `PostgresLearningStore` (`wa_agent.*`) | Offline `ReflectionWorker` sweeps cold threads (`15m` idle, `maxBatchPerSweep = 5`, adaptive `60s..300s` polling) with `StatefulCheckpointStore` deduplication. `DualMemoryManager` uses atomic tmp+rename writes, monotonic revision fencing, and flags `needsCompaction` when the enforced rules pass `15` rules or `2500` tokens. Compaction is owner-approved: `POST /api/learning/compact` stores a proposal (rules with numbers or quoted names stay verbatim), and only `POST /api/learning/compaction/:id/approve` changes the rules. Failure logs keep the newest `50`. |

---

## 6. Domain Engines

### 6.1 Brand Brain (`src/agent/brand-knowledge.ts`, `sheets-inventory.ts`, `autonomous-operator.ts`)

- **`BrandKnowledgeStore`**: SQLite WAL + FTS5 (`unicode61`) storing `brand_sources` (`text | faq | csv`, `authority: official | working | external`), `brand_source_versions`, and `knowledge_chunks`. `retrieve()` blends FTS5 `bm25`, word/phrase match, optional embeddings, and `official` bonus (`+0.05`), returning `answerability: 'supported' | 'insufficient'`. `listConflicts()` flags contradictory `returns_days` policies.
- **`GoogleSheetsInventory`**: Registers `inventory.lookup` in `ToolRegistry`, fetching public Google Sheets CSV exports (`redirect: 'error'`, `8s` timeout, `1 MB` cap) and validating `sku`, `stock`, `price` headers.
- **`AutonomousOperator`**: Executes SKU lookups via `ActionJournal` (`idempotencyKey: 'inventory:' + sku`), checks policy conflicts, retrieves knowledge, and falls back to `WebScout` or localized clarification.
- **Customer-lane read scoping (#439)**: every `ToolRegistry` read tool declares a `customerLane` classification — `chat_scoped` (bound to the current chat via `scopeToChat`; foreign identifiers refused), `public_catalog` (customer-facing catalog/stock/offer data with no contact PII), `approval` (exceeds the current chat; owner-approval draft only), or `excluded` (brand-global/internal, e.g. `broadcast_find_audience`, Offer-Lab, staff task reads). Unclassified reads fail closed as excluded. The moderator manifest, `evaluateMcpToolPermission`, `ToolRegistry.run` (via `customerChatId`), the bounded/inbound planner, and the autonomous operator all enforce the classification; external MCP reads are unproven and hold for approval in customer turns. Owner-lane reads (MCP server, owner API, approved drafts) are unchanged.

### 6.2 Sales Engine (`src/sales/`)

- **`SalesAgent`** (`sales-agent.ts`): Evaluates `analyzeSalesSignals()` (zero-LLM Arabic/English buying signals, objections, discount requests, stage transitions) and active deals. Searches `SalesCatalogStore`, computes deterministic bundle pricing (`computeBundleOffer()` capping discounts at `maxAllowedDiscountPct` and flagging `requiresApproval`), pulls `BrandKnowledgeStore`, and generates structured JSON replies.
- **`SalesPipelineStore`** (`pipeline-store.ts`): Persists `sales_deals` (`discovery | value_framing | objection_handling | closing | post_sale | lost`), `intentScore`, `recommendedSkus`, and `quotedTotalCents`.
- **`predictive-scorer.ts`**: Zero-LLM heuristic computing `buyProbability` and `churnRisk` (`0..1`) → `'hot_lead' | 'churn_risk' | 'warm' | 'neutral'` with localized follow-up drafts, persisted by `ReflectionWorker` into `predictive_scores`.
- **`lexicon/`**: Egyptian, Gulf, MSA and English phrase packs that turn each customer message into signed evidence for the scorer (a cue can add to one label and count against the other; negation and question form decide polarity). `bun run eval:intent-lexicon` prints a confusion matrix and macro F1 per dialect over `tests/fixtures/intent-dialect`, keeps the calibrated thresholds in `lexicon/thresholds.ts`, and reports a held-out set the packs were never tuned on.

### 6.3 Broadcast Engine (`src/agent/broadcast-orchestrator.ts` & `src/domain/broadcast-store.ts`)

- **Eligibility & Compliance**: `BroadcastStore.findEligibleAudience()` enforces `broadcast_opt_outs` exclusion and prior-inbound conversation history. `onInboundMessage()` detects opt-out keywords automatically.
- **Dispatch**: `BroadcastOrchestrator` personalizes per-recipient drafts via `BroadcastComposer`, enforces `quietHours`, `maxWindowMinutes`, and atomic `claimRecipient()`, and routes through Baileys (text, rich media, `VoiceSynthesizer` PTT) or Meta Cloud (auto-switching to approved templates outside the 24h `SERVICE_WINDOW_MS`).

### 6.4 CRM Engine (`src/crm/`)

- **`CrmStore` & `crm-routes.ts`**: Manages `crm_quick_replies` (consumed by `/` in `ChatThread`), `crm_tags`, `crm_contact_tags`, `crm_automations`, `crm_api_keys` (SHA-256 hashed + `timingSafeHexEqual`), `crm_webhook_endpoints`, and HMAC-signed `crm_webhook_deliveries`, plus `/api/v1/*` external REST APIs routed through `SendIntentService`. Creation and send writes reserve route-level idempotency receipts (`idempotency_receipts`, `src/domain/idempotency-receipts.ts` + `src/server/idempotency.ts`): same key + same body replays the stored response, a different body conflicts with 409, a concurrent duplicate waits as in-progress, and ambiguous outcomes are not executed again within the receipt window. Credential creation responses are never stored with their secrets; see `docs/runbooks/idempotency.md`.
- **`inbound-automations.ts`**: `runInboundAutomations()` evaluates `new_contact` and `inbound_message` rules (`add_tag`, `set_stage`, `set_agent_mode`, `send_text`, `send_quick_reply`, `fire_webhook`). *(See Section 8 for wiring status.)*

### 6.5 Executive & Team Ops (`src/agent/team-coordinator/executive/`)

- **`CeoExecutiveSettingsStore`**: SQLite (`executive-ceo.sqlite`, `STRICT` tables) storing `ceo_executive_settings` (`ceo_phone`, `execution_mode: 'approval' | 'direct'`, quiet hours, `nudge_intervals_json: [180, 360, 60]`, `digest_times_json: ["10:00", "18:00"]`), `ceo_followup_threads`, `team_roster`, and `team_conflicts`.
- **`CeoCommandHandler`**: Intercepts verified CEO messages to dispatch/draft delegated employee tasks, answer status inquiries, or resolve `A`/`B` conflicts. Classifies employee replies (`done`, `sick_leave` → 24h snooze, `eta_committed` → `eta + 30m` nudge, `blocked`, `waiting_on_peer` → `ConflictMediator`) and forwards updates to the CEO.
- **`FollowUpAutopilot` & `ConflictMediator`**: `FollowUpAutopilot` runs every `5m` respecting quiet hours and member working hours, escalating to the CEO after exhausting `nudgeIntervalsMinutes`, and sending scheduled daily digests. `ConflictMediator` inspects peer threads via `GeminiClient` to auto-resolve or escalate `A`/`B` options to the CEO.

---

## 7. Security, Guardrails & Observability

### 7.1 Authentication & Trust Boundaries

| Route Group | Auth Mechanism | Notes |
| :--- | :--- | :--- |
| `/api/*` (Default Cockpit, CRM UI, Broadcasts, Ops) | `wa_owner_session` cookie (`HttpOnly`, `SameSite=Strict`, 12h TTL, max 64 sessions) or Bearer `AGENT_DASHBOARD_TOKEN` (`timingSafeEqual`) | `assertSafeDashboardBind` enforces `token.length >= 24` on non-loopback `HOST` |
| `/api/brands/*`, `/api/agent/*` | `x-agent-owner-token` (`capabilities-api.ts`) | Exempt from `registerDashboardAuth` |
| `/api/v1/*` | `crm_...` Bearer API key (SHA-256) | Scoped external CRM API. `contacts:read` returns identity and tags; facts, commitments and notes need `contacts:read:dossier`. Each key is limited to 120 requests per minute (429 + `Retry-After`) (#448) |
| `/webhooks/meta` | `x-hub-signature-256` HMAC-SHA256 | Verified over raw unparsed bytes |
| `/api/health`, `/api/healthz`, `/api/readyz` | Public | `/readyz` checks `dbOk && (meta-cloud \|\| connected)` |

### 7.2 Guardrails & Telemetry

- **Input & Prompt Safety**: `detectPromptInjection()` (auto-fallback to `human`), `DignityGuardian` (`disgustScore` boundary enforcement), `scrubCredentials()` (redacts API keys, Bearer tokens, passwords, 4–8 digit OTPs, 13–16 digit cards).
- **Execution Safety**: `PermissionEngine` (`applyModelCeiling`, `evaluateMcpToolPermission` defaulting tools to `mutating`), `validateReadOnlySql()` (`src/domain/sql-guardrail.ts`: single `SELECT`, comment-free, `SqliteStore.READ_ONLY_TABLES`, max 100 rows).
- **Security & Ops Telemetry (`src/server/ops-security-routes.ts`)**:
  - `auditKeyTransparency()` (`src/security/key-transparency.ts`): Verifies Cloudflare WhatsApp Key Transparency namespace (`5000ms` timeout + snapshot fallback).
  - `AiUsageLedger` (`src/ai/usage-ledger.ts`): `10_000`-record ring buffer tracking micro-USD token spend and budget enforcement (`canAfford`).
  - `AiTrafficRadar` (`src/server/ai-traffic-radar.ts`): `500`-event ring buffer classifying `ai_referral` and `ai_crawler` traffic on `/start*` and `/lp/*`.
- **Lifecycle & Diagnostics**: `SSEBroadcaster` (`50` clients, `256` queued writes/client, `5s` keep-alive), `ProcessLifecycleCoordinator` (`10s` timeout across `stop_ingestion → drain_queues → disconnect_transport → close_datastores`), and `runDoctor()` (`preflight` vs `live` checks).

---

## 7a. Module Classification: Core vs Lab (#261)

Every module that once looked experimental has a class. **Core** modules are product: they run in every profile the feature belongs to and are documented as such. **Lab** modules are built only when their runtime-profile flag is on (`src/runtime-profile.ts`), are reported in the capability matrix as `lab:*` rows, and switch off by default once a behaviour-parity measurement shows the product does not depend on them.

| Module | Class | Why | Runtime switch |
|---|---|---|---|
| `enterprise-memory` | Core | `memory-store.ts` reads through it; the agent's memory depends on it. | always on |
| `task-switch-engine` | Core | Backs team consensus, the capabilities API and the MCP team tools. | always on |
| `ruflo-harness-tools` | Core | The `team.consensus_*` harness tools are the consensus engine's entry points (#296). | always on |
| `key-transparency` | Core (security) | Audit surface; security tooling is never off by default. | always on |
| `jepa-world-model` | Lab | Wired into the moderator, proactive coordinator and RSI loop; all three already run without it. | `labJepaWorldModel` (FULL on, CORE_MINIMAL off) |
| `rsi-loop` + `rsi-ledger` | Lab | Self-improvement cycle with its own SQLite file; consumed only by the reflection engine. | `labRsiLoop` (needs JEPA; FULL on, CORE_MINIMAL off) |
| `mcl-pipeline` | Lab | Runs inside the reflection worker, which is already profile-gated (`reflectionEnabled`). | via `reflectionEnabled` |
| `ai-traffic-radar` | Lab | Inspects `/start*` and `/lp/*`, which are opt-in since #265; the in-memory radar stays for the ops security routes. | follows #265 |

FULL keeps JEPA and RSI on until each module's parity tests land; flipping their FULL default is a separate change per module. Lab modules are excluded from the Commercial Edition build.

## 8. Architectural Gaps & Enterprise SaaS Consolidation Blueprint

While the underlying engines are production-grade, organic feature growth introduced **disconnected islands, duplicate auth walls, and unwired triggers**. The table below maps the verified current state to the target Enterprise SaaS consolidation:

| Area | Verified Current State (Code) | Target Enterprise SaaS Action |
| :--- | :--- | :--- |
| **Brand Brain** (`BrandBrainPage` / `BrandKnowledgeStore`) | Separate `Brand ID + Owner Token` gate; **`ModeratorAgent` does not query `BrandKnowledgeStore`** on default turns; only `AutonomousOperator` (SKU regex), `SalesAgent`, and `BroadcastComposer` use it. | Remove separate token gate inside authenticated workspace; wire `BrandKnowledgeStore.retrieve()` as a core context provider inside `ModeratorAgent` and unify under **Settings → Knowledge & Catalog**. |
| **Sales Agent** (`SalesAgentPage` / `src/sales/`) | Separate `Brand ID + Owner Token` gate; duplicates persona/dialect and hardcodes `gemini-3.8-flash` instead of inheriting `PersonaSettings`; maintains `sales_deals` separately from `ContactDossier.stage`. | Run `SalesAgent` as an integrated engine inside the unified AI pipeline inheriting workspace persona/model; merge pipeline stages with CRM; expose configuration under **Settings → Sales Engine**. |
| **CRM Automations** (`src/crm/inbound-automations.ts`) | `runInboundAutomations()` runs on the fused inbound turn; since #492 the transport event catalog (`src/domain/event-catalog.ts`) emits `message.received` / `contact.created` on live ingress and fans every catalog event out to webhook endpoints (durable outbox), SSE, and the delivery log. | Keep catalog parity as new transport sources land; `presence.updated` / `call.received` emitters arrive with #508/#496 and #500. |
| **Memory Layers** (`src/domain/`) | `ModeratorAgent` injects 6 overlapping memory layers per turn; `AspectMemoryStore` + `MetadataChangeLogBus` are instantiated in `SqliteStore` but unused in live turns. | Consolidate prompt memory retrieval into a single `ContextAssembler` facade and remove or archive unused `AspectMemoryStore` hooks. |
| **Team Coordinator** (`ui/src/components/team-coordinator/`) | `CeoCommandPanel` is live on WhatsApp; the other 5 tabs (`tasks`, `team`, `decisions`, `reports`, `settings`) render empty stubs because `DashboardCockpit` passes no `projectId`/`workspaceId` and `src/index.ts` omits 7 route configs (`503`). | Keep `CeoCommandPanel` (Executive Ops) under **Settings / Team Ops**; remove the 5 unwired stub tabs and dead `503` route mounts. |
| **Offer Lab** (`OfferLabPage` / `src/founder/`) | Stateless math/Van Westendorp simulator with zero DB persistence and zero link to `SalesCatalogStore` or WhatsApp. | **Remove** `OfferLabPage` and standalone `/api/founder/*` surface (or fold pricing math into Catalog SKU editor if needed). |
| **Funnel** (`FunnelPage` / `src/funnel/`) | Standalone scatter-gather HTTP debugger; `createDefaultFunnelEngine()` points to non-existent `/api/brand/stock` (`enabled: false`) and `targets: []`. | **Remove** `FunnelPage` and `/api/funnel/*`; use CRM Webhooks + `ToolRegistry` connectors instead. |
| **API & Auth Fragmentation** (`src/server/api.ts`) | `1,577`-line monolith; `/api/crm/*`, `/api/broadcasts/*`, `/api/founder/*` are unauthenticated if `AGENT_DASHBOARD_TOKEN` is unset, while `/api/brands/*` uses a separate header. | Split `src/server/api.ts` by domain router and enforce one unified workspace session/RBAC middleware across all private `/api/*` endpoints. |
