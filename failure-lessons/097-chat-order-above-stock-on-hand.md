# FL-097: Confirming an In-Chat Order Above the Stock on Hand

- **Origin PR:** #1134
- **Merged commit:** `ead7408`
- **Failure Class:** Inventory / Invariant Enforcement
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/sales/chat-order-capture.ts`

## Context
In-chat order capture (#945) records a cash-on-delivery order from a conversation. Stock is not reserved by that flow, and the owner fulfils the order afterwards.

## What happened
The capture checked only that an item had *some* stock, never how much. A customer could order 20 of an item with 2 on hand, walk through the summary and the yes, and the final address step checked neither stock nor quantity. The result was an order the owner could not fill, created after the customer had been told it was recorded.

## Observable symptom
A recorded order whose quantity exceeds the stock on hand, with the customer already told it exists and the owner notified.

## Impact
The customer is promised goods that do not exist, the owner either short-delivers or refunds, and the trust cost lands on the conversation rather than on any error log.

## Incorrect assumption
That availability is a boolean. For a quantity-bearing order the invariant is not "in stock" but "at most this many", and it has to hold at every step that can change the quantity, including the last one before the record is written.

## Root cause
Confirmed: `MAX_QUANTITY` capped the customer's number but nothing compared it to `stockCount`, and the address step trusted the earlier summary instead of reading the catalog again.

## Why the architecture allowed it
The catalog row is read once when the item is chosen, and the flow treats the summary as the source of truth afterwards. Between the summary and the record, stock can change and the customer can restate a quantity, so the only correct place to check is immediately before the write.

## Fix
1. `mostOf(item)` is the ceiling for a capture: `min(MAX_QUANTITY, stockCount)`, floored at zero.
2. The cap applies when the request names a quantity, at the quantity step, on the yes, and again on the fresh catalog row read immediately before the order is recorded.
3. Asking for too many does not end the capture: the customer is told the exact count available, in both languages, and asked for a number within it.

## Verification
`tests/chat-order-capture.test.ts` gains 65 lines covering the quantity named in the first message, the quantity step, the yes, and the stale-stock case where the fresh row is smaller than the summary.

## Prevention rule
A quantity-bearing flow re-reads the quantity's ceiling immediately before it writes, and every earlier step is a convenience that must not be trusted as the check.

## Reusable lesson
An availability check answers "may this happen at all"; an order needs "how many may happen", and that number belongs to the moment of the write, not to the moment of the summary the customer saw.

## Related code
- `src/sales/chat-order-capture.ts`

## Related tests
- `tests/chat-order-capture.test.ts`

## Status
Resolved
