# Phase 5 — Inspiration Plan & 3-Wave Roadmap for `whatsapp-agent`

Clean-room design adapted strictly to **`whatsapp-agent`'s stack** (Bun + TypeScript, Hono, Supabase PostgreSQL `wa_agent` schema + SQLite cache, React + Lobe UI, `bun test --parallel`). **Zero Paperclip code, names, assets, or copy reused.**

## Top 10 Ranked Overall (by `Priority = Impact × Fit × Evidence / (Effort × Risk)`)

| Rank | ID | Bucket | Item | Priority | Wave |
| --- | --- | --- | --- | --- | --- |
| 1 | **C-01** | IDEAS | Decoupled publication & accounting markers ("never replay provider work") | **125.00** | Wave 1 |
| 2 | **B-03** | BACKEND | Local zero-DB event-loop stall classifier | **100.00** | Wave 1 |
| 3 | **B-05** | BACKEND | Typed startup refusal taxonomy (transient provisioning vs drift) | **75.00** | Wave 1 |
| 4 | **B-01** | BACKEND | Persistent 3-state automatic run brake (`closed`/`open`/`half_open`) | **62.50** | Wave 2 |
| 5 | **B-06** | BACKEND | Linear invented-host / loopback link sanitizer for generated replies | **60.00** | Wave 1 |
| 6 | **B-08** | BACKEND | Sleep-aware background work invariant (no idle polling) | **60.00** | Wave 1 |
| 7 | **A-02** | FEATURES | Billing-type attribution (`api` vs `subscription`) in `AiUsageLedger` | **48.00** | Wave 1 |
| 8 | **A-01** | FEATURES | Unified named Decision Queues with seed rules | **31.25** | Wave 2 |
| 9 | **B-02** | BACKEND | Durable budget policies + reservations + `unpriced_usage_policy='block'` | **31.25** | Wave 2 |
| 10 | **B-04** | BACKEND | Optional contentless safeguard-model ledger for mutating external tools | **20.00** | Wave 3 |

**Top 3 per bucket:**
- **A (FEATURES):** A-02 (`48.00`), A-01 (`31.25`), A-03 (`13.33`)
- **B (BACKEND):** B-03 (`100.00`), B-05 (`75.00`), B-01 (`62.50`)
- **C (IDEAS):** C-01 (`125.00`), C-02 (`16.00`) *(only 2 C cards scored above threshold)*

## Dependency Graph

```mermaid
flowchart LR
    C01["C-01: Decoupled Accounting Markers"] --> A02["A-02: Billing-Type Attribution"]
    A02 --> B02["B-02: Durable Budget Policies & Unpriced=Block"]
    B01["B-01: DB 3-State Auto Run Brake"] --> A01["A-01: Unified Decision Queues"]
    B02 --> A01
    B04["B-04: Contentless Safeguard Ledger"] --> A01
    B03["B-03: Event-Loop Stall Monitor"]
    B05["B-05: Startup Refusal Taxonomy"]
    B06["B-06: Invented-Host Link Sanitizer"]
    B08["B-08: Sleep-Aware Rule"]
```

---

## Wave 1 — Quick Wins (≤ 1 week, zero high-risk schema churn)

1. **B-03 — Local Zero-DB Event-Loop Stall Monitor**
   - **Target:** New `src/observability/event-loop-stall.ts` wired into `src/server/lifecycle.ts` (unref'd interval, stopped on shutdown). Emits structured `safe-log` lines (`stallMs`, `likelyCause`, `gcPauseMs`, `cpuUserMs`, `rssBytes`). Zero DB or network calls.
   - **Test:** `tests/event-loop-stall.test.ts` (simulated tick lag & cause classification without real >1s sleeps).
   - **Rollback:** Disable via env flag `EVENT_LOOP_MONITOR_ENABLED=false`.

2. **B-05 — Startup Refusal Taxonomy**
   - **Target:** Extend `src/doctor.ts` and `src/server/lifecycle.ts` with `StartupRefusalError` (`schema-not-yet-migrated` | `schema-migration-pending` | `database-contract-unmet`). Non-zero exit preserved; only expected provisioning states suppress error-alert noise.
   - **Test:** `tests/startup-refusals.test.ts` covering empty DB (transient) vs partial history (drift).

3. **B-06 — Linear Invented-Host Link Sanitizer**
   - **Target:** New `src/security/invented-host-links.ts` called after draft generation and before outbound formatting; uses cheap substring check + `new URL()` (no backtracking regex per `FL-086`). Leaves external URLs and fenced code blocks untouched.
   - **Test:** `tests/invented-host-links.test.ts` including a 100 KB adversarial string timing check (`< 50ms`).

4. **A-02 + C-01 — Billing-Type Attribution & Decoupled Accounting Retry**
   - **Target:** Extend `AiUsageRecord` in `src/ai/usage-ledger.ts` with `billingType: 'api' | 'subscription' | 'local'`, `accountingStatus: 'recorded' | 'pending' | 'failed'`, and `executionDeliveryId`. Separate retry of usage persistence from LLM execution so accounting failures never replay model calls or WhatsApp sends.
   - **Test:** `bun test --parallel tests/usage-ledger.test.ts` (assert subscription turns do not trigger API spend caps and accounting retries leave provider call count = 1).

5. **B-08 — Sleep-Aware Background Work Rule**
   - **Target:** Add one concise rule line in `AGENTS.md` / `.agents/` engineering guidelines banning new unref'd idle polling loops in favor of event-driven triggers.

---

## Wave 2 — Core Control Plane (2–4 weeks)

1. **B-01 — Persistent 3-State Autonomous Run Brake**
   - **Target:** `src/agent/run-brake.ts` integrated into `src/agent/proactive-scheduler.ts` and autonomous inbound turns (exempting explicit owner manual retries and server-restart error codes).
   - **Supabase migration sketch (`wa_agent` schema):**
     ```sql
     CREATE TABLE IF NOT EXISTS wa_agent.autonomous_run_brakes (
       workspace_id TEXT PRIMARY KEY DEFAULT 'default',
       state TEXT NOT NULL CHECK (state IN ('closed','open','half_open')) DEFAULT 'closed',
       reason_json JSONB NOT NULL DEFAULT '{}'::jsonb,
       opened_at TIMESTAMPTZ,
       next_probe_at TIMESTAMPTZ,
       probe_run_id TEXT,
       probe_successes INTEGER NOT NULL DEFAULT 0,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     ```
   - **API contract:** `GET /api/ops/run-brake`, `POST /api/ops/run-brake/reset` (unified `wa_owner_session`, activity-logged).
   - **Test:** Fake-clock unit tests covering `closed → open` (80% fail share or 5 consecutive provider refusals), `open → half_open` probe, 2-success gradual release, and owner-retry exemption.
   - **Rollback:** Feature flag `AUTO_RUN_BRAKE_MODE=observe|enforce` (start in `observe` for 48h).

2. **B-02 — Durable Budget Policies, Reservations & `unpriced_policy='block'`**
   - **Target:** Upgrade `src/ai/usage-ledger.ts` with optional Supabase persistence adapter (`wa_agent.budget_policies`, `wa_agent.budget_incidents`) and replace silent `DEFAULT_RATE` fallback with explicit `unpriced_policy: 'block' | 'warn'` (default `'block'` for autonomous sends, `'warn'` for owner drafts).
   - **API contract:** `GET /api/costs/budgets`, `PUT /api/costs/budgets/:scope`, `POST /api/costs/incidents/:id/resolve`.
   - **Test:** Concurrent reservation tests, unknown-model fail-closed test, restart persistence test.

3. **A-01 — Unified Owner Decision Queues**
   - **Target:** `src/domain/decision-queues.ts` + `src/server/decision-queue-routes.ts` + Lobe UI drawer/tab consolidating pending drafts, budget incidents, compaction proposals (`FL-065`), identity conflicts (`FL-082`), and approved tool calls into named views (`replies`, `spend`, `rules`, `safety`, `tools`). No secondary auth gates (`wa_owner_session`, `'default'` scope).
   - **Test:** Route auth tests + SSR render test (`cd ui && bun test:ui`) + `cd ui && bun run build`.

---

## Wave 3 — Strategic Hardening (1–3 months)

1. **B-04 — Contentless Prompt-Injection Safeguard Ledger**
   - Optional secondary safeguard check for mutating external MCP tool calls (`FL-077`), storing only `violation`, `findings[]`, `policy_version`, `model`, `duration_ms`, `status` (zero message/argument content) in `wa_agent.tool_safeguard_audits`.
2. **A-03 — Proposal-Based Connector Secret Onboarding**
   - Allow agents/setup flows to submit encrypted connector-key proposals with justification + TTL; owner approves inside Decision Queues; ciphertext scrubbed immediately after promotion.
3. **A-05 — Eval-Linked Rule & Prompt Version Restore**
   - Connect `src/evaluation-lab/` saved test cases to `LearningCompactionPanel.tsx` so every rule revision shows pass/fail delta and one-click restore.

---

## Explicit Rejected List (Will NOT Adopt)

| Paperclip Concept | Reason Rejected |
| --- | --- |
| **Corporate Org-Chart / CEO-CTO Roleplay** | Public reviews warn of heavy token burn, corporate bureaucracy hallucinations, and "game of telephone" fragility; irrelevant to a focused WhatsApp copilot. |
| **12+ CLI Local Agent Adapters (`claude-local`, `codex-local`, etc.)** | High cross-platform maintenance burden (Windows symlink/PTY bugs #63, #22465, OAuth 8h expiry #13725); `whatsapp-agent` uses a clean unified provider factory (`FL-059`). |
| **Multi-tenant Company Switching / Secondary Brand Gates** | Explicitly violates `AGENTS.md`: single unified `wa_owner_session` with `'default'` workspace scope. |
| **Automatic Org Learning Design Copy** | `whatsapp-agent` is already ahead (`ReflectionWorker` + `learning_states` + human-gated compaction). |
| **Pnpm / Turborepo / Express / Drizzle Stack Migration** | `AGENTS.md` mandates Bun + Hono + Supabase/SQLite; zero ROI to switch stacks. |
