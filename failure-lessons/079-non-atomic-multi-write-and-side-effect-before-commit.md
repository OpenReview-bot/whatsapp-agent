# FL-079: Non-Atomic Multi-Write and Side Effect Before Durable Record

## Context
Write paths that touch more than one row or table and then perform an external effect: campaign creation and dispatch in `src/domain/broadcast-store.ts` and `src/agent/broadcast-orchestrator.ts`, sales stage transitions in `src/sales/stage-machine.ts`, and route level idempotency receipts in `src/domain/idempotency-receipts.ts`. Mined from closed PRs #144 (issue #132), #145 (issue #133), #146 (issue #131), #511 and #490.

## What happened
Four shapes of the same defect.
1. Write-side validation differed from read-side decoding. `createCampaign` inserted the parent row with raw JSON and only ran the decoder afterwards via `getCampaign`, so one unsupported value (a `followUp.triggerOn` the schema rejects) left a persistent row that then broke `listCampaigns` for every campaign.
2. The orchestrator inserted the parent and the recipients in separate store calls, so a recipient write failure left an orphan campaign.
3. `approveCampaign` unconditionally rewrote a running campaign back to `approved`. `activeDispatches` guarded task creation but not the state write, so a repeated approval flipped the status with the dispatch still running, sends then failed the running guard, and finalisation never completed. The existing adversarial test encoded the bug by expecting `approved`.
4. After the transport accepted a message, one try/catch also enclosed receipt persistence, the publish and the history write, so a bookkeeping exception downgraded the recipient to `failed` although the message had been delivered.

## Observable symptom
A campaign that cannot be listed at all because of one bad row. An orphan campaign with no recipients. A campaign stuck in `running` with every recipient marked failed. A delivered message recorded as failed, leaving the operator to infer it was never sent.

## Impact
Silent data loss and wrong operator decisions at scale: a broadcast audience is other people's phones, so a wrong state means messages sent twice or not at all. A mis-recorded delivery also feeds the escalation and follow-up logic that reads those states.

## Incorrect assumption
That a sequence of successful writes is a transaction, and that one catch block can cover both a transport result and local bookkeeping. Neither holds: the writes are independent, and the two failure classes need opposite handling.

## Root cause
Confirmed, one ordering defect with several faces: effects and records are not ordered by commit. Validation lived on the read path only, multi-row writes ran outside a transaction, state transitions were written without a guard read under the same lock, and a transport result was conflated with post-send persistence.

## Why the architecture allowed it
The store exposed small single-row helpers, so a caller that needed two rows called them twice. The orchestrator grew around those helpers, and the catch blocks grew around the transport. No write path owned the invariant "this operation is all or nothing", so each caller re-derived it.

## Fix
1. `src/domain/broadcast-store.ts` validates through the same decoder on the write path, and creates the campaign and its recipients in one transaction.
2. `approveCampaign` reads the current state and writes the transition under the same lock, and a repeated approval is a no-op while a dispatch is active.
3. Post-send bookkeeping moved out of the transport catch: a local persistence failure after acceptance no longer downgrades a delivered recipient, and `updateRecipientDelivery` fences against a confirmed receipt.
4. Sales stage checks and the transition plus audit row are written under one SQLite write lock (#511); a two-connection regression failed before the fix.
5. Keyed writes fail closed before any effect when the receipt store is unavailable, and a lapsed or ambiguous reservation never authorises another write (#490).

## Verification
- `bun test --parallel tests/broadcast-system.test.ts tests/broadcast-adversarial.test.ts tests/sales-stage-machine.test.ts tests/idempotency-receipts.test.ts`
- Fail-first: the orphan campaign, the repeated approval during dispatch, the bookkeeping failure after a confirmed send, and the two-connection stage race each fail on the baseline and pass after the change.
- The adversarial suite that had encoded the repeated-approval bug was corrected in the same PR, which is the evidence that the test was part of the defect.

## Prevention rule
Validate on the write path with the same decoder the read path uses, wrap every multi-row mutation in one transaction, read and write a state transition under the same lock, and keep the transport result separate from post-send bookkeeping so a local failure can never rewrite a delivered outcome.

## Reusable lesson
Order effects and records by commit, and never let one catch block own two failure classes. The dangerous case is not the failed write, it is the write that succeeded while its record said otherwise.

## Related code
- `src/domain/broadcast-store.ts`
- `src/agent/broadcast-orchestrator.ts`
- `src/sales/stage-machine.ts`
- `src/domain/idempotency-receipts.ts`
- `src/server/broadcast-routes.ts`

## Related tests
- `tests/broadcast-system.test.ts`
- `tests/broadcast-adversarial.test.ts`
- `tests/sales-stage-machine.test.ts`
- `tests/idempotency-receipts.test.ts`

## Status
Resolved
