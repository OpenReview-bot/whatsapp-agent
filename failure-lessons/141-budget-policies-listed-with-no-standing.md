# FL-141: Budget Policies With No Answer to "Where Does This Budget Stand"

- **Origin PR:** #752
- **Merged commit:** `ab41f3d`
- **Failure Class:** Observability Gap / Incomplete Answer
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/ai/budget-policy-store.ts`

## Context
An owner can set budget policies and see incidents. AC-20 requires that budget exhaustion is visible.

## What happened
Nothing said where a budget stood: no window spend, no remaining amount, no "exhausted" status and no reset time, so the requirement held only as a raw incident list. The MCP surface had no budget view at all, and `whatsapp_get_usage_summary` read an empty in-memory ledger in a standalone runner.

## Observable symptom
An owner who cannot tell how much of a budget is left, only that something was breached at some point.

## Impact
A policy the owner cannot see the state of is a policy they find out about when it fires. And an in-memory ledger read in a standalone runner answers "zero spend" for an install that has been spending all week.

## Incorrect assumption
That a list of incidents is a view of standing. Incidents are the past; standing is the current window and what remains in it.

## Root cause
Confirmed: the store had policies and incidents but no computed state, and the usage summary read a ledger that is empty in a standalone process.

## Why the architecture allowed it
The budget data lived in two stores that were never joined into a view, and the MCP tool was written against the in-process ledger that only exists in the long-running runtime.

## Fix
1. `GET /api/costs/budgets` keeps `policies` and `incidents` and adds `state`: window spend, remaining amount, exhausted status and reset time per active workspace, from the ledger.
2. `src/ai/budget-policy-store.ts` computes the standing (67 lines), and the MCP surface gains the same view.
3. `whatsapp_get_usage_summary` reads the durable ledger rather than the in-memory one.

## Verification
The MCP contract inventory, discovery baseline and `docs/MCP_SYSTEM.md` are regenerated for the new surface, and the pinned contract test moves with them.

## Prevention rule
A limit the owner can set is shown with its current standing: spend in the window, what remains, whether it is exhausted and when it resets, computed from the durable ledger rather than a process-local copy.

## Reusable lesson
A policy with no standing is a rule the owner meets only at the moment it stops them. And any tool that reads an in-memory ledger is answering about the process it happens to run in, not about the install.

## Related code
- `src/ai/budget-policy-store.ts`
- `src/mcp/tools/`

## Related tests
- `tests/mcp-contract-inventory.test.ts` and the budget store tests.

## Status
Resolved
