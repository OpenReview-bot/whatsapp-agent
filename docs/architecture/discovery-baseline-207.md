# #207 discovery baseline (option 1B)

Decision-free sizing study for #206 decision 4, measured at `08d154c`.
It implements no progressive discovery and makes no enablement claim;
AC-12 task-success and safety verdicts belong to the post-#206 benchmark.

## Method

- **bytes**: Buffer.byteLength(JSON.stringify({ tools })) over the real SDK tools/list result via InMemoryTransport, same construction as scripts/mcp-contract-inventory.ts (#203)
- **tokenCounting**: estimated tokens = ceil(code points / 4) (chars/4 heuristic) over the exact payload text; bytes are exact, tokens are an estimate, no provider usage measured
- **latency**: tools/list: warmup 5, then sequential client.listTools() samples over InMemoryTransport (no network); describeCapabilities: batches of 1000 in-process calls, reported per call
- **paging**: simulated over today's flat advertised order, sequential page fetches until every needed tool is seen; per-tool JSON bytes summed, wrapper excluded
- **scopeStates**: permitsTool quadrants: readOnly on/off x allowedTools unset/reader/reader+write/empty, allowlists read from runtimeAttachAllowedTools

Reproduce: `bun --no-env-file scripts/discovery-baseline.ts --write` (regenerates this report and `discovery-baseline-207.json`); `bun test tests/discovery-baseline.test.ts` pins the deterministic fields.

## tools/list payload per permitsTool scope state

| Scope state | Permits | Tools | Payload bytes | Est. tokens (chars/4) |
| --- | --- | ---: | ---: | ---: |
| full | readOnly off, no allowlist (standalone-managed) | 140 | 62388 | 15592 |
| read-only | readOnly on, no allowlist (standalone-none) | 69 | 25604 | 6401 |
| allowlist-reader | allowlist = reader set, readOnly off | 4 | 1927 | 482 |
| allowlist-reader-write | allowlist = reader+write set, readOnly off | 6 | 2848 | 712 |
| read-only+allowlist-reader | readOnly on, allowlist = reader set (g04-scoped-reader) | 4 | 1927 | 482 |
| read-only+allowlist-reader-write | readOnly on, allowlist = reader+write set (read filter dominates) | 4 | 1927 | 482 |
| allowlist-empty | allowlist = empty set, readOnly off | 0 | 12 | 3 |

## Largest tool schemas (full mode)

| Tool | Schema bytes | Est. tokens |
| --- | ---: | ---: |
| whatsapp_send_interactive | 1560 | 388 |
| whatsapp_update_sales_deal | 1261 | 316 |
| whatsapp_upsert_sales_product | 1145 | 287 |
| whatsapp_create_webhook | 1120 | 280 |
| whatsapp_update_persona_settings | 1114 | 279 |
| whatsapp_set_fast_decision_state | 1047 | 262 |
| whatsapp_test_webhook | 928 | 232 |
| whatsapp_context_find | 918 | 230 |
| whatsapp_create_broadcast | 903 | 226 |
| whatsapp_update_webhook_events | 890 | 223 |

## #203 inventory size

- Inventory file bytes: 265818
- Contracts: 141; summed contract schema bytes: 62869
- Mode standalone-managed: 140 tools, 62388 bytes
- Mode standalone-none: 69 tools, 25604 bytes
- Mode g04-scoped-reader: 4 tools, 1927 bytes
- Mode full-baileys: 141 tools, 63021 bytes
- Mode full-meta-cloud: 141 tools, 63021 bytes
- Mode core-minimal-baileys: 140 tools, 62388 bytes
- Mode core-minimal-meta-cloud: 140 tools, 62388 bytes

## describeCapabilities

- Payload bytes (all dependencies present): 397 (est. 100 tokens)
- Payload bytes (none present): 523

## Latency (in-memory transport, this machine; environment-dependent)

p50 is the steady-state cost; p95/max include runtime (GC/scheduling) pauses observed on this VM and move with machine load. Raw samples regenerate with the harness.

| Series | Samples | p50 ms | p95 ms | max ms | mean ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| tools/list (full) | 100 | 0.334 | 1.66 | 42.11 | 0.905 |
| describeCapabilities (all present) | 20 | 0 | 0.002 | 0.002 | 0 |
| describeCapabilities (none present) | 20 | 0 | 0.001 | 0.001 | 0 |

## Representative tasks: full mode vs simulated flat paging

Full mode is always 1 call carrying the whole payload. Paging cells are calls / bytes transferred until every needed tool has been seen.

| Task | Tools needed | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | whatsapp_list_chats, whatsapp_get_messages | 62388 | 1 / 2817 | 1 / 5132 | 1 / 10550 | 1 / 21486 |
| status-check | whatsapp_get_status | 62388 | 3 / 8373 | 2 / 10550 | 1 / 10550 | 1 / 21486 |
| memory-recall | whatsapp_search_chat_memory, whatsapp_get_contact_dossier | 62388 | 11 / 23353 | 6 / 25006 | 3 / 25006 | 2 / 43860 |
| crm-overview | whatsapp_get_crm_overview, whatsapp_get_conversation_metrics | 62388 | 6 / 14514 | 3 / 14514 | 2 / 18096 | 1 / 21486 |
| sales-pipeline-review | whatsapp_get_sales_pipeline | 62388 | 20 / 43860 | 10 / 43860 | 5 / 43860 | 2 / 43860 |
| approve-draft | whatsapp_list_chats, whatsapp_approve_draft | 62388 | 5 / 12741 | 3 / 14514 | 2 / 18096 | 1 / 21486 |
| send-followup | whatsapp_get_messages, whatsapp_send_message | 62388 | 3 / 8373 | 2 / 10550 | 1 / 10550 | 1 / 21486 |
| tag-management | whatsapp_list_tags, whatsapp_create_tag | 62388 | 13 / 26953 | 7 / 29296 | 4 / 34430 | 2 / 43860 |
| automation-setup | whatsapp_list_automations, whatsapp_create_automation | 62388 | 14 / 29296 | 7 / 29296 | 4 / 34430 | 2 / 43860 |
| usage-audit | whatsapp_get_usage_summary, whatsapp_query_sql_readonly | 62388 | 8 / 18096 | 4 / 18096 | 2 / 18096 | 1 / 21486 |
| reader-attach | whatsapp_get_status, whatsapp_list_chats, whatsapp_get_messages, whatsapp_search_chat_memory | 62388 | 3 / 8373 | 2 / 10550 | 1 / 10550 | 1 / 21486 |
| catalog-upsert | whatsapp_get_sales_pipeline, whatsapp_upsert_sales_product | 62388 | 20 / 43860 | 10 / 43860 | 5 / 43860 | 2 / 43860 |

## Reading for #206 decision 4

- The scope filter already in `permitsTool` is the cheapest discovery lever measured: read-only scope cuts the payload from 62388 to 25604 bytes with no protocol change; an allowlist cuts it to the reader payload above.
- Flat paging only wins when a task's tools sit early in advertised order; tasks whose tools sit late (see catalog-upsert) transfer nearly the full payload across many calls. Page size trades calls against bytes roughly linearly in this simulation because order carries no task locality — that is the gap a taxonomy (#204) would have to close.
- tools/list latency is dominated by payload construction/serialization at this size, not transport; describeCapabilities is roughly two to three orders of magnitude cheaper per call at p50 and its payload is negligible next to one tools/list response.
- Token figures are chars/4 estimates over exact bytes. A provider-tokenizer count (brief decision 3) can replace the estimator without changing the harness shape.
