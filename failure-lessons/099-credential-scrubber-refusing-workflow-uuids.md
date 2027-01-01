# FL-099: A Credential Scrubber That Refused One Workflow ID in a Few Hundred

- **Origin PR:** #1123
- **Merged commit:** `6908b9f`
- **Failure Class:** False Positive / Identity Validation
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/persistence/postgres/action-journal.ts`

## Context
The Postgres action journal records asynchronous work by identity: brand, contact, tool name, idempotency key and workflow ID. `requireIdentity` sends every one of those through the credential scrubber so a secret cannot end up in a journal row.

## What happened
The scrubber's card-number pattern matches a run of digits long enough to look like a card, and a UUID contains such a run now and then. A freshly generated workflow ID was therefore refused with "Credential-like value rejected in workflow ID". The rate is about one workflow in a few hundred, so the PGlite suite failed at random on unrelated pull requests, and in production the journal would refuse work that had already been accepted elsewhere.

## Observable symptom
An unrelated test suite failing intermittently on a randomly generated ID, and a production error naming a credential rule for a value that is not a credential.

## Impact
Flaky CI that costs every PR a rerun, and a production refusal at a point where the action has already been promised. The error blames a secret, so it sends whoever reads it looking in the wrong place.

## Incorrect assumption
That a pattern which matches a secret in prose is safe to apply to machine-generated identity. The scrubber was built for free text and then reused as a validator over values with known shapes.

## Root cause
Confirmed: `requireIdentity` ran the scrubber over every identity including canonical UUIDs, and the card-number pattern is a heuristic that collides with digit runs inside a UUID.

## Why the architecture allowed it
One function guarded every identity, so a heuristic tuned for text was applied to a closed set of shapes. There was no exemption for a value whose shape is already known and carries no secret.

## Fix
1. A canonical UUID (`CANONICAL_UUID`) passes straight through `requireIdentity`, with a comment saying why.
2. Every other identity still goes through the scrubber unchanged: brand, contact, tool name, idempotency key, and any caller-supplied workflow ID that is not a canonical UUID.

## Verification
`tests/postgres-pglite.test.ts` gains 17 lines: a canonical UUID is accepted, and a credential-shaped non-UUID value is still refused.

## Prevention rule
Apply a heuristic designed for free text only to free text. A value whose shape is fully known is validated by that shape, and the scrubber is not asked to make a second judgement about it.

## Reusable lesson
A guard that fires on generated values at a low but non-zero rate is worse than no guard at all: it makes the test suite untrustworthy and the production error misleading. When a heuristic starts refusing machine-generated input, narrow the input, not the heuristic.

## Related code
- `src/persistence/postgres/action-journal.ts`

## Related tests
- `tests/postgres-pglite.test.ts`

## Status
Resolved
