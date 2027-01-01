# FL-104: Every Webhook Item Price Saved 100 Times Too High

- **Origin PR:** #1066
- **Merged commit:** `ac32114`
- **Failure Class:** Unit Mismatch / Money
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/sales/store-webhooks.ts`

## Context
Store webhooks deliver order items that the intake stages before the drain writes them into the orders store. The staged shape carries a `priceCents` field, and the shared price parser `parseFeedPriceToCents(value, key)` decides whether a number is major units or minor units by looking at the key name.

## What happened
The drain called `parseFeedPriceToCents(value, 'priceCents')`. The parser counts only a snake-case `_cents` key as minor units, so a camelCase `priceCents` was read as major units and multiplied by 100. A 99.95 EGP item was saved as 9,995.00. A generic payload sending `totalCents` had the same problem on the order total.

## Observable symptom
Order totals and item prices exactly 100 times the store's own figures, with every other field correct.

## Impact
Money, and it is wrong in the direction that looks like a windfall until the owner reconciles. An owner acting on those numbers overcharges a customer or misreads their takings, and the error is systematic rather than occasional.

## Incorrect assumption
That the field name in the staged shape is a key the parser recognises. The parser's rule is about snake-case spelling, and the caller passed a name it does not match.

## Root cause
Confirmed: `src/sales/store-webhooks.ts` passed the camelCase field name to a parser whose minor-unit test is `_cents`, so the minor-unit branch was never taken.

## Why the architecture allowed it
The parser infers units from a string rather than receiving them. Any caller can spell the key in a way the inference does not expect, and the failure is silent because both branches return a number.

## Fix
1. `priceCents` and `totalCents` are read with the snake-case key, so the parser takes the minor-unit branch.
2. The Nuvemshop test now asserts the saved item price, and a new test sends camelCase cents through intake and drain. Both fail without the change.

## Verification
`tests/store-webhooks-orders.test.ts` gains 15 lines, and the PR records that both tests fail without the change.

## Prevention rule
A parser that infers units from a field name is called with the spelling its rule recognises, and any path that writes money asserts the stored number against a known input.

## Reusable lesson
A silent unit mismatch is a factor, not a glitch: it multiplies every value on that path. When money is parsed by name rather than by declared unit, the test that would have caught it is the one asserting the stored amount, not the one asserting success.

## Related code
- `src/sales/store-webhooks.ts`

## Related tests
- `tests/store-webhooks-orders.test.ts`

## Status
Resolved
