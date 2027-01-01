# FL-113: "Cancel My Order 7" Recorded Against the Chat's Latest Order

- **Origin PR:** #1033
- **Merged commit:** `cb44db8`
- **Failure Class:** Input Parsing / Wrong Record
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/sales/order-cancellation.ts`

## Context
The order cancellation lane (#998) reads a customer's cancel ask and records a cancel request against an order. It answers only when it is confident which order the customer means.

## What happened
Three gaps. A cancel ask naming a one-digit order ("cancel my order 7") or Arabic-Indic digits ("الغي الطلب ١٢") fell back to the chat's latest order and recorded a cancel request for it, because only two or more ASCII digits counted as a named order. "I want to cancel a subscription" and "cancel an appointment" recorded an order cancel, because the other-subject guard accepted only "my", "the" and "this". And a dry-run preview of an order the owner had already approved or rejected showed the pending reply, while a live turn showed the decided one.

## Observable symptom
A cancellation recorded against an order the customer did not name, a subscription or appointment request recorded as an order cancel, and a preview that disagrees with what the live turn would say.

## Impact
The wrong order is cancelled, which is a real loss of goods and money, and the preview misleads whoever is testing the lane into trusting a reply the product will not send.

## Incorrect assumption
That an unreadable number is the same as no number. The lane's fallback to the chat's latest order was written for a customer who named nothing, and it also caught customers who named something the parser could not read.

## Root cause
Confirmed: the digit test accepted only two or more ASCII digits, the other-subject guard had a three-word allowlist, and the preview path was built separately from the live path.

## Why the architecture allowed it
The lane decided between "named an order" and "named nothing" with a narrow pattern, so every unhandled spelling landed in the second branch, which had a destructive default.

## Fix
1. A cancel ask with any digit the lane could not read as an order number gets no answer from the lane, the same as two or more ASCII digits already did, which covers one digit and Arabic-Indic digits.
2. The other-subject guard accepts "a", "an" and the wider article set, so a subscription or an appointment is not read as an order.
3. The dry-run preview and the live turn share the same decision path, so a decided order previews the decided reply.

## Verification
`tests/order-cancellation.test.ts` gains 17 lines covering the three cases, one of which fails without the change.

## Prevention rule
A fallback to "the most recent record" is taken only when the request named nothing at all, and any input the parser cannot read produces no answer rather than the destructive default.

## Reusable lesson
When a lane can act on a record the customer did not name, every parsing gap becomes a wrong action. Refusing an unreadable reference costs one question; guessing costs the wrong order.

## Related code
- `src/sales/order-cancellation.ts`

## Related tests
- `tests/order-cancellation.test.ts`

## Status
Resolved
