# FL-128: Every Webhook Order Lost the Number the Customer Knows

- **Origin PR:** #1063
- **Merged commit:** `3bb0667`
- **Failure Class:** Data Loss in Transit / Identity
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/sales/store-webhooks.ts`

## Context
#943 added `orderNumber` so a status reply can name the number the customer knows: Shopify's `#1001`, Nuvemshop's `number`. Webhook orders are staged by `intakeStoreWebhook` and later written by the drain.

## What happened
The intake stages a trimmed payload, and that trimmed payload carried no order number. The drain re-parses the trimmed payload, so every order that arrived by webhook was saved without its number.

## Observable symptom
"Where is order 1001" never matches by number, and the reply names the long internal id instead.

## Impact
The one identifier the customer and the owner both use is missing from the record, so the conversation cannot resolve the order the customer is asking about. The reply is not wrong, it is unusable.

## Incorrect assumption
That the staged payload is the order. It is a summary written for the drain, and any field the summary drops is lost even though the source had it.

## Root cause
Confirmed: `stagedOrderPayload` did not keep `orderNumber`, and the drain had no other source for it.

## Why the architecture allowed it
The staging step trims the payload to the fields the drain was known to need. Adding a field to the order model did not add it to the staging summary, and nothing checks that the two agree.

## Fix
1. `stagedOrderPayload` keeps `orderNumber`, so a webhook order carries its customer-visible number through intake and drain.
2. `tests/store-webhooks-orders.test.ts` gains 17 lines asserting the saved number.

## Verification
`tests/store-webhooks-orders.test.ts` asserts the number survives the stage-and-drain path.

## Prevention rule
A staging or summarising step that sits between an input and its writer keeps every field the writer needs, and the test asserts the field after the hop rather than at the source.

## Reusable lesson
A trimmed intermediate representation silently discards fields added later. When the model grows, the hop that copies it must grow too, and the only test that catches the gap is the one that reads the value on the far side.

## Related code
- `src/sales/store-webhooks.ts`

## Related tests
- `tests/store-webhooks-orders.test.ts`

## Status
Resolved
