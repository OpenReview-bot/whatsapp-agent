# FL-106: A Reply Delay That Restarted Every Time the Customer Wrote Again

- **Origin PR:** #1043
- **Merged commit:** `60e9056`
- **Failure Class:** Timing / Fairness to the Customer
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/domain/reply-delay-origin.ts`

## Context
The owner can set a reply delay (#508) so automatic replies do not land instantly. The range is 30 to 120 seconds, and the delay is meant to run once, from the customer's first unanswered message.

## What happened
When the customer wrote again while a delay was running, the pending reply was withdrawn, which is correct, and the next turn then sampled a fresh delay counted from that new message. A customer who sent a message every minute never reached the end of a delay, so the wait grew with their impatience instead of being bounded by the owner's range.

## Observable symptom
A customer sending several short messages in a row waits far longer than 30 to 120 seconds, while a customer who sends one message gets the reply on time.

## Impact
The people who are most anxious get the slowest answer, which is the opposite of what the delay is for. It also makes the owner's configured range meaningless, since the customer's own behaviour sets the clock.

## Incorrect assumption
That withdrawing a superseded reply also discards the time already spent. The delay belongs to the customer's unanswered conversation, not to the specific reply bubble that happened to be in flight.

## Root cause
Confirmed: the withdrawal path dropped the reply together with its timing, and the next turn had no source for the original start, so it sampled a new delay from the newest message.

## Why the architecture allowed it
The delay start lived on the pending reply rather than on the conversation. Once that reply was withdrawn, nothing recorded when the customer's wait had begun.

## Fix
1. New `src/domain/reply-delay-origin.ts`: `replyDelayOrigin` reads the recently withdrawn, still unanswered autopilot replies from `SendLedger.recentSuperseded` and keeps the earliest, so the wait counts from the customer's first unanswered message.
2. `src/agent/admission-read.ts` and `src/agent/burst-reply-handler.ts` use that origin instead of sampling a new delay, and the handler loses the code that reset it.
3. The reply still answers every message, and it lands inside the owner's range, or as soon as it is ready when that time has already passed.

## Verification
`tests/reply-delay-origin.test.ts` (new, 31 lines) and `tests/reply-delay-presence.test.ts` (15 lines) cover the origin selection and the withdrawn-reply case.

## Prevention rule
A delay belongs to the conversation's oldest unanswered message, not to the bubble in flight; withdrawing a superseded reply must not withdraw the time already spent.

## Reusable lesson
Any timer that a user action can restart is a timer the user controls. If a wait is meant to be bounded by the owner's setting, its start is anchored to the customer's first unanswered message and survives the machinery that supersedes replies.

## Related code
- `src/domain/reply-delay-origin.ts`
- `src/agent/admission-read.ts`
- `src/agent/burst-reply-handler.ts`

## Related tests
- `tests/reply-delay-origin.test.ts`
- `tests/reply-delay-presence.test.ts`

## Status
Resolved
