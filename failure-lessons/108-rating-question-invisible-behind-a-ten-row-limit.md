# FL-108: An Older Rating Question Hidden Behind a Ten-Row Limit

- **Origin PR:** #1038
- **Merged commit:** `f966330`
- **Failure Class:** Query Bound / Invariant Enforcement
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/domain/approval-rounds-store.ts`

## Context
One rating question per chat is the rule. `unratedForChat` lists the approved deliverables that have not been rated yet, and both the route that decides whether a second question may go out and the reader that attaches the customer's answer to a deliverable use that list.

## What happened
`unratedForChat` returned only the ten most recently updated unrated deliverables. With more than ten approved and unrated deliverables in one chat, a question still out on an older one was not in the list, so the route believed the chat was clear and let a second question go out. The reply reader, working from the same truncated list, could then pin the customer's answer on the wrong deliverable.

## Observable symptom
Two rating questions out in one chat, and an answer recorded against a deliverable the customer was not answering about.

## Impact
The customer's rating lands on the wrong piece of work, which corrupts the record the owner relies on, and the customer is asked twice in the same conversation.

## Incorrect assumption
That a recency limit is a safe way to bound a list used to enforce a rule. Ten was chosen for display economy, and the same query was reused to answer a question about all deliverables.

## Root cause
Confirmed: `LIMIT 10` in `unratedForChat`, with the guard and the reader both built on its result.

## Why the architecture allowed it
One store method served two purposes: a list for the UI and the input to an invariant. A bound that is harmless for a display is a correctness bug for a guard.

## Fix
1. The `LIMIT 10` is removed, so `unratedForChat` returns every approved, unrated deliverable in the chat.
2. The one-question-per-chat guard and the reply reader both see the older question again.

## Verification
`tests/approval-rounds-routes.test.ts` gains 21 lines: an older deliverable with a question out, behind eleven newer unrated ones, still blocks a second question. The PR records that it fails without the change.

## Prevention rule
A list that feeds an invariant is never truncated. Bounds belong to the display, and a guard reads the whole set it is guarding.

## Reusable lesson
Truncating a query is a decision about what the caller can see, and any caller using it to enforce a rule will enforce the rule on the visible page only. The bug is invisible until the eleventh row exists.

## Related code
- `src/domain/approval-rounds-store.ts`

## Related tests
- `tests/approval-rounds-routes.test.ts`

## Status
Resolved
