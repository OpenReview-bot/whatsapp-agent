# FL-107: A Planned Typing Wait With No Typing, Then a Flash of It

- **Origin PR:** #1041
- **Merged commit:** `7b4341d`
- **Failure Class:** Presence / Honest Signalling
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/agent/reply-text-preparation.ts`

## Context
On Baileys the agent can show "typing" in the chat. Automatic replies are sent as several planned bubbles, each preceded by a planned wait so they read like a person typing them.

## What happened
The planned wait before each bubble slept with no presence at all, so the customer saw nothing for the whole wait and then a flash of "typing" immediately before the message. With an owner reply delay set, the opposite happened: "typing" showed while the model was working, then stopped, leaving up to the whole delay range of silence before the reply landed.

## Observable symptom
Either a long silence followed by a blink of typing, or typing that appears and then vanishes for the entire delay before the message arrives.

## Impact
Presence is the only signal a customer has that a person is answering. Showing it while nothing is being written, then going quiet, reads as an abandoned conversation, which is exactly the moment a customer gives up.

## Incorrect assumption
That presence is decoration on top of the wait. The wait is what the customer experiences, and presence is the only thing telling them what it means.

## Root cause
Confirmed: the bubble preparation in `src/startup/send-intents.ts` slept without sending `composing`, and the arrival typing ran independently of the owner's reply delay, so the two signals disagreed with the work being done.

## Why the architecture allowed it
Typing and the planned wait lived in different places: the wait in the send intents, the presence at arrival. Nothing made one the responsibility of the other, so each could be right on its own and wrong together.

## Fix
1. The bubble preparation moves into `src/agent/reply-text-preparation.ts` and sends `composing` before each planned wait, so typing covers the wait it belongs to; a presence failure is logged and the wait still runs.
2. The arrival typing is skipped when an owner reply delay is set, so the only "typing" the customer sees is the one right before the reply lands.

## Verification
`tests/reply-text-preparation.test.ts` (new, 96 lines) covers composing before each wait, the failure path, and the skipped arrival typing under a delay.

## Prevention rule
Presence accompanies the wait it describes: show typing for the time actually spent preparing the reply, and never show it for a period in which nothing is being written.

## Reusable lesson
A presence indicator is a promise about what is happening now. When two mechanisms can both show it, they must be sequenced by one owner, or the customer is told the truth twice in a way that adds up to a lie.

## Related code
- `src/agent/reply-text-preparation.ts`
- `src/agent/reply-typing.ts`
- `src/agent/burst-reply-handler.ts`
- `src/startup/send-intents.ts`

## Related tests
- `tests/reply-text-preparation.test.ts`

## Status
Resolved
