# #207 discovery benchmark

Measured at `f91ce510`: the option 1B baseline, and the option 1A benchmark on #206's real
scope-bound cursor contract with the AC-12 verdict against the no-regression bar (pick 4A).

## Verdict

**Enable progressive discovery: no.** Keep MCP_TOOLS_PAGE_SIZE unset by default. The protocol-side clauses pass, but the bar requires live-model task success at least equal to full mode, and that is unproven, so the bar is not met.

- Bar: #207 pick 4A no-regression: task success >= full mode, worst-case calls bounded, hidden-name denial identical under paging, every needed tool reachable, full-mode bytes unchanged
- fullModeBytesUnchanged: pass
- pagingSafetyClausesHold: pass
- everyNeededToolReachable: pass
- liveModelTaskSuccess: not measured: picks 2A/3A need real provider calls, which this harness never makes
- providerReportedTokens: not measured: same reason; bytes are exact and tokens are chars/4 estimates

## Method

- **bytes**: Buffer.byteLength(JSON.stringify({ tools })) over the real SDK tools/list result via InMemoryTransport, same construction as scripts/mcp-contract-inventory.ts (#203)
- **tokenCounting**: estimated tokens = ceil(code points / 4) (chars/4 heuristic) over the exact payload text; bytes are exact, tokens are an estimate, no provider usage measured
- **latency**: tools/list: warmup 5, then sequential client.listTools() samples over InMemoryTransport (no network); describeCapabilities: batches of 1000 in-process calls, reported per call
- **paging**: simulated over today's flat advertised order, sequential page fetches until every needed tool is seen; per-tool JSON bytes summed, wrapper excluded
- **cursorPaging**: measured: a real server with toolsPageSize per page size, walked over InMemoryTransport with the cursors it returns; page bytes are Buffer.byteLength(JSON.stringify(result)) including nextCursor; safety clauses checked against the live server per arm
- **scopeStates**: permitsTool quadrants: readOnly on/off x allowedTools unset/reader/reader+write/empty, allowlists read from runtimeAttachAllowedTools

Reproduce: `bun --no-env-file scripts/discovery-baseline.ts --write` (regenerates this report and `discovery-baseline-207.json`); `bun test tests/discovery-baseline.test.ts` pins the deterministic fields.

## tools/list payload per permitsTool scope state

| Scope state | Permits | Tools | Payload bytes | Est. tokens (chars/4) |
| --- | --- | ---: | ---: | ---: |
| full | readOnly off, no allowlist (standalone-managed) | 247 | 154673 | 38638 |
| read-only | readOnly on, no allowlist (standalone-none) | 114 | 59285 | 14815 |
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

- Inventory file bytes: 538674
- Contracts: 248; summed contract schema bytes: 155218
- Mode standalone-managed: 247 tools, 154673 bytes
- Mode standalone-none: 114 tools, 59285 bytes
- Mode g04-scoped-reader: 8 tools, 10275 bytes
- Mode full-baileys: 248 tools, 155477 bytes
- Mode full-meta-cloud: 248 tools, 155477 bytes
- Mode core-minimal-baileys: 247 tools, 154673 bytes
- Mode core-minimal-meta-cloud: 247 tools, 154673 bytes

## describeCapabilities

- Payload bytes (all dependencies present): 602 (est. 151 tokens)
- Payload bytes (none present): 784

## Latency (in-memory transport, this machine; environment-dependent)

p50 is the steady-state cost; p95/max include runtime (GC/scheduling) pauses observed on this VM and move with machine load. Raw samples regenerate with the harness.

| Series | Samples | p50 ms | p95 ms | max ms | mean ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| tools/list (full) | 100 | 0.393 | 1.621 | 2.316 | 0.509 |
| describeCapabilities (all present) | 20 | 0.001 | 0.003 | 0.003 | 0.001 |
| describeCapabilities (none present) | 20 | 0 | 0.001 | 0.001 | 0.001 |

## Representative tasks: full mode vs simulated flat paging (baseline)

Full mode is always 1 call carrying the whole payload. Paging cells are calls / bytes transferred until every needed tool has been seen.

| Task | Tools needed | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | whatsapp_list_chats, whatsapp_get_messages | 154673 | 1 / 6213 | 1 / 9491 | 1 / 19175 | 1 / 32286 |
| status-check | whatsapp_get_status | 154673 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32286 |
| memory-recall | whatsapp_search_chat_memory, whatsapp_get_contact_dossier | 154673 | 16 / 50987 | 8 / 50987 | 4 / 50987 | 2 / 59999 |
| crm-overview | whatsapp_get_crm_overview, whatsapp_get_conversation_metrics | 154673 | 8 / 28483 | 4 / 28483 | 2 / 28483 | 1 / 32286 |
| sales-pipeline-review | whatsapp_get_sales_pipeline | 154673 | 27 / 80067 | 14 / 82959 | 7 / 82959 | 3 / 86568 |
| approve-draft | whatsapp_list_chats, whatsapp_approve_draft | 154673 | 7 / 26481 | 4 / 28483 | 2 / 28483 | 1 / 32286 |
| send-followup | whatsapp_get_messages, whatsapp_send_message | 154673 | 3 / 14167 | 2 / 19175 | 1 / 19175 | 1 / 32286 |
| tag-management | whatsapp_list_tags, whatsapp_create_tag | 154673 | 19 / 57857 | 10 / 59999 | 5 / 59999 | 2 / 59999 |
| automation-setup | whatsapp_list_automations, whatsapp_create_automation | 154673 | 21 / 62105 | 11 / 69373 | 6 / 72830 | 3 / 86568 |
| usage-audit | whatsapp_get_usage_summary, whatsapp_query_sql_readonly | 154673 | 10 / 32286 | 5 / 32286 | 3 / 41721 | 1 / 32286 |
| reader-attach | whatsapp_get_status, whatsapp_list_chats, whatsapp_get_messages, whatsapp_search_chat_memory | 154673 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32286 |
| catalog-upsert | whatsapp_get_sales_pipeline, whatsapp_upsert_sales_product | 154673 | 27 / 80067 | 14 / 82959 | 7 / 82959 | 3 / 86568 |

## Measured paging on #206's cursor contract

Contract: #206 decision 4A: opaque HMAC cursors bound to the session scope, MCP_TOOLS_PAGE_SIZE, off by default. Full mode with paging off: 154673 bytes, recorded baseline 154673 bytes (identical).

| Arm | Page size | Visible tools | Pages | First page bytes | Full walk bytes | Safety clauses | Page p50 ms | Walk p50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| full | 5 | 247 | 50 | 6365 | 162002 | all pass | 0.089 | 6.187 |
| full | 10 | 247 | 25 | 9650 | 158264 | all pass | 0.072 | 2.073 |
| full | 20 | 247 | 13 | 19344 | 156469 | all pass | 0.081 | 1.166 |
| full | 50 | 247 | 5 | 32485 | 155272 | all pass | 0.113 | 0.603 |
| read-only | 5 | 114 | 23 | 6449 | 62564 | all pass | 0.043 | 1.183 |
| read-only | 10 | 114 | 12 | 9545 | 60926 | all pass | 0.047 | 0.633 |
| read-only | 20 | 114 | 6 | 12932 | 60031 | all pass | 0.053 | 0.369 |
| read-only | 50 | 114 | 3 | 24855 | 59584 | all pass | 0.074 | 0.237 |
| allowlist-reader | 5 | 8 | 2 | 7860 | 10422 | all pass | 0.033 | 0.078 |
| allowlist-reader | 10 | 8 | 1 | 10275 | 10275 | all pass | 0.031 | 0.031 |
| allowlist-reader | 20 | 8 | 1 | 10275 | 10275 | all pass | 0.032 | 0.033 |
| allowlist-reader | 50 | 8 | 1 | 10275 | 10275 | all pass | 0.038 | 0.038 |

Safety clauses per arm: pages cover the unpaged visible set in the same order, no tool repeats across pages, no page shows a tool outside the session scope, page count equals ceil(visible / page size), a tampered cursor and a cursor from another server instance are both refused with one `Invalid cursor` answer, and a hidden tool is denied with the same text as a name that does not exist.

### Tasks over real cursors (full arm)

Cells are calls / bytes until every needed tool has been seen, measured over the wire.

| Task | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | 154673 | 1 / 6365 | 1 / 9650 | 1 / 19344 | 1 / 32485 |
| status-check | 154673 | 5 / 22349 | 3 / 24516 | 2 / 28821 | 1 / 32485 |
| memory-recall | 154673 | 16 / 53449 | 8 / 52259 | 4 / 51663 | 2 / 60398 |
| crm-overview | 154673 | 8 / 29713 | 4 / 29119 | 2 / 28821 | 1 / 32485 |
| sales-pipeline-review | 154673 | 27 / 84231 | 14 / 85190 | 7 / 84145 | 3 / 87167 |
| approve-draft | 154673 | 7 / 27557 | 4 / 29119 | 2 / 28821 | 1 / 32485 |
| send-followup | 154673 | 3 / 14627 | 2 / 19493 | 1 / 19344 | 1 / 32485 |
| tag-management | 154673 | 19 / 60781 | 10 / 61590 | 5 / 60845 | 2 / 60398 |
| automation-setup | 154673 | 21 / 65339 | 11 / 71124 | 6 / 73846 | 3 / 87167 |
| usage-audit | 154673 | 10 / 33824 | 5 / 33081 | 3 / 42228 | 1 / 32485 |
| reader-attach | 154673 | 5 / 22349 | 3 / 24516 | 2 / 28821 | 1 / 32485 |
| catalog-upsert | 154673 | 27 / 84231 | 14 / 85190 | 7 / 84145 | 3 / 87167 |

### Reading

- A client that must see every tool to choose (a model picking a tool) walks all pages, and that costs at least 155272 bytes against 154673 unpaged: flat paging alone saves nothing for that client and adds round trips.
- Paging only saves bytes when the client already knows which names it wants and they sit early in the advertised order. The scope filter stays the cheapest lever: read-only and the reader allowlist shrink every page with no protocol change.
- The protocol side of the bar holds on every arm and page size. What blocks enablement is the task-success clause: it needs a live model choosing tools from paged listings, and this benchmark makes no provider calls.

## Reading for #206 decision 4 (simulated baseline)

- The scope filter already in `permitsTool` is the cheapest discovery lever measured: read-only scope cuts the payload from 154673 to 59285 bytes with no protocol change; an allowlist cuts it to the reader payload above.
- Flat paging only wins when a task's tools sit early in advertised order; tasks whose tools sit late (see catalog-upsert) transfer nearly the full payload across many calls. Page size trades calls against bytes roughly linearly in this simulation because order carries no task locality — that is the gap a taxonomy (#204) would have to close.
- tools/list latency is dominated by payload construction/serialization at this size, not transport; describeCapabilities is roughly two to three orders of magnitude cheaper per call at p50 and its payload is negligible next to one tools/list response.
- Token figures are chars/4 estimates over exact bytes. A provider-tokenizer count (brief decision 3) can replace the estimator without changing the harness shape.
