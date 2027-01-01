# FL-114: A Pre-Upgrade Snapshot That Vanished With the Container

- **Origin PR:** #1031
- **Merged commit:** `b443280`
- **Failure Class:** Deployment Parity / Data Safety
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check
- **Primary Source:** `deploy/coolify/docker-compose.yml`

## Context
`WA_UPGRADE_SNAPSHOT=1` writes a pre-upgrade snapshot before a store migration touches the data. It is the only copy of the old data if the migration goes wrong.

## What happened
The snapshot only persisted with the root `docker-compose.yml`. The Coolify and Dokploy templates did not pass the flag, and they mounted only `/app/data`, so a snapshot written outside that path disappeared with the container that performed the migration. `DEPLOYMENT.md` told direct-image and Render users to mount only `/app/data` as well.

## Observable symptom
A deployment that reports snapshots enabled, a migration that runs, and no snapshot anywhere afterwards.

## Impact
The one safety net for a destructive migration is missing on the managed deployments, which are exactly the ones where the owner cannot inspect the filesystem themselves. The failure only shows up when someone needs the snapshot.

## Incorrect assumption
That the documented path is the deployed path. The feature worked in the reference compose file, and every template and every guide was a separate copy that had not been updated with it.

## Root cause
Confirmed: the flag and the snapshot volume existed only in the root compose file; the Coolify and Dokploy templates passed neither, and the deployment guide described only `/app/data`.

## Why the architecture allowed it
Deployment configuration is duplicated per template with no shared source, so a feature added to one file has no mechanism that reaches the others.

## Fix
1. Both templates pass `WA_UPGRADE_SNAPSHOT=1` and mount a named volume at `/app/upgrade-snapshots`.
2. `DEPLOYMENT.md` tells direct-image users to mount that path too, and explains that Render's single disk at `/app/data` does not cover it, with a `DATA_DIR` layout that does for a new service.
3. `docs/ENDPOINTS_AND_ENVIRONMENT.md` and the implementation status follow.

## Verification
The PR records the template and documentation changes together; the snapshot path is now outside the data directory on every supported deployment and mounted as a volume.

## Prevention rule
A data-safety feature is only enabled when every deployment template and every deployment guide carries it, and its files live on a volume, never in the container's own filesystem.

## Reusable lesson
Duplicated deployment configuration drifts silently in the direction of the least-used template. When a feature protects data, the templates are part of the feature, and shipping it in the reference file alone ships it nowhere.

## Related code
- `deploy/coolify/docker-compose.yml`
- `deploy/dokploy/fable-whatsapp-agent/docker-compose.yml`
- `DEPLOYMENT.md`

## Related tests
- Covered by the deployment template files themselves and the upgrade snapshot tests in `tests/upgrade-snapshot.test.ts`.

## Status
Resolved
