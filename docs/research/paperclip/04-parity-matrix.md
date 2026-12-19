# Phase 4 — Parity Matrix: Paperclip vs `whatsapp-agent`

Grounded in `/tmp/paperclip-teardown` (commit `6150ceee`) and `whatsapp-agent` source files inspected on 2026-12-18. Machine-readable source: [`replica/features.csv`](./replica/features.csv).

| Capability Area | Paperclip (`6150ceee`) | `whatsapp-agent` (Current) | Verdict |
| --- | --- | --- | --- |
| **Loop/Run Circuit Breaker** | DB-backed 3-state `automatic_run_brakes` (`closed`/`open`/`half_open`, person wakes exempt) | Webhook & funnel circuit breakers only (`src/crm/crm-store.ts:1208`, `src/server/api.ts:2582`) | **Paperclip ahead** (adopt B-01) |
| **Budget & Cost Enforcement** | Postgres `budget_policies` (`numeric(24,7)` reservations), `unpricedUsagePolicy='block'`, `budget_incidents` linked to approvals | In-memory `AiUsageLedger` (`src/ai/usage-ledger.ts`), falls back silently to `DEFAULT_RATE` | **Paperclip ahead** (adopt B-02, A-02) |
| **Human Approval Queues** | Unified `decision_queues` + `decision_queue_items` + `DECISION_QUEUE_SEEDS` + `DecisionQueuePage.tsx` | Distributed across drafts, `IdentityReviewPanel`, `LearningCompactionPanel`, `FablePatchPanel`, `team-coordinator-approval-routes` | **Paperclip ahead** (adopt A-01) |
| **Secret Proposal Workflow** | `company_secret_proposals` (agent proposes encrypted secret, human approves, ciphertext scrubbed) | `.env` + vault + `scrubCredentials` (`FL-003`, `FL-029`), no proposal workflow | **Paperclip ahead** (adopt A-03) |
| **Prompt-Injection Auditing** | Optional safeguard model + contentless `prompt_injection_invocations` table | Deterministic tag escaping (`FL-073`), chat-scoped tools (`FL-074`), no safeguard-model ledger | **Paperclip ahead** on audit layer (adopt B-04) |
| **Event-Loop Observability** | `event-loop-stall-monitor.ts` (zero-DB, 6-cause classifier) | `DiagnosticsCore` tracks pipeline stages & latencies, no event-loop stall monitor | **Paperclip ahead** (adopt B-03) |
| **Startup Refusal Taxonomy** | `StartupRefusalError` (transient provisioning vs real drift) | `doctor.ts` splits preflight vs readiness; no typed transient-refusal error | **Paperclip ahead** (adopt B-05) |
| **Hallucinated Internal Link Guard** | `agent-invented-host-links.ts` (relative route rewrite) | `ssrf-guard.ts` covers outbound fetches only, not generated reply text | **Paperclip ahead** (adopt B-06) |
| **Automatic Offline Learning** | **Not yet built** (`ROADMAP.md` lines 89–91: *"remains a separate roadmap item"*) | **`ReflectionWorker` + `wa_agent.learning_states` + human-gated `workbook.md` compaction** | **`whatsapp-agent` ahead** — keep ours |
| **WhatsApp Transport & Send Safety** | Generic chat connectors (users report Teams/send-button bugs in #20378, #15495) | Cross-process session ownership lock (`FL-078`), `SendLedger` rate-limit/dedup (`FL-064`), Baileys offline batch drain (`FL-057`) | **`whatsapp-agent` ahead** — keep ours |
| **Per-Chat Serialized Execution** | Task-level wakeup/checkout model (reported pausing deadlock in #18147) | `ExecutionQueue` strict chain retention with fail-closed timeout (`src/agent/execution-queue.ts`) | **`whatsapp-agent` ahead** — keep ours |
| **Commercial Claim Verification** | Not a customer-sales domain primitive | `verifyCommercialClaims` against canonical catalog (`FL-062`) | **`whatsapp-agent` ahead** — keep ours |
| **Conversational Style & Turn Budget** | Not applicable (software-team task orchestrator) | `planTurnBudget` + `customer-style-profile` (`src/ai/turn-budget.ts`) | **`whatsapp-agent` ahead** — keep ours |
| **Corporate Org-Chart Hierarchy** | CEO/CTO/Manager hierarchy + roleplay (users report bureaucracy & token burn) | Single unified copilot + `team-coordinator` without roleplay overhead | **Intentionally NOT adopted** |
