# FL-140: The Only Way Out of an Uncertain Send Was to Send It Again

- **Origin PR:** #754
- **Merged commit:** `01ecbea`
- **Failure Class:** Idempotency / Evidence Before Retry
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/domain/send-intent-service.ts`

## Context
A send can end uncertain: a crash or a socket drop leaves the agent not knowing whether the message reached the customer. AC-20 says that state is resolved from evidence, not by resending.

## What happened
The only way out of an uncertain send was `retryUncertain`, which resent without checking anything. If the first copy had landed, the customer got it twice.

## Observable symptom
A duplicated message after a crash, with the ledger recording one intent and the customer holding two copies.

## Impact
A duplicate is not a small thing in a business conversation: an order confirmation sent twice, a quote sent twice, an owner who looks like they are not paying attention. The state existed precisely because the outcome was unknown, and the only exit assumed it was known and negative.

## Incorrect assumption
That retry is safe because the message might not have arrived. The same reasoning says it might have, and the customer's side is the one that cannot be rolled back.

## Root cause
Confirmed: `retryUncertain` resent unconditionally, and nothing looked for evidence that the send had already arrived.

## Why the architecture allowed it
The ledger recorded the intent and the attempt, but no path turned those into a verdict, so the only available action was to act again.

## Fix
1. `reconcileUncertain` checks the chat for the send's own message: a message from us at or after the attempt start, with five seconds of clock slack, is evidence that it landed.
2. A verdict of "landed" closes the intent; a verdict of "unproven" is the only case that retries.
3. `src/domain/send-ledger.ts` carries the reconciliation, `src/server/api.ts` exposes it, and `src/domain/send-intent-service.ts` uses it in place of the blind retry.

## Verification
`tests/send-reconcile.test.ts` (new, 127 lines) covers the landed, the unproven and the clock-slack cases.

## Prevention rule
An uncertain send is resolved by looking for the message in the chat before anything is resent, and only an unproven verdict may retry.

## Reusable lesson
Retry is safe only for operations whose duplicate is harmless. A message to a person is not one of them, so the state machine needs a third outcome, "check first", and the check has to look at the same place the customer does.

## Related code
- `src/domain/send-intent-service.ts`
- `src/domain/send-ledger.ts`
- `src/server/api.ts`

## Related tests
- `tests/send-reconcile.test.ts`

## Status
Resolved
