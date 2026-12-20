# AGENTS.md

## Repository Overview & Philosophy
Autonomous engineering agent constitution for `whatsapp-agent`: a production WhatsApp conversational AI copilot with SSE streaming, Supabase PostgreSQL persistence (with local SQLite cache), multi-model fallback, and a React + Lobe UI cockpit. Keep `AGENTS.md` strictly `< 24 KB` ([FL-054](./failure-lessons/054-agents-md-rule-truncation-and-scoped-splitting.md))—use 1-sentence briefs here and full post-mortems in [`failure-lessons/`](./failure-lessons/README.md).

## Engineering Mandates

### 1. Root Cause Mode
- Diagnose underlying root causes and write a falsifiable reproduction before fixing; never patch symptoms superficially.
- Apply the smallest canonical fix, preserve existing regression suites, and prove with `bun test` and `cd ui && bun test:ui`.

### 2. Package Manager & Runtime Integrity
- **Bun Mandatory**: Use `bun`, `bunx`, and `bun test` for all JS/TS work; never invoke `npm` or `yarn`.
- **Zero Credentials & Dynamic Fixtures**: Never persist secrets/OTPs; construct dummy secrets dynamically in tests (`['sk', 'live', ...].join('-')`) to satisfy `BK-AI-SEC-001` ([FL-015](./failure-lessons/015-static-secret-scanner-test-fixtures.md)).
- **Fail-Closed Model Fallback & Provider Factory**: Fail immediately on 401/403 auth errors; never switch models on auth failures. Resolve model providers via one canonical factory shared across server, CLI, MCP, and doctor ([FL-059](./failure-lessons/059-composition-root-provider-drift-from-deploy-contract.md)).
- **Canonical Decision Parsing & Fail-Closed Fallback**: Parse all LLM turn outputs through one canonical decision schema (`parseModeratorDecision`), failing closed to human review with zero outbound message on parse errors ([FL-061](./failure-lessons/061-dual-model-parser-divergence-and-unparsed-autopilot-bypass.md)).
- **Parallel Multi-Core Test Saturation**: All test suites must execute in multi-core parallel mode across all physical/logical CPU cores (`bun test --parallel`, `node --test --test-concurrency=true`, `pytest -n auto --dist=loadscope`, `bun run test:all`); serial test runs without worker saturation are strictly prohibited ([FL-071](./failure-lessons/071-parallel-multi-core-test-saturation-and-worker-isolation.md)).

### 3. Harness & Tooling Governance

- **Agent harness inventory**: Required for code changes: the vendored preflight, native Git hooks, and repository tests; for UI runtime faults, inspect the React error boundary and consider React Doctor when available. For large migrations or refactors, consider repository graph review and a duplication scan using configured tools; skip these for narrow documentation edits. Verify versions, trust, and permissions before installation.
- Only install required skills; prioritize `unslop-preflight`, `lobe-icons`, `lobe-ui` for UI work and `test-guard`, `clean-code-guard` for quality.
- **Vendored Skills Priority**: Invoke locally vendored skills in `.agents/plugins/gate0-preflight/` and `.agents/skills/` directly rather than speculative `npx skills use` network downloads ([FL-045](./failure-lessons/045-isomorphic-ssr-route-gating-and-public-funnel-isolation.md)).

### 4. React, UI & Anti-Slop Standards
- Wrap React trees with `react-error-boundary` and `<ConfigProvider motion={motion}>` / `<MotionProvider motion={motion}>` ([FL-032](./failure-lessons/032-runtime-motion-provider-boundary.md)).
- **Permissive Inbound Controller**: Accept both `editedText` and `replyText` on human-revision REST endpoints ([FL-005](./failure-lessons/005-api-controller-payload-desynchronization.md)).
- **Intentional Vector UI & Accessible Modals**: Use `@lobehub/icons`, `@lobehub/ui/icons`, or `lucide-react` (no decorative stars/magic wands); modals must declare `role="dialog"`, `aria-modal="true"`, focus trap, Escape dismiss, and `overflow-y-auto` within `max-height: min(90dvh, 720px)`.
- **Impeccable UI/UX & Accessibility**: Use flat unboxed pill rows (no nested cards), text `>= 11px` (`>= 12px` body), WCAG AA contrast `>= 4.5:1`, composite-only animations (no layout-property transitions), `overflow: clip` on shells, and light `color-scheme` grounding ([FL-039](./failure-lessons/039-impeccable-ui-ux-design-quality-and-accessibility-remediation.md)).
- **Auth Gate Network Resilience**: When frontend access gates encounter upstream connectivity drops to `/api/auth/status`, render an explicit reconnecting/retry state rather than prompting for unconfigured token logins ([FL-056](./failure-lessons/056-owner-access-gate-connectivity-fallback.md)).
- **Zero-Unused-Locals (TS6133)**: Verify UI refactors with `cd ui && bun run build` ([FL-035](./failure-lessons/035-strict-unused-identifier-build-enforcement.md)).
- **No Secondary Brand/Token Gates**: Never add `Brand ID + Owner token` login walls or secondary credential prompts inside the authenticated dashboard; workspace capabilities (`Customization`, `BrandBrain`) must authenticate via the unified owner session (`wa_owner_session`) with `'default'` workspace scope, keeping `Sales Agent`, `Offer Lab`, `Funnel`, and `Sticker Studio` as backend agentic harness tools rather than user-facing sidebar pages.

### 5. Memory, Reflection & Serialization
- **Supabase Production Memory**: Persist long-term learning states to Supabase PostgreSQL (`wa_agent.learning_states`), never SQLite fallbacks ([FL-001](./failure-lessons/001-supabase-postgresql-memory-tier.md)).
- **Offline Reflection Decoupling**: Run `ReflectionWorker` offline on cold threads (15m) or moderation actions so inbound replies stay `< 2s` ([FL-002](./failure-lessons/002-offline-reflection-latency-decoupling.md)).
- **Fail-Closed Credential Screening & Distillation**: Pass memory additions through `scrubCredentials` ([FL-003](./failure-lessons/003-fail-closed-credential-sanitization.md)); auto-distill `workbook.md` above 15 rules / 2500 tokens ([FL-004](./failure-lessons/004-context-protection-and-rule-distillation.md)).
- **Reflection Isolation & Serialized Turn/Send Fencing**: Serialize turns, burst drains, and sends via `ExecutionQueue`, `InboundJobLedger`, and `SendLedger`, scoping reflection strictly by trusted contact ([FL-051](./failure-lessons/051-reflection-isolation-and-serialized-execution.md)).
- **Human-Gated Rule Compaction**: Stage automated operational rule compactions (`workbook.md`) as non-destructive proposals requiring explicit dashboard approval before mutating live rules ([FL-065](./failure-lessons/065-silent-rule-destruction-via-unsupervised-context-compaction.md)).
- **Roster & Customer Domain Isolation**: Trap inbound messages from staff, team members, and executives at ingress to prevent CRM lead creation, sales pipeline contamination, or unauthorized quotes ([FL-066](./failure-lessons/066-cross-domain-pipeline-contamination-between-staff-and-customers.md)).
- **Fail-Closed Intent Evaluation**: Default unmapped, ambiguous, or novel customer intents to owner review drafts rather than speculative autopilot replies ([FL-068](./failure-lessons/068-inverted-default-policy-fallthrough-and-unregistered-intent-replies.md)).

### 6. Security, SAST & DevSecOps

- **Deterministic Commercial Claim Verification**: Validate every customer-facing price, discount, and SKU in `replyText` against canonical catalog evidence via `verifyCommercialClaims`, holding ungrounded claims for owner review ([FL-062](./failure-lessons/062-hallucinated-commercial-claims-and-unanchored-offer-drift.md)).
- **Regex Class Hygiene (CWE-20) & Table Parsing**: Escape hyphens in character classes (`[\s:|\-]`); validate markdown table separators cell-by-cell (`/^:?-+:?$/`) without useless escapes ([FL-007](./failure-lessons/007-codeql-regex-range-ascii-collision.md), [FL-016](./failure-lessons/016-markdown-table-parsing-and-regex-escapes.md)).
- **Atomic File Access (No TOCTOU, CWE-367)**: Omit `existsSync` before read/write; handle `ENOENT` in `try/catch` ([FL-008](./failure-lessons/008-file-system-race-condition-toctou.md)).
- **Git History Secret Cleanliness**: Squash/rebase leaked secrets out of branch history (`main..HEAD`) and fail-closed on empty fallbacks ([FL-018](./failure-lessons/018-git-history-secret-scanner-remediation.md)).
- **Polyglot SCA (`osv-scanner` / `pip-audit`)**: Run `bun run security:audit` (fail on CVSS `>= 7.0`) and patch transitive advisories via `package.json` `"overrides"` ([FL-021](./failure-lessons/021-polyglot-dependency-vulnerability-scanning-and-transitive-overrides.md)).
- **Pre-Auth Body Bounds**: Bound every body before parsing and before auth via `readRequestBodyTextWithCap` (413 on overflow) ([FL-072](./failure-lessons/072-pre-auth-request-body-buffering.md)).
- **Escaped Delimiters & Trust Tiers**: Escape untrusted tag breakouts and carry `trust`/`tier` on every context item ([FL-073](./failure-lessons/073-untrusted-tag-breakout-and-trust-tier-provenance.md)).
- **Chat-Scoped Tool Authorization**: Customer turns declare only chat-scoped tools; `readOnly` never authorises another chat's data ([FL-074](./failure-lessons/074-customer-lane-read-scoping.md)).
- **Verified Destinations**: Resolve and classify every outbound hop (`ssrf-guard`) and pin the listener Host ([FL-075](./failure-lessons/075-unverified-network-destinations-ssrf-and-dns-rebinding.md)).
- **Child Env Allowlist**: Spawn children with an explicit environment allowlist, never `{...process.env}` ([FL-076](./failure-lessons/076-child-process-environment-inheritance.md)).
- **Fail-Closed Tool Approval**: A mutating external tool holds for approval unless a named server opts that exact tool out ([FL-077](./failure-lessons/077-mutating-external-tool-approval-default.md)).
- **Linear Text Matching**: No backtracking regex over inbound text; splitters are single-pass scans with a long-input timing test ([FL-086](./failure-lessons/086-polynomial-regex-backtracking-in-text-splitting.md)).
- **Log Hygiene**: Hash identifiers with a salted digest and omit arbitrary customer text and provider prose from `logEvent` calls; never log raw customer text or phone numbers ([FL-087](./failure-lessons/087-unredacted-pii-in-runtime-logs.md)).
- **Consent Evidence**: Resolve consent through a trusted adapter and bind the grant to an identity version; a client assertion is never consent ([FL-088](./failure-lessons/088-asserted-consent-without-verified-evidence.md)).
- **Localised Fallbacks**: No customer-facing string is a literal in control flow; deterministic fallbacks localise like generated replies ([FL-089](./failure-lessons/089-customer-copy-hardcoded-to-one-locale.md)).
- **MCP Trifecta Boundary**: Frame customer text on every external MCP read and hold exfil calls chained after untrusted reads for dashboard owner approval; unclassified MCP tools refuse fail-closed ([FL-090](./failure-lessons/090-mcp-lethal-trifecta-external-boundary.md)).
- **MCP Client Bounds**: SSRF-guard destinations, cap outputs, approval assertions, single-probe breaker ([FL-091](./failure-lessons/091-mcp-client-bounds.md)).

### 7. Monorepo, Build & Design System Coexistence
- **Buck2 Hermeticity**: Resolve repo root via `${PWD%%/buck-out/*}`, capture `$TARGET_OUT` before `cd`, use `prelude = bundled`, and ignore `.git`, `node_modules`, `ui/node_modules`, `data`, `.venv` ([FL-006](./failure-lessons/006-buck2-hermetic-genrule-path-isolation.md)).
- **Astryx / StyleX Coexistence**: Adopt infra before consumers ([FL-014](./failure-lessons/014-scope-discipline-and-incremental-ui-adoption.md)), load resets inside `@layer`/`@scope` ([FL-012](./failure-lessons/012-meta-astryx-stylex-layer-coexistence.md)), and run all UI commands inside `ui/` to prevent dual React instances ([FL-013](./failure-lessons/013-react-peer-dependency-and-ssr-hook-dispatcher.md)).
- **SSR Route Gating, Funnel Isolation & Bundle Budget**: Resolve paths isomorphically in `OwnerAccessGate` (`currentPath`, child `initialPath`, `window.location.pathname`), unmount `DashboardCockpit` on `/start` and `/lp/*` ([FL-045](./failure-lessons/045-isomorphic-ssr-route-gating-and-public-funnel-isolation.md)), allow synchronous SSR bypass for `React.lazy` in tests ([FL-046](./failure-lessons/046-react-ssr-headless-runner-code-splitting.md)), and keep `@lobehub/*`/`@shikijs` out of root providers (`< 80 kB` marketing bundle) ([FL-047](./failure-lessons/047-transitive-provider-hoisting-and-bundle-isolation.md)).

### 8. Database, Performance & Operational Resilience
- **Supabase Pooler, Extensions & Vault**: Use regional Supavisor pooler (`aws-[0-3]-[region].pooler.supabase.com`) with `postgres.<ref>` ([FL-025](./failure-lessons/025-supabase-ipv6-routing-and-pooler-discovery.md)), create matching schemas for extensions like `pgmq` ([FL-027](./failure-lessons/027-postgresql-extension-schema-namespace-isolation.md)), enforce `0600` on `.env` with `~/.agent-kernel/service-accounts.json` ([FL-029](./failure-lessons/029-agent-kernel-vault-service-account-binding.md)), and declare `supabase/.temp/project-ref` locally ([FL-031](./failure-lessons/031-supabase-cli-multi-org-token-scope-collision.md)).
- **SQLite, Atomic Ingest & Worker Bounds**: Keep `PRAGMA foreign_keys = OFF;` for orphan-repair tests ([FL-048](./failure-lessons/048-sqlite-foreign-keys-and-orphan-test-invariants.md)), batch turn dossier mutations into one `updateDossierExtracts` transaction ([FL-049](./failure-lessons/049-turn-extraction-batching-and-atomic-dossier-persistence.md)), use $O(1)$ bounded Map eviction (`keys().next().value`), and bound external workers (`<= 2` concurrency, `<= 30s`, `<= 20 MB`) ([FL-050](./failure-lessons/050-linear-eviction-complexity-and-worker-isolation.md)). Isolate runtime `DATA_DIR` in tests via preload (`testDataDir(name)`) ([FL-060](./failure-lessons/060-test-suite-writing-into-runtime-data-dir.md)); track embedded SQLite schema versions via `schema_migrations` with monotonic integers and fail closed on DDL errors ([FL-070](./failure-lessons/070-unversioned-sqlite-schema-evolution-and-silent-migration-failures.md)).
- **Transport, Lifecycle, UI Fencing & SRE**:
  - Mark disconnects `isExplicitlyClosed = true` and clear `reconnectTimer` with full jitter; exempt `/api/auth/`, `/api/webhooks/`, `/api/funnel/`, `/api/brands/`, `/api/agent/`; cap WebP stickers at `100 KB` (`101,888` bytes); buffer LLM HTTP text before JSON parse; fail closed on audio transcode, unconfigured registries, and empty `catch` blocks; bound batch size (`10`), catalog queries (`LIMIT 500`), and JSON parse with `safeJsonParse` ([FL-037](./failure-lessons/037-anti-slop-sre-remediation-and-concurrency-bounding.md), [FL-038](./failure-lessons/038-ponytail-audit-remediation-and-lifecycle-integrity.md)).
  - Coalesce concurrent shutdowns and propagate teardown exit codes; check serving channel in `/ready`; fail `doctor` on write-probe or key errors; bound SSE subscribers/pending writes; pin Bun 1.4 with `--frozen-lockfile` and non-root Docker runtime ([FL-052](./failure-lessons/052-process-lifecycle-readiness-and-container-determinism.md)).
  - Never auto-flush auth sessions when `creds.me` is populated and `creds.registered === false`; Baileys `registered` stays `false` across immediate post-pairing reconnects until `CB:success` ([FL-055](./failure-lessons/055-baileys-post-pairing-credential-purging-loop.md)).
  - Drain the full `offline_preview` count (Baileys ≥7.2 loops `offline_batch` until the offline end marker; `patch-baileys.mjs` and `verifyOfflineDrain` fail loudly if that loop disappears) and keep Baileys Pino logging at `warn` (never `'silent'`) so undrained offline queues cannot stall real-time inbound delivery ([FL-057](./failure-lessons/057-baileys-offline-batch-truncation-and-silent-inbound-stalls.md)).
  - Fence async chat fetches via `ChatRequestCoordinator`, gate features via explicit `capabilities`, and preserve last-known-good state in `DashboardSync` ([FL-053](./failure-lessons/053-stale-async-ui-fencing-and-explicit-capabilities.md), [FL-017](./failure-lessons/017-react-doctor-transport-and-sse-resilience.md)).
  - Segment outbound message bubbles by positional index slicing with decimal and time punctuation guards, enforcing `reconstructed === original.trim()` ([FL-063](./failure-lessons/063-punctuation-regex-splitter-text-truncation-and-corruption.md)).
  - Route all outbound messages, proactive automations, and reactions through `SendLedger` to enforce per-chat rate limits (20/min) and deduplication ([FL-064](./failure-lessons/064-outbound-send-ledger-bypass-and-unbounded-multi-channel-flooding.md)).
  - Derive scheduled nudge and follow-up message IDs from deterministic descriptors (`nudge:<chat>:<task>:<n>`) rather than random UUIDs to eliminate duplicate deliveries across restarts ([FL-067](./failure-lessons/067-non-idempotent-automation-retries-and-ephemeral-identifier-collision.md)).
  - Enforce deterministic group chat handling (`mentions_only`, `never`, `always`) before creating inbound jobs or invoking LLM execution cycles ([FL-069](./failure-lessons/069-ungated-whatsapp-group-processing-and-resource-exhaustion.md)).
- **Session Ownership & Atomic Writes**: Claim the credential dir with a cross-process lock ([FL-078](./failure-lessons/078-whatsapp-session-ownership.md)); validate on write, one transaction per multi-row mutation, transport result separate from bookkeeping ([FL-079](./failure-lessons/079-non-atomic-multi-write-and-side-effect-before-commit.md)).
- **Query & Evidence Truth**: Filter inside the population query before any LIMIT ([FL-080](./failure-lessons/080-truncate-then-filter-query-ordering.md)); count only confirmed deliveries from the retry chain ([FL-081](./failure-lessons/081-attempt-counted-state-versus-delivery-evidence.md)).
- **Identity & Clock**: Never key on a non-unique attribute and surface legacy identity conflicts ([FL-082](./failure-lessons/082-identity-resolution-natural-key-collisions.md)); resolve every hour check in the stored IANA zone ([FL-083](./failure-lessons/083-host-clock-scheduling-and-workspace-time-zone.md)).
- **Turn Ownership & Truthful Capabilities**: One reply owner per turn, others stand down with a structured reason ([FL-084](./failure-lessons/084-duplicate-reply-engines-per-inbound-turn.md)); derive availability from dependencies, never stubs ([FL-085](./failure-lessons/085-capability-truthfulness-without-behavior.md)).

### 9. Lifecycle, Git, CI & Governance
- **Fable & Hook Streams**: Sync `verifiedGeneration === mutationGeneration` (`get-fable evidence pass`) ([FL-009](./failure-lessons/009-fable-mutation-evidence-synchronization.md)) via `verifying` -> `complete` ([FL-022](./failure-lessons/022-stop-hook-lifecycle-fencing-and-two-step-verification.md)); send hook banners to `stderr` only ([FL-010](./failure-lessons/010-ambient-hook-stdout-pollution.md)).
- **Clean Root & Quarantine**: Maintain only `AGENTS.md` (no multi-platform config sprawl) ([FL-040](./failure-lessons/040-root-ai-slop-config-bloat-and-platform-sprawl.md)), quarantine external skills in dot-prefixed dirs ([FL-033](./failure-lessons/033-nested-skill-package-test-hoisting.md)), use domain-positive lint prose ([FL-034](./failure-lessons/034-anti-slop-regex-keyword-inversion.md)), and never commit symlinks (`bk` gate) ([FL-020](./failure-lessons/020-bug-killer-staged-symlink-security-gate.md)).
- **Git & PR Hygiene**: Use `git fetch --prune origin` after merges ([FL-011](./failure-lessons/011-git-remote-tracking-ref-pruning.md)); `--merge` stacked PRs and reconcile `origin/main` into tip ([FL-041](./failure-lessons/041-stacked-pr-integration-and-ancestry-preservation.md)); rebase net diff instead of `--no-verify` ([FL-042](./failure-lessons/042-pre-commit-scanner-scope-on-merge-commits.md)); diagnose `.env` pooler contention before code edits and root-anchor `/data/` in `.gitignore` ([FL-043](./failure-lessons/043-local-env-pooler-exhaustion-and-gitignore-hygiene.md)); port `main` logic into extracted components and use `crypto.randomUUID()` ([FL-044](./failure-lessons/044-cockpit-modularization-reconciliation-and-crypto-randomness.md)).
- **Zero Leftover Worktrees & Branches**: Never leave local git worktrees or finished feature branches owned by a completed task behind—verify valid unpushed work is opened as a GitHub PR, check `git -C <worktree> status --porcelain --ignored` to preserve non-regenerable ignored files (`.env`, `session/`), remove only this task's temporary worktrees (`git worktree remove` / `git worktree prune`) without touching worktrees used by other tasks, and switch the main worktree to `main` before deleting the finished local branch ([FL-011](./failure-lessons/011-git-remote-tracking-ref-pruning.md)).
- **CI Gates**: Pin GitHub Actions to 40-char SHAs (`git ls-remote`) ([FL-019](./failure-lessons/019-github-action-sha-pinning-and-ci-isolation.md)), keep `ubuntu-latest` fallback for `runner-up` ([FL-036](./failure-lessons/036-self-hosted-runner-up-and-ephemeral-runner-dispatch.md)), use `fetch-depth: 0` with empty `base` on TruffleHog push ([FL-023](./failure-lessons/023-trufflehog-base-head-collision-and-shallow-clone-pitfalls.md)), run `qlty --no-formatters` ([FL-024](./failure-lessons/024-qlty-interactive-formatting-and-scanner-exclusion-discipline.md)), guard `sourcery-ai/action` with `continue-on-error: true` ([FL-026](./failure-lessons/026-sourcery-mandatory-ci-tokens-and-multi-client-mcp-headers.md)), emit Bun LCOV for SonarQube ([FL-028](./failure-lessons/028-sonarqube-lcov-coverage-coupling-and-multi-branch-triggers.md)), and verify mergeable PRs locally when optional webhooks fail ([FL-030](./failure-lessons/030-unstable-pr-mergeability-and-third-party-ci-triage.md)).
- **Full Failure Lessons**: [`failure-lessons/`](./failure-lessons/README.md) | [`docs/session-learnings/AGENTS.md`](./docs/session-learnings/AGENTS.md)

## Verification Checklist

- [x] `bun test --parallel` (backend test pyramid across all CPU cores)
- [x] `cd ui && bun test:ui` (UI SSR suite with full thread concurrency)
- [x] `bun run test:all` (unified multi-core parallel test orchestrator)
- [x] `cd ui && bun run build` (Vite + TypeScript)
- [x] `buck2 build //...` (Buck2 monorepo)
- [x] `bun run security:audit` & `uvx pip-audit -r workers/media-python/requirements.txt`
- [x] `bun .agents/skills/unslop-preflight/bin/cli.js audit` & `bunx impeccable detect ui/src/`

<!-- gate0-preflight:start -->
## Gate 0 Preflight & Engineering Invariants

1. **GitHub-First Remote Diff (GitHub >> Local >> GitHub)**: Run `git fetch && git diff HEAD..@{u} -- <file>` and `git pull --rebase` before blind edits. Details in `Failure-lessons/remote-diff-guard.md`.
2. **Deterministic PreToolUse & Budget Placement**: Enforce `decision: deny` hooks and keep `AGENTS.md` `< 24 KB` ([FL-054](./failure-lessons/054-agents-md-rule-truncation-and-scoped-splitting.md)). Details in `Failure-lessons/passive-hook-weakness.md`.
3. **Autonomous Capability Routing**: Infer domain and invoke native MCPs/skills without waiting for `@mentions`. Details in `Failure-lessons/autonomous-routing-discipline.md`.
4. **Non-Interactive Automation**: Always pass `--yes`, `-f`, `git branch -D`, or `input=''` in unattended scripts. Details in `Failure-lessons/interactive-script-background-hang.md`.
<!-- gate0-preflight:end -->

<!-- BEGIN ZZZOPS WORKFLOW ADHERENCE -->
## ZzzOps tracked workflow

For substantial agent work, follow the reviewed ZzzOps policy and canonical GitHub Issues workflow, including readiness, resource, verification and authority checks ([FL-058](failure-lessons/058-zzzops-policy-approval-integrity.md)).
<!-- END ZZZOPS WORKFLOW ADHERENCE -->

## Agent skills

### Issue tracker

GitHub Issues (`imMamdouhaboammar/whatsapp-agent`) via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Defaults (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/`). See `docs/agents/domain.md`.
