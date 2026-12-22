# Install, upgrade, rollback, crash and second-owner drills runbook (#226, #202)

The backup, migration and doctor surfaces each prove their own half. The
drills prove the operator story end to end: a fresh install boots, an older
schema upgrades without losing rows, and a failed upgrade restores the
pre-upgrade snapshot byte-identically. They run on throwaway data
directories and never touch the live `DATA_DIR`.

## Run them

```bash
bun run cli drills            # all six drills
bun run cli drills rollback   # one drill: clean-install | upgrade | rollback | crash | mode-rollback | second-owner
bun run cli drills --keep     # keep the throwaway directories for inspection
```

Exit code is 1 when any drill fails, so the drills can gate a release.

## What each drill proves

- **clean-install** — an empty directory boots (migrations run, a write
  commits), the full runtime starts and stops on it (child-process probe
  with a stripped environment), `db status` records every store version
  with no gaps, `PRAGMA integrity_check` passes, the doctor preflight is
  green, and a second boot changes neither versions nor row counts. A
  non-empty directory is refused.
- **upgrade** — the previous schema version of the main store is built with
  the store's own migrations, seeded with rows in every table, snapshotted
  with `backup` (manifest checksums verified), then opened with the current
  code. The upgraded schema must match a fresh install, no version gaps, no
  seeded row or value lost, integrity intact, the full runtime must boot on
  the upgraded directory, and the pre-upgrade snapshot still verifies
  afterwards.
- **rollback** — a current install is seeded and snapshotted, then a
  synthetic migration that writes DDL and throws is forced. The runner must
  refuse it, the partial DDL must be rolled back with the schema version
  unchanged, and the current code must still open the directory. The failed
  directory is moved aside and the snapshot restored into an empty one:
  every restored file must match its manifest SHA-256 (byte-identical), the
  schema and content digests must equal the pre-upgrade fingerprint, the
  seeded rows must be readable, the doctor preflight must be green, and the
  full runtime must boot on the restored directory.
- **crash** (#202) — a stand-in owner process takes the session lock and
  starts one send (past its network-start marker, the point of no return
  for a real provider call). A second owner must be refused while it runs.
  The drill then kills it with SIGKILL: the kernel must release the session
  lock with no cleanup, restart recovery must mark the interrupted send
  `uncertain`, nothing may schedule it for an automatic resend, and the main
  database must pass `PRAGMA integrity_check`. A second owner is then killed
  while it rewrites the session credentials through the Baileys auth store,
  and the credentials must still load whole. No socket is opened and no
  provider is contacted.
- **mode-rollback** (#202) — a seeded directory walks `WA_RUNTIME_MODE`
  owner, legacy and owner again. At each stop the mode must resolve as named,
  the standalone MCP runner must get the channel that mode allows (read-only
  in owner mode, its own socket in legacy mode), the doctor preflight must be
  green and name the mode, and the schema, content and session credentials
  must match the starting digest. Rolling a mode back is the same flip and a
  restart.
- **second-owner** (#226) — a stand-in runtime process owns the session and
  shares the data directory. While it runs, a second runtime is refused on
  the same session, through a symlink to it, and from another install
  folder whose session points at it, and a restore or erasure is refused.
  After a SIGTERM stop, exactly one new runtime takes the session and
  maintenance can run again.

Every drill plants dynamically built canary secrets in the session
credentials and scans its own outputs — the report, the doctor text, the
schema status, the backup manifest and any error text. A hit fails the
drill and names the surface and canary index, never the secret value.

## Reading a failure

- A failed step names what broke and why; rerun that drill with `--keep`
  and inspect the kept directory (`db status` with `DATA_DIR` pointed at
  it, `restore` the kept archive into a scratch directory).
- "missing after upgrade" means an install from the previous version is
  stranded: a migration assumed a table or column an earlier version never
  created. Fix the migration, not the drill.
- "checksum mismatch" after restore means the archive changed after the
  backup or the restore wrote different bytes; treat the archive as
  untrusted and take a fresh snapshot.
- A canary hit means an output surface printed credential material. Find
  the surface in the report line, fix the printer, and rotate any real
  credential that reached the same surface.

## Operator rollback procedure (real upgrades)

1. Stop the service and every other writer to the data directory (CLI
   jobs, MCP server, schedulers), then take a snapshot:
   `bun run cli backup --out <folder>` and keep the folder outside the data
   directory. Keep writers stopped until the upgrade starts, so no message
   committed after the snapshot is lost on restore.
2. Keep the previous application artifact (or checkout) beside the new
   one. Upgrade and start the app. If a migration fails, the runner stops
   startup and rolls that step back; do not retry with a hand-edited
   database.
3. Reinstall the previous application version before touching the data.
   Restoring old data under the new application would run the same failing
   migration again on the next start.
4. Move the failed data directory aside (keep it for diagnosis), then, from
   the previous application version, `bun run cli restore <folder>` into an
   empty data directory.
5. Run `bun run cli doctor --preflight --strict` and
   `bun run cli db status`; serve only when both are clean.
6. If the backup had no session (`--no-session`), pair again with
   `bun run cli pair`.

## Crash recovery (real crashes)

1. Restart the agent. A crashed owner holds nothing: the session lock is
   released by the kernel, so no lock file needs deleting.
2. Run `bun run cli doctor`; the agent check should report the channel as
   ready once the socket reconnects.
3. Sends that were in flight when the process died are marked uncertain.
   The agent never resends them on its own, because the message may already
   have reached the customer. Check the chat on the phone, then retry from
   the dashboard only if it did not arrive.

## Manual clean-host checklist

The drills cover the container/source data path in CI. On a clean host,
additionally: install from the published artifact, run the drills, pair a
test number, send and receive one message, restart the app, and confirm
the message history and session survive the restart.

## Out of scope here

The supported-artifact matrix is in `docs/SUPPORTED_ARTIFACTS.md`. The
owner's sign-off is recorded by `bun run cli pilot-check --signoff` and is
never claimed for them.
