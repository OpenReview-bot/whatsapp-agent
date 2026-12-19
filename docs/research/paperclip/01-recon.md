# Phase 1 — Reconnaissance Map (Source-Verified)

**Target:** `https://github.com/paperclipai/paperclip`
**Pinned Commit:** `6150ceee2d06c67756106f3a60844549771f80af` (2026-12-18)
**License:** MIT (`Copyright (c) 2025 Paperclip AI`)

## 1. Product Map

- **Problem solved:** Coordinates multiple heterogeneous AI coding/work agents (Claude Code, Codex, Cursor, Gemini CLI, OpenCode, Pi, Hermes, Grok, Kimi, OpenClaw, HTTP/process bots) under one control plane instead of 20 disconnected terminal windows (`README.md`, `ROADMAP.md`).
- **Primary user:** Solo founders, engineering leads, and small teams managing fleets of autonomous/semi-autonomous agents with budget caps, approval gates, and audit logs.
- **Core nouns (entities verified in `packages/db/src/schema/`):** `company`, `agent`, `goal`, `project`, `issue` (task), `heartbeat_run`, `wakeup_request`, `budget_policy`, `budget_incident`, `automatic_run_brake`, `approval`, `decision_queue`, `completion_contract`, `company_secret_proposal`, `prompt_injection_invocation`, `company_skill`, `plugin`, `execution_workspace`, `chat_channel`, `activity_log`.
- **Core verbs (jobs):** Hire/configure agent → Assign goal/issue → Trigger heartbeat/wakeup → Enforce budget & run brake → Request human approval/decision → Verify completion contract → Attribute cost & audit log → Export/import company template.

## 2. Scale & Repository Layout

Verified directly on `/tmp/paperclip-teardown`:

| Layer | Path | Count / Details |
| --- | --- | --- |
| Monorepo tooling | `pnpm-workspace.yaml`, `turbo.json` | pnpm workspaces + Turborepo + Vitest |
| Database schemas | `packages/db/src/schema/` | **211** Drizzle PostgreSQL schema files |
| Backend services | `server/src/services/` | **1,534** service/test files |
| REST API routes | `server/src/routes/` | **149** Express route files |
| Frontend pages | `ui/src/pages/` | **153** React + Vite `.tsx` files |
| Agent adapters | `packages/adapters/` | **12** dirs (`claude-local`, `codex-local`, `cursor-cloud`, `cursor-local`, `gemini-local`, `grok-local`, `hermes-gateway`, `hermes`, `kimi-local`, `openclaw-gateway`, `opencode-local`, `pi-local`) |
| Architecture rules | `rules/*.mdc` | **18** enforced PR/review invariant files |
| Docs / Scripts / Tests | `doc/`, `scripts/`, `**/*.test.ts*` | **765** doc entries · **775** scripts · **3,574** test files |
| Notable packages | `packages/` | `adapter-utils`, `adapters`, `db`, `google-sheets-mcp-server`, `kv-demo-mcp-server`, `mcp-server`, `paperclip-eval-kernel`, `paperclip-runner`, `plugins`, `shared`, `skills-catalog`, `tailscale-https-broker`, `teams-catalog` |

## 3. Enforced Engineering Rules (`rules/*.mdc`)

Key invariants confirmed by reading `rules/*.mdc` headers:
- `sleep-aware-background-work.mdc` — Prevent new idle polling; require event-driven work, shared deadlines, recoverable sleep-safe lifecycles.
- `upgrade-safe-run-state.mdc` — Persisted run/session/launch state from an older release must resume or fail with a permanent, named code (never a generic retryable one).
- `data-paths.mdc` — Keep Telemetry, Observability, and Run Logs strictly distinct.
- `prefer-plugins-over-core.mdc` (`alwaysApply: true`) — Deployment-specific, hosted-only, vendor-specific, or optional integrations belong in plugins, not Core.
- `chat-channel-platform-boundaries.mdc` — Keep chat platform adapters isolated from shared orchestration logic.
- `api-route-expectations.mdc` — Every route checks company access + actor permissions, logs mutations to `activity_log`, and returns consistent HTTP errors.
- `test-budget.mdc` — Forbid unbudgeted real-clock sleeps >1s, historical SQL replay sprawl, brittle static prose-grep tests, and tiny standalone embedded-Postgres files.
- `ui-render-cost.mdc` — Render cost proportional to collection size, stable memo inputs, test large-collection paths at realistic size.

## 4. Five End-to-End Feature Traces

### Trace 1 — Automatic Run Brake (DB-Backed Circuit Breaker)
Source: `packages/db/src/schema/automatic_run_brakes.ts` → `server/src/services/recovery/automatic-run-brake.ts`

```mermaid
flowchart LR
    Run["Heartbeat Run Ends"] --> Classify["classifyAutomaticRunOutcome()<br/>(healthy / failed_before_starting / neutral)"]
    Classify -->|"automatic runs only<br/>(person wakes excluded)"| Window["10m Rolling Window<br/>(minCounted=12, failureShare>=0.8<br/>or 5 consecutive provider refusals)"]
    Window -->|"trip"| Open["automatic_run_brakes<br/>state = 'open' (minOpenMs=2m)"]
    Open -->|"after probeIntervalMs=60s"| HalfOpen["state = 'half_open'<br/>single probeRunId"]
    HalfOpen -->|"probeSuccesses >= 2"| Release["Gradual Release<br/>(2/min ramping over 6 steps)"]
    HalfOpen -->|"probe fails"| Open
```

Key design insight: person-initiated retries (`PERSON_WAKE_REASONS`, `taskRetryRequestId`) are **exempt** from tripping or being counted as automatic failures, and `isRestartClassFailureCode` outcomes are marked `neutral` so server restarts never trip the brake.

### Trace 2 — Budget Policies, Reservations & Incidents
Source: `packages/db/src/schema/budget_policies.ts`, `budget_incidents.ts` → `server/src/services/budgets.ts`

```mermaid
flowchart LR
    Req["Agent Invocation Request"] --> Reserve["Check budgetPolicies<br/>(numeric(24,7) reservation_cents)"]
    Reserve -->|"model unpriced &<br/>unpricedUsagePolicy='block'"| Block["Fail Closed (HTTP/Task Hold)"]
    Reserve -->|"spend >= warnPercent (80%)"| Warn["Open budget_incident (warn)"]
    Reserve -->|"spend >= amount & hardStopEnabled"| Hard["Open budget_incident (hard_stop)<br/>+ linked approval_id"]
    Hard --> Approval["Human Board Approval<br/>to raise/resume"]
```

### Trace 3 — Named Decision Queues (Human Attention Triage)
Source: `packages/db/src/schema/decision_queues.ts` → `server/src/services/decision-queues.ts`

```mermaid
flowchart LR
    Sources["Sources:<br/>approvals / budgetIncidents /<br/>issueRecoveryActions /<br/>issueThreadInteractions"] --> Seed["DECISION_QUEUE_SEEDS<br/>(prs, plans, questions, ...)"]
    Seed --> Item["decision_queue_items<br/>(creator XOR check: agent/user/system)"]
    Item --> UI["ui/src/pages/DecisionQueuePage.tsx"]
    UI --> Triage["decision_triage + decision_triage_events"]
```

### Trace 4 — Agent Secret Proposals (Zero-Direct-Write Credential Flow)
Source: `packages/db/src/schema/company_secret_proposals.ts` → `server/src/services/secret-proposals.ts`

```mermaid
flowchart LR
    Agent["Agent (run-bound token only)"] -->|"propose secret/binding<br/>(max 20 pending, 20/min, 64KB)"| Prop["company_secret_proposals<br/>(valueCiphertext + sha256 fingerprint<br/>+ 14d expiresAt)"]
    Prop --> Register["registerForRedaction(value)"]
    Prop --> Human["Human Approval Gate"]
    Human -->|"approved"| Promote["Create company_secrets row<br/>+ bind configPath (env.* / access.*)"]
    Promote --> Scrub["Set ciphertextScrubbedAt<br/>(plaintext/ciphertext wiped)"]
```

### Trace 5 — Contentless Prompt-Injection Safeguard Gateway
Source: `packages/db/src/schema/prompt_injection_prevention.ts` → `server/src/services/prompt-injection-prevention.ts`

```mermaid
flowchart LR
    GW["Tool Gateway Admitted Call"] --> Check{"company_prompt_injection_prevention<br/>.enabled?"}
    Check -->|"false"| Pass["Execute Tool"]
    Check -->|"true"| Model["Safeguard Model<br/>(default openai/gpt-oss-safeguard-20b)"]
    Model --> Audit["prompt_injection_invocations<br/>(NO input or answer content;<br/>only violation, findings, policyVersion,<br/>costEventId, durationMs, status)"]
    Audit -->|"violation=false"| Pass
    Audit -->|"violation=true"| Hold["Block Tool Execution"]
```

## 5. Additional High-Signal Backend Mechanisms Verified in Source

- **`server/src/event-loop-stall-monitor.ts`**: Local-only, zero-DB/zero-network timer monitoring event-loop lag and classifying `likelyCause` (`gc`, `main_thread_cpu`, `memory_paging`, `host_suspended`, `cpu_throttled`, `blocked_off_cpu`) using `node:perf_hooks` and process resource usage deltas.
- **`server/src/startup-refusals.ts`**: `StartupRefusalError` distinguishing expected transient provisioning states (`schema-not-yet-migrated`, `schema-migration-pending`, `database-contract-unmet`) from real schema drift so crash-loops during rollouts do not page alerting systems.
- **`server/src/services/agent-invented-host-links.ts`**: Regex pre-check + `new URL()` sanitizer rewriting hallucinated internal URLs (`https://app.local/...`, loopback board routes) to relative paths while leaving code blocks and external URLs intact.
- **`packages/db/src/schema/heartbeat_runs.ts`**: Separates `executionControlDeadlineAt` ("Set only after provider execution settles; never a timeout on thinking"), `executionStatusDeliveryId` ("publication never replays provider work"), and decoupled `costAccountingPending` / `accountingAttemptCount` retry fields.
- **`packages/db/src/schema/completion_contracts.ts`**: Immutable, revisioned completion contracts with `canonicalSha256`, `supersedesContractId`, and composite tenant FK `(companyId, issueId)`.
