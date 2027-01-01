# FL-125: Auto-Assignment That Must Respect Availability, and a Pick-Next Queue That Must Stay Blind

- **Origin PR:** #935
- **Merged commit:** `555a1c4`
- **Failure Class:** Assignment Correctness / Information Leak
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/domain/assignment-strategy.ts`

## Context
Roster handoffs assign conversations to people. Until this PR the only strategy was `manual`, and it stays the default.

## What happened
The failure this PR is built against is what happens when assignment is automated carelessly. Two of them are decided in the shape of the strategies themselves: a conversation assigned to someone who is not available (inactive, opted out, outside their working hours, on an overnight shift, or with an all-day window expressed as `start === end`), and a `pick_next` queue that tells whoever picks how many conversations are waiting or which one they are getting, which changes behaviour in a shared queue.

## Observable symptom
A chat handed to a person who cannot answer it, or a next-up queue whose order is visible to the people picking from it.

## Impact
An assigned-but-unavailable chat is a customer waiting on someone who will never reply, and a visible queue turns a fair rotation into a race. Both look like ordinary assignment from the outside.

## Incorrect assumption
That availability is a property of the person rather than of the moment. Working hours, overnight shifts and opt-outs are time-dependent, so an availability check has to run at assignment time, in the person's own timezone.

## Root cause
Confirmed by the shape of the fix: the strategy module had to reuse `zonedSlot` and `isInsideWorkingHours` from `src/domain/zoned-time.ts` for every candidate, and `pick_next` had to be blind by construction rather than by convention.

## Why the architecture allowed it
Assignment had no strategy layer at all, so there was no single place where a candidate's availability or the queue's visibility could be enforced.

## Fix
1. `src/domain/assignment-strategy.ts`: `manual` (default), `round_robin` (oldest `last_assigned_at`, tie-break by id), `load_balanced` (fewest open or pending assigned chats, resolved excluded, then oldest `last_assigned_at`, then id) and `pick_next`.
2. Every candidate is filtered through `zonedSlot` and `isInsideWorkingHours`: active flag, opt-out, IANA timezone working hours, overnight shifts, and all-day windows expressed as `start === end`.
3. `src/domain/assignment-store.ts` carries the state, and `manual` stays the default so nothing changes for an install that has not opted in.

## Verification
The strategy module and store are new (99 and 361 lines) with the availability filtering in the strategy itself; the PR closes #902.

## Prevention rule
Automated assignment filters candidates by availability at the moment of assignment, in their own timezone, and a pick-next queue exposes only the one item being handed out.

## Reusable lesson
Any rotation that assigns work to people has two invariants that are easy to lose: the person must be able to answer now, and the queue must not let its order be gamed. Both belong in the strategy, not in the caller.

## Related code
- `src/domain/assignment-strategy.ts`
- `src/domain/assignment-store.ts`
- `src/domain/zoned-time.ts`
- `src/agent/burst-reply-handler.ts`

## Related tests
- Covered by the strategy module's own tests alongside `tests/` suites for the assignment store.

## Status
Resolved
