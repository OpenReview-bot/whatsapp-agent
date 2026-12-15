# Architecture Gaps, Dead Code & Documentation Drift

> **File:** `docs/architecture-maps/GAPS.md`  
> **Standard:** Factual, code-verified audit comparing repository documentation with ground-truth source code.

---

## 1. Unwired & Dead Code

The following modules exist on disk but are either orphaned or uninvoked by active production codepaths:

### 1.1. `InteractiveFunnelEngine/` (Orphaned Prototype)
- **Location:** [`InteractiveFunnelEngine/src/funnel/engine.ts`](../../InteractiveFunnelEngine/src/funnel/engine.ts)
- **Status:** **Completely Unwired**
- **Evidence:** A global grep across `src/`, `ui/`, and package manifests reveals zero imports of `InteractiveFunnelEngine/`.
- **Reality:** Contains a standalone prototype of a step-based funnel engine with sample vertical JSON configurations (`dental.json`, `real-estate.json`, `ecommerce.json`). Production funnel operations run via `src/server/api.ts:280` and `ui/src/components/PublicFunnelPage.tsx`.
- **Recommendation:** Either vendor into `src/funnel/` and wire into `TurnCoordinator`, or delete the directory to eliminate repository bloat.

### 1.2. `AspectMemoryStore` (Instantiated but Uncalled)
- **Location:** [`src/domain/aspect-memory.ts:18`](../../src/domain/aspect-memory.ts#L18)
- **Status:** **Unused in Core AI Loop**
- **Evidence:** Instantiated as `this.aspectMemory = new AspectMemoryStore(this.db)` in `SqliteStore` ([`src/domain/memory-store.ts:125`](../../src/domain/memory-store.ts#L125)), but has zero call sites in `ModeratorAgent` ([`src/ai/moderator-agent.ts`](../../src/ai/moderator-agent.ts)) or `TurnCoordinator` ([`src/agent/turn-coordinator.ts`](../../src/agent/turn-coordinator.ts)).
- **Reality:** Conversational context and customer memory are managed entirely by `ContactDossier` and `EntityGraphStore`.
- **Recommendation:** Retain table schema for backward compatibility, but deprecate the helper class or wire into `TurnPlanner`.

### 1.3. `BrandKnowledgeStore` in Default Moderator Turns
- **Location:** [`src/agent/brand-knowledge.ts:93`](../../src/agent/brand-knowledge.ts#L93)
- **Status:** **Partially Wired (Specialist Only)**
- **Evidence:** `BrandKnowledgeStore.searchChunks()` is actively invoked by `AutonomousOperator` ([`src/agent/autonomous-operator.ts:14`](../../src/agent/autonomous-operator.ts#L14)), `SalesAgent` ([`src/sales/sales-agent.ts:122`](../../src/sales/sales-agent.ts#L122)), and `BroadcastComposer` ([`src/agent/broadcast-composer.ts:13`](../../src/agent/broadcast-composer.ts#L13)). However, the primary inbound `ModeratorAgent` turn loop ([`src/ai/moderator-agent.ts:118`](../../src/ai/moderator-agent.ts#L118)) does not query brand knowledge chunks directly, relying instead on `workbook.md` rules and dossier summaries.

---

## 2. Documentation Drift vs. Code Reality

| Topic | Outdated Documentation Claim | Verified Code Reality | Authoritative Code Citation |
|---|---|---|---|
| **CRM Inbound Automations** | `docs/ARCHITECTURE.md:245` stated `runInboundAutomations()` had zero callers. | `runInboundAutomations()` is **actively wired** and called for every message burst. | [`src/index.ts:321`](../../src/index.ts#L321) |
| **PostgreSQL Datastore** | Early design notes suggested `DATASTORE=postgres` for full relational persistence. | `DATASTORE=postgres` **throws a hard startup error**. SQLite is the sole authoritative runtime datastore; Postgres is an offline mirror only. | [`src/domain/memory-store.ts:25`](../../src/domain/memory-store.ts#L25) |
| **Moderator Agent Path** | Legacy notes referred to `src/agent/moderator.ts`. | File does not exist; active class is `ModeratorAgent` in `src/ai/`. | [`src/ai/moderator-agent.ts:118`](../../src/ai/moderator-agent.ts#L118) |
| **Sales Agent Sidebar** | Initial UI specs described Sales Agent, Offer Lab, and Funnel as user-facing cockpit tabs. | Restricted by architectural mandate to backend agentic tools; removed from sidebar navigation. | [`AGENTS.md:Section 4`](../../AGENTS.md) |
| **Baileys Offline Batching** | Baileys standard library truncates offline message queues. | Locally patched via `patch-baileys.mjs` to drain full `offline_preview` batch and maintain Pino logger at `warn`. | [`patch-baileys.mjs:1`](../../patch-baileys.mjs#L1), [`FL-057`](../../failure-lessons/057-baileys-offline-batch-truncation-and-silent-inbound-stalls.md) |

---

## 3. Unverifiable Components & Host-Dependent Boundaries

1. **Cloudflare Key Transparency Root Audit**:
   - `src/security/key-transparency.ts` fetches the Plexi namespace metadata, validates the `<epoch>/<64-hex>` root format, and reports metadata fields; it does not verify cryptographic signatures or inclusion proofs.
   - **Verification Boundary:** `tests/waflare-inspired-features.test.ts` covers root format parsing and snapshot fallback using mocked `fetch` responses rather than cryptographic proof verification; live Plexi endpoint checks require external network access.
2. **Python Document OCR Subprocess**:
   - `workers/media-python/document_worker.py` relies on host `python3` and `tesseract` binaries.
   - **Verification Boundary:** On developer environments lacking system `tesseract`, the subprocess exits non-zero and Bun fails open to plain text handling. Tested via hermetic fixture tests in `tests/media-service.test.ts`.
