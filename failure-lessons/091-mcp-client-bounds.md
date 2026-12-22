# FL-091: Operator-Configured MCP Endpoints Bypassed the SSRF Guard, Output Bounds, and the Approval Gate

## Context
The external MCP client surface: `src/mcp/client-manager.ts` connecting to operator-configured MCP servers over stdio, SSE, and streamable HTTP. Mined from issue #222 (sandbox integration verification, AC-27) and its decision-free hardening slice; extends [FL-075](./075-unverified-network-destinations-ssrf-and-dns-rebinding.md) (verified destinations) and [FL-077](./077-mutating-external-tool-approval-default.md) (fail-closed tool approval).

## What happened
Four bounds that other outbound surfaces already enforced were missing on the MCP client path:

1. **Unverified destinations.** `createTransport` checked only scheme and embedded credentials. An MCP server URL pointing at `http://169.254.169.254/` — or a hostname resolving there, or an SSE server handing back a message endpoint on a metadata address — would be connected to with the server's configured auth headers. The SSRF guard existed and classified exactly these destinations, but the MCP client never called it.
2. **Unbounded tool output.** `callTool` returned `rawResult.content` verbatim into model context. A hostile or broken external server could return megabytes of text (or base64) per call, exhausting context and widening the injection surface.
3. **Approval checked only upstream.** `requiresHumanApproval` was enforced by the permission engine in the model loop and by the draft flow, but `McpClientManager.callTool` itself executed any discovered tool. Any other caller — including the owner-facing `whatsapp_call_external_mcp_tool` — reached mutating external tools with no approval assertion at the execution boundary.
4. **Half-open stampede.** The shared `CircuitBreaker` admitted every concurrent caller while HALF_OPEN, so a recovering target (MCP server or funnel endpoint) received the full queued burst as its first probe.

## Observable symptom
No incident; each gap was found by reading the client path against AC-27's adversarial list (SSRF, redirect, metadata, unauthorized writes denied; breaker failures bounded). The metadata-literal and stampede cases reproduced in tests on the baseline.

## Impact
A misconfigured or compromised MCP endpoint could reach cloud-metadata space from inside the agent host with operator credentials attached; unbounded tool output could flood model context; a mutating external write could execute through a caller that never consulted the approval flag; and breaker recovery could re-crush the target it was protecting.

## Incorrect assumption
That operator configuration makes a destination trusted. Configuration is operator intent, but DNS answers, redirect targets, and server-supplied endpoints are not operator intent — they are runtime data from the network and the peer.

## Root cause
Confirmed: each protection existed as a reusable component (SSRF guard with metadata-only mode, approval classification, circuit breaker) but the MCP client path was wired before those components and never re-audited against them. The breaker additionally treated HALF_OPEN as "open for everyone" instead of a single-probe lease.

## Why the architecture allowed it
The MCP client was the one outbound surface whose destinations come from config files rather than request data, so it was mentally filed as trusted. Output bounds were applied to inbound HTTP bodies (FL-072) but not to tool results, which arrive over an already-trusted channel and were treated as data rather than input.

## Fix
1. HTTP/SSE server URLs pass `checkOutboundUrl`/`checkOutboundUrlDeliverable` in metadata-only mode (operator loopback/private servers stay allowed; metadata and link-local never are), checked at transport creation and again before connect so health reports the verdict at startup.
2. Transports use a guarded fetch: every request — including server-supplied SSE message endpoints — is re-validated and connected only to guard-validated addresses via the pinned sender; redirects are refused.
3. Serialized tool output is capped (default 65,536 bytes, `MCP_TOOL_OUTPUT_MAX_BYTES`): text truncates at a UTF-8-safe boundary, non-text blocks are omitted whole, oversized `structuredContent` is replaced with an omission marker, and `truncated`/`outputBytes`/`outputCapBytes` report the cut. `rawResult` carries the capped content so no consumer bypasses the bound.
4. `callTool` refuses `requiresHumanApproval` tools unless the caller asserts `approvalSatisfied` (permission-engine execute decision, approved draft, or explicit `approved: true` on `whatsapp_call_external_mcp_tool`). The refusal is a policy hold and never trips the breaker.
5. The circuit breaker leases HALF_OPEN to a single probe; concurrent callers are rejected until the probe settles.

## Verification
- `bun test --timeout=20000 tests/mcp-hardening-222.test.ts` — 21 tests: metadata literals (169.254.169.254, 100.100.100.200, fd00:ec2::254, fe80::1, 0.0.0.0) refused before connect; metadata-resolving and unresolvable hostnames fail closed; public and loopback endpoints connect; guarded fetch refuses metadata, re-validates server-supplied endpoints, refuses redirects, pins to validated addresses, streams SSE bodies; output cap truncates text with marker, omits oversized media whole, honors a configured cap; approval refusal never reaches the server and leaves the breaker closed; breaker admits one probe under concurrency and re-opens on probe failure.
- Red first: the suite failed on the baseline (`createMcpGuardedFetch` absent; breaker stampede and unbounded output reproduced by construction).
- Baseline attribution: targeted MCP + funnel suites 79 pass / 0 fail on pristine `08d154c` before the change.

## Prevention rule
Every outbound surface resolves and classifies its destination through the SSRF guard in the mode matching its trust model, bounds what it accepts back, and re-checks authorization at the execution boundary — config-file provenance does not exempt a destination, and a half-open breaker admits one probe, never a burst.

## Reusable lesson
Trust follows the data, not the configuration file. A destination written by the operator is intent; the address it resolves to today, the endpoint a peer hands back, and the payload a tool returns are runtime input and get the same verification as any other untrusted input.

## Related code
- `src/mcp/client-manager.ts` (`createMcpGuardedFetch`, `callTool`, `capToolResult`)
- `src/security/ssrf-guard.ts` (`checkOutboundUrlDeliverable`, `pinnedSender`)
- `src/funnel/circuit-breaker.ts` (single-probe lease)
- `src/mcp/gemini-tool-adapter.ts`, `src/mcp/server.ts`, `src/server/api.ts`, `src/mcp/tools/workspace-and-ops.ts` (approval assertions)

## Related tests
- `tests/mcp-hardening-222.test.ts`
- `tests/mcp-client-behavioral.test.ts`
- `tests/mcp-mutating-approval.test.ts`

## Status
Resolved
