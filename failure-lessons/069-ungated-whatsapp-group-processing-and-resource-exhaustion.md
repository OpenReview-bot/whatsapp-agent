# FL-069: Ungated WhatsApp Group Processing & Resource Exhaustion

## Context
Inbound message webhook ingestion, queue scheduling, and group chat reply behavior (`src/agent/group-reply-gate.ts`, `src/agent/conversation-coordinator.ts`, `src/server/api.ts`). Tracked in PR #370 and Issue #292.

Additional evidence: #370 `10d87290` added `src/agent/group-chime-in-gate.ts`, a per-group rule evaluated before any model runs, and #376 `8b903962` held sensitive group replies (a correction, taking a side) for the owner as a draft instead of posting them.

## What happened
Whenever the connected WhatsApp account belonged to a group chat (family group, community group, vendor channel), every single incoming message from any participant automatically created an inbound background job, fetched conversation context, and triggered a full LLM autopilot turn. The only mechanism controlling group replies was a single prompt suggestion asking the model whether it should speak or stay quiet. In active groups with hundreds of daily messages, the agent consumed thousands of LLM API calls and frequently interjected unprompted or interrupted human conversations.

## Observable symptom
- Bot unexpectedly interjected into active group conversations where it was not addressed.
- Massive, runaway API token bills and rate-limit exhaustion triggered by high-volume third-party group chats.
- Inbound queue congestion delaying 1-on-1 customer inquiries while the bot processed irrelevant group banter.

## Impact
- Severe financial waste (unbounded LLM spend on non-customer group chats).
- Degraded service quality for paying customers whose direct messages were queued behind group processing.
- Unwanted bot spam causing users to eject the connected number from groups.

## Incorrect assumption
1. Assuming prompt guidance is an adequate gate for deciding whether an LLM should process a message.
2. Assuming all chat types (direct message vs. group chat) have equivalent default engagement policies.

## Root cause
- **Confirmed**: Executing expensive, stateful LLM inference before applying cheap, deterministic pre-ingress filters on group chats.

## Why the architecture allowed it
The webhook handler treated group JIDs (`@g.us`) identically to direct contact JIDs (`@s.whatsapp.net`), passing all incoming events straight to the LLM turn coordinator.

## Fix
1. **Deterministic Group Reply Gate (`src/agent/group-reply-gate.ts`)**: Built a zero-cost deterministic gate that executes before any database query or model invocation.
2. **Explicit Per-Group Policy**: Each group has a configurable rule selectable in the dashboard header or via API (`POST /api/chats/:chatId/group-policy`):
   - `mentions_only`: Only messages explicitly mentioning or tagging the bot's JID/number trigger an inbound job.
   - `never`: Complete silence; messages are ignored at the socket level.
   - `always`: Standard turn processing (reserved for dedicated bot command groups).
3. **Pre-Job Drop**: If the gate evaluates to ignore, no inbound job is created, no history is fetched, and zero LLM tokens are consumed.

## Verification
Verified with automated regression tests:
- `tests/group-reply-gate.test.ts`: tests filtering of non-mention group messages, explicit `@bot` mentions, and direct messages.
- `tests/group-policy.test.ts`: verifies API endpoint and database persistence of per-group policies.
- Clean execution: `bun test tests/group-reply-gate.test.ts`.

## Prevention rule
In group messaging environments, never invoke LLM models or enqueue heavy asynchronous turn jobs without first passing through a deterministic pre-ingress filter (`GroupReplyGate`). Group messages must default to `mentions_only` or `never` unless an explicit group policy permits broader processing.

## Reusable lesson
Never delegate ingress filtering to generative models. Always filter high-volume incoming streams (groups, public channels, webhooks) with fast, deterministic rules before committing computational, database, or LLM resources.

## Related code
- `src/agent/group-reply-gate.ts`
- `src/agent/conversation-coordinator.ts`
- `src/server/api.ts`

## Related tests
- `tests/group-reply-gate.test.ts`
- `tests/group-policy.test.ts`

## Status
Resolved
