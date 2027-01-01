# FL-129: Overlapping Join-Policy Runs Took a Group Past Its Hourly Cap

- **Origin PR:** #884
- **Merged commit:** `4e3f807`
- **Failure Class:** Concurrency / Budget Enforcement
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/agent/group-admin-join.ts`

## Context
A group's join policy has a cap, `maxAutoDecisionsPerHour`, counted by `countAutoDecisions`. The policy is evaluated on a refresh poll and again on a join-request event.

## What happened
Two evaluations of the same group could overlap. While the first waited on the transport, its claimed requests had no `decided_at` yet, so `countAutoDecisions` did not count them. The second evaluation read the same remaining budget and could approve other pending requests, taking the group past its cap.

## Observable symptom
More automatic decisions in an hour than the cap allows, more often when a poll and an event coincide.

## Impact
The cap is what stops the agent from acting on a group faster than the owner allowed. Exceeding it is the agent doing more on its own than it was permitted to, which is the exact thing the number exists to bound.

## Incorrect assumption
That counting decisions after they are recorded bounds the decisions in flight. A decision that has been claimed but not yet written is invisible to a count and still spends the budget.

## Root cause
Confirmed: the two entry points could run concurrently for one group, and the budget was read before the earlier run's decisions were recorded.

## Why the architecture allowed it
The cap was enforced by a read at the start of a run, with nothing serialising runs for the same group.

## Fix
1. Evaluations of one group take turns: `src/agent/group-admin-core.ts` and `src/agent/group-admin-join.ts` serialise them, so a later run starts after the earlier run's decisions are recorded.
2. The later run then reads the budget the earlier run actually spent and holds.

## Verification
`tests/group-join-autopolicy.test.ts` gains 25 lines covering the overlapping poll and join-request case.

## Prevention rule
A rate cap is enforced where concurrent runs for the same subject are serialised, or the in-flight work is counted; a read at the start of a run is not enforcement.

## Reusable lesson
Any budget checked before an await is a budget two runs can spend at once. The fix is not a bigger check but a narrower door: one run per group, and the count includes what the previous run decided.

## Related code
- `src/agent/group-admin-join.ts`
- `src/agent/group-admin-core.ts`

## Related tests
- `tests/group-join-autopolicy.test.ts`

## Status
Resolved
