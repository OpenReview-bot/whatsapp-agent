# FL-115: A Dangling Main Link Passed the Check and Skipped the Snapshot

- **Origin PR:** #1030
- **Merged commit:** `8274aec`
- **Failure Class:** File Safety Check / Data Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/persistence/upgrade-snapshot.ts`

## Context
With `WA_UPGRADE_SNAPSHOT=1`, the start checks whether a migration is pending and snapshots the data if it is. The data directory can hold a `main.db` link beside a side file.

## What happened
A dangling `main.db` link beside an up-to-date side file passed the check as "nothing pending". The store then created a fresh main database at the link target and migrated it, with no snapshot of the main data. The archive test also checked only schema versions, so a snapshot or a migration that dropped rows would still have passed.

## Observable symptom
A start that reports nothing pending, creates a new main database, and leaves no snapshot, while the old data is gone.

## Impact
The snapshot exists to make a bad migration recoverable. A check that reads "nothing pending" from an unreadable main file removes the protection exactly when the data is in an unexpected state, and the test that should have caught a row-dropping migration passed on schema versions alone.

## Incorrect assumption
That a link is a file. The check asked whether a main entry existed and whether the side file was current, and never whether the main entry could be read as a regular file.

## Root cause
Confirmed: nothing validated the main entry before the stores opened, and `tests/upgrade-snapshot.test.ts` asserted only schema versions.

## Why the architecture allowed it
The pending check was written against the side file, because that is what carries schema state. The main file was assumed present and readable, so its absence was interpreted as nothing to do.

## Fix
1. `assertMainIsFile` in `src/persistence/upgrade-snapshot.ts`, called right after the pending check and before any store opens: once a main entry is present, it must be a readable regular file, and the start stops otherwise.
2. The archive test seeds rows before the upgrade and requires them in the snapshot and in the migrated main file, so a snapshot or migration that drops rows fails.

## Verification
`tests/upgrade-snapshot.test.ts` gains 32 lines covering the dangling link and the row-preservation assertions.

## Prevention rule
A safety check that decides whether to snapshot validates every file it depends on, and the test for it asserts the data survived, not that the schema version moved.

## Reusable lesson
A check that reads one file to decide about another can conclude "nothing to do" from a file that is not there. When the consequence is unrecoverable, validate the inputs before trusting the verdict, and test the outcome the user cares about, which is the rows.

## Related code
- `src/persistence/upgrade-snapshot.ts`

## Related tests
- `tests/upgrade-snapshot.test.ts`

## Status
Resolved
