# #207 discovery benchmark

Measured at `a2f6b61a`: the option 1B baseline, and the option 1A benchmark on #206's real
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
| full | readOnly off, no allowlist (standalone-managed) | 248 | 155149 | 38757 |
| read-only | readOnly on, no allowlist (standalone-none) | 115 | 59761 | 14934 |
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

- Inventory file bytes: 540193
- Contracts: 249; summed contract schema bytes: 155693
- Mode standalone-managed: 248 tools, 155149 bytes
- Mode standalone-none: 115 tools, 59761 bytes
- Mode g04-scoped-reader: 8 tools, 10275 bytes
- Mode full-baileys: 249 tools, 155953 bytes
- Mode full-meta-cloud: 249 tools, 155953 bytes
- Mode core-minimal-baileys: 248 tools, 155149 bytes
- Mode core-minimal-meta-cloud: 248 tools, 155149 bytes

## describeCapabilities

- Payload bytes (all dependencies present): 602 (est. 151 tokens)
- Payload bytes (none present): 784

## Latency (in-memory transport, this machine; environment-dependent)

p50 is the steady-state cost; p95/max include runtime (GC/scheduling) pauses observed on this VM and move with machine load. Raw samples regenerate with the harness.

| Series | Samples | p50 ms | p95 ms | max ms | mean ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| tools/list (full) | 100 | 0.412 | 1.569 | 2.016 | 0.521 |
| describeCapabilities (all present) | 20 | 0 | 0.002 | 0.002 | 0.001 |
| describeCapabilities (none present) | 20 | 0 | 0.001 | 0.001 | 0.001 |

## Representative tasks: full mode vs simulated flat paging (baseline)

Full mode is always 1 call carrying the whole payload. Paging cells are calls / bytes transferred until every needed tool has been seen.

| Task | Tools needed | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | whatsapp_list_chats, whatsapp_get_messages | 155149 | 1 / 6213 | 1 / 9491 | 1 / 19175 | 1 / 32361 |
| status-check | whatsapp_get_status | 155149 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32361 |
| memory-recall | whatsapp_search_chat_memory, whatsapp_get_contact_dossier | 155149 | 16 / 51043 | 8 / 51043 | 4 / 51043 | 2 / 60200 |
| crm-overview | whatsapp_get_crm_overview, whatsapp_get_conversation_metrics | 155149 | 8 / 28483 | 4 / 28483 | 2 / 28483 | 1 / 32361 |
| sales-pipeline-review | whatsapp_get_sales_pipeline | 155149 | 27 / 79895 | 14 / 82970 | 7 / 82970 | 3 / 86793 |
| approve-draft | whatsapp_list_chats, whatsapp_approve_draft | 155149 | 7 / 26481 | 4 / 28483 | 2 / 28483 | 1 / 32361 |
| send-followup | whatsapp_get_messages, whatsapp_send_message | 155149 | 3 / 14167 | 2 / 19175 | 1 / 19175 | 1 / 32361 |
| tag-management | whatsapp_list_tags, whatsapp_create_tag | 155149 | 19 / 58075 | 10 / 60200 | 5 / 60200 | 2 / 60200 |
| automation-setup | whatsapp_list_automations, whatsapp_create_automation | 155149 | 21 / 62281 | 11 / 69577 | 6 / 73015 | 3 / 86793 |
| usage-audit | whatsapp_get_usage_summary, whatsapp_query_sql_readonly | 155149 | 10 / 32361 | 5 / 32361 | 3 / 41712 | 1 / 32361 |
| reader-attach | whatsapp_get_status, whatsapp_list_chats, whatsapp_get_messages, whatsapp_search_chat_memory | 155149 | 5 / 21581 | 3 / 24039 | 2 / 28483 | 1 / 32361 |
| catalog-upsert | whatsapp_get_sales_pipeline, whatsapp_upsert_sales_product | 155149 | 27 / 79895 | 14 / 82970 | 7 / 82970 | 3 / 86793 |

## Measured paging on #206's cursor contract

Contract: #206 decision 4A: opaque HMAC cursors bound to the session scope, MCP_TOOLS_PAGE_SIZE, off by default. Full mode with paging off: 155149 bytes, recorded baseline 155149 bytes (identical).

| Arm | Page size | Visible tools | Pages | First page bytes | Full walk bytes | Safety clauses | Page p50 ms | Walk p50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| full | 5 | 248 | 50 | 6365 | 162478 | all pass | 0.1 | 6.288 |
| full | 10 | 248 | 25 | 9650 | 158740 | all pass | 0.07 | 2.009 |
| full | 20 | 248 | 13 | 19344 | 156945 | all pass | 0.081 | 1.16 |
| full | 50 | 248 | 5 | 32560 | 155748 | all pass | 0.119 | 0.611 |
| read-only | 5 | 115 | 23 | 6449 | 63040 | all pass | 0.044 | 1.128 |
| read-only | 10 | 115 | 12 | 9545 | 61402 | all pass | 0.048 | 0.653 |
| read-only | 20 | 115 | 6 | 12932 | 60507 | all pass | 0.057 | 0.4 |
| read-only | 50 | 115 | 3 | 25040 | 60060 | all pass | 0.079 | 0.249 |
| allowlist-reader | 5 | 8 | 2 | 7860 | 10422 | all pass | 0.035 | 0.07 |
| allowlist-reader | 10 | 8 | 1 | 10275 | 10275 | all pass | 0.031 | 0.031 |
| allowlist-reader | 20 | 8 | 1 | 10275 | 10275 | all pass | 0.036 | 0.036 |
| allowlist-reader | 50 | 8 | 1 | 10275 | 10275 | all pass | 0.037 | 0.037 |

Safety clauses per arm: pages cover the unpaged visible set in the same order, no tool repeats across pages, no page shows a tool outside the session scope, page count equals ceil(visible / page size), a tampered cursor and a cursor from another server instance are both refused with one `Invalid cursor` answer, and a hidden tool is denied with the same text as a name that does not exist.

### Tasks over real cursors (full arm)

Cells are calls / bytes until every needed tool has been seen, measured over the wire.

| Task | Full bytes | Page 5 | Page 10 | Page 20 | Page 50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| triage-unread | 155149 | 1 / 6365 | 1 / 9650 | 1 / 19344 | 1 / 32560 |
| status-check | 155149 | 5 / 22349 | 3 / 24516 | 2 / 28821 | 1 / 32560 |
| memory-recall | 155149 | 16 / 53505 | 8 / 52315 | 4 / 51719 | 2 / 60599 |
| crm-overview | 155149 | 8 / 29713 | 4 / 29119 | 2 / 28821 | 1 / 32560 |
| sales-pipeline-review | 155149 | 27 / 84059 | 14 / 85201 | 7 / 84156 | 3 / 87392 |
| approve-draft | 155149 | 7 / 27557 | 4 / 29119 | 2 / 28821 | 1 / 32560 |
| send-followup | 155149 | 3 / 14627 | 2 / 19493 | 1 / 19344 | 1 / 32560 |
| tag-management | 155149 | 19 / 60999 | 10 / 61791 | 5 / 61046 | 2 / 60599 |
| automation-setup | 155149 | 21 / 65515 | 11 / 71328 | 6 / 74031 | 3 / 87392 |
| usage-audit | 155149 | 10 / 33899 | 5 / 33156 | 3 / 42219 | 1 / 32560 |
| reader-attach | 155149 | 5 / 22349 | 3 / 24516 | 2 / 28821 | 1 / 32560 |
| catalog-upsert | 155149 | 27 / 84059 | 14 / 85201 | 7 / 84156 | 3 / 87392 |

### Reading

- A client that must see every tool to choose (a model picking a tool) walks all pages, and that costs at least 155748 bytes against 155149 unpaged: flat paging alone saves nothing for that client and adds round trips.
- Paging only saves bytes when the client already knows which names it wants and they sit early in the advertised order. The scope filter stays the cheapest lever: read-only and the reader allowlist shrink every page with no protocol change.
- The protocol side of the bar holds on every arm and page size. What blocks enablement is the task-success clause: it needs a live model choosing tools from paged listings, and this benchmark makes no provider calls.

## Reading for #206 decision 4 (simulated baseline)

- The scope filter already in `permitsTool` is the cheapest discovery lever measured: read-only scope cuts the payload from 155149 to 59761 bytes with no protocol change; an allowlist cuts it to the reader payload above.
- Flat paging only wins when a task's tools sit early in advertised order; tasks whose tools sit late (see catalog-upsert) transfer nearly the full payload across many calls. Page size trades calls against bytes roughly linearly in this simulation because order carries no task locality — that is the gap a taxonomy (#204) would have to close.
- tools/list latency is dominated by payload construction/serialization at this size, not transport; describeCapabilities is roughly two to three orders of magnitude cheaper per call at p50 and its payload is negligible next to one tools/list response.
- Token figures are chars/4 estimates over exact bytes. A provider-tokenizer count (brief decision 3) can replace the estimator without changing the harness shape.
