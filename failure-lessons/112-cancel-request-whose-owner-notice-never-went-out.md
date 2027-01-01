# FL-112: A Cancel Request the Owner Was Never Told About

- **Origin PR:** #1034
- **Merged commit:** `7bdcb5d`
- **Failure Class:** Delivery Guarantee / Missing Sweep
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/sales/order-cancellation.ts`

## Context
When a customer asks to cancel an order, the lane saves the request and raises a notice to the owner, who decides. The lane is behind `WA_ORDER_CANCELLATION_REQUESTS=1` with a notice store.

## What happened
If raising the notice failed, because the notice store was down or the process crashed between saving the request and raising the notice, the request stayed pending with no notice. The notice was raised only when the customer asked to cancel again, so a customer who asked once and waited produced a request the owner never heard about.

## Observable symptom
A pending cancel request in the store with no notice to the owner, and a customer waiting for a reply that will not come.

## Impact
The request exists but nobody acts on it, and the only retry trigger is the customer repeating themselves. The customer is left believing their cancellation was heard.

## Incorrect assumption
That saving the request and raising the notice are one action. They are two writes to two systems, and a failure between them leaves a record with no consequence.

## Root cause
Confirmed: nothing ever re-examined pending requests for a missing notice; the only path to the notice ran from the customer's next message.

## Why the architecture allowed it
The lane treated the request save as the event and the notice as a side effect of that same turn. There was no durable statement of "this request still needs its notice", so nothing could be swept.

## Fix
1. While the cancellation lane is on, the runtime raises the missed notices at startup and every five minutes.
2. A sweep stops at the first failure and leaves the rest for the next one, so a failing store does not burn the whole batch.
3. The notice key is the same one the lane uses, so a notice is never raised twice.

## Verification
`tests/order-cancellation-sweep.test.ts` (new, 47 lines) covers the missed notice, the stop-on-first-failure behaviour and the no-double-notice key.

## Prevention rule
When one turn performs two writes that must both happen, a sweep re-derives the second from the first, is idempotent by key, and runs at startup as well as on a schedule.

## Reusable lesson
A side effect that only a user action can retrigger is not guaranteed at all: the person affected is the one who has to ask twice. Durable work is swept, and the key that makes the sweep safe is the same key the original path used.

## Related code
- `src/sales/order-cancellation.ts`
- `src/sales/order-cancellation-store.ts`
- `src/agent/capabilities-api.ts`

## Related tests
- `tests/order-cancellation-sweep.test.ts`

## Status
Resolved
