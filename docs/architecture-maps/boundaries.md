# Trust, Security & Failure Boundaries

> **File:** `docs/architecture-maps/boundaries.md`  
> **Source:** [`src/server/api.ts`](../../src/server/api.ts#L141-L260), [`src/server/dashboard-auth.ts`](../../src/server/dashboard-auth.ts#L15-L80), [`src/server/meta-cloud-routes.ts`](../../src/server/meta-cloud-routes.ts#L32-L110), [`src/ai/model-orchestrator.ts`](../../src/ai/model-orchestrator.ts#L71-L150), [`src/domain/credential-scrubber.ts`](../../src/domain/credential-scrubber.ts#L1-L60), [`workers/media-python/document_worker.py`](../../workers/media-python/document_worker.py#L1-L80)

---

## 1. Route Authorization Matrix

The HTTP server (`src/server/api.ts`) organizes routes into strictly segregated trust zones:

| Route Group | Path Pattern | Auth Mechanism | Rejection Response | Citation |
|---|---|---|---|---|
| **Health & Readiness** | `/ready`, `/live`, `/health` | None (Public) | HTTP 503 if channel closed | [`api.ts:160`](../../src/server/api.ts#L160) |
| **Authentication** | `/api/auth/login`, `/api/auth/status`, `/api/auth/logout` | Rate-limited form POST | HTTP 401 Invalid credentials | [`api.ts:210`](../../src/server/api.ts#L210) |
| **Meta Webhooks** | `/webhooks/meta` | HMAC `X-Hub-Signature-256` or Hub verify token | HTTP 403 Forbidden | [`meta-cloud-routes.ts:32`](../../src/server/meta-cloud-routes.ts#L32) |
| **Public Funnel** | `/api/funnel/*`, `/start`, `/lp/*` | Public rate-limited submission | HTTP 429 Too Many Requests | [`api.ts:280`](../../src/server/api.ts#L280) |
| **Cockpit REST API** | `/api/chats/*`, `/api/messages/*`, `/api/drafts/*`, `/api/broadcasts/*`, `/api/crm/*`, `/api/sales/*`, `/api/executive/*`, `/api/doctor` | Session cookie `wa_owner_session` or `Authorization: Bearer <token>` | HTTP 401 Unauthorized | [`dashboard-auth.ts:25`](../../src/server/dashboard-auth.ts#L25) |
| **Cockpit SSE Stream** | `GET /api/events` | Session cookie / Bearer token | HTTP 401 or HTTP 503 (if $\ge 50$ clients) | [`api.ts:1386`](../../src/server/api.ts#L1386) |
| **External Integration API**| `/api/v1/*` | Header `X-API-Key: <token>` | HTTP 401 Unauthorized | [`api.ts:320`](../../src/server/api.ts#L320) |

> [!NOTE]
> **No Secondary Brand Walls (`FL-039`, `AGENTS.md:Section 4`)**: Authenticated cockpit sessions share the unified `'default'` brand scope. The UI never prompts for secondary brand tokens once the owner session is authenticated.

---

## 2. External Network Egress Boundaries

Every outbound network call is bounded by strict timeouts, exponential backoff, and failure fencing:

```
[Local Bun Backend]
  ├── (HTTPS:443, 15s timeout) ──> Meta Graph API (graph.facebook.com)
  ├── (HTTPS:443, 30s timeout) ──> Google Gemini API (generativelanguage.googleapis.com)
  ├── (WSS:443, jitter backoff) ─> WhatsApp WebSocket Servers (*.whatsapp.net)
  ├── (TCP:5432, fail-open) ─────> Supabase PostgreSQL Pooler (aws-*-*.pooler.supabase.com)
  └── (TCP:6379, fail-open) ─────> Redis L2 Cache (REDIS_URL)
```

| External Target | Protocol | Calling Module | Timeout / Policy | Failure Impact | Citation |
|---|---|---|---|---|---|
| **Meta Graph API** | HTTPS REST | `MetaCloudApi` | 15,000ms timeout | Ambiguous failure $\rightarrow$ `uncertain` in SendLedger | [`meta-cloud-core.ts:64`](../../src/transport/meta-cloud-core.ts#L64) |
| **Google Gemini API** | HTTPS REST | `GeminiClient` | 30,000ms timeout; 3 retries | Fallback to next model; fails to human review draft | [`gemini-client.ts:80`](../../src/ai/gemini-client.ts#L80) |
| **WhatsApp Socket** | WebSocket TLS | `WhatsAppSocketClient` | Jittered exponential backoff | Socket reconnect loop; queues outbound messages | [`whatsapp-socket.ts:167`](../../src/transport/whatsapp-socket.ts#L167) |
| **Supabase Postgres** | PostgreSQL | `PostgresLearningStore` | 5,000ms connect timeout | Fails open; logs warning; local SQLite unaffected | [`learning-store.ts:34`](../../src/persistence/postgres/learning-store.ts#L34) |
| **Redis Server** | RESP TCP | `RedisMemoryCache` | 2,000ms connect timeout | Fails open; falls back to local in-memory cache | [`redis-cache.ts:39`](../../src/domain/redis-cache.ts#L39) |

---

## 3. LLM Inference Trust Boundaries

LLM responses are treated as **untrusted data**. All turn outputs pass through strict schema validation and safety filters before state mutations or outbound transmissions occur:

| Calling Agent | Model Prompt Role | Untrusted Input Ingested | Output Parsing Boundary | Fail-Safe Behavior | Citation |
|---|---|---|---|---|---|
| **ModeratorAgent** | Inbound turn decision (`reply` vs `draft`) | Raw customer text, media captions | Canonical `parseModeratorDecision` ([`FL-061`](../../failure-lessons/061-dual-model-parser-divergence-and-unparsed-autopilot-bypass.md)) | Fails closed to draft for human operator review | [`moderator-agent.ts:118`](../../src/ai/moderator-agent.ts#L118) |
| **AgentTurnCoordinator** | Per-turn lane coordination across moderator, planner, sales and CEO lanes | Customer message burst | Per-chat execution queue | Moderator-only path when optional lanes are absent | [`turn-coordinator.ts:35`](../../src/agent/turn-coordinator.ts#L35) |
| **CeoCommandHandler**| Executive delegation & status router | Verified CEO WhatsApp messages | Structured command JSON validator | Fails closed to general conversational reply | [`ceo-command-handler.ts:215`](../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L215) |
| **SalesAgent** | Commercial qualification & offer pitching | Customer buying inquiries | Product claims & SKU price matcher | Price mismatch holds turn for owner approval ([`FL-062`](../../failure-lessons/062-hallucinated-commercial-claims-and-unanchored-offer-drift.md)) | [`sales-agent.ts:122`](../../src/sales/sales-agent.ts#L122) |
| **BroadcastComposer** | Outbound marketing copy personalization | Contact dossier attributes | Sanitized template string validator | Reverts to unpersonalized baseline copy | [`broadcast-composer.ts:40`](../../src/agent/broadcast-composer.ts#L40) |
| **ReflectionWorker** | Offline behavioral rule extraction | Cold conversation history | Markdown rule syntax validator | Proposal staged in `notebook.md` awaiting human approval | [`reflection-worker.ts:33`](../../src/agent/reflection-worker.ts#L33) |

---

## 4. Subprocess Isolation Boundaries

Heavy document and OCR processing runs in an isolated Python subprocess to preserve Node/Bun event-loop latency ([`FL-050`](../../failure-lessons/050-linear-eviction-complexity-and-worker-isolation.md)):

```mermaid
flowchart LR
  Node["Bun Main Process (media-service.ts:14)"] -->|"stdin: raw bytes (<= 20 MB)"| Py["Python Worker (document_worker.py:1)"]
  Py -->|"stdout: extracted text / OCR"| Node
  Py -.->|"SIGKILL if runtime > 30s"| Node
```

- **Concurrency Ceiling**: Max 2 concurrent worker subprocesses ([`src/agent/media-service.ts:22`](../../src/agent/media-service.ts#L22)).
- **Execution Deadline**: Hard timeout of 30,000ms via `AbortSignal`. Subprocesses exceeding this limit receive `SIGKILL`.
- **Memory Ceiling**: Standard input capped at 20 MB; oversized files are rejected pre-spawn.

---

## 5. Fail-Open vs. Fail-Closed Component Matrix

| Subsystem / Guard | Trigger / Error Condition | Policy | Exact Consequence | Citation |
|---|---|---|---|---|
| **Model Provider Auth** | 401 Unauthorized / 403 Forbidden | **Fail-Closed** | Immediately halts; never falls back to alternate models ([`FL-059`](../../failure-lessons/059-composition-root-provider-drift-from-deploy-contract.md)) | [`model-orchestrator.ts:88`](../../src/ai/model-orchestrator.ts#L88) |
| **Commercial Claim Gate** | Price / discount not in `CatalogStore` | **Fail-Closed** | Downgrades reply to review draft; alerts operator ([`FL-062`](../../failure-lessons/062-hallucinated-commercial-claims-and-unanchored-offer-drift.md)) | [`catalog-store.ts:112`](../../src/sales/catalog-store.ts#L112) |
| **Decision Parser** | Malformed JSON or unknown intent | **Fail-Closed** | Drops autopilot send; saves draft for human review ([`FL-061`](../../failure-lessons/061-dual-model-parser-divergence-and-unparsed-autopilot-bypass.md)) | [`moderator-decision.ts:109`](../../src/ai/moderator-decision.ts#L109) |
| **Prompt Injection Scanner**| Adversarial jailbreak pattern detected | **Fail-Closed** | Silently suppresses outbound response; emits security alert | [`moderator-agent.ts:130`](../../src/ai/moderator-agent.ts#L130) |
| **Staff Inbound Trap** | Sender exists in `team_roster` | **Fail-Closed** | Intercepted by CEO handler; zero sales/lead pipeline mutation ([`FL-066`](../../failure-lessons/066-cross-domain-pipeline-contamination-between-staff-and-customers.md)) | [`ceo-command-handler.ts:132`](../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L132) |
| **SQLite Migrations** | DDL syntax error or column mismatch | **Fail-Closed** | Process exits with code 1; startup refused ([`FL-070`](../../failure-lessons/070-unversioned-sqlite-schema-evolution-and-silent-migration-failures.md)) | [`migrations.ts:41`](../../src/persistence/sqlite/migrations.ts#L41) |
| **Redis L2 Cache** | `REDIS_URL` missing or network timeout | **Fail-Open** | Degrades to in-memory/SQLite; operations continue | [`redis-cache.ts:45`](../../src/domain/redis-cache.ts#L45) |
| **Postgres Learning Mirror**| `DATABASE_URL` down or pooler timeout | **Fail-Open** | Local `workbook.md` persists; logs background warning | [`learning-store.ts:58`](../../src/persistence/postgres/learning-store.ts#L58) |
| **Document OCR Subprocess** | Python worker crash or timeout (>30s) | **Fail-Open** | Informs customer document could not be parsed; agent continues | [`media-service.ts:45`](../../src/agent/media-service.ts#L45) |
| **Broadcast Quiet Hours** | Hour is between 22:00 and 08:00 | **Fail-Closed** | Pauses dispatch loop until quiet hours expire | [`broadcast-orchestrator.ts:58`](../../src/agent/broadcast-orchestrator.ts#L58) |
