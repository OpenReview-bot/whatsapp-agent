# FL-119: An Empty List Printed as "No Budget Policies Are Set"

- **Origin PR:** #983
- **Merged commit:** `9a8de53`
- **Failure Class:** Absent vs Empty / Honest API
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/server/owner-limits-routes.ts`

## Context
`GET /api/owner/limits` feeds the owner's operating limits panel. The budgets it returns come from a budget store and a usage ledger, either of which may not be wired in a given runtime.

## What happened
When the budget store or the usage ledger was not wired, the route returned `budgets: []`. The panel read an empty list and printed "No budget policies are set", which is a claim about the owner's configuration that the server never established.

## Observable symptom
A panel that states the owner has no budget policies when the server could not read the budget store at all.

## Impact
The owner is told a fact about their own settings that nobody checked. An owner who believes they have no limits set will not go looking for the ones that exist, and the panel gives no hint that the source was missing.

## Incorrect assumption
That an empty result and an unavailable source are the same value. One is a finding, the other is the absence of a finding, and a list cannot express the difference.

## Root cause
Confirmed: `src/server/owner-limits-routes.ts` collapsed "not wired" into an empty array, and the panel had no other signal to render.

## Why the architecture allowed it
The response contract had a list and nothing else, so the only way to say "unavailable" was to say "none". The UI then had to interpret an empty list as a fact.

## Fix
1. Unavailable budget standing is `null`, never an empty list, in `src/domain/operating-limits.ts` and the route.
2. `ui/src/api/types.ts` and `ui/src/api/response-contracts.ts` carry the nullable shape, and `ui/src/components/OperatingLimitsPanel.tsx` renders the unavailable state instead of the "none set" copy.

## Verification
`tests/operating-limits.test.ts` gains 8 lines for the null standing, and `ui/tests/operating-limits-ssr.test.mjs` gains 8 lines for the rendered unavailable state.

## Prevention rule
An unavailable source is `null` in the contract, an empty result is an empty collection, and the UI says which one it is showing.

## Reusable lesson
Collapsing "could not read" into "there is none" turns a failure into a statement about the user's own configuration. A contract that cannot express unavailability will always end up lying in the empty case.

## Related code
- `src/server/owner-limits-routes.ts`
- `src/domain/operating-limits.ts`
- `ui/src/components/OperatingLimitsPanel.tsx`

## Related tests
- `tests/operating-limits.test.ts`
- `ui/tests/operating-limits-ssr.test.mjs`

## Status
Resolved
