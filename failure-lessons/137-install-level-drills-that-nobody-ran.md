# FL-137: A Second-Owner Refusal Nobody Had Proven at Install Level

- **Origin PR:** #779
- **Merged commit:** `79bbd6c`
- **Failure Class:** Untested Invariant / Install Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/persistence/install-drills.ts`

## Context
The product refuses to run two owners against one session and refuses a restore while an install is running. The crash drill showed one second-owner refusal inside its kill scenario.

## What happened
No drill proved the install-level story. Nothing checked that a running install refuses a second runtime reaching its session another way, or refuses a restore while it runs, and there was no supported-artifact matrix (AC-31).

## Observable symptom
An invariant documented as protected, with no executable evidence that it holds outside one narrow scenario.

## Impact
The refusals exist to keep two owners from writing one session. A refusal that was never exercised outside a kill scenario is a claim, and the moment it silently stops working is the moment two runtimes share a data directory.

## Incorrect assumption
That a guard tested in one scenario holds in the others. The crash drill's refusal ran inside a kill, which is not how a second owner usually appears.

## Root cause
Confirmed: the drill coverage stopped at one scenario, and no artifact matrix recorded what is supported.

## Why the architecture allowed it
Drills existed per scenario rather than per invariant, so each new way of reaching the session needed its own drill and nobody had written one.

## Fix
1. `bun run cli drills second-owner` starts a stand-in runtime process that owns the session and shares the data directory, and proves the refusals while it runs.
2. `docs/SUPPORTED_ARTIFACTS.md` (new, 33 lines) records the matrix, and `docs/runbooks/install-upgrade-rollback-drills.md` documents the drill.

## Verification
The drill runs in the pilot gate, and the runbook records what it proves.

## Prevention rule
Every safety invariant has an executable drill that reaches it the way it would actually be reached, and the supported artifacts are written down as a matrix rather than implied.

## Reusable lesson
A refusal proven in one scenario is proven for that scenario only. If the invariant matters, the drill has to arrive at it the way an operator or a second process really would, or the guard is a comment.

## Related code
- `src/persistence/install-drills.ts`
- `src/persistence/crash-drill.ts`
- `src/accounts/pilot-gate.ts`

## Related tests
- `tests/pilot-gate.test.ts`

## Status
Resolved
