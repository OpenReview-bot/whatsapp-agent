# #207 discovery baseline (option 1B)

Decision-free sizing study for #206 decision 4, measured at `aa83162b`.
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
| full | readOnly off, no allowlist (standalone-managed) | 247 | 154601 | 38620 |
| read-only | readOnly on, no allowlist (standalone-none) | 114 | 59213 | 14797 |
| allowlist-reader | allowlist = reader set, readOnly off | 8 | 10275 | 2569 |
| allowlist-reader-write | allowlist = reader+write set, readOnly off | 10 | 11447 | 2862 |
| read-only+allowlist-reader | readOnly on, allowlist = reader set (g04-scoped-reader) | 8 | 10275 | 2569 |
| read-only+allowlist-reader-write | readOnly on, allowlist = reader+write set (read filter dominates) | 8 | 10275 | 2569 |
| allowlist-empty | allowlist = empty set, readOnly off | 0 | 12 | 3 |

## Largest tool schemas (full mode)

| Tool | Schema bytes | Est. tokens |
| --- | ---: | ---: |
| whatsapp_update_persona_settings | 2824 | 706 |
| whatsapp_clone_voice | 2482 | 619 |
| whatsapp_search_messages | 2461 | 616 |
| whatsapp_create_webhook | 2336 | 584 |
| whatsapp_list_chats | 2225 | 557 |
| whatsapp_test_webhook | 2144 | 536 |
| whatsapp_update_webhook_events | 2106 | 527 |
| whatsapp_set_reminder_channels | 2095 | 523 |
| whatsapp_group_join_policy_update | 1925 | 482 |
| whatsapp_set_booking_payments | 1811 | 453 |

## #203 inventory size

- Inventory file bytes: 531216
- Contracts: 248; summed contract schema bytes: 155146
- Mode standalone-managed: 247 tools, 154601 bytes
- Mode standalone-none: 114 tools, 59213 bytes
- Mode g04-scoped-reader: 8 tools, 10275 bytes
- Mode full-baileys: 248 tools, 155405 bytes
- Mode full-meta-cloud: 248 tools, 155405 bytes
- Mode core-minimal-baileys: 247 tools, 154601 bytes
- Mode core-minimal-meta-cloud: 247 tools, 154601 bytes

## describeCapabilities

- Payload bytes (all dependencies present): 602 (est. 151 tokens)
- Payload bytes (none present): 784

## Latency (in-memory transport, this machine; environment-dependent)

p50 is the steady-state cost; p95/max include runtime (GC/scheduling) pauses observed on this VM and move with machine load. Raw samples regenerate with the harness.

| Series | Samples | p50 ms | p95 ms | max ms | mean ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| tools/list (full) | 100 | 0.483 | 1.931 | 2.231 | 0.629 |
| describeCapabilities (all present) | 20 | 0 | 0.003 | 0.003 | 0.001 |
| describeCapabilities (none present) | 20 | 0 | 0.001 | 0.001 | 0.001 |

## Representative tasks: full mode vs simulated flat paging

Full mode is always 1 call carrying the whole payload. Paging cells are calls / bytes transferred until every needed tool has been seen.

| Task | Tools needed | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | whatsapp_list_chats, whatsapp_get_messages | 154601 | 1 / 6213 | 1 / 9491 | 1 / 19175 | 1 / 32286 |
| status-check | whatsapp_get_status | 154601 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32286 |
| memory-recall | whatsapp_search_chat_memory, whatsapp_get_contact_dossier | 154601 | 16 / 50987 | 8 / 50987 | 4 / 50987 | 2 / 59999 |
| crm-overview | whatsapp_get_crm_overview, whatsapp_get_conversation_metrics | 154601 | 8 / 28483 | 4 / 28483 | 2 / 28483 | 1 / 32286 |
| sales-pipeline-review | whatsapp_get_sales_pipeline | 154601 | 27 / 80067 | 14 / 82959 | 7 / 82959 | 3 / 86568 |
| approve-draft | whatsapp_list_chats, whatsapp_approve_draft | 154601 | 7 / 26481 | 4 / 28483 | 2 / 28483 | 1 / 32286 |
| send-followup | whatsapp_get_messages, whatsapp_send_message | 154601 | 3 / 14167 | 2 / 19175 | 1 / 19175 | 1 / 32286 |
| tag-management | whatsapp_list_tags, whatsapp_create_tag | 154601 | 19 / 57857 | 10 / 59999 | 5 / 59999 | 2 / 59999 |
| automation-setup | whatsapp_list_automations, whatsapp_create_automation | 154601 | 21 / 62105 | 11 / 69373 | 6 / 72830 | 3 / 86568 |
| usage-audit | whatsapp_get_usage_summary, whatsapp_query_sql_readonly | 154601 | 10 / 32286 | 5 / 32286 | 3 / 41721 | 1 / 32286 |
| reader-attach | whatsapp_get_status, whatsapp_list_chats, whatsapp_get_messages, whatsapp_search_chat_memory | 154601 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32286 |
| catalog-upsert | whatsapp_get_sales_pipeline, whatsapp_upsert_sales_product | 154601 | 27 / 80067 | 14 / 82959 | 7 / 82959 | 3 / 86568 |

## Reading for #206 decision 4

- The scope filter already in `permitsTool` is the cheapest discovery lever measured: read-only scope cuts the payload from 154601 to 59213 bytes with no protocol change; an allowlist cuts it to the reader payload above.
- Flat paging only wins when a task's tools sit early in advertised order; tasks whose tools sit late (see catalog-upsert) transfer nearly the full payload across many calls. Page size trades calls against bytes roughly linearly in this simulation because order carries no task locality — that is the gap a taxonomy (#204) would have to close.
- tools/list latency is dominated by payload construction/serialization at this size, not transport; describeCapabilities is roughly two to three orders of magnitude cheaper per call at p50 and its payload is negligible next to one tools/list response.
- Token figures are chars/4 estimates over exact bytes. A provider-tokenizer count (brief decision 3) can replace the estimator without changing the harness shape.
