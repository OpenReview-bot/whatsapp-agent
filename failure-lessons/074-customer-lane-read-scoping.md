# FL-074: Customer-Lane Reads Without Chat Scoping

## Context
Tool exposure and data scope on customer-triggered turns: the manifest list handed to the model in `src/ai/moderator-agent.ts`, the permission decision in `src/domain/permission-engine.ts`, the tool registry in `src/agent/tools.ts`, and the executive surfaces that read a colleague's chat (`src/agent/team-coordinator/executive/conflict-mediator.ts`). Mined from PR #466 (closes #439, white-box audit, landed `5e20c0b`) and PR #362 (landed `a868abd`).

## What happened
On a customer-triggered turn the moderator declared every tool in `ToolRegistry.listManifests()` to the model, and `evaluateMcpToolPermission` executed every tool marked `readOnly` silently, with no approval and no regard for whose data it reads. `broadcast_find_audience` returns each contact's `chatId`, name, stage and message count, so a customer asking who else bought a product could be answered with other customers' names and pipeline stages with no injection needed.

The fix shows the shape of the guard that was missing, in `src/ai/moderator-agent.ts`:

```ts
/**
 * #439 customer-lane binders: a chat-scoped read may only touch the current
 * conversation's contact. Foreign identifiers are refused, missing ones are
 * bound to the current chat, and brand-global experience data stays out.
 */
function bindFindToChat<T>(input: T, chatId: string): T {
  if (typeof input.chatId === 'string' && input.chatId !== chatId) {
    throw new Error(`${CUSTOMER_LANE_REFUSAL}: context search names a different contact`);
  }
  const requested = Array.isArray(input.domains) ? input.domains.filter(isContextDomain) : undefined;
  const scoped = (requested ?? ['memory', 'fold']).filter((d) => d === 'memory' || d === 'fold');
  if (requested && scoped.length === 0) {
    throw new Error(`${CUSTOMER_LANE_REFUSAL}: brand-global experience search is not available in the customer lane`);
  }
```

The executive side had the mirror image: when an employee said they were waiting on a teammate, the conflict mediator read the teammate's last twelve messages with the assistant and could act on them.

## Observable symptom
Cross-chat data in a reply to a customer, and a mediator quoting a colleague's private conversation. Neither produced an error: the tool returned rows and the reply used them.

## Impact
A personal-data leak to a third party in the product's primary channel, unrecoverable once sent because the message is on the customer's phone. On the staff side, a privacy break between employees inside the same workspace.

## Incorrect assumption
That `readOnly` means safe to run. Read-only describes the effect on the system, not the scope of the data read, and an unapproved read tool can still return another chat's records.

## Root cause
Confirmed: authorisation was decided per tool, never per data scope. Tool manifests carried no notion of the chat they may read and the permission engine received nothing describing the current conversation, so "read-only" collapsed into "allowed".

## Why the architecture allowed it
The tool registry was built as a flat capability list for the owner's cockpit and then reused unchanged for customer turns. Data scoping lived inside individual tools as an optional filter rather than in the permission decision, so a tool that accepted no filter returned everything.

## Fix
1. Every harness read tool is classified for the customer lane, and an unclassified read fails closed rather than being offered.
2. Chat-scoped reads are bound to the current chat by the binders above: a foreign `chatId` is refused, a missing one is bound, and brand-global experience domains are unavailable in the customer lane.
3. Customer-triggered turns declare chat-scoped tools along with `public_catalog` and `approval` reads (for example, `experience.recall`, which produces a held draft) under their respective controls, while excluded cross-chat reads never execute there.
4. The mediator no longer reads a teammate's assistant conversation; mediation input is limited to the brief it was given (#362).

## Verification
- `bun test --parallel tests/customer-lane-read-scoping.test.ts tests/moderator-turn-budget.test.ts`
- The suite carries the audit's own exploit as its first case: `#439 customer-lane read scoping > EXPLOIT: a customer turn cannot reach broadcast_find_audience or leak another contact`, followed by `> a chat-scoped read invoked with a foreign chatId is refused; own chat still works` and `> an unclassified read tool fails closed in the customer lane`.
- Red first: the exploit case reads another contact's audience on the baseline and is refused after the fix.

## Prevention rule
Every tool declaration on a non-owner turn must carry a data scope, and the permission engine must refuse a read whose scope is wider than the current conversation; `readOnly` is not an authorisation.

## Reusable lesson
The unit of authorisation is the record, not the verb. A capability list built for the owner will leak across chats the moment it is reused for a customer, so scope belongs in the tool contract and in the permission decision, with an unclassified tool failing closed.

## Related code
- `src/ai/moderator-agent.ts` (`bindFindToChat`, `bindUriToChat`)
- `src/domain/permission-engine.ts`
- `src/agent/tools.ts` (`CUSTOMER_LANE_REFUSAL`)
- `src/agent/team-coordinator/executive/conflict-mediator.ts`

## Related tests
- `tests/customer-lane-read-scoping.test.ts`
- `tests/moderator-turn-budget.test.ts`
- `tests/harness-tools.test.ts`

## Status
Resolved
