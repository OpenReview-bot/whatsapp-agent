# FL-126: A Repeat Breach Opened a Second Incident Because the First Was Older Than the Cache

- **Origin PR:** #893
- **Merged commit:** `8b1a14a`
- **Failure Class:** Cache as Truth / Duplicate Record
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/ai/budget-policy-store.ts`

## Context
`BudgetPolicyStore` tracks budget incidents. Since #750 those rows survive restarts, so an incident can be older than the process that reads it.

## What happened
The store loaded only the newest 1,000 incidents into memory, and the open-incident match looked only there. An older open incident could not be found, so a repeat breach of the same policy opened a second open row, and resolving the old one answered not found, which the owner route surfaced as a 404.

## Observable symptom
Two open incidents for the same policy, and a resolve that returns 404 for an incident the owner can see in the list.

## Impact
The budget state the panel reads is wrong in both directions: a breach counted twice, and a live incident the API denies exists. On a durable store, the window made a permanent record behave like a volatile one.

## Incorrect assumption
That the in-memory window is the store. It is a cache of the most recent rows, and once rows persist across restarts the cache stops being a complete view of anything.

## Root cause
Confirmed: dedupe and resolve were answered from the cache only, and the cache is bounded at 1,000 rows.

## Why the architecture allowed it
The cache was introduced when incidents were in-memory and the window was the whole store. Durability changed the meaning of the bound and nothing revisited the readers that depended on it.

## Fix
1. Dedupe and resolve fall back to the `budget_incidents` table when the cache misses.
2. A repeat breach updates the existing open incident however old it is, resolve finds it by id, and the open-incident list that feeds budget state shows it.

## Verification
`tests/budget-durability.test.ts` gains 31 lines covering the older open incident, the repeat breach and the resolve.

## Prevention rule
A cache never answers a question about the whole store; any lookup that can miss falls back to the durable source, and the bound is documented where the reader can see it.

## Reusable lesson
When data becomes durable, every reader that was written against a bounded in-memory set silently becomes wrong. The bug appears only for records older than the bound, which is exactly the population a durable store exists for.

## Related code
- `src/ai/budget-policy-store.ts`

## Related tests
- `tests/budget-durability.test.ts`

## Status
Resolved
