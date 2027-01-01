# FL-100: A Demo World That Could Reach a Real Customer or Change Between Runs

- **Origin PR:** #1097
- **Merged commit:** `76eb568`
- **Failure Class:** Test Data / Boundary Discipline
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/demo/seed.ts`

## Context
The demo cockpit (#1054) needs a dataset an operator can open and walk through: chats in Arabic and English, drafts waiting for approval, and a catalog. Before this PR there was no seed, so anyone demonstrating or testing the cockpit invented data by hand.

## What happened
Hand-made demo data is the failure this PR prevents, and it fails in two ways that both matter here. A number typed by hand is a real number somewhere: a demo chat that a live transport or a broadcast picks up is a message to a stranger. And a dataset created ad hoc differs on every run, so nothing about the cockpit can be asserted in a test.

## Observable symptom
A demo chat addressed to a real phone number, or a screen whose contents cannot be reproduced twice.

## Impact
On a WhatsApp agent, sending to a real number is the worst failure the product can have, and it arrives through a fixture rather than through code. A non-deterministic seed also makes every cockpit test a guess.

## Incorrect assumption
That demo data is harmless because it is only demo data. The seed writes through the same store APIs the product uses, so whatever it writes is indistinguishable from real data once it is in the store.

## Root cause
Confirmed by the shape of the fix: the seed had to be built as a deterministic world confined to the reserved fictional `120255501xx` range and written into the isolated demo data directory, because nothing in the product distinguishes demo rows from real ones.

## Why the architecture allowed it
The store API has no notion of a demo tenant. Isolation therefore lives in where the data is written and which numbers it uses, which are properties of the seed rather than of the store.

## Fix
1. `src/demo/seed.ts` writes a fixed world through the real store APIs (`addMessage`, `saveDraft`) into the isolated demo data directory: 7 chats (6 direct, 1 group), 12 messages, 3 pending drafts, and `DEMO_CATALOG` with 4 bilingual items.
2. Every number is in the reserved fictional `120255501xx` range, so no demo chat can address a real person.
3. The seed is deterministic, so the cockpit's contents are the same on every run.
4. `DemoSeedCounts` reports what was written, so a test can assert the world rather than sample it.

## Verification
`tests/demo/seed.test.ts` (new, 39 lines) runs the seed and asserts the counts and the world it produced.

## Prevention rule
Demo and fixture data is written into an isolated directory, uses only reserved fictional contact ranges, and is deterministic; anything a live transport could act on never comes from a fixture.

## Reusable lesson
Fixtures run through the same APIs as production data, so a fixture is production data with a different origin. The safety has to be built into the numbers it uses and the directory it lands in, because the store will not tell them apart later.

## Related code
- `src/demo/seed.ts`

## Related tests
- `tests/demo/seed.test.ts`

## Status
Resolved
