# FL-080: Truncating a Candidate Set Before Applying Filters

## Context
Queries that answer "which of these" over a growing table: broadcast audience selection in `src/domain/broadcast-store.ts`, the executive digest and nudge scan in `src/agent/team-coordinator/executive/followup-autopilot.ts`, and the listing limits in `src/server/broadcast-routes.ts`. Mined from PR #148 (issue #134), PR #425 (closes #302, landed `af7da7d`) and PR #147 (issue #135).

## What happened
Three shapes of the same mistake.

`findEligibleAudience` filtered over the 500 most recent candidate rows. Stage, agent-mode, activity and text filters ran in JavaScript after `ORDER BY last_timestamp DESC LIMIT 500`, so in any workspace with more than 500 previously connected chats, eligible older contacts silently disappeared from audiences.

`maybeSendDailyDigest` built every digest from `listFollowUpThreads(50)`, an `ORDER BY updated_at DESC LIMIT 50` over all statuses. The fix replaced the capped list with a due query and a real window:

```ts
+/** #302: with no previous digest recorded, the first one reports the last day. */
+const DIGEST_WINDOW_FALLBACK_MS = 24 * 60 * 60_000;
+          // #302: the due query replaces the capped "50 newest rows" list, which hid older due work.
+          const threads = this.deps.store.listDueFollowUps(nowMs);
+    // #302: report only what changed since the previous digest, and only what still waits on the CEO.
+    const windowStart = settings.lastDigestAt ?? nowMs - DIGEST_WINDOW_FALLBACK_MS;
+    const { completed, open } = this.deps.store.listDigestWindow(windowStart, nowMs);
```

`GET /api/broadcasts` accepted any finite number as `limit`. `Math.min(Math.max(1, 1.5), 200)` stays `1.5`, so a fractional limit reached SQLite's bound `LIMIT` and returned a `datatype mismatch` internal error instead of a client error.

## Observable symptom
Contacts that exist and qualify but never receive a campaign. A digest that repeats the same stale items every day and omits recent work. A 500 from a route that should answer 400.

## Impact
Silent under-delivery on the highest-stakes surface in the product: an audience that quietly loses its older members sends to fewer people with no error anywhere. The digest case trained the owner to ignore the digest, which is worse than not sending it.

## Incorrect assumption
That a scan limit and a result limit are the same number, and that clamping a numeric parameter enforces its type.

## Root cause
Confirmed: the candidate scan limit was conflated with the result limit, so SQL truncated the population before any predicate was evaluated. The digest carried a second defect on top, no record of when the last digest went out, so its window was re-derived from a capped list every run.

## Why the architecture allowed it
The store helpers were written for interactive listing, where a cap is harmless, and reused for population queries where it changes the answer. Filtering in JavaScript was the convenient path because the predicates were already written there, which hid the fact that the rows had been cut before they ran.

## Fix
1. Every SQLite-compatible predicate now runs before any LIMIT in `findEligibleAudience`: prior inbound existence, minimum message count, opt-out exclusion, explicit stage and activity filters.
2. The digest records `last_digest_at`, reports completions after it inside a real time window through `listDigestWindow`, and the nudge loop reads `listDueFollowUps` instead of the newest 50 rows, so an older due thread is still nudged.
3. `parseLimitParam` in `src/server/broadcast-routes.ts` requires a positive integer and returns a JSON 400 otherwise, shared by the list and audience routes.

## Verification
- `bun test --parallel tests/broadcast-adversarial.test.ts tests/team-coordinator/followup-autopilot-digest-window.test.ts`
- Reproduction from issue #302, re-run on the fixed tree: create a completion 30 days old plus 60 newer threads, then assert the digest no longer lists the old completion and the older due thread is nudged (the baseline reported `nudged=0`).
- Reproduction from issue #134: seed more than 500 newer chats with one older eligible contact and assert the older contact is present in the audience.

## Prevention rule
Apply every predicate inside the query that selects the population, and treat a scan limit as a separate, larger bound than the result limit; never slice a candidate set and then filter it in application code.

## Reusable lesson
A LIMIT before a filter is a silent correctness bug, not a performance tuning choice. When a helper written for paging is reused to answer "who qualifies", the cap becomes part of the business rule and the loss is invisible.

## Related code
- `src/domain/broadcast-store.ts` (`findEligibleAudience`, `listDueFollowUps`, `listDigestWindow`)
- `src/agent/team-coordinator/executive/followup-autopilot.ts` (`DIGEST_WINDOW_FALLBACK_MS`)
- `src/server/broadcast-routes.ts` (`parseLimitParam`)

## Related tests
- `tests/broadcast-adversarial.test.ts`
- `tests/team-coordinator/followup-autopilot-digest-window.test.ts`

## Status
Resolved
