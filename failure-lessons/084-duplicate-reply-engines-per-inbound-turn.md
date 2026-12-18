# FL-084: Two Reply Engines Answering the Same Inbound Turn

## Context
The inbound turn pipeline: `src/index.ts` runs deterministic automations (`runInboundAutomations`) and then the turn coordinator (`src/agent/turn-coordinator.ts`), with the stand-down signal in `src/agent/automation-standdown.ts` and the held-draft rules in the same path. Mined from closed PRs #421 (closes #415), #489 (closed unmerged, same defect), and #512.

## What happened
`index.ts` ran `runInboundAutomations`, which can send replies, and then called `coordinator.processInboundMessage` unconditionally. An automation reply and an autopilot reply both went out for the same inbound message. `autoResult.sentReplies` was collected and never consulted. On the other side the stand-down was invisible: the cockpit could only infer it from a draft carrying an unusual reasoning string.

The re-integration in #512 exposed two further edges: an ambiguous dispatch had to stay recorded even when a later automation step failed, and only a confirmed owner send could supersede a held draft, and only one that already existed when that send began.

## Observable symptom
The customer receives two answers to one message, one from a deterministic automation and one from the model, sometimes contradicting each other.

## Impact
The most visible failure the product can produce in front of a customer, and it is unrecoverable. It also doubles outbound volume, which the send ledger's per-chat rate limit then interprets as flooding.

## Incorrect assumption
That running a deterministic automation first is enough to stop the model. It only helps if the model path is told what the automation did, and the result object was available but unused.

## Root cause
Confirmed: turn ownership was never decided. Two engines each believed they owned the reply, and the signal that one had already replied existed in memory but was not part of the turn's contract.

## Why the architecture allowed it
Automations were added beside the existing turn pipeline rather than inside it, so the pipeline had no concept of a reply having already happened. The cockpit then needed a way to explain a silent turn, which is why the reasoning string was overloaded instead of a status field existing.

## Fix
1. An `automationReplied` signal is threaded into the turn. When an automation actually sent a reply, the model is stood down for that turn.
2. `src/agent/automation-standdown.ts` records why a turn stood down as structured data, and the cockpit reads that instead of parsing a reasoning string.
3. The stand-down follows the send-intent verdict, so an ambiguous dispatch is still recorded when a later automation step throws (#512).
4. Only a confirmed owner send supersedes a held draft, and only one that already existed when that send began, so a replayed historical owner message cannot expire a current draft.

## Verification
- `bun test --parallel tests/automation-standdown-max.test.ts tests/agent-turn-coordinator.test.ts tests/crm/inbound-automations-wiring.test.ts`
- Fail-first: one inbound message that triggers a deterministic automation produced two sends on the baseline, and one on the fixed tree.
- The integration test replays an owner message from before the draft existed and asserts the draft survives.

## Prevention rule
A turn has exactly one reply owner, decided before generation: once any engine sends for an inbound message, every other engine stands down and records the structured reason, and the decision follows the send-intent verdict rather than the model's output.

## Reusable lesson
Adding a second responder beside an existing one is a concurrency problem in disguise. The reply right must be claimed once per inbound message, and the claim must be a value the pipeline carries, not something inferred afterwards from the shape of the output.

## Related code
- `src/index.ts`
- `src/agent/turn-coordinator.ts`
- `src/agent/automation-standdown.ts`
- `src/crm/inbound-automations.ts`

## Related tests
- `tests/automation-standdown-max.test.ts`
- `tests/agent-turn-coordinator.test.ts`
- `tests/crm/inbound-automations-wiring.test.ts`

## Status
Resolved
