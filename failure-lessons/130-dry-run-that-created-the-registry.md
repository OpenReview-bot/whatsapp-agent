# FL-130: A Dry Run That Printed "Nothing Was Written" and Wrote the Registry

- **Origin PR:** #883
- **Merged commit:** `2f6259c`
- **Failure Class:** Read Path Side Effect / Operator Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/accounts/account-binding.ts`

## Context
`bun run cli migrate-account <id> --work <folder>` plans an account migration. Without `--apply` it is a dry run.

## What happened
The dry run printed "Dry run only; nothing was written", but it first called `openAccountRegistry`, which created the registry folder, set it to 0700, and created and migrated the registry database. The operator was told nothing was written while three things were written.

## Observable symptom
A dry run that changes the filesystem, including creating and migrating a database, and reports that it did not.

## Impact
An operator runs a dry run to see what would happen, on a machine where they may not have intended to create anything, and the registry they were inspecting is now created by the inspection. The message makes it worse: it removes any reason to check.

## Incorrect assumption
That opening a store is a read. Opening through the application's own path creates, sets permissions and migrates, which are all writes.

## Root cause
Confirmed: the dry-run path used the writable registry opener, and the printed message was not derived from what the command did.

## Why the architecture allowed it
There was one way to open the registry, built for the command that intends to write. The dry run reused it because it needed the same view.

## Fix
1. The dry run plans from a read-only view of the registry: it creates no folder or database and changes no permissions.
2. With no registry yet, every account reads as unknown, so the plan prints with its blockers and the command exits 1.
3. Only `--apply` opens the registry for writing.

## Verification
`tests/account-migration-dry-run.test.ts` (new, 77 lines) asserts that a dry run leaves no folder, no database and unchanged permissions.

## Prevention rule
A dry run opens read-only views and cannot create, migrate or chmod anything, and the message it prints is a statement about what the code path actually did.

## Reusable lesson
"Nothing was written" is a claim, and it is only true if the code was built to make it true. A dry run that shares an opener with the real command inherits the real command's writes.

## Related code
- `src/accounts/account-binding.ts`
- `src/accounts/account-registry.ts`
- `src/accounts/account-migration.ts`
- `src/cli-operations-command.ts`

## Related tests
- `tests/account-migration-dry-run.test.ts`

## Status
Resolved
