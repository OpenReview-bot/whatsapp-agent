# Module Map

This map documents every top-level architectural subsystem in `whatsapp-agent`, citing verified entry points, internal dependencies, and dependents.

## Architecture Flowchart

```mermaid
flowchart TD
    UI["ui (React Cockpit)"] --> Server["src/server (HTTP / SSE / Webhooks)"]
    Server --> Transport["src/transport (Baileys / Meta Cloud)"]
    Server --> Agent["src/agent (Turn Coordinator & Gates)"]
    Server --> Domain["src/domain (Ledgers & State Machines)"]
    Server --> CRM["src/crm (Contacts & Automations)"]
    Server --> Sales["src/sales (Catalog & Pipeline)"]
    Server --> Founder["src/founder (Executive Strategy)"]

    Transport --> Agent
    Transport --> Domain
    Transport --> AI["src/ai (Multi-Model & Reflection)"]

    Agent --> AI
    Agent --> Domain
    Agent --> Identity["src/identity (Directory & Aliases)"]
    Agent --> Sales
    Agent --> CRM
    Agent --> Workers["workers/media-python (Document Extraction)"]

    AI --> Domain
    AI --> MCP["src/mcp (Tool Registry & Protocol)"]

    Sales --> Domain
    Sales --> Agent
    Sales --> Persistence["src/persistence (SQLite / Postgres DDL)"]

    CRM --> Domain
    Identity --> Domain

    Domain --> Persistence
    Domain --> Security["src/security (Key Transparency)"]
    Domain --> Observability["src/observability (Diagnostics & Logs)"]

    Persistence --> Supabase["supabase/migrations (wa_agent.* DDL)"]

    EvalLab["src/evaluation-lab (Evals)"] -.-> Agent
    EvalLab -.-> AI
    EvalLab -.-> Domain

    Orphan["InteractiveFunnelEngine (Unwired Prototype)"] -.->|Dead Code / Uncalled| Domain
```

---

## Subsystem Specifications

### 1. `src/agent/` — Agent Orchestration & Coordination
- **Responsibility**: Coordinates multi-agent inbound turns, executes 5 policy gates, supervises autonomous operations, and manages executive CEO team commands.
- **Public Entry Points**:
  - `src/agent/turn-coordinator.ts:28` (`AgentTurnCoordinator`)
  - `src/agent/autonomous-operator.ts:14` (`AutonomousOperator`)
  - `src/agent/inbound-planner.ts:47` (`InboundPlanner`)
  - `src/agent/broadcast-orchestrator.ts:70` (`BroadcastOrchestrator`)
  - `src/agent/team-coordinator/executive/ceo-command-handler.ts:124` (`CeoCommandHandler`)
  - `src/agent/media-service.ts:31` (`DocumentExtractionService`)
- **Internal Dependencies**: `src/domain`, `src/ai`, `src/observability`, `src/identity`, `src/sales`, `src/crm`, `src/founder`, `src/mcp`, `src/transport`, `workers/media-python`
- **Internal Dependents**: `src/server`, `src/index.ts`, `src/evaluation-lab`

### 2. `src/ai/` — Multi-Model AI & Reflection
- **Responsibility**: Interfaces with LLM providers (Gemini, Claude, OpenAI, Groq, Ollama), manages streaming/decision parsing, and drives offline reflection on cold chats.
- **Public Entry Points**:
  - `src/ai/moderator-agent.ts:118` (`ModeratorAgent`)
  - `src/ai/model-orchestrator.ts:71` (`orchestrateModel`)
  - `src/ai/reflection-engine.ts:85` (`ReflectionEngine`)
  - `src/ai/audio-transcriber.ts:3` (`AudioTranscriber`)
  - `src/ai/temporal-guard.ts:95` (`systemTimezone`)
- **Internal Dependencies**: `src/domain`, `src/observability`, `src/mcp`, `src/agent`
- **Internal Dependents**: `src/agent`, `src/server`, `src/index.ts`, `src/cli.ts`, `src/evaluation-lab`

### 3. `src/crm/` — Customer Relationship Management
- **Responsibility**: Manages customer lifecycle pipelines, contact tags, deals, API keys, and triggers inbound keyword/lifecycle automations.
- **Public Entry Points**:
  - `src/crm/crm-store.ts:93` (`CrmStore`)
  - `src/crm/inbound-automations.ts:22` (`runInboundAutomations`)
  - `src/crm/automation-engine.ts:10` (`CrmAutomationEngine`)
  - `src/crm/crm-routes.ts:15` (`registerCrmRoutes`)
- **Internal Dependencies**: `src/domain`, `src/server`
- **Internal Dependents**: `src/agent`, `src/domain`, `src/index.ts`, `src/server`

### 4. `src/domain/` — Core Domain Logic & State Machines
- **Responsibility**: Implements authoritative SQLite storage, send intent state machine, inbound job deduplication, rate limiting, and dual learning memory (`workbook.md`/`notebook.md`).
- **Public Entry Points**:
  - `src/domain/memory-store.ts:35` (`SqliteStore`, `MemoryStore`)
  - `src/domain/send-ledger.ts:233` (`SendLedger`)
  - `src/domain/send-intent-service.ts:80` (`SendIntentService`)
  - `src/domain/inbound-job-ledger.ts:218` (`InboundJobLedger`)
  - `src/domain/burst-accumulator.ts:37` (`BurstAccumulator`)
  - `src/domain/learning-memory.ts:111` (`DualMemoryManager`)
  - `src/domain/entity-graph.ts:138` (`EntityGraphStore`)
  - `src/domain/credential-scrubber.ts:1` (`scrubCredentials`)
- **Internal Dependencies**: `src/observability`, `src/persistence`, `src/identity`, `src/sales`, `src/security`
- **Internal Dependents**: `src/agent`, `src/ai`, `src/crm`, `src/server`, `src/sales`, `src/transport`, `src/index.ts`

### 5. `src/evaluation-lab/` — Moderation Policy Evaluation Lab
- **Responsibility**: Provides recorded-response offline simulation and regression testing for turn decisions and credential security without live network or WhatsApp sockets.
- **Public Entry Points**:
  - `src/evaluation-lab/runner.ts:34` (`EvaluationRunner`)
  - `src/evaluation-lab/cli.ts:15` (`runEvaluationLabCli`)
- **Internal Dependencies**: `src/ai`, `src/agent`, `src/domain`
- **Internal Dependents**: None (Standalone developer/CI harness)

### 6. `src/founder/` — Executive Market & Strategy Simulation
- **Responsibility**: Implements Van Westendorp price sensitivity analysis, buyer panel simulation, and unit economics modeling.
- **Public Entry Points**:
  - `src/founder/van-westendorp.ts:10` (`VanWestendorpAnalyzer`)
  - `src/founder/buyer-panel.ts:12` (`BuyerPanelSimulator`)
- **Internal Dependencies**: None
- **Internal Dependents**: `src/server`, `src/agent`

### 7. `src/funnel/` — Interactive Marketing Lead Funnels
- **Responsibility**: Executes interactive multi-step qualification funnels with session state tracking and circuit breaker guards.
- **Public Entry Points**:
  - `src/funnel/index.ts:1` (`FunnelEngine`, `FunnelRegistry`)
  - `src/funnel/engine.ts:25` (`InteractiveFunnelEngine`)
- **Internal Dependencies**: None
- **Internal Dependents**: `src/server`, `src/agent`, `src/mcp`

### 8. `src/identity/` — Contact Identity Directory
- **Responsibility**: Normalizes phone numbers, resolves JID aliases, prevents multi-tenant alias collision, and verifies direct contact evidence.
- **Public Entry Points**:
  - `src/identity/contact-directory.ts:172` (`ContactIdentityDirectory`)
- **Internal Dependencies**: `src/domain`
- **Internal Dependents**: `src/agent`, `src/domain`, `src/server`

### 9. `src/mcp/` — Model Context Protocol Tools & Server
- **Responsibility**: Exposes internal WhatsApp agent capabilities (CRM, deals, messaging, inspection) as standard MCP tools to external LLM clients.
- **Public Entry Points**:
  - `src/mcp/client-manager.ts:204` (`McpClientManager`)
  - `src/mcp/http-endpoint.ts:25` (`registerMcpHttpEndpoints`)
  - `src/mcp/gemini-tool-adapter.ts:20` (`GeminiToolAdapter`)
- **Internal Dependencies**: `src/ai`, `src/agent`, `src/domain`, `src/crm`, `src/sales`, `src/transport`, `src/security`
- **Internal Dependents**: `src/server`, `src/cli.ts`, `src/index.ts`

### 10. `src/observability/` — Telemetry, Logging & Diagnostics
- **Responsibility**: Provides bounded structured event logging (`logEvent`), redacting PII/credentials, and evaluates diagnostic stages for turn receipts.
- **Public Entry Points**:
  - `src/observability/safe-log.ts:39` (`logEvent`, `safeLog`)
  - `src/observability/diagnostics-core.ts:106` (`DiagnosticsCore`)
- **Internal Dependencies**: None
- **Internal Dependents**: Universal across `src/`

### 11. `src/persistence/` — Storage Engine & Schema Migrations
- **Responsibility**: Enforces SQLite runtime datastore authority, runs numbered monotonic migrations via `schema_migrations`, and configures optional Postgres learning mirror.
- **Public Entry Points**:
  - `src/persistence/sqlite/migrations.ts:41` (`runMigrations`)
  - `src/persistence/learning-mirror-config.ts:21` (`resolveLearningMirror`)
- **Internal Dependencies**: `src/domain`
- **Internal Dependents**: `src/domain`, `src/sales`, `src/index.ts`, `src/doctor.ts`

### 12. `src/sales/` — Product Catalog, Pricing & Pipeline
- **Responsibility**: Manages product catalog SKUs, calculates tier pricing, verifies customer-facing commercial claims, and tracks sales deal stages.
- **Public Entry Points**:
  - `src/sales/sales-agent.ts:122` (`SalesAgent`)
  - `src/sales/catalog-store.ts:76` (`SalesCatalogStore`)
  - `src/sales/pipeline-store.ts:30` (`SalesPipelineStore`)
  - `src/sales/predictive-scorer.ts:25` (`PredictiveScorer`)
- **Internal Dependencies**: `src/domain`, `src/mcp`, `src/agent`, `src/persistence`
- **Internal Dependents**: `src/agent`, `src/domain`, `src/server`

### 13. `src/security/` — Key Transparency & Verification
- **Responsibility**: Audits WhatsApp end-to-end encryption key transparency roots via Cloudflare public auditing logs.
- **Public Entry Points**:
  - `src/security/key-transparency.ts:59` (`parseKeyTransparencyRoot`)
  - `src/security/key-transparency.ts:77` (`auditKeyTransparency`)
- **Internal Dependencies**: None
- **Internal Dependents**: `src/server`, `src/mcp`

### 14. `src/server/` — HTTP API, SSE Broadcaster & Webhooks
- **Responsibility**: Serves Hono HTTP REST endpoints, streams real-time SSE updates to UI, receives Meta Cloud webhooks, and verifies dashboard owner auth cookies.
- **Public Entry Points**:
  - `src/server/api.ts:141` (`createApiServer`)
  - `src/server/sse.ts:47` (`SSEBroadcaster`)
  - `src/server/meta-cloud-routes.ts:32` (`registerMetaCloudRoutes`)
  - `src/server/dashboard-auth.ts:25` (`requireDashboardAuth`)
- **Internal Dependencies**: `src/agent`, `src/domain`, `src/ai`, `src/crm`, `src/founder`, `src/sales`, `src/transport`, `src/mcp`, `src/observability`
- **Internal Dependents**: `src/index.ts`

### 15. `src/transport/` — WhatsApp Socket & Cloud Transport
- **Responsibility**: Manages raw Baileys WebSocket connection (`@whiskeysockets/baileys`) and Meta Cloud Graph API adapter with media upload/download and reconnection jitter.
- **Public Entry Points**:
  - `src/transport/whatsapp-socket.ts:167` (`WhatsAppSocketClient`)
  - `src/transport/meta-cloud-api.ts:264` (`MetaCloudApi`)
  - `src/transport/capabilities.ts:15` (`resolveTransportCapabilities`)
- **Internal Dependencies**: `src/domain`, `src/agent`, `src/ai`, `src/observability`
- **Internal Dependents**: `src/server`, `src/index.ts`

### 16. `src/changelog/` — PR & Release Intelligence
- **Responsibility**: Correlates Git commit history, pull request metadata, and release notes to generate customer-facing changelogs and RSS feeds.
- **Public Entry Points**:
  - `src/changelog/lifecycle.ts:190` (`classifyLifecycle`)
  - `src/changelog/correlator.ts:15` (`PRChangelogCorrelator`)
- **Internal Dependencies**: None
- **Internal Dependents**: `src/cli.ts`

### 17. `ui/` — React 19 Cockpit & Dashboard
- **Responsibility**: Renders Lobe UI responsive operator dashboard with live chat streams, approval drawers, contact dossiers, broadcast campaign studio, and metrics.
- **Public Entry Points**:
  - `ui/src/App.tsx:15` (`App`)
  - `ui/src/components/DashboardCockpit.tsx:120` (`DashboardCockpit`)
- **Internal Dependencies**: Communicates via HTTP (`/api/*`) and SSE (`/api/events`), no direct `src/` imports.
- **Internal Dependents**: None (Client-side frontend)

### 18. `workers/media-python/` — Document Extraction Subprocess
- **Responsibility**: Subprocess worker executing Python `pypdf`, `openpyxl`, and `csv` parsers with strict timeout and input size ceilings (`<= 20 MB`, `<= 30s`).
- **Public Entry Points**:
  - `workers/media-python/document_worker.py:1` (`extract_document`)
- **Internal Dependencies**: None
- **Internal Dependents**: `src/agent/media-service.ts:14`

### 19. `InteractiveFunnelEngine/` — Unwired Standalone Funnel Prototype (Dead Code)
- **Responsibility**: Prototype library for interactive vertical funnel flows (medical, real-estate, tourism). Currently orphaned and uncalled.
- **Public Entry Points**: `InteractiveFunnelEngine/src/funnel/engine.ts:1`
- **Internal Dependencies**: None
- **Internal Dependents**: None (zero callers in repository; see `GAPS.md`)

### 20. `supabase/` — PostgreSQL Schema & Extensions DDL
- **Responsibility**: Defines database extensions (`vector`, `pgmq`, `pg_trgm`, `pgcrypto`) and the `wa_agent` mirror schema for learning memory.
- **Public Entry Points**:
  - `supabase/migrations/20261107000000_enable_agent_extensions.sql`
  - `supabase/migrations/20261107000001_learning_memory_engine.sql`
- **Internal Dependencies**: None
- **Internal Dependents**: Optional remote mirror configured in `src/persistence/learning-mirror-config.ts`
