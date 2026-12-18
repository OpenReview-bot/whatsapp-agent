# FL-085: Advertised Capability With Nothing Behind It

## Context
Every surface that tells a caller what this install can do: the agent status and capability routes in `src/agent/capabilities-api.ts` and `capability-contract.ts`, the executive briefing module `src/agent/team-coordinator/executive/briefing.ts`, and the transport capability contract for the Meta Cloud adapter. Mined from closed PRs #313 (closes #253), #429 (closes #208 partially), #486, and #114 (Stage 5, WA-024).

## What happened
1. `briefing.ts` exported `scheduleRecurringBriefing()`, which returned `persisted: true` and `deliveryStatus: 'scheduled'` (or `blocked_transport_unavailable`) while persisting and scheduling nothing. Its only caller was `tests/team-coordinator/executive-control.test.ts`, which asserted those constants, so the suite reported a recurring-briefing capability that did not exist.
2. `/api/agent/status` returned `available: true` unconditionally. A caller could not tell which capabilities this install could serve, and there was no contract version.
3. The first capability contract then over-reported: the presence of a model-backed planner implied web search was configured (#486).
4. The Meta Cloud webhook mapper silently dropped every non-text inbound message (`continue` on `message?.type !== 'text'`), so a customer sending an image, voice note or document produced no event, no log and no UI signal. The shared UI assumed feature parity and rendered a reaction picker for a transport that cannot send reactions.

## Observable symptom
A capability listed as scheduled that never runs. A status endpoint that is always healthy. A customer's voice note that disappears without a trace. A UI control that fails on the transport behind it.

## Impact
Two costs. Internally, a test asserted the stub, so the suite actively certified a feature that did not exist. Externally, an operator trusts a status surface that cannot be wrong, which is worse than having no status surface.

## Incorrect assumption
That declaring a capability and having one are the same, and that component presence is evidence of configuration.

## Root cause
Confirmed: capability claims were static. A stub returned success constants, status returned a literal `true`, and the contract derived availability from the existence of a component rather than from the dependency the capability needs. On the transport side, "invalid envelope" and "unsupported content type" were conflated, so unsupported input had no representation at all.

## Why the architecture allowed it
The status route predated any notion of capability negotiation and was written when the install was a single configuration. The stub was a placeholder kept for a planned feature, and a test was written against the placeholder to keep coverage numbers up. Transport mapping was written per message type, so the default branch was a silent `continue`.

## Fix
1. The stub and its two assertions are gone. The real digest remains `FollowUpAutopilot.maybeSendDailyDigest` (#313).
2. `src/agent/capability-contract.ts` declares each capability with the dependencies it needs, `describeCapabilities()` derives availability from what the runtime actually holds (a dependency check that throws counts as missing, and nothing throws), and `negotiateCapabilityContract()` gives legacy callers the current contract (#429).
3. Availability uses the actual configured service per capability: the presence of a model-backed planner no longer implies web search is configured (#486).
4. The transport declares an explicit capability contract, and unsupported inbound content is surfaced as an event with a reason instead of being dropped (#114).

## Verification
- `bun test --parallel tests/capability-contract.test.ts tests/team-coordinator/executive-control.test.ts`
- Fail-first: on the baseline a capability with a missing dependency reports available, and the stub reports `persisted: true` with no row written.
- Reproduction for the transport gap: send a non-text message through the Meta webhook mapper on the baseline and assert that no event exists, then assert a reasoned event exists after the fix.

## Prevention rule
Availability is derived from the dependency each capability needs, never from a constant, a component's presence or a stub; a capability that cannot be served must report unavailable with the missing dependency, and unsupported input must surface as an event rather than disappear.

## Reusable lesson
A status surface that cannot be wrong is not a status surface. Derive it from the thing it depends on, and delete placeholders rather than testing them, because a test against a stub certifies a feature the product does not have.

## Related code
- `src/agent/capability-contract.ts`
- `src/agent/capabilities-api.ts`
- `src/agent/team-coordinator/executive/briefing.ts`
- `src/transport/meta-cloud-api.ts`

## Related tests
- `tests/capability-contract.test.ts`
- `tests/team-coordinator/executive-control.test.ts`

## Status
Resolved
