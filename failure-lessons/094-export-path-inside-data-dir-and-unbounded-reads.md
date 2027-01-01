# FL-094: Exports Written Into the Data Directory, and Reads With No Whole-Text Mode

- **Origin PR:** #1145
- **Merged commit:** `78744e6`
- **Failure Class:** Data Handling / Boundary Discipline
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/cli-contact-command.ts`

## Context
The CLI read path for #1060 lets an operator inspect a customer's data from a private copy of the database (`bun run cli contact export`, `chats search`, `messages search`). This PR closes the last two acceptance criteria of that issue.

## What happened
`contact export <phone> --out <file>` wrote to whatever path it was given. Nothing stopped `--out ./data/contact-export.json`, so an export of one customer's messages landed inside the data directory that backups, restores and portable exports carry: the file left the read path and became part of the install's own state, and erasing that customer did not erase the copy.

In the same read path, `messages search` cut every hit to a 160-character excerpt with no way to see the rest, so an operator who needed the actual message had to open the database by hand, outside the audited read path that #1060 exists to provide.

## Observable symptom
An export could be written under `data/`, silently widening what a backup carries; and a search hit could never be read in full from the CLI.

## Impact
An erasure that reports success while a copy of the customer's messages sits inside the data directory is a false erasure. A read path that cannot show the whole text pushes operators to unaudited reads.

## Incorrect assumption
That an export destination is the operator's business: a path is data handling, not a preference, because the data directory is the unit that gets backed up, restored and exported wholesale. The second assumption was that a bounded excerpt is always enough, when the excerpt protects against accidental dumping, not against a deliberate read.

## Root cause
Confirmed: the export path was validated for writability and permissions, never for location. `contact()` resolved `--out` and wrote it; `dataDir` was in scope but was not compared against the target. The excerpt was a hard cut inside `projectMessage`, with no option to lift it.

## Why the architecture allowed it
The audit chain, the `0600` mode and the no-overwrite rule all treat the export as a file on disk, and each of those checks passes for a file inside the data directory. Nothing in the design said the data directory is a place the CLI never writes customer data into.

## Fix
1. `insideDataDir(target, dataDir)` in `src/cli-contact-command.ts` compares real paths on both sides (`realpathSync` for anything that exists, `resolve` otherwise) and joins the real parent with the target's basename, so a symlinked parent is followed rather than trusted. A path that resolves into the data directory, directly or below it, is refused with a short message.
2. `ProjectionOptions.raw` in `src/cli-read-commands.ts`: `messages search --raw` returns the whole message text instead of the excerpt, and prints its warning on stderr so `--json` keeps exactly one object on stdout.
3. `READ_USAGE` names both `--show-phones` and `--raw`, so the opt-in is discoverable rather than folklore.

## Verification
- `tests/contact-export-path.test.ts` covers a path inside the data directory, a path below it, a symlinked parent, and a path outside it that must still work.
- `tests/cli-phone-mask.test.ts` covers `--raw` returning the full text while the default stays bounded.

## Prevention rule
When a command writes customer data to a path the caller chooses, compare the resolved path against the data directory, following symlinks on the parent, and refuse before writing. When a read path truncates, give it an explicit whole-value mode whose warning goes to stderr.

## Reusable lesson
A path is a data-handling decision. The checks that make a write safe (permissions, no overwrite, an audit row) say nothing about where the bytes land, and the directory that gets copied is the one that decides what an erasure actually erases.

## Related code
- `src/cli-contact-command.ts`
- `src/cli-read-commands.ts`

## Related tests
- `tests/contact-export-path.test.ts`
- `tests/cli-phone-mask.test.ts`
- `tests/cli-read-commands.test.ts`

## Status
Resolved
