# FL-070: Unversioned SQLite Schema Evolution & Silent Table Migration Failures

## Context
Embedded SQLite persistence, schema initialization, and multi-release database upgrades (`src/domain/schema-migrations.ts`, `src/domain/db.ts`). Tracked in PR #374 and Issue #248.

Additional evidence: #374 `bf4a7518` recorded a schema version for stores that change shape, #379 `987535a5` versioned every runtime store and added `db status`, #383 `d9e621a1` versioned the eleven Team Coordinator modules with an upgrade test from 1.7.0, #571 `28bf2c82` proved every store reaches the current schema from every earlier version through `src/persistence/sqlite/migration-matrix.ts`, and #384 `5c0042ad` plus #388 `84fc1f5c` removed the twenty private `new Database(...)` call sites and the per-store file names that made the drift possible.

## What happened
Across releases, SQLite stores initialized tables using `CREATE TABLE IF NOT EXISTS` at process startup and executed inline `ALTER TABLE ADD COLUMN` statements. Critically, several of these column additions (such as `chats.group_policy` and `drafts.tool_call`) were wrapped in generic `try/catch` blocks that swallowed all errors silently (`catch {}`). If an `ALTER TABLE` statement failed due to a disk I/O error, temporary lock contention, or syntax discrepancy, the exception was discarded without logging. The application continued running with a stale schema missing expected columns, causing downstream queries to crash at runtime. Furthermore, databases lacked any on-disk record of their current schema version, making it impossible for diagnostics or support to determine what schema version was actually present.

## Observable symptom
- Application booted cleanly but threw runtime `SQLITE_ERROR: no such column: group_policy` or `tool_call` during active operations.
- Silent failures during database migration with zero warning output in server logs.
- Unpredictable behavior when rolling back or upgrading versions because database versioning was untracked.

## Impact
- Latent runtime crashes during production customer turns.
- Inability to verify database compatibility across application releases.

## Incorrect assumption
1. Assuming that catching and discarding `ALTER TABLE` exceptions is a safe idiom for handling duplicate column errors in SQLite.
2. Assuming `CREATE TABLE IF NOT EXISTS` is sufficient for managing evolving relational schemas without explicit version tracking.

## Root cause
- **Confirmed**: Lack of formal schema version tracking and silent error swallowing in embedded SQLite migration logic.

## Why the architecture allowed it
The system relied on lightweight ad-hoc table creation in individual domain stores rather than a unified, version-controlled database migration framework.

## Fix
1. **Explicit Schema Migrations Ledger (`src/domain/schema-migrations.ts`)**: Introduced a canonical `schema_migrations` table tracking applied migrations with monotonic integer versions (`version`, `applied_at`, `description`).
2. **Atomic Transactional Migrations**: Each schema change is wrapped in an atomic transaction that records its version upon success.
3. **Fail-Closed on Migration Failure**: Migration errors are never swallowed. If a DDL statement fails, the error is immediately logged and rethrown, preventing the application from starting in an inconsistent state.
4. **Diagnostic Introspection**: Added schema version reporting to system health checks and `cli doctor`.

## Verification
Verified with automated regression tests:
- `tests/schema-migrations.test.ts`: tests fresh initialization, sequential version upgrades, idempotent re-runs, and transaction rollbacks on failure.
- `tests/db-initialization.test.ts`: validates schema integrity across all embedded stores.
- Clean execution: `bun test tests/schema-migrations.test.ts`.

## Prevention rule
All persistent embedded SQLite stores whose schema evolves across releases MUST record their schema version in a dedicated `schema_migrations` table using monotonic integer versions. Swallowing DDL or migration errors is strictly prohibited; migration failures must fail closed and halt startup.

## Reusable lesson
Never rely on `CREATE TABLE IF NOT EXISTS` or exception-swallowing `ALTER TABLE` snippets for production database evolution, even in local SQLite. Explicit migration ledgers with monotonic versioning and atomic transactions are mandatory to ensure code-to-schema consistency.

## Related code
- `src/domain/schema-migrations.ts`
- `src/domain/db.ts`

## Related tests
- `tests/schema-migrations.test.ts`
- `tests/db-initialization.test.ts`

## Status
Resolved
