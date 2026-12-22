# Account migration and cutover runbook (#220)

This moves an existing single-session install into a registered account
(#217) with its own data directory. One process still runs one WhatsApp
account (#505). The old data directory is never written or removed, so
rolling back means starting the old process again.

## Pilot gate

Before a pilot, run the checklist gate. It uses throwaway directories only:

```bash
bun run cli pilot-check --out /srv/whatsapp-agent/pilot-evidence/2027-01 --signoff "Name"
```

It runs the clean-install, upgrade, rollback, crash and mode-rollback
drills, a migration rehearsal with an interruption that has to resume, and
the pairing-approval check. It writes `pilot-evidence.json` (owner-only)
with every step's result. The sign-off is recorded only when every check
passes, so `authorized: true` means green evidence plus a named person.
Without `--signoff`, or with any failure, the pilot is not authorized and
the command exits 1 on a failure.

## Before you start

1. Create the account with its data directory and a session directory
   inside it (`<dataDir>/session`). Use the dashboard, or
   `POST /api/accounts` with `WA_ACCOUNT_REGISTRY_DIR` set. The account
   data directory must be empty or missing.
2. Take an ordinary backup: `bun run cli backup --out <folder>`.

## 1. Dry run (writes nothing)

```bash
WA_ACCOUNT_REGISTRY_DIR=/srv/whatsapp-agent/registry \
DATA_DIR=/srv/whatsapp-agent/data \
bun run cli migrate-account acct_... --work /srv/whatsapp-agent/migrations/sales
```

The plan lists each SQLite file with its schema versions, whether the
session is paired and with which number, the source fingerprint, the
isolation scopes the inventory has not proven yet, and every blocker:

| Blocker | What to do |
| --- | --- |
| `account_not_found`, `account_not_active` | Check the id; resume a suspended account |
| `source_missing`, `unreadable_store` | Point `DATA_DIR` at the live install; run `bun run cli db status` |
| `source_is_target` | The account must have its own new directory |
| `target_not_empty` | Use an empty directory for the account |
| `session_outside_data_dir` | Recreate the account with `<dataDir>/session` |
| `number_conflict` | Another account already serves the paired number |

Unproven scopes are listed for review, and they don't block the move,
because each account keeps its own process and its own directories.

## 2. Freeze and apply

Stop the agent on the old directory. The run refuses while any agent
shares it.

```bash
bun run cli migrate-account acct_... --work /srv/whatsapp-agent/migrations/sales --apply
```

The run journals each phase in `<work>/journal.json`:

1. **plan**: the blockers are checked again and the source fingerprint is recorded.
2. **backup**: a verified backup into `<work>/backup`.
3. **copy**: a restore of that backup into the account directory.
4. **verify**: the copy's fingerprint must match the source.
5. **switch**: the account is ready to start on its own directory.

If the run stops at any point (power cut, a crash, Ctrl-C), run the same
command again with the same `--work` folder. Finished phases are skipped.
A partial copy is moved to `<work>/quarantine-*` and never deleted. If the
source changed after the plan, the run stops with `source_changed`: start
again with a new work folder.

## 3. Cut over

Start the account process:

```bash
WA_ACCOUNT_REGISTRY_DIR=/srv/whatsapp-agent/registry \
WA_ACCOUNT_ID=acct_... \
DATA_DIR=<account data directory> \
bun run start
```

The session keys moved with the data, so the number is already paired. A
new pairing (another number, or after a logout) needs the owner's pairing
grant first: `POST /api/accounts/<id>/pairing-grant`. A grant lasts 15
minutes by default (60 at most) and starts one pairing.

## Rollback

Stop the account process and start the old one on the old `DATA_DIR`. It
was never written. Remove the account directory only after the pilot
signs off, and keep the work folder backup until then.

## Supervisor

No process supervisor is part of this cutover. One will be added only if
the crash and interruption drills (`bun run cli drills crash`, and the
interruption tests in `tests/account-migration.test.ts`) show the account
process can't recover by itself.
