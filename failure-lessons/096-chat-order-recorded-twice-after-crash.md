# FL-096: An In-Chat Order Lost on a Crash and Recorded Twice on a Retry

- **Origin PR:** #1135
- **Merged commit:** `b508aeb`
- **Failure Class:** State Transition / Idempotency
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/sales/chat-order-lane.ts`

## Context
In-chat order capture (#945) walks a customer through one catalog item, a quantity, a summary, an exact yes, then a name and an address, and records a cash-on-delivery order the owner fulfils.

## What happened
Finishing the capture did the two things in the wrong order: it cleared the capture first and then recorded the order under a number drawn from `randomBytes`. A crash between the two steps lost the order silently, because the address turn alone does not start a capture again, so the customer had been told their order was recorded and nothing existed. The opposite failure came from a retry after recording: the same capture finished twice, produced a second random number, and recorded a second order with a second owner notice.

## Observable symptom
Either an order the customer was told about that does not exist, or the owner receiving the same order twice with two different numbers.

## Impact
A cash-on-delivery order is a commitment to deliver and collect money. Losing one is a customer who paid attention and got nothing; duplicating one is a double delivery or a confused owner, and both arrive with no error anywhere.

## Incorrect assumption
That the number identifies the order rather than the capture. A random number per attempt makes every retry a new order, and clearing before writing makes the window between the two steps unrecoverable.

## Root cause
Confirmed: the write and the state clear were ordered clear-then-write, and the order number was generated per call instead of derived from the capture. Neither step was idempotent, so a crash and a retry produced opposite failures from the same code.

## Why the architecture allowed it
The capture store and the orders store are separate, and the lane treated "the capture ended" as the same event as "the order exists". Nothing tied the order to the capture that produced it, so the orders store had no way to recognise a second attempt.

## Fix
1. The order number comes from the capture itself (brand, chat and when the capture started) through `createHash`, still in the `WA-<time>-<4 hex>` shape the customer sees, so finishing the same capture twice yields the same number.
2. The orders store keeps one order per number, so recording the same capture again finds the order it already wrote.
3. The lane writes the order before it clears the capture, so a crash between the two leaves the capture to be finished again rather than dropped.
4. The address and the owner notice are written only when the order is new, so a retry does not notify the owner twice.

## Verification
`tests/chat-order-once.test.ts` (new, 81 lines) finishes one capture twice and asserts one order, one address and one notice, and covers the crash between the write and the clear.

## Prevention rule
When a multi-step capture ends in a durable record, derive the record's identity from the capture and write the record before clearing the capture. Prefer an atomic transaction or independently idempotent side effects (e.g., address persistence) rather than conditioning every side effect solely on record creation, so a crash after the insert cannot permanently skip incomplete side effects on retry.

## Reusable lesson
A retry is not an error path, it is a normal path, and it arrives exactly when the previous attempt is least certain. Any handler that both writes a record and clears the state that produced it must be idempotent in the write and ordered write-first.

## Related code
- `src/sales/chat-order-lane.ts`
- `src/sales/chat-order-record.ts`
- `src/sales/chat-order-capture-store.ts`

## Related tests
- `tests/chat-order-once.test.ts`
- `tests/chat-order-capture.test.ts`

## Status
Resolved
