# FL-144: The Session Lock and Send Ledger Proven Only at Their Seams

- **Origin PR:** #734
- **Merged commit:** `e244395`
- **Failure Class:** Untested Recovery / Process Lifetime
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/persistence/crash-drill.ts`

## Context
The session lock keeps two owners from running at once, and the send ledger decides what an interrupted send becomes. Both were proven at unit level, at their seams.

## What happened
Nothing exercised a real process dying mid-send and then restarting, and the runbook had no crash recovery procedure.

## Observable symptom
Two invariants the product depends on, tested only as functions, with no evidence about what a SIGKILL actually leaves behind.

## Impact
A lock released by the kernel with no cleanup, a send left uncertain, and a second owner refused are all behaviours of a dying process, not of a function call. If any of them is wrong, the operator finds out in production with no procedure to follow.

## Incorrect assumption
That unit tests of the seams cover the crash. A crash removes the process, so the properties that matter are the ones that survive it: what the kernel releases, what the ledger can still see, and what a restart does.

## Root cause
Confirmed: no drill ran a real owner process to a SIGKILL, and the runbook had no recovery procedure.

## Why the architecture allowed it
The invariants were implemented in units that could be tested in isolation, and the process-level behaviour they depend on was assumed rather than exercised.

## Fix
1. `bun run cli drills crash` kills a real owner process with SIGKILL while a send is in flight and proves what a restart sees: a second owner is refused while the first runs, the kernel releases the session lock with no cleanup, and recovery marks the interrupted send uncertain.
2. `docs/runbooks/install-upgrade-rollback-drills.md` gains the crash recovery procedure (22 lines).

## Verification
`tests/crash-drill.test.ts` gains 53 lines, and the drill is 124 lines of `src/persistence/crash-drill.ts`.

## Prevention rule
An invariant that depends on process lifetime is proven by killing a real process, and the recovery procedure it implies is written in the runbook next to the drill.

## Reusable lesson
Unit tests prove functions; crashes prove systems. When the guarantee involves a lock, a restart or a half-finished write, the only convincing test kills the thing.

## Related code
- `src/persistence/crash-drill.ts`
- `src/persistence/crash-drill-child.ts`
- `src/persistence/install-drills.ts`

## Related tests
- `tests/crash-drill.test.ts`

## Status
Resolved
