# FL-064: Outbound Send Ledger Bypass & Unbounded Multi-Channel Flooding

## Context
WhatsApp outbound messaging, rate limiting, duplicate detection, and external MCP tool execution (`src/domain/send-ledger.ts`, `src/domain/send-intent-service.ts`, `src/mcp/tools/whatsapp-chat-initiate.ts`, `src/mcp/tools/whatsapp-send-reaction.ts`). Tracked in PR #309, #352, #357 and Issues #245, #329, #246.

Additional evidence: #309 `a2f72783` wired `checkRateLimit()` and `isDuplicate()` into every ledger send after both existed with no production caller, #352 `4d148895` routed reactions through the ledger, #357 `f4a527c9` routed the `whatsapp_chat_initiate` MCP tool through it after it called `ctx.whatsappClient.sendMessage` directly, and #545 `663db2b2` wired owner-only Meta reply buttons and lists through it. #531 `cbce4553` enforced the autopilot reply-turn cap before generation rather than after, and #57 added the restart and ambiguous-delivery lifecycle cases to `tests/delivery-lifecycle.test.ts`.

## What happened
1. **Unenforced Rate Limits and Duplicate Guards (Issue #245)**: Although `HumanRateLimiter` contained `checkRateLimit()` (20 msgs/min per chat) and `isDuplicate()` checks, it lacked production callers on the send pipeline. Calls only invoked `enqueue()`, which serialized promises but never rejected or throttled. An automated planner loop or misbehaving agent could flood a chat indefinitely.
2. **Ledger Bypass via MCP Proactive Initiates (Issue #246)**: The MCP tool `whatsapp_chat_initiate` bypassed the durable `SendLedger` and directly called `ctx.whatsappClient.sendMessage()`. Proactive message openers—the highest-risk action on WhatsApp—had zero ledger intents, no rate-limiting, no retry deduplication, and zero visibility in operator diagnostics.
3. **Ledger Bypass via Emoji Reactions (Issue #329)**: Outbound WhatsApp reactions were sent directly to the transport without ledger logging, escaping the per-chat send cap and broadcasting phantom reactions on Meta Cloud even when transport delivery failed.

## Observable symptom
- High risk of automated spam loops sending identical messages repeatedly within seconds.
- Account-level WhatsApp bans triggered by exceeding 20 messages per minute.
- Proactive messages and reactions were missing from the audit log and could not be traced in diagnostics.

## Impact
- Immediate risk of WhatsApp account suspension/phone number banning for commercial spam.
- Compromised system observability and audit trail desynchronization.

## Incorrect assumption
1. Assuming in-memory rate limiter helper methods provide protection without wiring them into the database-backed dispatch pipeline.
2. Assuming MCP tools or emoji reactions do not require the same ledger rigor as standard text messages.

## Root cause
- **Confirmed**: Architectural bifurcation of outbound delivery channels. Some outbound traffic passed through `SendLedger`, while MCP tools, reactions, and direct transports wrote straight to raw network sockets.

## Why the architecture allowed it
Outbound delivery evolved across multiple PRs; tools and secondary endpoints were permitted direct access to the underlying `WhatsAppClient` instead of being forced through a single delivery chokepoint.

## Fix
1. **Unified Egress Chokepoint**: Deprecated raw socket access for external tools and auxiliary handlers. All outbound text, proactive openers, and emoji reactions must dispatch through `SendIntentService.dispatch()` and record in `SendLedger`.
2. **Durable Per-Chat Rate Limiting**: Added `SendLedger.recentNetworkStarts(chatId, since)` to track actual network attempts across all processes (server, CLI, MCP). Enforces `MAX_MESSAGES_PER_CHAT_PER_MINUTE` (default 20), failing excessive sends with `refusalReason: 'rate_limited'`.
3. **Source-Differentiated Duplicate Suppression**: Suppresses identical messages sent to the same chat within 30 seconds for automated bots (autopilot, MCP, team agents) and within 3 seconds for human operators (double-click debounce). Explicit retries (`parentIntentId`) are exempt.
4. **Ledgered Reactions**: Added `action: 'reaction'` to `SendLedger` so emoji reactions count toward the chat cap and are deduplicated.

## Verification
Verified with automated regression suites:
- `tests/outbound-gate.test.ts` (6 tests: 20-send cap, cross-source enforcement, 30s bot window, 3s human debounce).
- `tests/send-ledger.test.ts` & `tests/diagnostics-integration.test.ts`.
- Clean execution: `bun test tests/outbound-gate.test.ts`.

## Prevention rule
Every outbound WhatsApp transmission (text bubbles, media, templates, proactive chat initiations, and emoji reactions) MUST route through the single canonical `SendLedger` pipeline. No tool, agent, or MCP handler may call transport sockets directly. The ledger must durably enforce per-chat rate limits and automated duplicate suppression before network dispatch.

## Reusable lesson
In multi-agent systems with external tool integrations (MCP), never provide tools with direct access to raw transport clients. All actions must converge into a durable, audited gateway that enforces centralized safety, rate limits, and idempotency guarantees.

## Related code
- `src/domain/send-ledger.ts`
- `src/domain/send-intent-service.ts`
- `src/mcp/tools/whatsapp-chat-initiate.ts`
- `src/domain/human-rate-limiter.ts`

## Related tests
- `tests/outbound-gate.test.ts`
- `tests/send-ledger.test.ts`
- `tests/diagnostics-integration.test.ts`

## Status
Resolved
