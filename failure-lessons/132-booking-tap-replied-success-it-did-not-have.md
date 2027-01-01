# FL-132: A Cancel Tap That Reported Releasing a Hold That Had Already Ended

- **Origin PR:** #834
- **Merged commit:** `7999a3a`
- **Failure Class:** Truthful Reply / Reversible Action
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/ai/moderator-booking-turns.ts`

## Context
Customers act on bookings through taps (slot, confirm, release, waitlist, cancel, reschedule). With an explicit draft rule for interactive taps, the reply becomes a draft the owner reviews before it is sent.

## What happened
Two gaps from the #832 review. A Cancel tap on a hold that had already ended, confirmed, expired or released, still told the customer "the held time was released", though the agenda released nothing. And with the draft rule on, a tap changed the booking before the reply became a draft, so rejecting the draft could not undo the change.

## Observable symptom
A reply claiming an action that did not happen, and a booking already altered at the moment the owner is asked to approve the wording.

## Impact
The first is a false statement about the customer's own booking. The second makes the draft meaningless: the owner is reviewing words for a change that is already committed, and saying no changes only the message.

## Incorrect assumption
That the tap's outcome is the reply's outcome. The agenda's answer decides what happened, and the draft rule decides whether the reply may be sent, and neither was consulted before the other acted.

## Root cause
Confirmed: the Cancel reply did not read the agenda's answer, and the tap applied its change before the draft decision was made.

## Why the architecture allowed it
The booking lane applied changes and composed replies in one flow, with the draft rule applied to the text rather than to the transition.

## Fix
1. The Cancel tap reads the agenda's answer: on a stale hold it says there was nothing to release and records the outcome.
2. With the draft rule on, the change is held with the reply instead of being applied first, so rejecting the draft leaves the booking untouched.

## Verification
`tests/moderator-booking-lane.test.ts` gains 37 lines covering the stale cancel and the draft hold.

## Prevention rule
A reply states what the system's own answer says happened, and when a reply becomes a draft, the change it describes is held with it rather than committed before it.

## Reusable lesson
A draft that only covers the words is not a review step. If the action is already applied, the owner is approving a message about a decision they did not get to make, and the customer may be told something that never occurred.

## Related code
- `src/ai/moderator-booking-turns.ts`
- `src/agenda/booking-intent.ts`

## Related tests
- `tests/moderator-booking-lane.test.ts`

## Status
Resolved
