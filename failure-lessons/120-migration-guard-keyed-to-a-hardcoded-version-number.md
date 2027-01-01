# FL-120: A Migration Guard Keyed to Version 44, Which Was No Longer the Notice Migration

- **Origin PR:** #982
- **Merged commit:** `a268aec`
- **Failure Class:** Schema Migration / Version Drift
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/persistence/postgres/migrations/048_operator_notices.sql`

## Context
The operator notice center (#925) needs its own tables in PostgreSQL. The repository runs a numbered migration stream (`VERSIONED_MIGRATIONS`), and several features were in flight at once.

## What happened
The feature branch carried a block that created the notice tables when `!versions.includes(44)`. By the time it merged, version 44 was the SLA ladder (#936), so on any database that already had 44 the guard was false and the notice tables were never created. The migration was renumbered to `048_operator_notices.sql` as a proper `VERSIONED_MIGRATIONS` entry, and the hand-written check was removed.

## Observable symptom
An existing installation, upgraded, with the notice tables missing and no error: the guard said the work was done because a different feature's version was present.

## Impact
A silent schema gap on exactly the installations that had been running longest, which then fails at the first write to a table that was never created. New installs would have worked, so the bug hides from the easiest test.

## Incorrect assumption
That a version number identifies a migration. The number identifies a position in a stream that other people are also appending to, so it identifies nothing on its own.

## Root cause
Confirmed: the guard was keyed to the literal 44 rather than to the migration's own identity, and the branch was written when 44 was still free.

## Why the architecture allowed it
The migration runner has a stream, but a feature branch could also guard itself with an ad hoc version check, which bypasses the runner's own record of what has been applied.

## Fix
1. `src/persistence/postgres/migrations/048_operator_notices.sql` is added to `VERSIONED_MIGRATIONS`, so the runner decides.
2. The `if (!versions.includes(44))` block is removed.
3. `tests/pg-migration.test.ts` gains 54 lines covering the new stream entry and the notice tables.

## Verification
`tests/pg-migration.test.ts` and `tests/operator-notices.test.ts` (new, 266 lines) cover the migration and the store.

## Prevention rule
A migration is identified by its own entry in the migration stream. A feature never guards itself with a hardcoded version number, because that number belongs to whoever else is appending to the stream.

## Reusable lesson
A hand-written version guard is a bet that nobody takes that number first, and on a busy repository that bet loses quietly. Let the runner record what has been applied; it is the only thing that knows.

## Related code
- `src/persistence/postgres/migrations/048_operator_notices.sql`
- `src/persistence/postgres/migrate.ts`
- `src/observability/notices.ts`

## Related tests
- `tests/pg-migration.test.ts`
- `tests/operator-notices.test.ts`

## Status
Resolved
