# FL-084: Two Reply Engines Answering the Same Inbound Turn

## Context
The inbound turn pipeline: `src/index.ts` runs deterministic automations (`runInboundAutomations`) and then the turn coordinator (`src/agent/turn-coordinator.ts`), with the stand-down state machine in `src/agent/automation-standdown.ts` and the automation wiring in `src/crm/inbound-automations.ts`. Mined from PR #421 (closes #415), PR #489 (closed unmerged, the same defect proposed separately) and the integration PR #512 (landed `9640168`).

## What happened
`index.ts` ran `runInboundAutomations`, which can send replies, and then called `coordinator.processInboundMessage` unconditionally. An automation reply and an autopilot reply both went out for the same inbound message. `autoResult.sentReplies` was collected and never consulted. On the other side the stand-down was invisible: the cockpit could only infer it from a draft carrying an unusual reasoning string.

The fix turned the decision into typed state, with the ambiguity handled explicitly:

```ts
/** #415: a held stand-down reply answers a message an automation already answered, so it
 * goes stale with the WhatsApp 24-hour service window. After that it expires and can
 * never be approved into a send. */
export const STANDDOWN_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DISPATCHED_STATES = new Set(['accepted', 'delivered', 'read']);

/** Only a terminally failed intent proves nothing reached the customer; everything else may have. */
export function classifySendState(state: string | undefined): AutomationDispatchDisposition {
  if (state !== undefined && DISPATCHED_STATES.has(state)) return 'dispatched';
```

The re-integration in #512 tightened two edges the first pass left open: an ambiguous dispatch stays recorded even when a later automation step throws, and only a confirmed owner send supersedes a held draft, and only one that already existed when that send began.

## Observable symptom
The customer receives two answers to one message, one from a deterministic automation and one from the model, sometimes contradicting each other.

## Impact
The most visible failure the product can produce in front of a customer, and it is unrecoverable. It also doubles outbound volume, which the send ledger's per-chat rate limit then reads as flooding.

## Incorrect assumption
That running a deterministic automation first is enough to stop the model. It only helps if the model path is told what the automation did, and the result object was available but unused.

## Root cause
Confirmed: turn ownership was never decided. Two engines each believed they owned the reply, and the signal that one had already replied existed in memory but was not part of the turn's contract. The reason for a silent turn then had to be encoded somewhere, which is why a reasoning string was overloaded.

## Why the architecture allowed it
Automations were added beside the existing turn pipeline rather than inside it, so the pipeline had no concept of a reply having already happened. There was no typed disposition for "an automation answered", so both the cockpit and the coordinator improvised.

## Fix
1. An `automationReplied` signal is threaded into the turn, and the model stands down for that turn when an automation actually sent.
2. `classifySendState` gives the disposition three outcomes rather than two: dispatched, still ambiguous, or terminally failed, so an unknown state is treated as possibly delivered instead of as nothing happened.
3. A stand-down draft expires with the 24 hour service window instead of staying approvable into a send that would arrive with no context.
4. The stand-down follows the send-intent verdict, and a held draft is superseded only by a confirmed owner send that began after the draft existed.

## Verification
- `bun test --parallel tests/automation-standdown-max.test.ts tests/agent-turn-coordinator.test.ts tests/crm/inbound-automations-wiring.test.ts`
- The wiring test names the contract: `CRM Inbound Automations Runtime Wiring > threads automationReplied into the turn only when an automation sent a reply`.
- Fail-first: one inbound message that triggers a deterministic automation produced two sends on the baseline and one after the fix.
- The integration test replays an owner message from before the draft existed and asserts the draft survives, which is the #512 regression.

## Prevention rule
A turn has exactly one reply owner, decided before generation: once any engine sends for an inbound message every other engine stands down and records a typed reason, and an unknown send state counts as possibly delivered rather than as nothing.

## Reusable lesson
Adding a second responder beside an existing one is a concurrency problem in disguise. The reply right must be claimed once per inbound message, and the claim has to be a value the pipeline carries, not something inferred afterwards from the shape of the output.

## Related code
- `src/index.ts`
- `src/agent/turn-coordinator.ts`
- `src/agent/automation-standdown.ts` (`STANDDOWN_DRAFT_TTL_MS`, `classifySendState`)
- `src/crm/inbound-automations.ts`

## Related tests
- `tests/automation-standdown-max.test.ts`
- `tests/agent-turn-coordinator.test.ts`
- `tests/crm/inbound-automations-wiring.test.ts`

## Status
Resolved
