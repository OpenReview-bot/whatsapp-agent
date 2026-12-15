# WhatsApp Agent: Logical Architecture Maps

> **Repository:** `imMamdouhaboammar/whatsapp-agent`  
> **Topology Standard:** Ground-truth, verified against actual code (`path:line`), integrated with `xerj` second-brain graph engine.

---

## 1. System Summary

`whatsapp-agent` is an autonomous production WhatsApp AI conversational copilot engineered with a Bun + TypeScript backend, dual transport adapters (Baileys WebSocket and Meta Cloud API), an event-driven turn coordination pipeline, and a React + Lobe UI cockpit. Runtime state machines (message deduplication, burst accumulation, human review drafts, rate-limited send ledger dispatching, contact dossiers, and knowledge graphs) execute with SQLite as the authoritative local persistence layer (`data/memory.sqlite`), supplemented by an asynchronous Supabase PostgreSQL remote mirror for behavioral rule snapshots (`wa_agent.*`) and an ephemeral Redis L2 cache. The system enforces strict fail-closed safety boundaries: commercial claims are validated against canonical SKU catalogs, staff messages are trapped at ingress away from customer pipelines, and all LLM decisions pass through typed schema gateways with automated fallback to human review drafts.

---

## 2. Architecture Map Index

Use this navigation table to find the appropriate map for your task:

| Document | Format | When to Read This | Key Topics Covered |
|---|---|---|---|
| [`module-map.md`](./module-map.md) | Markdown + Mermaid | **First stop for new engineers & agents**: understanding module boundaries, responsibilities, entry points, and inter-module dependencies. | Top-level subsystems across `src/`, `ui/`, `workers/`, and `supabase/`, public entry points (`path:line`), dependency matrix, and Mermaid `flowchart TD`. |
| [`module-map.graph.json`](./module-map.graph.json) | Machine-readable JSON | Programmatic graph traversal, dependency analysis tools, and automated linters. | 19 subsystem nodes, 26 verified dependency edges with source citations and code snippets. |
| [`module-map.xerj.ndjson`](./module-map.xerj.ndjson) | xerj Bulk NDJSON | Ingesting and querying architecture relationships inside the local `xerj` second-brain daemon. | Conforms to `xerj-second-brain/1` contract schema; ingested into `whatsapp_agent` brain. |
| [`lifecycles/inbound-whatsapp.md`](./lifecycles/inbound-whatsapp.md) | Sequence Diagram | Working on inbound message handling, deduplication, burst coalescing, CRM tagging, or turn policy gates. | Baileys/Meta ingress $\rightarrow$ `InboundJobLedger` $\rightarrow$ `BurstAccumulator` $\rightarrow$ `TurnCoordinator` $\rightarrow$ `ModeratorAgent` $\rightarrow$ reply/draft. |
| [`lifecycles/outbound-send-ledger.md`](./lifecycles/outbound-send-ledger.md) | Sequence Diagram | Working on outbound message delivery, bubble splitting, rate limits, transport retries, or read receipts. | `MessageSplitter` $\rightarrow$ `SendIntentService` $\rightarrow$ `SendLedger` state machine (`queued` $\rightarrow$ `attempting` $\rightarrow$ `accepted` $\rightarrow$ `delivered` $\rightarrow$ `read`). |
| [`lifecycles/sse-cockpit.md`](./lifecycles/sse-cockpit.md) | Sequence Diagram | Modifying live UI updates, adding new real-time event types, or troubleshooting frontend stream disconnects. | `SSEBroadcaster` bounded queues $\rightarrow$ `GET /api/events` $\rightarrow$ React `DashboardCockpit` event listeners and resync on drop. |
| [`lifecycles/ceo-coordinator.md`](./lifecycles/ceo-coordinator.md) | Sequence Diagram | Working on internal team coordination, CEO WhatsApp delegation commands, or staff chat isolation. | Verified CEO detection $\rightarrow$ conflict mediation (A/B) $\rightarrow$ team roster resolution $\rightarrow$ employee follow-up thread tracking. |
| [`lifecycles/broadcast-dispatch.md`](./lifecycles/broadcast-dispatch.md) | Sequence Diagram | Modifying outbound marketing campaigns, audience filtering, pacing jitter, quiet hours, or opt-out handling. | `BroadcastOrchestrator` $\rightarrow$ `BroadcastComposer` $\rightarrow$ preview approval $\rightarrow$ quiet hours $\rightarrow$ 24h Meta template gating. |
| [`data-map.md`](./data-map.md) | Reference Tables | Creating migrations, writing database queries, understanding cache keys, or modifying memory files. | SQLite table groups, Postgres `wa_agent.*` mirror, Redis `wa:mem:*` keys, local `workbook.md`/`notebook.md`, authoritative writers/readers. |
| [`decision-map.md`](./decision-map.md) | Lookup Table (~40 rows) | **"Where does X live?"**: making a targeted change (e.g. add API route, change model, add CRM action). | 45 verified lookup rows linking exact behavior to file and line (`path:line`). |
| [`boundaries.md`](./boundaries.md) | Trust & Security Tables | Modifying authentication, adding external APIs, adjusting LLM parsing, or adding subprocess workers. | Route authorization matrix, egress network points, LLM untrusted boundaries, Python worker limits, fail-open vs fail-closed matrix. |
| [`GAPS.md`](./GAPS.md) | Gap Analysis | Auditing technical debt, identifying unwired prototype code, or checking documentation drift. | Unwired code (`InteractiveFunnelEngine/`, `AspectMemoryStore`), docs drift (`runInboundAutomations`), and unverifiable boundaries. |

---

## 3. Xerj Graph Integration

The architecture graph is synchronized with the local `xerj` daemon (`http://localhost:9200`):
- **Brain Name:** `whatsapp_agent`
- **Edges Index:** `.xerj-memory-whatsapp_agent-edges`
- **Query via xerj CLI:** `xerj query "module dependencies of turn coordinator" --brain whatsapp_agent`
- **Query via MCP:** `call_mcp_tool(ServerName: "xerj", ToolName: "xerj_map", Arguments: { brain: "whatsapp_agent" })`
