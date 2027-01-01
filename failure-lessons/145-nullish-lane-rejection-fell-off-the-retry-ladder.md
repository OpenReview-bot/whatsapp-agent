# FL-145: A Nullish Lane Rejection Lost Its Automatic Retry

- **Origin PR:** #728
- **Merged commit:** `739a0a0`
- **Failure Class:** Null Handling / Retry Classification
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/transport/meta-cloud-api.ts`

## Context
A webhook is dispatched to more than one lane. After #717, the dispatcher classifies the outcome: a permanent failure versus a rejection that should stay on the retry ladder.

## What happened
When one lane failed permanently and another rejected with `null` or `undefined`, the dispatcher read the reasons first and fell back to the permanent error, so the archive row lost its automatic retry. The write-only duplicate-contact tests also only checked that seeded dossier values were missing, so an empty `facts: []` field could slip through.

## Observable symptom
An archive row that stops retrying because a different lane's failure was permanent, even though the lane in question rejected without a reason.

## Impact
The webhook is neither processed nor retried, and the loss is silent: the row exists, it simply never comes back. A permanent failure in one lane takes down the retry for another.

## Incorrect assumption
That a rejection without a reason can be classified by looking at reasons. A missing reason is not a permanent one, and reading the list before the outcome makes absence mean "permanent".

## Root cause
Confirmed: the dispatcher picked the reason before the outcome, so a nullish rejection inherited the permanent classification.

## Why the architecture allowed it
The outcome and its reason were handled as one value, so a rejection that carried no reason had no way to state its own class.

## Fix
1. The dispatcher picks the rejected outcome before reading its reason, so any non-permanent rejection, nullish included, stays on the retry ladder.
2. `tests/inbound-archive.test.ts` gains 20 lines for the nullish rejection.
3. `tests/crm/v1-hardening.test.ts` gains 10 lines so an empty `facts: []` cannot pass a test that only looks for missing seeded values.

## Verification
`tests/inbound-archive.test.ts` covers the nullish lane beside a permanent one.

## Prevention rule
Classification reads the outcome before the reason, and an absent reason never defaults to the permanent class; a test asserts the empty value, not only the missing one.

## Reusable lesson
Order of inspection decides meaning when a value can be absent. And a test that checks for missing seeded data passes for an empty collection, which is a different bug wearing the same shape.

## Related code
- `src/transport/meta-cloud-api.ts`

## Related tests
- `tests/inbound-archive.test.ts`
- `tests/crm/v1-hardening.test.ts`

## Status
Resolved
