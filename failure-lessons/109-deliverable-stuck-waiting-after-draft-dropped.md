# FL-109: A Deliverable Left "Waiting on the Client" With Nothing Sent

- **Origin PR:** #1037
- **Merged commit:** `a5e04f0`
- **Failure Class:** State Machine / Dead End
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/crm/approval-rounds-routes.ts`

## Context
A deliverable asks for client approval by drafting a request message the owner sends. The panel shows "Ask for approval", and one waiting request per chat is the rule the reply reader depends on.

## What happened
When the owner rejected the approval request draft, the deliverable stayed "waiting on the client" even though nothing had gone out. The panel then hid "Ask for approval" for that deliverable and for every other deliverable in the same chat, and the route refused the others with `another_request_waiting`. The only way out was to cancel the deliverable.

## Observable symptom
A deliverable marked as waiting for a client who was never asked, with no button to ask and an error naming a request that does not exist.

## Impact
The owner's work is stuck in a state the UI will not let them leave, and cancelling is the only exit, so a rejection of a draft becomes the loss of the deliverable.

## Incorrect assumption
That a waiting request is a waiting request. The state was derived from the deliverable rather than from whether a request message actually exists, so dropping the draft changed nothing the code could see.

## Root cause
Confirmed: the deliverables list carried no per-deliverable signal of whether a request was actually out, so the panel and the route both treated the deliverable's status as that signal.

## Why the architecture allowed it
"Waiting on the client" lived on the deliverable, while the request draft lived in the message store. The two could disagree, and nothing recomputed one from the other.

## Fix
1. The deliverables list carries `requestOut`, true only while the request draft is pending or sent.
2. The panel offers "Ask for approval" again once the draft is dropped or expired.
3. Asking for another deliverable in the chat takes back the dropped request first, so the reply reader still sees exactly one waiting request.

## Verification
`tests/approval-rounds-routes.test.ts` gains 17 lines, and `ui/tests/deliverables-ui.test.mjs` changes 9/4 covering the panel offering the action again.

## Prevention rule
A waiting state is derived from whether the thing being waited on exists, never from a status written when the wait began, and every state the UI can enter has an exit the UI offers.

## Reusable lesson
A status field that outlives the object it describes turns a cancelled action into a stuck record. When the owner's only escape is to destroy the work, the state machine is missing a transition, not just a button.

## Related code
- `src/crm/approval-rounds-routes.ts`
- `ui/src/api/deliverables.ts`
- `ui/src/components/DeliverablesPanel.tsx`

## Related tests
- `tests/approval-rounds-routes.test.ts`
- `ui/tests/deliverables-ui.test.mjs`

## Status
Resolved
