# FL-139: Moving a Live Install Into an Account With No Interruption Contract

- **Origin PR:** #777
- **Merged commit:** `6c85fb4`
- **Failure Class:** Migration Safety / Interruption
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/accounts/account-migration.ts`

## Context
Backups, restores and install drills existed, but there was no way to move an existing single-session install into a registered account (#217).

## What happened
The move involves copying several SQLite files and a paired number into a registered account, and there was no dry run, no interruption contract and no cutover document. An operator moving a live install had nothing that told them what the plan was, what would happen if the copy was cut short, or how to resume.

## Observable symptom
A migration attempted by hand, with no way to see the plan first and no defined state after an interruption.

## Impact
A cut-short copy leaves an account half-populated with no record of where it stopped, and the source may already have been touched. That is the failure mode the whole migration exists to avoid.

## Incorrect assumption
That a copy either completes or does nothing. A process killed mid-copy leaves a partial destination, and the only safe answer is a journal that says where it got to.

## Root cause
Confirmed: no migration path existed at all, so there was no journal, no fingerprint check and no resume.

## Why the architecture allowed it
Account migration sat outside the existing backup and drill machinery, so the guarantees those had (a plan, a fingerprint, a rehearsal) were not inherited.

## Fix
1. `bun run cli migrate-account <id> --work <folder>` prints a dry-run plan and writes nothing: each SQLite file with its schema versions, the paired number, the source fingerprint, the isolation scopes not yet proven, and every blocker.
2. The migration is journaled, so an interrupted run resumes and verifies the fingerprint, and the source is left unchanged.
3. `docs/runbooks/account-migration-cutover.md` (new, 90 lines) documents the cutover.

## Verification
`tests/account-migration.test.ts` (new, 190 lines) covers the dry run, the interruption and the resume.

## Prevention rule
A migration that can be interrupted carries a journal, verifies the source fingerprint on resume, and ships with a dry run that writes nothing and a cutover document.

## Reusable lesson
The dangerous part of a migration is not the copy, it is the state after it stops. Plan first, journal as you go, and leave the source untouched until the destination is proven.

## Related code
- `src/accounts/account-migration.ts`
- `src/cli.ts`

## Related tests
- `tests/account-migration.test.ts`

## Status
Resolved
