# G08 MCP contract inventory (AC-08)

Baseline: G04 reviewed checkpoint `15fdaca8e3e7cde257db343fa07d37c4a219557b`. This is a discovery inventory, not a production readiness claim or a grant of authority.

## Reproduce and verify

```sh
bun --no-env-file scripts/mcp-contract-inventory.ts --write
bun --no-env-file scripts/mcp-contract-inventory.ts --check
bun test tests/mcp-contract-inventory.test.ts
```

The generated [inventory](mcp-contract-inventory.json) records each unique advertised tool's name, complete SDK discovery definition (including input schema and any annotations/output schema), source location, observed modes, conservative effect hint and direct lexical context/service references. The regression test compares the full serialized discovery artifact and verifies that every advertised name has a matching source entry, without duplicate or orphaned names.

The SDK client and server communicate via an in-memory transport. The harness uses an in-memory store, synthetic profile/capability settings, and a fake funnel service when the profile enables it. It performs only tools/list. No WhatsApp connection, real account, production state, external provider or business tool invocation is needed.

## Observations

| Synthetic mode | Advertised tools | Discovery JSON bytes |
| --- | ---: | ---: |
| Standalone managed | 118 | 48,076 |
| Standalone none | 61 | 21,857 |
| G04 scoped reader | 4 | 1,452 |
| Full Baileys | 119 | 48,709 |
| Full Meta Cloud | 119 | 48,709 |
| Core Minimal Baileys | 118 | 48,076 |
| Core Minimal Meta Cloud | 118 | 48,076 |

Bytes measure the serialized tools object, not the protocol envelope or an entire network exchange. The object wrapper adds ten bytes relative to the earlier G00 array-only measurement. These are synthetic server configurations, not a boot of each real owner profile. The G04 reader allowlist is taken from the API registration source and combined with the existing read filter; the real gateway authorization remains covered by its separate integration tests.

## Explicit gaps

- All 119 unique advertised tools have a matching source entry. No source entries in the inspected handler patterns are absent from every observed mode.
- All 119 lack a declared tool-specific output schema in discovery. A successful MCP envelope alone does not establish the per-tool result structure.
- 45 lack a sufficiently specific effect hint under this inventory's conservative classification. A read filter admitting a tool is an observed discovery property, not proof that every implementation is side-effect free.
- 188 tool/mode pairs advertise a tool with an explicit service reference missing from the synthetic harness. This is a review queue, not evidence that the corresponding service is missing from a real production owner.
- Source reference extraction is lexical, not a TypeScript call graph. Indirect dependencies, dynamic dispatch, conditional services and actual result shapes require further verification.
- The full and minimal transport pairs expose identical lists within their profile. Discovery alone does not establish that a transport can execute each advertised operation.

## Follow-up contracts

Use the named gap lists to prioritize a typed operation registry, explicit result/error contracts, effect classification and dependency-aware capability reporting. Verify each authorization decision in the actual owner context, with isolated fixtures and without expanding the existing G04 read grant. Re-run the inventory after accepted changes to discovery or schema; review the generated diff rather than accepting drift silently. No runtime permissions or behavior are changed by G08.
