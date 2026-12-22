# Decision Map: "Where Does X Live?"

> **File:** `docs/architecture-maps/decision-map.md`  
> **Purpose:** Quick-lookup engineering guide. To modify system behavior $Y$, edit verified file $Z$.

---

## 1. Server, Routing & Authentication

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add or modify an HTTP REST route | [`src/server/api.ts`](../../src/server/api.ts#L141) | `createApiServer()` line 141 | Mounted on Hono engine |
| Add or modify an SSE event type | [`src/server/sse.ts`](../../src/server/sse.ts#L1) | `SSEEventType` line 1 | Keep client queue bounded $\le 256$ ([`sse.ts:36`](../../src/server/sse.ts#L36)) |
| Modify Meta Cloud webhook receiver / verification | [`src/server/meta-cloud-routes.ts`](../../src/server/meta-cloud-routes.ts#L32) | `createMetaCloudRouter()` line 32 | Handles Hub challenge & message hooks |
| Change dashboard owner session / auth cookies | [`src/server/dashboard-auth.ts`](../../src/server/dashboard-auth.ts#L25) | `verifyOwnerSession()` line 25 | Unified `wa_owner_session` cookie |
| Adjust API rate limiter or client IP extraction | [`src/server/api.ts`](../../src/server/api.ts#L80) | `rateLimiterMiddleware` line 80 | Fails closed on abnormal bursts |

---

## 2. AI, Models & Decision Pipeline

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Change default LLM or fallback chain | [`src/ai/model-orchestrator.ts`](../../src/ai/model-orchestrator.ts#L71) | `resolveModelChain()` line 71 | Never fallback on 401/403 auth errors ([`FL-059`](../../failure-lessons/059-composition-root-provider-drift-from-deploy-contract.md)) |
| Add a new model provider (OpenAI, Anthropic, etc.) | [`src/ai/provider-config.ts`](../../src/ai/provider-config.ts#L39) | `createGeminiClient()` line 39 | Single canonical composition factory |
| Edit moderator system prompt / personality | [`src/ai/moderator-agent.ts`](../../src/ai/moderator-agent.ts#L118) | `buildSystemPrompt()` line 118 | Injects `workbook.md` rules and dossier |
| Modify prompt injection scanner / regexes | [`src/ai/moderator-agent.ts`](../../src/ai/moderator-agent.ts#L130) | `detectPromptInjection()` line 130 | Drops adversarial jailbreaks silently |
| Update credential / secret scrubber | [`src/domain/credential-scrubber.ts`](../../src/domain/credential-scrubber.ts#L1) | `scrubCredentials()` line 1 | Strips API keys before LLM or memory |
| Change LLM output decision parser | [`src/ai/moderator-decision.ts`](../../src/ai/moderator-decision.ts#L109) | `parseModeratorDecision()` line 109 | Fail-closed to draft on parse error ([`FL-061`](../../failure-lessons/061-dual-model-parser-divergence-and-unparsed-autopilot-bypass.md)) |
| Change voice synthesis (TTS) voice or model | [`src/ai/voice-synthesizer.ts`](../../src/ai/voice-synthesizer.ts#L45) | `synthesizeVoice()` line 45 | Uses Gemini multi-speaker speech audio |
| Adjust offline reflection timing or heuristics | [`src/agent/reflection-worker.ts`](../../src/agent/reflection-worker.ts#L369) | `startPeriodicSweep()` line 369 | Decoupled 15m offline reflection ([`FL-002`](../../failure-lessons/002-offline-reflection-latency-decoupling.md)) |

---

## 3. Inbound Ingestion & Policy Gates

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add a gate to inbound turn pipeline | [`src/agent/turn-coordinator.ts`](../../src/agent/turn-coordinator.ts#L68) | `handleTurn()` line 68 | Coordinates executive, catalog, and AI |
| Adjust burst accumulation window (coalescing) | [`src/domain/burst-accumulator.ts`](../../src/domain/burst-accumulator.ts#L25) | `BurstAccumulator` line 25 | Default 2000ms delay for natural typing |
| Adjust inbound job deduplication lease | [`src/domain/inbound-job-ledger.ts`](../../src/domain/inbound-job-ledger.ts#L225) | `tryAdmitJob()` line 225 | Backed by SQLite `inbound_jobs` ([`FL-051`](../../failure-lessons/051-reflection-isolation-and-serialized-execution.md)) |
| Change WhatsApp group gating policy | [`src/index.ts`](../../src/index.ts#L220) | `mentions_only\|never\|always` line 220 | Prevents group resource waste ([`FL-069`](../../failure-lessons/069-ungated-whatsapp-group-processing-and-resource-exhaustion.md)) |
| Add an inbound CRM automation trigger or tag | [`src/crm/inbound-automations.ts`](../../src/crm/inbound-automations.ts#L22) | `runInboundAutomations()` line 22 | Called from `BurstAccumulator.onBurst` |
| Add or modify CRM automation actions | [`src/crm/automation-engine.ts`](../../src/crm/automation-engine.ts#L10) | `executeAction()` line 10 | Triggers webhooks and tag mutations |

---

## 4. Outbound Sending, Splitting & Transport

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Modify bubble splitting or punctuation rules | [`src/domain/message-splitter.ts`](../../src/domain/message-splitter.ts#L113) | `MessageSplitter.split()` line 113 | Preserves split invariant ([`FL-063`](../../failure-lessons/063-punctuation-regex-splitter-text-truncation-and-corruption.md)) |
| Adjust outbound rate limits or duplicate windows | [`src/domain/rate-limiter.ts`](../../src/domain/rate-limiter.ts#L10) | `HumanRateLimiter` line 10 | Cap: 20 msgs/min; duplicate window 30s |
| Modify Send Ledger claim, fence, or retry | [`src/domain/send-intent-service.ts`](../../src/domain/send-intent-service.ts#L303) | `dispatch()` line 303 | Pre-network lease fence ([`WA-004`](../../src/domain/send-intent-service.ts#L271)) |
| Modify Baileys WebSocket reconnect backoff | [`src/transport/whatsapp-socket.ts`](../../src/transport/whatsapp-socket.ts#L167) | `reconnectWithJitter()` line 167 | Exponential backoff with full random jitter |
| Fix Baileys offline message queue stalls | [`patch-baileys.mjs`](../../patch-baileys.mjs#L1) | Baileys patch line 1 | Drains full `offline_preview` batch ([`FL-057`](../../failure-lessons/057-baileys-offline-batch-truncation-and-silent-inbound-stalls.md)) |

---

## 5. Persistence, Memory & Migrations

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add or edit a SQLite schema migration | [`src/persistence/sqlite/migrations.ts`](../../src/persistence/sqlite/migrations.ts#L41) | `runMigrations()` line 41 | Monotonic integer versions ([`FL-070`](../../failure-lessons/070-unversioned-sqlite-schema-evolution-and-silent-migration-failures.md)) |
| Add chat / message / draft storage methods | [`src/domain/memory-store.ts`](../../src/domain/memory-store.ts#L18) | `SqliteStore` line 18 | Single authoritative local store |
| Change contact dossier extraction schema | [`src/domain/types.ts`](../../src/domain/types.ts#L643) | `ContactDossier` line 643 | Batch update via `updateDossierExtracts` |
| Adjust learning memory compaction limits | [`src/domain/learning-memory.ts`](../../src/domain/learning-memory.ts#L146) | `DualMemoryManager` line 146 | Cap: 15 rules / 2500 tokens ([`FL-004`](../../failure-lessons/004-context-protection-and-rule-distillation.md), [`FL-065`](../../failure-lessons/065-silent-rule-destruction-via-unsupervised-context-compaction.md)) |
| Modify Supabase Postgres mirror schema | [`supabase/migrations/`](../../supabase/migrations/20261107000001_learning_memory_engine.sql) | `20261107000001_learning_memory_engine.sql` | Non-authoritative offline mirror |
| Adjust Redis L2 cache TTL or key hashing | [`src/domain/redis-cache.ts`](../../src/domain/redis-cache.ts#L39) | `RedisMemoryCache` line 39 | Fails open if unreachable |

---

## 6. Commercial Sales & Offers

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add SKU, canonical price, or discount rule | [`src/sales/catalog-store.ts`](../../src/sales/catalog-store.ts#L76) | `upsertProduct()` line 76 | Stored in SQLite `sales_catalog` |
| Modify commercial claims verification logic | [`src/sales/catalog-store.ts`](../../src/sales/catalog-store.ts#L112) | `verifyCommercialClaims()` line 112 | Holds ungrounded claims for review ([`FL-062`](../../failure-lessons/062-hallucinated-commercial-claims-and-unanchored-offer-drift.md)) |
| Modify autonomous sales agent state machine | [`src/sales/sales-agent.ts`](../../src/sales/sales-agent.ts#L122) | `SalesAgent.processTurn()` line 122 | Pitching, qualification, and closing |
| Modify deal tracking and pipeline stages | [`src/sales/pipeline-store.ts`](../../src/sales/pipeline-store.ts#L1219) | `upsertDeal()` line 1219 | Stored in `sales_deals` |

---

## 7. Executive Team Coordinator & CEO Commands

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add or edit team member in staff roster | [`src/agent/team-coordinator/executive/ceo-settings.ts`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L212) | `upsertMember()` line 212 | Traps inbound messages at ingress ([`FL-066`](../../failure-lessons/066-cross-domain-pipeline-contamination-between-staff-and-customers.md)) |
| Modify CEO command parsing / prompt | [`src/agent/team-coordinator/executive/ceo-command-handler.ts`](../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L124) | `tryHandle()` line 124 | Classifies instructions vs status queries |
| Modify conflict resolution choices (A/B) | [`src/agent/team-coordinator/executive/conflict-mediator.ts`](../../src/agent/team-coordinator/executive/conflict-mediator.ts#L15) | `mediate()` line 15 | Escalates unresolved team disputes |
| Adjust CEO follow-up thread state tracking | [`src/agent/team-coordinator/executive/ceo-settings.ts`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L228) | `startFollowUpThread()` line 228 | Tracks employee replies |

---

## 8. Marketing Broadcasts

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Modify broadcast audience eligibility filters | [`src/agent/broadcast-orchestrator.ts`](../../src/agent/broadcast-orchestrator.ts#L80) | `previewAudience()` line 80 | Tags, recency, and opt-out checks |
| Adjust broadcast pacing / quiet hours | [`src/agent/broadcast-orchestrator.ts`](../../src/agent/broadcast-orchestrator.ts#L58) | `isWithinQuietHours()` line 58 | Random delay 4-12s; quiet 22:00-08:00 |
| Modify personalized copy generation prompt | [`src/agent/broadcast-composer.ts`](../../src/agent/broadcast-composer.ts#L40) | `composePersonalizedMessage()` line 40 | Personalizes with dossier context |
| Modify opt-out detection pattern | [`src/agent/broadcast-orchestrator.ts`](../../src/agent/broadcast-orchestrator.ts#L21) | `OPT_OUT_PATTERN` line 21 | Multilingual unsubscribe matcher |

---

## 9. Observability, Logging & SRE Diagnostics

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add or edit safe structured log event | [`src/observability/safe-log.ts`](../../src/observability/safe-log.ts#L10) | `logEvent()` line 10 | Scrubs PII / phone digits automatically |
| Add a diagnostic check to system doctor | [`src/doctor.ts`](../../src/doctor.ts#L145) | `runDoctor()` line 145 | Probes SQLite, keys, network, socket |
| Modify Python media worker document OCR/parsing | [`workers/media-python/document_worker.py`](../../workers/media-python/document_worker.py#L1) | `main()` line 1 | Subprocess bounded: $\le 30\text{s}$, $\le 20\text{ MB}$ |

---

## 10. React Cockpit UI (`ui/`)

| To change this behavior... | Edit this file | Verified Line / Method | Notes & Invariants |
|---|---|---|---|
| Add / modify dashboard navigation or tabs | [`ui/src/App.tsx`](../../ui/src/App.tsx#L30) | `App()` line 30 | Wrapped in `ConfigProvider` ([`FL-032`](../../failure-lessons/032-runtime-motion-provider-boundary.md)) |
| Modify live message stream / draft reviewer | [`ui/src/components/DashboardCockpit.tsx`](../../ui/src/components/DashboardCockpit.tsx#L120) | `DashboardCockpit()` line 120 | Consumes SSE events ([`L368`](../../ui/src/components/DashboardCockpit.tsx#L368)) |
| Edit public marketing funnel landing pages (`/lp/*`, `/start`) | [`ui/src/marketing/landing/LandingPage.tsx`](../../ui/src/marketing/landing/LandingPage.tsx#L36), [`ui/src/marketing/lead-funnel/InteractiveLeadFunnel.tsx`](../../ui/src/marketing/lead-funnel/InteractiveLeadFunnel.tsx#L32) | `LandingPage` line 36, `InteractiveLeadFunnel` line 32 | SSR isolated from cockpit ([`FL-045`](../../failure-lessons/045-isomorphic-ssr-route-gating-and-public-funnel-isolation.md)); `FunnelPage` is the operator dispatch UI, not a public page |
| Modify auth gate / login retry connectivity | [`ui/src/components/OwnerAccessGate.tsx`](../../ui/src/components/OwnerAccessGate.tsx#L25) | `OwnerAccessGate` line 25 | Network reconnect state ([`FL-056`](../../failure-lessons/056-owner-access-gate-connectivity-fallback.md)) |
