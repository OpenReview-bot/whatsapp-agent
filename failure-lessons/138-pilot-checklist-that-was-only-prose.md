# FL-138: A Pilot Checklist Nothing Ran and Nobody Signed

- **Origin PR:** #778
- **Merged commit:** `a16cf88`
- **Failure Class:** Process Evidence / Unenforced Checklist
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/accounts/pilot-gate.ts`

## Context
`docs/MVP_LAUNCH_READINESS.md` carried the pilot checklist, including the drills, a migration rehearsal and a pairing approval (AC-25).

## What happened
Nothing ran the checklist, kept evidence, or recorded who authorized a pilot. Every item was a sentence a person could tick without running anything.

## Observable symptom
A pilot authorised with no record of what was checked, by whom, or on what evidence.

## Impact
The checklist exists to answer one question after something goes wrong: was this install actually proven before it went live. Prose cannot answer it, and the person who signs is asked to vouch for work they may not have run.

## Incorrect assumption
That documenting a check performs it. A checklist in a markdown file is a plan, and a plan with no executor produces no evidence.

## Root cause
Confirmed: the checklist had no runner, no output and no signoff field.

## Why the architecture allowed it
The readiness work was written as documentation while the drills it named lived as CLI commands, and nothing connected the two.

## Fix
1. `bun run cli pilot-check --out <folder> [--signoff "<name>"]` runs the gate on throwaway directories: the clean-install, upgrade, rollback, crash and mode-rollback drills, and a migration rehearsal (dry run with zero writes, a run cut short during the copy, a resume that verifies the fingerprint, the source unchanged).
2. The run writes an evidence bundle to the output folder and records the signoff name.
3. `docs/runbooks/account-migration-cutover.md` and `docs/MVP_LAUNCH_READINESS.md` point at the command.

## Verification
`tests/pilot-gate.test.ts` (new, 77 lines) covers the gate and the evidence bundle.

## Prevention rule
A checklist that authorises a launch is a command that runs the checks, writes the evidence and records who signed, and the document links to it.

## Reusable lesson
Readiness prose drifts away from what the system actually proves. If a check matters, make it executable and keep its output, because the only useful answer later is evidence with a name attached.

## Related code
- `src/accounts/pilot-gate.ts`
- `src/cli.ts`

## Related tests
- `tests/pilot-gate.test.ts`

## Status
Resolved
