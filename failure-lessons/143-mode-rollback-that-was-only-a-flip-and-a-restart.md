# FL-143: Rolling Back the Runtime Mode Was a Flip Nobody Had Proved

- **Origin PR:** #737
- **Merged commit:** `5a81946`
- **Failure Class:** Untested Recovery / Install Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Test
- **Primary Source:** `src/persistence/mode-drill.ts`

## Context
#736 added the owner and legacy runtime modes, and documented that rolling back is a flip and a restart. The crash drill killed an owner mid-send.

## What happened
Nothing proved the data survives the flips. A kill while the session credentials were being rewritten was untested, and that is the case that forces a re-pair, which is the most expensive recovery there is for an owner.

## Observable symptom
A documented rollback path with no evidence, and a credential-write crash window nobody had exercised.

## Impact
A rollback that corrupts credentials turns a routine mode change into a re-pair, and the owner discovers it during the operation they were told was safe.

## Incorrect assumption
That a mode flip is configuration. The mode decides which runtime owns the session, and switching it while credentials are being rewritten is exactly when two owners or a half-written credential can exist.

## Root cause
Confirmed: the drill covered a kill mid-send only, and no drill walked the mode transitions.

## Why the architecture allowed it
Drills were written per scenario as they were thought of, and the mode feature arrived with documentation rather than with a drill.

## Fix
1. `bun run cli drills mode-rollback` walks `WA_RUNTIME_MODE` owner, legacy and owner again on a seeded directory. At each stop the mode resolves as named, the standalone MCP runner gets what it expects, and the data is intact.
2. The crash drill gains a leg that kills the process while the session credentials are being rewritten, and proves what a restart sees.
3. `docs/runbooks/install-upgrade-rollback-drills.md` records both.

## Verification
`tests/crash-drill.test.ts` gains 16 lines for the credential-write leg, and the mode drill is 71 new lines.

## Prevention rule
A documented recovery path is proven by a drill that performs it, including a kill in the middle of every write that would force a re-pair if it were torn.

## Reusable lesson
A rollback is a recovery path, and recovery paths are where a product is judged. If the documentation says a flip and a restart are enough, a drill has to do exactly that, or the sentence is a hope.

## Related code
- `src/persistence/mode-drill.ts`
- `src/persistence/crash-drill.ts`
- `src/persistence/install-drills.ts`

## Related tests
- `tests/crash-drill.test.ts`

## Status
Resolved
