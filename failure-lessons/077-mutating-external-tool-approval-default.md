# FL-077: Mutating External Tool Approval Defaulted to Allowed

## Context
The MCP permission decision: `classifyToolRisk` and `evaluateMcpToolPermission` in `src/domain/permission-engine.ts`, fed by `src/mcp/client-manager.ts` and `src/mcp/server.ts`. Mined from closed PRs #515 (closes #440) and #521, the integration that landed it with its history.

## What happened
`classifyToolRisk` set `requiresHumanApproval` from the server's override alone. Every tool that did not name an override therefore carried `requiresHumanApproval: false`, and `evaluateMcpToolPermission` executes a mutating tool in autopilot whenever that flag is false. An external write (CRM update, email, payment, record deletion) ran with no human gate.

## Observable symptom
A mutating external tool ran from an autopilot turn without an approval prompt. Nothing distinguished it from a read in the audit trail, so the first sign was the effect at the external system.

## Impact
An unattended write to a third-party system from a turn the model drives. That is precisely the action a prompt injection needs once it slips the deterministic guard, and the damage lands outside the product where the send ledger cannot see it.

## Incorrect assumption
That an unset override means "no approval needed". It means "nobody has said", which for a mutating external call must resolve to the safe side.

## Root cause
Confirmed: an inverted default. Risk classification treated the absence of a configuration as permission instead of as unknown, so the failure mode was silent, universal and only visible on tools nobody had configured.

## Why the architecture allowed it
The override was designed as an escape hatch for trusted servers, then became the only input to the decision. Reads and writes shared one flag, so tightening the default for writes looked like it would break every read tool, and the asymmetry was never encoded.

## Fix
1. `classifyToolRisk` marks a mutating tool `requiresHumanApproval: true` unless the server configuration names that exact tool and sets it false. A read tool requires approval only when the configuration asks.
2. `evaluateMcpToolPermission` fails closed on the same rule, so both layers agree and neither can be bypassed by the other.
3. An explicit opt-out is per named tool on a named server, never a server-wide switch.
4. Reads configured to require approval now honour that setting, including customer-scoped reads, without weakening excluded-read denials.

## Verification
- `bun test --parallel tests/mcp-mutating-approval.test.ts`
- Red first: a mutating external tool executed without approval on the baseline and holds for approval after the change.
- External tools are exercised with in-memory fixtures only; no live third-party call is made.

## Prevention rule
Risk classification fails closed: a mutating external tool requires human approval unless a named server configuration explicitly opts that exact tool out, and the permission engine and the classifier must apply the same rule.

## Reusable lesson
For any capability that changes state outside the system, the absence of configuration is a denial, not a permission. Encode the asymmetry between read and write explicitly, because one shared default will always be wrong for one of them.

## Related code
- `src/domain/permission-engine.ts`
- `src/mcp/client-manager.ts`
- `src/mcp/server.ts`

## Related tests
- `tests/mcp-mutating-approval.test.ts`

## Status
Resolved
