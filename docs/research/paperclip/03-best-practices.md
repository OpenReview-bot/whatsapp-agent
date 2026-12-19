# Phase 3 — Best-Practice Cards (Grouped A / B / C)

**Scoring rubric (1–5):**
- **Impact:** value to `whatsapp-agent` reliability, safety, or product clarity (`5` = transformative)
- **Fit:** alignment with `whatsapp-agent` architecture & `AGENTS.md` invariants (`5` = native fit)
- **Evidence:** strength of source evidence (`5` = schema + service + tests verified in `/tmp/paperclip-teardown`)
- **Effort:** implementation cost (`1` = ≤1–2 days, `5` = multi-month)
- **Risk:** regression/scope risk (`1` = isolated/low, `5` = core-path/high)
- **Formula:** `Priority = (Impact × Fit × Evidence) / (Effort × Risk)` (higher = do sooner)

---

## Bucket A — FEATURES (User-Facing Capabilities)

### A-01: Named Decision Queues with Seed Rules
- **Essence:** Group every item waiting on the owner (draft replies, budget alerts, tool approvals, recovery actions, questions) into named, typed queues with automatic seed rules and triage history.
- **How Paperclip does it:** `packages/db/src/schema/decision_queues.ts` (`decisionQueues`, `decisionQueueItems` with XOR creator check `agent`/`user`/`system`), `server/src/services/decision-queues.ts` (`DECISION_QUEUE_SEEDS` for `prs`, `plans`, `questions`), `ui/src/pages/DecisionQueuePage.tsx`.
- **Why it is good:** Turns a noisy inbox into structured, rule-routed queues so the owner resolves high-risk decisions first without missing buried drafts.
- **Our current state:** **Partial** — we have review drafts, `IdentityReviewPanel.tsx`, `LearningCompactionPanel.tsx`, `FablePatchPanel.tsx`, and `team-coordinator-approval-routes.ts`, but no unified typed queue model.
- **AGENTS.md fit:** High — reinforces owner-review drafts and human-gated rule compaction (`FL-065`); no secondary login gates.
- **Score:** Impact `5` · Fit `5` · Evidence `5` · Effort `2` · Risk `2` → **Priority = 31.25**

### A-02: Subscription vs API Cost Attribution
- **Essence:** Record provider, biller, and billing type (`api` vs `subscription`) on every run so flat-rate subscriptions do not distort marginal token-spend caps.
- **How Paperclip does it:** Tracked in Paperclip [issue #498](https://github.com/paperclipai/paperclip/issues/498) and [PR #3152](https://github.com/paperclipai/paperclip/pull/3152) (referenced verbatim in `replica/reviews.csv`); cost events stored in `packages/db/src/schema/cost_events.ts`.
- **Why it is good:** Avoids false budget exhaustion when operators mix free-tier/subscription keys with metered API keys.
- **Our current state:** **Absent** — `src/ai/usage-ledger.ts` calculates `costMicroUsd` uniformly from `MODEL_PRICE_PER_1M_MICRO_USD` with no billing-type discriminator.
- **AGENTS.md fit:** High — directly extends `AiUsageLedger` without altering provider fallback fail-closed auth rules (`FL-059`).
- **Score:** Impact `3` · Fit `4` · Evidence `4` · Effort `1` · Risk `1` → **Priority = 48.00**

### A-03: Agent Secret Proposals (Approval-Gated Secret Writes)
- **Essence:** Agents never write or read raw credentials directly; they submit a scoped proposal with justification + TTL, a human approves it, and the proposal ciphertext is scrubbed after resolution.
- **How Paperclip does it:** `packages/db/src/schema/company_secret_proposals.ts` (`valueCiphertext`, `valueFingerprintSha256`, `ciphertextScrubbedAt`, `expiresAt`, shape CHECK constraints) and `server/src/services/secret-proposals.ts` (caps: `20` pending/agent, `20/min`, `64 KB`, `14d` expiry, `registerForRedaction`).
- **Why it is good:** Eliminates autonomous credential sprawl and keeps every secret mutation audited and human-authorized.
- **Our current state:** **Absent** — `whatsapp-agent` uses `.env` + vault bindings (`FL-029`) and `scrubCredentials` (`FL-003`), with no proposal/approval workflow for connector keys.
- **AGENTS.md fit:** High — reinforces `FL-003` (fail-closed credential screening) and `FL-077` (mutating external action approval default).
- **Score:** Impact `4` · Fit `4` · Evidence `5` · Effort `3` · Risk `2` → **Priority = 13.33**

### A-04: Workspace Template Export / Import
- **Essence:** Portable JSON snapshot of persona, rules, skills, and non-secret settings for repeatable onboarding across environments.
- **How Paperclip does it:** `ROADMAP.md` lines 25–28 (`companies.sh`), `ui/src/pages/CompanyExport.tsx`, `ui/src/pages/CompanyImport.tsx`, `packages/db/src/schema/company_transfer_runs.ts`.
- **Why it is good:** Makes setup reproducible and backup/migration clean without touching credentials.
- **Our current state:** **Absent** — `src/persistence/backup.ts` handles DB backup, not declarative persona/rule template bundles.
- **AGENTS.md fit:** Medium — must explicitly exclude credentials/OTPs (`FL-003`, `FL-015`) and preserve `'default'` workspace scope (no secondary brand gates).
- **Score:** Impact `3` · Fit `3` · Evidence `3` · Effort `3` · Risk `2` → **Priority = 4.50**

### A-05: Skill Studio Saved Evals & Version Restore
- **Essence:** Save regression test inputs alongside prompt/skill versions, compare runs, and restore prior revisions as new versions.
- **How Paperclip does it:** `ROADMAP.md` lines 89–91, 105–108; `server/src/services/company-skills.ts`, `agent_instruction_revisions.ts`.
- **Why it is good:** Prevents silent prompt regressions when editing rules or persona instructions.
- **Our current state:** **Partial** — we have `src/evaluation-lab/`, `scripts/eval-intent-lexicon.ts`, and `LearningCompactionPanel.tsx`, but no unified revision-restore UI tied to saved eval cases.
- **AGENTS.md fit:** High — strengthens `FL-065` (human-gated rule compaction) and test-oracle discipline.
- **Score:** Impact `4` · Fit `4` · Evidence `3` · Effort `3` · Risk `2` → **Priority = 8.00**

---

## Bucket B — BACKEND (Architecture, Reliability, Security, Observability)

### B-01: Persistent 3-State Automatic Run Brake
- **Essence:** DB-backed `closed` / `open` / `half_open` circuit breaker for autonomous agent loops that survives restarts, excludes human-triggered wakes and server restarts, and releases gradually via probe runs.
- **How Paperclip does it:** `packages/db/src/schema/automatic_run_brakes.ts` and `server/src/services/recovery/automatic-run-brake.ts` (10m window, `minCounted=12`, `failureShare=0.8`, `5` consecutive provider refusals, `probeSuccessesToRelease=2`, gradual 6-step release).
- **Why it is good:** Prevents a broken LLM provider or bad prompt from burning tokens or spamming retries during an outage, without blocking manual owner actions.
- **Our current state:** **Partial** — we have webhook circuit breakers (`src/crm/crm-store.ts:1208`) and funnel circuit breakers (`src/server/api.ts:2582`), but **no DB-backed brake for autonomous agent turns / proactive scheduler runs**.
- **AGENTS.md fit:** Very High — reinforces `FL-051` (serialized turn fencing), `FL-064` (`SendLedger`), and fail-closed recovery.
- **Score:** Impact `5` · Fit `5` · Evidence `5` · Effort `2` · Risk `1` → **Priority = 62.50**

### B-02: Durable Budget Policies, Reservations & Unpriced=Block
- **Essence:** Persist budget policies in Postgres with decimal reservation tracking, `warnPercent` (80%), `hardStopEnabled`, and `unpricedUsagePolicy: 'block'` (fail closed if a model's pricing rate is unknown), opening approval-linked `budget_incidents`.
- **How Paperclip does it:** `packages/db/src/schema/budget_policies.ts` (`numeric(24,7) reservation_cents`, `enforcementVersion`), `budget_incidents.ts` (`approvalId`), `server/src/services/budgets.ts`.
- **Why it is good:** Survives process restarts (unlike in-memory ledgers), closes the silent-spend gap on newly added/unpriced models, and ties hard stops directly to human approval.
- **Our current state:** **Partial** — `src/ai/usage-ledger.ts` is **in-memory** (`MAX_USAGE_RECORDS = 10_000`) and silently falls back to `DEFAULT_RATE` (`{ input: 200_000, output: 800_000 }`) for unknown models instead of flagging/blocking.
- **AGENTS.md fit:** Very High — fixes fail-open pricing fallback and upgrades spend tracking to Supabase (`FL-001`).
- **Score:** Impact `5` · Fit `5` · Evidence `5` · Effort `2` · Risk `2` → **Priority = 31.25**

### B-03: Local Zero-DB Event-Loop Stall Classifier
- **Essence:** Lightweight unref'd timer measuring event-loop lag and classifying `likelyCause` (`gc`, `main_thread_cpu`, `memory_paging`, `host_suspended`, `cpu_throttled`, `blocked_off_cpu`) purely from local process counters (zero DB/network wakeups).
- **How Paperclip does it:** `server/src/event-loop-stall-monitor.ts` (uses `node:perf_hooks` `PerformanceObserver` + `process.resourceUsage()` + optional cgroup `cpu.stat`).
- **Why it is good:** Explains Baileys disconnects, SSE lag, and webhook timeouts in seconds without touching Postgres or paying for external APM.
- **Our current state:** **Absent** — `src/observability/diagnostics-core.ts` tracks pipeline stages and latencies, not event-loop stalls.
- **AGENTS.md fit:** Very High — zero external deps, zero DB cost, pure Bun/Node built-in diagnostics.
- **Score:** Impact `4` · Fit `5` · Evidence `5` · Effort `1` · Risk `1` → **Priority = 100.00**

### B-04: Contentless Prompt-Injection Safeguard Ledger
- **Essence:** Optional secondary safeguard-model check on external/mutating tool calls, writing an archival audit row with **no input or answer text** — only `violation`, `findings`, `policyVersion`, `model`, `durationMs`, `tokens`, `status`.
- **How Paperclip does it:** `packages/db/src/schema/prompt_injection_prevention.ts` and `server/src/services/prompt-injection-prevention.ts` (explicit comment: *"No input or answer content."*).
- **Why it is good:** Adds defense-in-depth against indirect prompt injection while preserving strict customer privacy (zero PII/message leakage in security logs).
- **Our current state:** **Partial** — we already have deterministic tag escaping (`FL-073`), chat-scoped tool authorization (`FL-074`), and `verifyCommercialClaims` (`FL-062`), plus contentless `DiagnosticsCore`, but no optional safeguard-model ledger for external MCP/tool calls.
- **AGENTS.md fit:** High — complements `FL-073`/`FL-077` and mirrors our zero-body logging rule in `src/observability/diagnostics-core.ts`.
- **Score:** Impact `4` · Fit `4` · Evidence `5` · Effort `2` · Risk `2` → **Priority = 20.00**

### B-05: Startup Refusal Taxonomy (Expected Transient vs Drift)
- **Essence:** Distinguish *expected transient provisioning states* (empty unmigrated DB, newer migrations pending mid-rollout) from *real schema drift* via a typed `StartupRefusalError`, so supervisors retry cleanly without paging on-call.
- **How Paperclip does it:** `server/src/startup-refusals.ts` (`StartupRefusalKind`: `schema-not-yet-migrated` | `schema-migration-pending` | `database-contract-unmet`).
- **Why it is good:** Cuts alert fatigue during rolling deploys while keeping genuine drift loud and fail-closed.
- **Our current state:** **Partial** — `src/doctor.ts` separates `preflight` vs `readiness`, and `FL-070` enforces monotonic `schema_migrations`, but startup errors lack a typed transient-vs-drift class.
- **AGENTS.md fit:** Very High — clean addition to `src/server/lifecycle.ts` and `src/doctor.ts`.
- **Score:** Impact `3` · Fit `5` · Evidence `5` · Effort `1` · Risk `1` → **Priority = 75.00**

### B-06: Deterministic Invented-Host Link Sanitizer
- **Essence:** Cheap regex pre-check + `new URL()` pass that rewrites hallucinated internal links (`https://app.local/...` or loopback board links) into safe relative routes while leaving code blocks and external URLs untouched.
- **How Paperclip does it:** `server/src/services/agent-invented-host-links.ts` (`BOARD_ROUTE_ROOTS`, `RESERVED_TLDS`).
- **Why it is good:** Stops agents from sending broken `http://localhost:3000/...` or fabricated domain URLs to owners or customers.
- **Our current state:** **Absent** — `src/security/ssrf-guard.ts` guards outbound fetches, not hallucinated links inside generated reply text.
- **AGENTS.md fit:** High — pairs cleanly with linear text scanning (`FL-086`) and must include a long-input timing test!
- **Score:** Impact `3` · Fit `4` · Evidence `5` · Effort `1` · Risk `1` → **Priority = 60.00**

### B-07: Immutable SHA-256 Completion Contracts
- **Essence:** Store revisioned, canonically hashed completion contracts (`canonicalSha256`, `supersedesContractId`, `completionAuthority`) for multi-step agent tasks/team-coordinator jobs.
- **How Paperclip does it:** `packages/db/src/schema/completion_contracts.ts`.
- **Why it is good:** Eliminates ambiguous "done" states by pinning exact verifiable criteria per revision.
- **Our current state:** **Absent** — `team-coordinator` tasks lack immutable hashed completion contracts.
- **AGENTS.md fit:** Medium-High — great fit for `team-coordinator`, overkill for ordinary single-turn WhatsApp replies.
- **Score:** Impact `3` · Fit `4` · Evidence `4` · Effort `3` · Risk `2` → **Priority = 8.00**

### B-08: Sleep-Aware Background Work Invariant
- **Essence:** Repository-wide rule forbidding new idle polling timers; mandates event-driven wakeups, shared deadlines, and recoverable sleep-safe lifecycles.
- **How Paperclip does it:** `rules/sleep-aware-background-work.mdc` + `server/src/__tests__/idle-sleep-safety-*.test.ts`.
- **Why it is good:** Cuts idle DB/CPU costs and eliminates silent serverless/container wake loops.
- **Our current state:** **Partial** — `ReflectionWorker` and `proactive-scheduler.ts` exist, but no formal repo rule prevents new polling loops.
- **AGENTS.md fit:** High — low cost, pure engineering hygiene.
- **Score:** Impact `3` · Fit `5` · Evidence `4` · Effort `1` · Risk `1` → **Priority = 60.00**

---

## Bucket C — IDEAS (Product Concepts & Mental Models)

### C-01: "Publication Never Replays Provider Work"
- **Essence:** Separate *provider execution* from *downstream status publication / cost accounting* using durable markers (`executionStatusDeliveryId`, `costAccountingPending`, `accountingAttemptCount`).
- **How Paperclip does it:** `packages/db/src/schema/heartbeat_runs.ts` lines 48–60.
- **Why it is good:** When SSE, webhook delivery, or accounting writes fail, you retry the *bookkeeping*, never the LLM call or outbound WhatsApp message.
- **Our current state:** **Partial** — `FL-079` already separates transport result from bookkeeping in `SendLedger`; extending the same explicit marker to LLM usage accounting closes the loop.
- **AGENTS.md fit:** Very High — reinforces `FL-079` & `FL-081` (delivery evidence vs attempts).
- **Score:** Impact `5` · Fit `5` · Evidence `5` · Effort `1` · Risk `1` → **Priority = 125.00**

### C-02: "Post-Settlement Control Deadline — Never Timeout on Thinking"
- **Essence:** Apply tight control/cleanup deadlines *only after* the provider call settles; distinguish thinking/network latency from stuck post-settlement finalization.
- **How Paperclip does it:** `packages/db/src/schema/heartbeat_runs.ts` lines 47–48 (`executionControlDeadlineAt`).
- **Why it is good:** Prevents premature cancellation of valid slow reasoning turns while still killing genuinely wedged cleanup paths.
- **Our current state:** **Partial** — `ExecutionQueue` uses a single `timeoutMs = 45_000` wait timeout (`src/agent/execution-queue.ts:43`).
- **AGENTS.md fit:** High — sharpens `ExecutionQueue` and avoids duplicate turns on slow providers.
- **Score:** Impact `4` · Fit `4` · Evidence `4` · Effort `2` · Risk `2` → **Priority = 16.00**
