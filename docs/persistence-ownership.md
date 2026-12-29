# Persistence ownership (WA-009)

One authoritative store per domain. Configuration can never silently switch ownership.

| Domain | Authoritative store | Optional mirror |
| --- | --- | --- |
| Chats, messages, drafts | SQLite via `MemoryStore` | none |
| Send ledger (`send_intents`, `send_attempts`, `send_intent_events`) | SQLite via `MemoryStore` | none — Postgres cutover rejected until S01 migration lands |
| Inbound job ledger, follow-ups, capabilities | SQLite | none |
| Learning memory (`workbook.md`, `notebook.md`) | Local SQLite-mirrored files (`DualMemoryManager`) | Postgres `learning_state`, explicitly enabled |

## Rules

1. `DATASTORE=postgres` (full runtime cutover) throws at startup; the only supported
   runtime datastore is SQLite (`resolveRuntimeDatastore`).
2. The Postgres learning mirror activates only when `DATABASE_URL` is present AND
   `LEARNING_REMOTE_MIRROR` is not `0`/`false`/`off` (`resolveLearningMirror`).
   `DATABASE_TRANSACTION_URL` alone never activates it.
3. The mirror is never authoritative: local revisions are monotonic, remote writes are
   serialized, a stale remote never overwrites newer local state, and failures are
   observable via `DualMemoryManager.getPersistenceHealth()` and the agent's
   `learningMirror` status (`enabled`, `reason`, `degraded?`).
4. A mirror construction failure degrades loudly (warn + `learningMirror.degraded`);
   startup continues on the authoritative SQLite store.
5. Cutover path: when the S01 async migration lands, ownership moves per domain with a
   documented migration + rollback, never by environment side effect.

## Data files

`src/persistence/sqlite/data-files.ts` is the one list of runtime data files (#247). Every file name
and state directory comes from it, and a test fails when a source or script file names one itself, so
a backup, a privacy export and `db status` see the whole data directory. The files stay separate; the
registry is what ties them together. A store built on its own keeps using its older file name while
only that file exists, and refuses to start when both names exist.

| File | Owner | Holds |
| --- | --- | --- |
| `fable_whatsapp.db` | `src/domain/db.ts` (SqliteStore, through MemoryStore), the CRM and the Team Coordinator | chats, messages, drafts, contact dossiers, the send and inbound ledgers, CRM, broadcasts, memory and Team Coordinator tables |
| `executive-ceo.sqlite` | `src/agent/team-coordinator/executive/ceo-settings.ts` | executive assistant settings, team threads and follow-ups, reply routing and mediation decisions |
| `team-consensus.sqlite` | `src/agent/team-coordinator/executive/team-consensus-engine.ts` | team proposals and votes |
| `agent-knowledge.sqlite` (was `brand-knowledge.sqlite`) | `src/agent/brand-knowledge.ts` | brand sources and knowledge chunks |
| `agent-actions.sqlite` | `src/agent/tools.ts` | agent workflows and tool runs |
| `agent-connectors.sqlite` | `src/agent/connector-settings.ts` | brand sheet connectors |
| `agent-customer.sqlite` (was `agent-customer-context.sqlite`) | `src/agent/customer-context.ts` | customer facts and cases |
| `agent-followups.sqlite` | `src/agent/follow-ups.ts` | engagement triggers and opt-outs |
| `agent-quality.sqlite` | `src/agent/quality-loop.ts` | answer evaluations |
| `sales-catalog.sqlite` | `src/sales/catalog-store.ts` | the product catalog |
| `sales-pipeline.sqlite` | `src/sales/pipeline-store.ts` | sales deals and sales settings |
| `task-claims.sqlite` | `src/agent/task-switch-engine.ts` | task claims and dependencies |
| `initiated-conversations.sqlite` | `src/agent/conversation-initiator.ts` | conversations the agent started |
| `inbound-planner.sqlite` | `src/agent/inbound-planner.ts` | planned inbound turns |
| `contact-identity.sqlite` | `src/identity/contact-directory.ts` | contacts, their aliases and merges |
| `rsi-ledger.sqlite` | `src/domain/rsi-ledger.ts` | self-improvement transitions and weights |

State that is not SQLite: `session/` (the WhatsApp session keys; whoever has them can use the
number), `learning/` (workbook and notebook), `assistant-config/` (persona and policy),
`restore-snapshots/` (the rows a portable restore changed, as they were, so it can be undone;
the three newest are kept, owner-only, and erasing a contact clears them) and
`fable-patch-snapshots.json` (saved settings snapshots) and `mcp-vault.key` (the key that
seals saved MCP connector credentials; a backup carries it and a restore keeps it owner-only). The
session lease (`session/.wa-session-owner/lease.sqlite`) is a lock, not data.

## Backup and restore

`bun run cli backup [--out <folder>] [--no-session]` writes a new folder while the agent keeps running:
every registered data file copied with `VACUUM INTO` (one committed state, so a writer's open
transaction stays out), the `learning` and `assistant-config` folders, the state files, and the
WhatsApp session unless `--no-session` is given. The session's ownership lease
(`session/.wa-session-owner`) is never copied. `manifest.json` lists every file with its size, its
SHA-256 and, for a database, the schema version of each store inside it. The folder and its files are
readable by this user only, because the session keys let whoever has them use the number. Files in a
folder that change while it is copied (Baileys rotating keys) are copied again, and copies of files
that went away are dropped, until a full look finds nothing new, so the session files in a backup come
from one moment. A missing or empty data directory is refused. A backup that fails removes what it
wrote and leaves a folder you made at its own mode. Without `--out` the backup goes to `backups/`
under the working directory; in a container, pass `--out` on a mounted volume.

`bun run cli restore <folder>` checks every checksum, refuses a data directory that already holds
data (SQLite `-wal`, `-shm` and `-journal` files count), then refuses an archive whose schema is newer
than this build. The versions come from the archived files themselves, compared with what a fresh
runtime writes; that runtime starts in a child process with no `.env`, MCP config or transport
settings. Stores the fresh runtime does not open are listed as not checked, and their own migrations
check them on first open. Restore holds the session lease while it copies, never overwrites a file
that appears in the meantime, and removes what it copied if it fails, so it can be run again. Paths
in the manifest must be registered data files under the data directory, each store listed once;
anything else is refused. Restore refuses while any runtime shares the target directory (see
below), and a runtime cannot start on it while a restore runs.

## One contact's data

`src/persistence/data-subject/inventory.ts` lists every table the runtime creates and what it holds
about a contact; a test scans the sources, so a new table cannot ship without a line there.

`bun run cli contact export <phone> [--out <file>]` writes every row about one contact as JSON,
readable by this user only. The contact is found by the number, its chat JIDs, every alias the
contact directory links to it (a LID, say, across merges the owner or the provider verified) and
its directory contact ids. Rows found and rows read come from one snapshot per file.

`bun run cli contact delete <phone> --yes` erases the contact. Stop the agent first, the dashboard
and the MCP server included: every runtime shares `.wa-runtime-use.lock` in the data directory for
its whole life, connected to WhatsApp or not, and the command refuses while any of them does. A
backup and an export share the lock the same way, so they wait for an erasure or a restore. A number needs its country code, and
a number with no data is refused rather than recorded as erased. It deletes the contact's chats,
messages, drafts, dossier, memory, folds, CRM tags, sales deals, follow-ups, workflows, facts,
directory entries, order and ticket entities only that contact links to (one another contact also
links to stays, with its summary cleared; the export includes that summary), its lines in the learning
notebook (on disk and in the database copy, every line of a summary) and its WhatsApp session key
files (session, device list, LID mapping and sender keys; pre-keys and app state are the account's
own and stay). Deletes overwrite the freed pages and empty the write-ahead log, so erased text cannot
be read back from the files; while a reader keeps the log open the erasure stops short of done and
asks to be run again. With the Postgres learning mirror on, the command edits the notebook there too. Send ledger rows
stay so counts and delivery state hold, with the message text taken out and the chat and source ids
replaced by an erasure marker; a send still waiting is marked failed. Opt-outs stay on purpose, so
the contact is not messaged again; for a contact who opted out of follow-ups the directory entry
stays as well, because that opt-out names the directory contact id a returning number resolves to. The command finds everything first, records the erasure as
started, then changes each file, the notebook and the session files, with the contact directory
last, so a run that stops halfway can be run again and finishes the same audit row, which keeps the
counts of every run. A number with
only opt-outs left is refused. The audit row in `data_subject_erasures` holds the SHA-256 of the number, the date and
the counts, opt-outs kept included; a phone number is short, so that hash proves an erasure for a number you
already have and should be treated as personal data. Team Coordinator and executive assistant
tables hold team members, and are out of scope for a customer erasure. A table this build does not
know is listed in the output, never skipped silently. Backups made before an erasure still hold the
contact; delete or re-make them if the request covers them.

## Schema versions

Every runtime SQLite store records its schema in a `schema_migrations` table inside the file it
writes to, under its own store name: for example `memory.core`, `memory.send_ledger` and `crm` in
the main database, `executive` in `executive-ceo.sqlite` and `agent.connectors` in
`agent-connectors.sqlite`. The Team Coordinator's modules record theirs the same way
(`team_coordinator.routing`, `team_coordinator.playbooks`, `team_coordinator.host.participants` and
so on). The Team Coordinator itself, its host and four of its modules (approval, activation, dependency,
policy) keep the version tables they had before the shared runner (`tc_schema_migrations`,
`tc_host_migrations`, `tc_*_schema`), and `db status` reads those too.
`runMigrations` in `src/persistence/sqlite/migrations.ts` applies them at startup:

- Migration 1 is each store's baseline. It recreates the schema that releases up to 1.9 built and
  adds any column an older release lacked, so it upgrades any existing data directory.
- Each later change is a new numbered migration. It runs once, inside a transaction with its
  version record, so a failure rolls back and stops startup.
- A data directory written by a newer release is refused with a message to update the app.
- After moving back to a 1.9 release, that release's PostgreSQL importer does not know the
  `schema_migrations` table; drop it before running that importer.

`tests/upgrade-from-v1.7.0.test.ts` rebuilds a data directory written by release 1.7.0
(`tests/fixtures/data-v1.7.0`), starts this release on it and checks that every file records its
versions and keeps its rows. That directory has no Team Coordinator file, since 1.7.0 writes one only
once the Team Coordinator is set up.

`bun run cli db status` reads every data file in the data directory without changing it and
prints each store's schema version, or says that a file records none.
