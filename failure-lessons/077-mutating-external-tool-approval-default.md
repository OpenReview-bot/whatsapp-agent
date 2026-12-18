# FL-077: Mutating External Tool Approval Defaulted to Allowed

## Context
The MCP permission decision: `classifyToolRisk` and `evaluateMcpToolPermission` in `src/domain/permission-engine.ts`, fed by `src/mcp/client-manager.ts` and `src/mcp/server.ts`. Mined from PR #515 (closes #440) and the integration PR #521 (landed `c33452d`), which carried #515's commits.

## What happened
`classifyToolRisk` set `requiresHumanApproval` from the server's override alone. Every tool that did not name an override therefore carried `requiresHumanApproval: false`, and `evaluateMcpToolPermission` executes a mutating tool in autopilot whenever that flag is false. An external write (CRM update, email, payment, record deletion) ran with no human gate.

The fix is a two-character change in the condition and a new reason code, which is the whole point: the inversion was one `!` away:

```diff
+  /** true: always hold. false: the server config opted this tool out by name. Absent: fail closed. */
-  if (input.requiresHumanApproval) {
-    return { decision: 'require_approval', reason: 'tool_requires_human_approval' };
+  // #440: fail closed. A mutating external tool executes only when its server config opted
+  // out by name; an unflagged mutating tool is what a prompt injection would reach for, so it
+  // holds for approval instead of running on autopilot.
+  if (input.requiresHumanApproval !== false) {
+    return {
+      decision: 'require_approval',
+      reason: input.requiresHumanApproval === true ? 'tool_requires_human_approval' : 'mutating_tool_requires_approval_by_default'
+    };
```

## Observable symptom
A mutating external tool ran from an autopilot turn without an approval prompt, and nothing in the audit trail distinguished it from a read.

## Impact
An unattended write to a third-party system from a turn the model drives. That is the action a prompt injection needs once it slips the deterministic guard, and the damage lands outside the product where the send ledger cannot see it.

## Incorrect assumption
That an unset override means "no approval needed". It means "nobody has said", which for a mutating external call must resolve to the safe side.

## Root cause
Confirmed: an inverted default. Risk classification treated the absence of configuration as permission, so the failure mode was silent, universal, and visible only on tools nobody had configured.

## Why the architecture allowed it
The override was designed as an escape hatch for trusted servers and then became the only input to the decision. Reads and writes shared one flag, so tightening the default for writes looked like it would break every read tool, and the asymmetry was never encoded.

## Fix
1. `classifyToolRisk` gives a mutating tool `requiresHumanApproval: true` unless the server configuration names that exact tool and sets it false, and the two reasons are distinct so an operator can tell a flagged tool from an unflagged one.
2. `evaluateMcpToolPermission` applies the same rule, so the classifier and the engine cannot disagree.
3. An opt-out is per named tool on a named server, never a server-wide switch.
4. Reads configured to require approval now honour that setting, including customer-scoped reads, without weakening excluded-read denials.

## Verification
- `bun test --parallel tests/mcp-mutating-approval.test.ts`
- The suite names each branch of the decision: `a mutating external MCP tool on autopilot (#440) > holds an unflagged mutating tool for approval instead of executing it`, `> executes only when the config opted this tool out by name`, `> still holds a tool the config explicitly flagged`, `> leaves a read-only tool executing on autopilot`, and `> honors explicit approval on reads without weakening customer-lane denials`.
- Red first: the unflagged mutating tool executed without approval on the baseline.
- External tools are exercised with in-memory fixtures only; no live third-party call is made.

## Prevention rule
Risk classification fails closed: a mutating external tool requires human approval unless a named server configuration explicitly opts that exact tool out, and the classifier and the permission engine must apply the same rule.

## Reusable lesson
For any capability that changes state outside the system, the absence of configuration is a denial, not a permission. Encode the asymmetry between read and write explicitly, because one shared default will always be wrong for one of them.

## Related code
- `src/domain/permission-engine.ts` (`classifyToolRisk`, `evaluateMcpToolPermission`)
- `src/mcp/client-manager.ts`
- `src/mcp/server.ts`

## Related tests
- `tests/mcp-mutating-approval.test.ts`

## Status
Resolved
