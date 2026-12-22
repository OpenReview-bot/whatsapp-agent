# Supported artifacts (#226)

This table claims only what the merged drills prove. Each customer setup
is installed and run by us, so a row is "supported" when the drills run on
that path and pass. Anything else is marked as not yet proven.

| Artifact | Status | What proves it |
| --- | --- | --- |
| Source checkout run with Bun 1.4 (`bun install`, `bun run start`) | Supported | `bun run cli drills` on this path: clean install, upgrade, rollback, crash, mode rollback, second owner. Also the migration rehearsal and pairing check in `bun run cli pilot-check` |
| Container image (`Dockerfile`, `docker-compose.yml`) | Supported for the data path | Same code and data directory layout as the source checkout. Run the drills inside the container (`docker compose run --rm whatsapp-agent bun run cli drills`). CI lints the image definition but doesn't boot it |
| Bun bundle plus Bun runtime (route B in `docs/architecture/executable-packaging-spike.md`) | Chosen route (#225), not supported yet | The spike measured a working server, CLI and doctor from the install folder. Before it can be supported, `ui/dist`, the data directory and the document worker have to resolve relative to the bundle, and the doctor patch check has to read the inlined patch |
| Single-file executable (`bun build --compile`), Node SEA, pkg | Not supported | Blocked or out of scope per the spike and the #225 decision |

## What each drill covers

See `docs/runbooks/install-upgrade-rollback-drills.md`. In short:

- **No second owner:** the crash drill and the second-owner drill refuse a
  second runtime on the same session, directly, through a symlink, or from
  another install folder. A restore or erasure is refused while a runtime
  runs.
- **No secret exposure:** every drill plants canary secrets in the session
  credentials and fails if one shows in its report, the doctor output, the
  schema status, the backup manifest, process output or error text.
- **Restore verified:** the rollback drill restores the pre-upgrade backup
  byte for byte, and the migration rehearsal resumes after an interruption
  without touching the source.

## Sign-off

The owner signs off, and nobody else does it for them. `bun run cli
pilot-check --out <folder> --signoff "<name>"` records the sign-off in the
evidence bundle only when every check passes.
