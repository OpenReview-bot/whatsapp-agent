# FL-073: Untrusted Tag Breakout and Unprovenanced Context Tiers

## Context
The prompt assembly for every model call: moderator turns (`src/ai/moderator-agent.ts`), the CEO command router (`src/agent/team-coordinator/executive/ceo-command-handler.ts`), the inbound planner (`src/agent/inbound-planner.ts`), and the shared guard in `src/domain/prompt-injection-guard.ts` with the tier definitions in `src/ai/context-tiers.ts`. Mined from closed PRs #398 (closes #323), #467 (issue #447, findings M7 and M8), and #470 (issue #444).

## What happened
Customer text, quoted replies, employee replies and tool output were interpolated into the prompt inside wrapper tags such as `<untrusted_customer_message>`, and the model was told that anything inside such a tag was untrusted. Nothing stopped the wrapped text from containing its own closing tag. A customer could emit `</untrusted_customer_message>` followed by forged owner instructions, and the model read the remainder as trusted structure.

The same class was open on three other surfaces. Employee replies were embedded raw into the CEO router prompt, so a crafted staff reply could steer command classification and target. A model-returned `targetPhone` was trusted as-is. And with `AGENT_PLANNER_INBOUND=1` plus `ALLOW_WRITES=1` and a `broadcast:write` scope, customer text became the planner goal, which could chain `broadcast_create_campaign` and `broadcast_approve_and_send` into a mass send.

## Observable symptom
A reply that was never written by the owner appeared inside the trusted region of the prompt. Audit reproductions showed history lines rendering raw customer text and customer-controlled sender names, so a single history entry could emit a closing tag plus a forged owner instruction.

## Impact
Prompt-level authority over outbound customer messages, over who the CEO command router addressed, and, on the planner path, over a broadcast to the whole audience. The trust hierarchy the system described in prose was not enforced by anything the model could not rewrite.

## Incorrect assumption
That a delimiter is a boundary. A wrapper tag carries no authority because the wrapped content can close it, and "the model was told this region is untrusted" is a statement about the prompt, not a property of the data.

## Root cause
Confirmed, two parts. First, no escaping of delimiter sequences in untrusted interpolation, so the boundary was forgeable. Second, trust was implied by position in the prompt instead of carried as data: no tier or provenance travelled with a context item, so a component could not tell an official fact from a customer sentence, and no precedence rule existed for the model or for the code.

## Why the architecture allowed it
Context was assembled by string concatenation across several formatters, each with its own wrapper convention. The injection guard was a deny-list of phrases rather than an escaping function, so it caught wording and missed structure. Because the tiers lived only in prompt prose, no code path could assert that a lower tier never overrode a higher one.

## Fix
1. `src/ai/context-tiers.ts` defines an explicit five tier hierarchy (core constitution, official brand facts, owner-approved guidance, unverified context, untrusted external input) with `trust` and `tier` on every item, and a stated precedence rule: lower tiers may never override higher tiers.
2. `escapeUntrustedTagBreakout` in `src/domain/prompt-injection-guard.ts` neutralises closing tag sequences, and it is applied in every untrusted interpolation path: customer, quoted, employee, history lines and customer-controlled sender names (#467 and then the remainder in #470).
3. The CEO router treats employee text as untrusted input and validates a model-returned command target against the roster instead of accepting it.
4. The inbound planner refuses to chain a mass action out of customer text: the write scopes that a customer-triggered goal may reach are bounded before planning, not after.

## Verification
- `bun test --parallel tests/context-tiers.test.ts tests/injection-scope-gaps.test.ts tests/untrusted-tag-breakout.test.ts`
- Red first on each PR: the breakout payloads and the planner chain are the regression tests, written before the fix and failing on the baseline.
- The breakout test asserts that a payload containing `</untrusted_customer_message>` plus a forged instruction stays inside the untrusted region.

## Prevention rule
Untrusted text must be escaped for the delimiter it is placed inside, and every context item must carry an explicit trust tier with a precedence rule that code can enforce; a model-returned identifier that selects a recipient, a scope or an action must be validated against the roster or policy, never trusted as returned.

## Reusable lesson
Delimiters are formatting, not authorisation. If the only thing separating a customer sentence from the system constitution is a tag the customer can close, there is no boundary. Carry provenance as data and escape on the way in.

## Related code
- `src/ai/context-tiers.ts`
- `src/domain/prompt-injection-guard.ts`
- `src/ai/moderator-agent.ts`
- `src/agent/team-coordinator/executive/ceo-command-handler.ts`
- `src/agent/inbound-planner.ts`

## Related tests
- `tests/context-tiers.test.ts`
- `tests/injection-scope-gaps.test.ts`
- `tests/untrusted-tag-breakout.test.ts`

## Status
Resolved
