# FL-088: Consent Accepted as an Assertion Instead of Verified Evidence

## Context
Team authorization and consent ingress in the team coordinator: `src/agent/team-coordinator/executive/enrollment.ts`, `policy-store.ts`, the consent ingress at the provider boundary, and `src/identity/contact-directory.ts`. Mined from PR #182, PR #183, PR #184, PR #185 and PR #153 (TC03).

## What happened
Consent to enrol a person into a team workflow was accepted as an assertion in the request: a bare claim that the contact had agreed, with no evidence that could be resolved to a real contact, workspace and identity version. The fix replaced the boolean with a typed record that has to be produced by a trusted adapter:

```ts
+/** Evidence must be resolved by a trusted host adapter, never supplied as an owner assertion. */
+export interface ConsentEvidence {
+  receiptId: string;
+  workspaceId: string;
+  projectId: string;
+  enrollmentId: string;
+  contactId: string;
+  jid: string;
+  identityVersion: number;
```

Enrolment then required current identity, so a grant bound to a stale contact or an old identity version was rejected rather than carried forward.

## Observable symptom
An enrolment that could be created by anyone able to send the request, with no artifact behind the consent, and grants that stayed valid after the contact identity changed.

## Impact
The product messages real people on the owner's behalf, so a grant built on an unverified assertion is the difference between a workflow and unsolicited messaging. Because the record looked complete, nothing downstream could tell the difference.

## Incorrect assumption
That a client-supplied flag describing consent is evidence of consent, and that a grant bound to an identity stays bound to the same person.

## Root cause
Confirmed: the consent decision trusted its input. The enrolment path took the claim from the caller instead of resolving evidence through a host adapter, and identity was not part of the grant's validity, so a grant outlived the identity it was issued for.

## Why the architecture allowed it
The team coordinator was built feature by feature, and consent arrived as a field on the request that already existed. The policy store persisted what it was given, and nothing in the contract distinguished a resolved receipt from an asserted one.

## Fix
1. `ConsentEvidence` is a structured record with a receipt id, workspace, project, enrolment, contact, jid and identity version, and it is resolved by a trusted host adapter rather than read from the request.
2. Enrolment rejects a bare assertion, persists the resolved evidence, and stores membership through the existing policy store in one transaction.
3. A grant is bound to the identity version it was issued for, and a stale identity or account is rejected rather than silently reused (#182).
4. The consent ingress is authenticated at the provider boundary (#183), the production authorization runtime composes it (#184), and scoped grant and consent controls are wired to it (#185).

## Verification
- `bun test --parallel tests/team-coordinator/onboarding.test.ts tests/team-coordinator/policy.test.ts`
- Fail-first: a request carrying a bare consent assertion created an enrolment on the baseline and is refused after the change; the same request with resolved evidence succeeds.
- The identity-version case is covered by the policy suite, which rejects a grant whose identity version no longer matches the directory.

## Prevention rule
Consent is a record produced by a trusted adapter and bound to a specific contact and identity version; a caller-supplied assertion is never sufficient, and a grant whose identity has moved is invalid rather than inherited.

## Reusable lesson
Any permission that authorises messaging a person needs evidence the system can resolve itself. When a boolean arrives from the client, the question to ask is what artifact in the system would be missing if the client were lying, and if the answer is "nothing", the field is not consent.

## Related code
- `src/agent/team-coordinator/executive/enrollment.ts` (`ConsentEvidence`)
- `src/agent/team-coordinator/policy-store.ts`
- `src/identity/contact-directory.ts`

## Related tests
- `tests/team-coordinator/onboarding.test.ts`
- `tests/team-coordinator/policy.test.ts`

## Status
Resolved
