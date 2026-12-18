# FL-067: Non-Idempotent Automation Retries & Ephemeral Identifier Collision

## Context
Scheduled automated nudges, executive follow-ups, daily briefings, and send ledger idempotency (`src/agent/executive-followup.ts`, `src/domain/send-ledger.ts`, `src/agent/turn-coordinator.ts`). Tracked in PR #344, #367, #371 and Issues #254, #300, #303.

Additional evidence: #344 `d9e9e67a` gave every executive send a logical id so a retry could not send twice, and #480 added route-level idempotency receipts (`docs/runbooks/idempotency.md`) so a repeated keyed write cannot repeat its effect.

## What happened
Automated executive routines (e.g. employee nudges, escalation alerts, daily digests, conflict warnings) used ephemeral random UUIDs for their `sourceId` on every dispatch attempt. If the process crashed, timed out, or restarted immediately after dispatching a message to WhatsApp but before committing the updated follow-up state to disk, the subsequent scheduler tick triggered the same routine again with a fresh random UUID. Because the send ledger keyed deduplication by `sourceId`, it treated the retry as a brand new message, causing repeated nudges and reminders to be dispatched to employees. Furthermore, under approval mode, follow-up tracking failed to verify whether a draft send had actually succeeded or was in a retry chain, triggering premature nudges for messages the recipient never received.

## Observable symptom
- Employees received duplicate or triplicate reminder messages after transient server restarts or network hiccups.
- Executive follow-up state machines fell out of sync with actual WhatsApp network deliveries.
- Premature escalation alerts sent to the CEO about tasks whose initial command was still failing or in flight.

## Impact
- Harassment of staff members with redundant, repeated automated messages.
- False escalation alerts triggered to leadership.

## Incorrect assumption
1. Assuming random UUIDs are suitable identifiers for stateful, repeatable automated tasks.
2. Assuming in-memory process stability guarantees that send dispatches and state commits are atomic.

## Root cause
- **Confirmed**: Lack of deterministic, content-addressable logical IDs for automated scheduled messages, allowing retries to bypass send ledger idempotency checks.

## Why the architecture allowed it
The send ledger supported idempotent deduplication via `sourceId`, but calling systems generated ad-hoc `crypto.randomUUID()` values rather than deterministic keys.

## Fix
1. **Deterministic Logical Send IDs (`src/agent/executive-followup.ts`)**: Automated dispatches must use deterministic, content-addressable IDs encoding scope, entity, and sequence:
   - `nudge:<chatJid>:<taskId>:<attemptNumber>`
   - `digest:<slot>:<ceoChatJid>`
   - `checkin:<chatJid>:<taskId>`
2. **Idempotent Ledger Deduplication (`src/domain/send-ledger.ts`)**: If a retry fires with an identical logical ID, `SendLedger` detects the existing intent and reuses it without re-transmitting to WhatsApp.
3. **Retry-Chain Verification (`src/agent/turn-coordinator.ts`)**: Approval-mode tracking inspects the draft's retry chain. Tracking begins only if at least one send succeeded; if the latest retry failed or is still in flight, follow-up scheduling waits.

## Verification
Verified with automated regression tests:
- `tests/executive-followup-idempotency.test.ts`: proves that simulating crash recovery with identical logical IDs does not result in duplicate network sends.
- `tests/send-ledger-logical-id.test.ts`: validates logical key formatting and deduplication across process boundaries.
- Clean execution: `bun test tests/executive-followup-idempotency.test.ts`.

## Prevention rule
Every automated, scheduled, or retryable outbound message MUST use a deterministic, content-addressable logical ID (`<action>:<scope>:<entity>:<sequence>`). Generating random UUIDs for automated dispatches is prohibited. Re-executions with the same logical ID must deduplicate transparently in the send ledger.

## Reusable lesson
Distributed and event-driven automation must treat idempotency keys as first-class domain entities. State machines that fire network side effects must derive their operation keys from domain state rather than generating random tokens.

## Related code
- `src/agent/executive-followup.ts`
- `src/domain/send-ledger.ts`
- `src/agent/turn-coordinator.ts`

## Related tests
- `tests/executive-followup-idempotency.test.ts`
- `tests/send-ledger-logical-id.test.ts`

## Status
Resolved
