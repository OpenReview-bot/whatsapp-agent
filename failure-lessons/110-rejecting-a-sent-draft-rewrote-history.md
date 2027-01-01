# FL-110: Rejecting a Sent Draft Made a Sent Request Read as Never Sent

- **Origin PR:** #1036
- **Merged commit:** `611ec58`
- **Failure Class:** State Machine / Terminal States
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/server/draft-routes.ts`

## Context
The owner approves a draft and sends it; a draft's status then drives what the approval rounds believe happened. Cancelling a deliverable also expires its waiting request draft, in two writes.

## What happened
Two gaps. The owner could reject a draft that had already been approved or sent, which flipped its status to rejected, so a request the customer had actually received read as never sent and its round could open again. Separately, cancelling a deliverable saved the cancel first and expired the waiting request draft second: if the second write failed, the draft stayed approvable, and a retry answered 409 without fixing it.

## Observable symptom
A sent approval request that the system believes was never sent, and a cancelled deliverable whose request draft can still be approved, with a retry that answers 409 and changes nothing.

## Impact
The record of what the customer was told becomes false, and the owner is asked to approve a request belonging to work they cancelled. The 409 makes it look like a passing error, so nobody goes looking.

## Incorrect assumption
That a status can always be rewritten. Approved and sent are terminal for a draft: once it has gone out, its state is a fact about the world, not an editable field.

## Root cause
Confirmed: the reject route had no terminal-state guard, and the cancel path wrote the two states in an order that could leave the draft approvable.

## Why the architecture allowed it
Draft status was a single column with no rule about which transitions are legal, so every route could set any value. The cancel path assumed both writes would succeed because nothing made them atomic.

## Fix
1. Rejecting an approved or sent draft answers 409 `draft_already_sent` and keeps its status.
2. A repeat cancel on an already cancelled deliverable expires a request draft that is still pending, then answers 409 as before, so the retry repairs the leftover instead of only refusing.

## Verification
`tests/draft-reject-terminal.test.ts` (new, 30 lines) covers the terminal reject, and `tests/approval-rounds-routes.test.ts` gains 20 lines for the cancel path.

## Prevention rule
A status that records something which already happened is terminal and guarded on the write, and a two-write transition either repairs itself on retry or is made atomic.

## Reusable lesson
When a field describes an event that has already occurred, allowing it to be rewritten turns history into an opinion. A retry that only refuses leaves the bad state in place, so the refusal should also clean up.

## Related code
- `src/server/draft-routes.ts`
- `src/crm/approval-rounds-routes.ts`

## Related tests
- `tests/draft-reject-terminal.test.ts`
- `tests/approval-rounds-routes.test.ts`

## Status
Resolved
