# FL-118: The Snapshot Decision Compared a Data Directory Against the Wrong Store List

- **Origin PR:** #984
- **Merged commit:** `79b6908`
- **Failure Class:** Comparison Basis / Data Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `src/persistence/upgrade-snapshot.ts`

## Context
`preUpgradeSnapshot` decides whether a data directory needs a snapshot before an upgrade by comparing the stores the directory records against the stores this build knows about.

## What happened
The comparison used the probe runtime's full store list. A directory built by the store alone carries 32 of the 49 stores this build knows, so the other 17 (`agent.actions`, `agent.connectors`, `agent.customer_context`, `agent.flywheel` and the rest) were always counted as missing. The decision was therefore made against a list the directory was never going to satisfy.

## Observable symptom
A pending-upgrade verdict driven by stores that do not exist in this deployment, so the snapshot decision reflects the probe's runtime rather than the directory in front of it.

## Impact
The check that guards a destructive migration answers a question about the wrong object. It either snapshots when nothing is pending or, worse in the other direction, treats a real difference as expected noise.

## Incorrect assumption
That every store the build knows is a store the directory should carry. The runtime can wire more stores than a data directory records, and the probe's list is a property of the probe.

## Root cause
Confirmed: the comparison used the probe runtime's store list instead of the set the directory itself carries.

## Why the architecture allowed it
The store list was read from the runtime because that is where a list of stores is available, and nothing distinguished "stores this deployment runs" from "stores this directory records".

## Fix
1. The comparison is made against the stores the directory carries, so a store the deployment does not run is not counted as missing.
2. `tests/upgrade-snapshot.test.ts` gains 28 lines covering a directory that carries a subset of the build's stores.

## Verification
`tests/upgrade-snapshot.test.ts` covers the subset directory and the pending verdict it produces.

## Prevention rule
A comparison about a data directory uses what the directory records, never a list borrowed from the runtime that happens to be nearby.

## Reusable lesson
When two lists are compared, both must describe the same object. A safety decision built on a list from the wrong side is confidently wrong, and it fails in whichever direction the extra entries push it.

## Related code
- `src/persistence/upgrade-snapshot.ts`

## Related tests
- `tests/upgrade-snapshot.test.ts`

## Status
Resolved
