# FL-098: Operator Reads Opening the Live Database and Upgrading It

- **Origin PR:** #1126
- **Merged commit:** `9b4cef3`
- **Failure Class:** Operational Safety / Read Isolation
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Structure
- **Primary Source:** `src/persistence/inspection-snapshot.ts`

## Context
Support needs to read chats and search messages on an agent that is wedged, mid-upgrade or under investigation. `bun run cli chats list|search` and `messages search` are the commands an operator reaches for.

## What happened
Those commands opened the live main database with the normal stores. Opening through the normal stores runs any pending migration, so a read performed the upgrade it was supposed to observe, and it wrote to the live file while the agent might be holding it. Nothing in the read left a trace of what was opened.

## Observable symptom
An inspection command that changes the database it inspects: a schema upgrade applied by a read, a live file mutated during support work, and no record that the read happened.

## Impact
The operator destroys the state they were called in to diagnose, and the evidence needed to explain the incident is gone. On a mid-upgrade agent, a read can also write a schema the running process does not expect.

## Incorrect assumption
That a read command reads. Opening a database through the application's stores is a write path: it migrates, it takes write locks, and it assumes the caller owns the file.

## Root cause
Confirmed: `src/cli-read-commands.ts` constructed `MemoryStore` directly against the live data directory, and the store's open path migrates.

## Why the architecture allowed it
There was one way to open the database, and it was built for the agent that owns the file. Nothing distinguished an operator reading from an inspection of an agent that is not the caller.

## Fix
1. New `src/persistence/inspection-snapshot.ts`: `openInspectionSnapshot` makes one consistent copy with `VACUUM INTO` over a read-only connection, into a fresh owner-only temp folder, opens the copy with the normal stores, and deletes the folder afterwards.
2. If opening the copy would upgrade its schema, the read is refused with `InspectionRefusedError` instead of migrating: an inspection never stands in for an upgrade.
3. The CLI commands report that refusal as a plain error through `CLI_EXIT`/`cliError` rather than crashing.
4. The live file is not written, and a write transaction the agent holds open does not block the read.

## Verification
`tests/inspection-snapshot.test.ts` (new, 121 lines) asserts the live file's hash is unchanged after a read, that an open write transaction neither blocks nor is disturbed, that the temp folder is removed, and that a copy needing an upgrade is refused.

## Prevention rule
Any command that inspects a database it does not own opens a private copy over a read-only connection, and refuses rather than migrates when the copy is older than the code.

## Reusable lesson
"Read-only" is a property of the connection and the copy, not of the function name. When the tool exists to observe a system in trouble, the observation must be unable to change what it observes.

## Related code
- `src/persistence/inspection-snapshot.ts`
- `src/cli-read-commands.ts`

## Related tests
- `tests/inspection-snapshot.test.ts`

## Status
Resolved
