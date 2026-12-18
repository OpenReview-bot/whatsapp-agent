# FL-074: Customer-Lane Reads Without Chat Scoping

## Context
Tool exposure on customer-triggered turns: the manifest list handed to the model in `src/ai/moderator-agent.ts`, the permission decision in `src/domain/permission-engine.ts`, and the executive surfaces that read a colleague's chat. Mined from closed PRs #466 (closes #439, white-box audit) and #362.

## What happened
On a customer-triggered turn the moderator declared every tool in `ToolRegistry.listManifests()` to the model, and `evaluateMcpToolPermission` executed every tool marked `readOnly` silently, with no approval and no regard for whose data it reads. `broadcast_find_audience` returns each contact's `chatId`, name, stage and message count. A customer asking who else bought a product could be answered with other customers' names and pipeline stages, with no injection needed.

The executive side had the same shape in the other direction: when an employee said they were waiting on a teammate, the conflict mediator read the teammate's last twelve messages with the assistant and could act on them.

## Observable symptom
Cross-chat data in a reply to a customer: names, stages and message counts belonging to unrelated chats. On the staff side, a mediator quoting a colleague's private conversation with the assistant.

## Impact
A personal-data leak to a third party in the product's primary channel, and a privacy break between employees. Both are unrecoverable once sent: the message is in the customer's phone.

## Incorrect assumption
That `readOnly` means safe to run. Read-only describes the effect on the system, not the scope of the data read, and an unapproved read tool can still return another chat's records.

## Root cause
Confirmed: authorization was decided per tool, never per data scope. Tool manifests carried no notion of the chat they may read, and the permission engine had no input describing the current conversation, so "read-only" collapsed into "allowed".

## Why the architecture allowed it
The tool registry was built as a flat capability list for the owner's own cockpit, then reused unchanged for customer turns. Data scoping lived inside individual tools as an optional filter rather than in the permission decision, so a tool that accepted no filter returned everything.

## Fix
1. Customer-triggered turns declare only the tools whose declared data scope is the current chat, instead of the whole registry (#466).
2. Chat-scoped reads (`context.find`, `context.read`, memory history and federated search, smart search) are bounded to the current chat unless the turn is owner-initiated.
3. A read tool whose scope cannot be established is not offered to the model on a customer turn.
4. The mediator no longer reads a teammate's assistant conversation; mediation input is limited to the brief it was given (#362).

## Verification
- `bun test --parallel tests/customer-lane-read-scoping.test.ts tests/moderator-turn-budget.test.ts`
- Red first: the audit's cross-chat read is the regression test, failing on the baseline and passing after the scoping change.
- `tests/customer-lane-read-scoping.test.ts` asserts that a customer turn cannot reach another chat's audience or history through any declared tool.

## Prevention rule
Every tool declaration on a non-owner turn must carry a data scope, and the permission engine must refuse a read whose scope is wider than the current conversation; `readOnly` is not an authorisation.

## Reusable lesson
The unit of authorisation is the record, not the verb. A capability list built for the owner will leak across chats the moment it is reused for a customer, so scope belongs in the tool contract and in the permission decision.

## Related code
- `src/ai/moderator-agent.ts`
- `src/domain/permission-engine.ts`
- `src/agent/team-coordinator/executive/conflict-mediator.ts`
- `src/agent/harness-tools.ts`

## Related tests
- `tests/customer-lane-read-scoping.test.ts`
- `tests/moderator-turn-budget.test.ts`
- `tests/harness-tools.test.ts`

## Status
Resolved
