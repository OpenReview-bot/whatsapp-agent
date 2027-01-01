# FL-121: The Import Test Deleted the Three Tables That Made the Import Fail

- **Origin PR:** #980
- **Merged commit:** `3117531`
- **Failure Class:** Test Fidelity / Hidden Failure
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/persistence/postgres/sqlite-import-tables.ts`

## Context
The offline SQLite to PostgreSQL import copies every table of a SQLite database into PostgreSQL. It refuses to run when it finds a table it has no rule for, which is the right behaviour: an unknown table must not be dropped silently.

## What happened
Since WhatsApp Flows (#934) landed, every main SQLite database carried `meta_flows`, `meta_flow_sync_state` and `meta_flow_submissions`, and the import refused all of them with "Unaccounted SQLite tables in fable_whatsapp.db". The import test fixtures hid it by dropping those three tables before importing, so the suite stayed green while every real database failed.

## Observable symptom
An import that works in the test suite and refuses on every database produced by the current build.

## Impact
The offline migration path was broken for everyone and the tests said otherwise. The fixture was the only thing standing between the suite and the truth.

## Incorrect assumption
That a fixture which produces a working import is a fixture that represents a real database. Preparing the input to match the code is the opposite of testing the code against the input.

## Root cause
Confirmed: the fixtures removed the tables the import did not support, and the import's table list was not extended when Flows added three tables.

## Why the architecture allowed it
The import keeps an explicit table map, and the test built its input from that same map's expectations rather than from a database the product actually produces.

## Fix
1. `050_meta_flows.sql` and `src/persistence/postgres/sqlite-import-tables.ts` carry the three Flows tables, and the import copies the definitions, the sync state and the submission receipts under the legacy brand.
2. A database opened before Flows existed imports as empty, and one that records the Flows schema version but lacks the tables is handled rather than refused.
3. `tests/pg-migration.test.ts` changes 84/26 so the fixture no longer drops the tables, and the refusal is what the test would see.

## Verification
`tests/pg-migration.test.ts` and `tests/postgres-pglite.test.ts` cover the import with the Flows tables present.

## Prevention rule
A test fixture is built from what the product actually produces, never pruned to what the code currently supports, and a table the import does not know is a test failure rather than something to delete.

## Reusable lesson
When a fixture removes the thing that fails, the suite reports on a world that does not exist. The pruning usually arrives as a small convenience, and it hides a total outage of the path it is testing.

## Related code
- `src/persistence/postgres/sqlite-import-tables.ts`
- `src/persistence/postgres/sqlite-import-source-checks.ts`
- `src/persistence/postgres/migrations/050_meta_flows.sql`

## Related tests
- `tests/pg-migration.test.ts`
- `tests/postgres-pglite.test.ts`

## Status
Resolved
