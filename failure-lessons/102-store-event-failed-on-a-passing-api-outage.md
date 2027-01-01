# FL-102: A Store Event Marked Failed by an Outage That Would Have Passed

- **Origin PR:** #1077
- **Merged commit:** `8e3e48e`
- **Failure Class:** Retry / Transient Failure Handling
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/sales/store-webhooks.ts`

## Context
A store webhook (Nuvemshop/Tiendanube) can arrive carrying only an order id, so the drain fetches the order from the store API before it can stage it. The drain already runs every five minutes.

## What happened
When that fetch met a store API that was down, slow or rate limiting, the event was marked failed and stayed failed until the owner noticed and pressed Retry. The drain runs on a schedule and never looked at the event again. A 429 was recorded as a generic "Store API answered 429" under the unavailable code, so nothing distinguished "try again shortly" from "this will never work".

## Observable symptom
An order sitting in the failed list with the store's own order page showing it exists, and the owner having to press Retry by hand after an outage they may not have noticed.

## Impact
Orders silently stop reaching the owner after a passing outage, which is a lost sale recorded as the owner's fault. The generic code also sends whoever investigates looking for a broken credential when the store was simply busy.

## Incorrect assumption
That any failure is final. A fetch that fails because a third party is briefly unavailable is the definition of a retryable failure, and the drain that would have retried it already existed.

## Root cause
Confirmed: `src/sales/store-webhooks.ts` treated every store API error as terminal, with no per-event attempt state, so the existing five-minute drain had nothing to reconsider.

## Why the architecture allowed it
`store_webhook_events` had one status and no notion of when an event may be tried again. Without a next-attempt time the drain could only see pending or failed, and a failure had no path back.

## Fix
1. Migration 5 adds `attempts` and `next_attempt_at` to `store_webhook_events`.
2. `listPendingEvents` skips events whose next attempt is still ahead, and `deferEvent` records the wait; the existing five-minute drain then retries after 1, 5 and 30 minutes before failing with the reason.
3. `retryStoreEvent` resets both fields, so a manual Retry is the same path as an automatic one.
4. A 429 reads as `store_api_rate_limited` instead of the generic unavailable code.
5. Refused credentials and missing orders still fail at once, because waiting does not fix them.

## Verification
`tests/store-api-credentials.test.ts` gains 27 lines covering the retry ladder, the rate-limit code and the two failures that stay terminal; `tests/sqlite-store-versions.test.ts` moves to the new migration.

## Prevention rule
A fetch from a third party that can be unavailable distinguishes retryable failures from terminal ones, records when the next attempt is due, and reuses the drain that already exists instead of waiting for a human to press Retry.

## Reusable lesson
"Failed" and "not yet" are different states, and collapsing them hands the owner work the system could do. An outage that passes should leave the event pending, not the owner looking for it.

## Related code
- `src/sales/store-webhooks.ts`
- `src/sales/orders-store.ts`
- `src/sales/store-credentials.ts`

## Related tests
- `tests/store-api-credentials.test.ts`
- `tests/sqlite-store-versions.test.ts`

## Status
Resolved
