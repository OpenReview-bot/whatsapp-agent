# FL-085: Advertised Capability With Nothing Behind It

## Context
Every surface that tells a caller what this install can do: the capability contract and status routes in `src/agent/capability-contract.ts` and `src/agent/capabilities-api.ts`, the executive briefing module `src/agent/team-coordinator/executive/briefing.ts`, and the transport capability contract for the Meta Cloud adapter. Mined from PR #313 (closes #253, landed `10a4e30`), PR #429 (closes #208 partially), PR #486 (landed `76f2627`) and PR #114 (Stage 5, WA-024).

## What happened
`briefing.ts` exported a function that returned success constants while persisting and scheduling nothing. The removal is the clearest statement of the defect:

```diff
-export function scheduleRecurringBriefing(input: {
-  zone: string;
-  weekday: string;
-  hour: number;
-  minute: number;
-  transportAvailable: boolean;
-}): {
-  persisted: boolean;
-  ...
-  deliveryStatus: 'scheduled' | 'blocked_transport_unavailable';
-} {
-  return {
-    persisted: true,
```

Its only caller was `tests/team-coordinator/executive-control.test.ts`, which asserted those constants, so the suite reported a recurring-briefing capability the product did not have.

`/api/agent/status` then returned `available: true` unconditionally, with no contract version. The first capability contract over-reported in turn: the presence of a model-backed planner implied web search was configured. The contract now carries the dependency list explicitly:

```json
{ "contractVersion": 1,
  "capabilities": [
    { "id": "sales", "version": 1, "requires": ["salesAgent", "registry"] },
    { "id": "planner", "version": 1, "requires": ["planner", "registry"] },
    { "id": "operator", "version": 1, "requires": ["operator", "registry", "knowledge"] },
    { "id": "web_scout", "version": 1, "requires": ["webScout"] },
```

Separately, the Meta Cloud webhook mapper silently dropped every non-text inbound message (`continue` on `message?.type !== 'text'`), so a customer sending an image, voice note or document produced no event, no log and no UI signal, and the shared UI rendered a reaction picker for a transport that cannot send reactions.

## Observable symptom
A capability listed as scheduled that never runs. A status endpoint that is always healthy. A customer's voice note that disappears without a trace, and a UI control that fails on the transport behind it.

## Impact
Two costs. Internally, a test asserted the stub, so the suite certified a feature that did not exist and any reader of the coverage numbers was misled. Externally, an operator trusts a status surface that cannot be wrong, which is worse than having no status surface at all.

## Incorrect assumption
That declaring a capability and having one are the same thing, and that a component's presence is evidence of its configuration.

## Root cause
Confirmed: capability claims were static. A stub returned success constants, status returned a literal `true`, and the contract derived availability from the existence of a component rather than from the dependency the capability needs. On the transport side, "invalid envelope" and "unsupported content type" were conflated, so unsupported input had no representation.

## Why the architecture allowed it
The status route predated any notion of capability negotiation and was written when the install was a single configuration. The stub was a placeholder kept for a planned feature, and a test was written against the placeholder to keep coverage up. Transport mapping was written per message type, so the default branch was a silent `continue`.

## Fix
1. The stub and its two assertions are gone. The real digest remains `FollowUpAutopilot.maybeSendDailyDigest`.
2. `capability-contract.ts` declares each capability with the dependencies it needs, and `describeCapabilities()` derives availability from what the runtime actually holds, treating a dependency check that throws as missing and never throwing itself; `negotiateCapabilityContract()` gives legacy callers the current contract.
3. Availability uses the actual configured service per capability, so the presence of a model-backed planner no longer implies web search is configured (#486).
4. The transport declares an explicit capability contract, and unsupported inbound content surfaces as an event with a reason instead of being dropped (#114).

## Verification
- `bun test --parallel tests/capability-contract.test.ts tests/team-coordinator/executive-control.test.ts`
- Fail-first: on the baseline a capability with a missing dependency reports available, and the stub reports `persisted: true` with no row written. After the fix the same assertions fail against the old behaviour and pass against the contract.
- Reproduction for the transport gap: send a non-text message through the Meta webhook mapper on the baseline and assert no event exists, then assert a reasoned event exists after the fix.

## Prevention rule
Availability is derived from the dependency each capability needs, never from a constant, a component's presence or a stub; a capability that cannot be served must report unavailable with the missing dependency, and unsupported input must surface as a reasoned event rather than disappear.

## Reusable lesson
A status surface that cannot be wrong is not a status surface. Derive it from the thing it depends on, and delete placeholders instead of testing them, because a test against a stub certifies a feature the product does not have.

## Related code
- `src/agent/capability-contract.ts` (`CAPABILITY_CONTRACT_VERSION`, `describeCapabilities`, `negotiateCapabilityContract`)
- `src/agent/capabilities-api.ts`
- `src/agent/team-coordinator/executive/briefing.ts`
- `src/transport/meta-cloud-api.ts`

## Related tests
- `tests/capability-contract.test.ts`
- `tests/team-coordinator/executive-control.test.ts`

## Status
Resolved
