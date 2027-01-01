# FL-134: A Mirror Staging Failure That Swallowed the Catalog Events

- **Origin PR:** #828
- **Merged commit:** `e044719`
- **Failure Class:** Side Effect Ordering / Partial Failure
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/agent/inbound-message-handler.ts`

## Context
For a live inbound message, the handler first calls `saveInboundMessageWithJob`, which commits the message and its reply job in one transaction. It then stages the Chatwoot mirror: location pin, contact cards, live-location start or update, and media bytes. Finally it emits the `message.received` and `contact.created` catalog events.

## What happened
The staging calls write to the Chatwoot outbox with no catch. If one threw, the error left the handler, and the catalog emissions for that message were skipped. The reply job survived because recovery re-drives it, but recovery does not re-emit catalog events.

## Observable symptom
A message stored, a reply produced, and no `message.received` event, whenever the mirror staging failed.

## Impact
The mirror is a convenience; the catalog is the record. A failure in the optional path silently removed the durable event, and nothing that retries the reply would restore it.

## Incorrect assumption
That a failure in a later step stops the whole handler safely. It stops the handler after the durable part succeeded, which is the worst place to stop: the work exists and the notification of it does not.

## Root cause
Confirmed: the staging calls were uncaught, and they ran before the emissions.

## Why the architecture allowed it
The handler is a straight line: save, mirror, emit. Nothing separated the steps that must happen from the steps that are best effort, so one exception ended both.

## Fix
1. The staging calls are caught, so a mirror failure is logged and the handler continues.
2. The catalog emissions run for the message regardless of the staging outcome.
3. `tests/inbound-chatwoot-stage-failure.test.ts` (new, 87 lines) covers the failing staging path and asserts the emissions still happen.

## Verification
`tests/inbound-chatwoot-stage-failure.test.ts` covers the failure and the surviving events.

## Prevention rule
Steps that are best effort are caught individually, and they never sit between a durable write and the notification that depends on it.

## Reusable lesson
Ordering decides what a failure costs. Put the optional work after the durable work and the notification, or catch it, so a convenience breaking cannot erase a record.

## Related code
- `src/agent/inbound-message-handler.ts`

## Related tests
- `tests/inbound-chatwoot-stage-failure.test.ts`

## Status
Resolved
