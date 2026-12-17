# Retention lifecycle runbook (#452)

The operational ledgers — inbound jobs, send intents/attempts/events, CRM
webhook deliveries, the webhook archive, and idempotency receipts — are the
tables that grow forever on a long-lived install. Retention bounds them with
a two-step lifecycle per table: **empty** the heavy payload columns first
(the forensic row stays), then **delete** the row once it is old enough.

## What runs, and when

- A sweep runs ~60s after boot, then every `WA_RETENTION_INTERVAL_HOURS`
  (default 6).
- Each sweep pages candidates by a (timestamp, id) cursor in batches of
  `WA_RETENTION_BATCH_SIZE` (default 500), one short transaction per batch,
  and stops after `WA_RETENTION_RUN_BUDGET` rows (default 20,000). A backlog
  drains over several runs; progress is durable because every predicate is
  age-based.
- Live work is never a candidate: pending/claimed inbound jobs,
  queued/attempting/uncertain send intents, received/accepted archive rows,
  pending/failed outbox deliveries and unexpired idempotency receipts are excluded, and events or
  attempts are deleted only behind a terminal or absent parent.
- Team send intents are never emptied (their payload is approval-digest
  evidence), and erased intents are never rewritten. Contact data and
  opt-out suppression rows are outside retention entirely — data-subject
  erasure owns those lifetimes.

## Default windows

| Table | Empty | Empty (failed/dead) | Delete | Floor |
|---|---|---|---|---|
| `inbound_jobs` | media bytes at 7d | 30d | 90d | 30d |
| `inbound_job_events` | — | — | 180d | 30d |
| `send_intents` | payload at 30d | — | 365d | 90d |
| `send_attempts` | — | — | 90d | 30d |
| `send_intent_events` | — | — | 180d | 30d |
| `crm_webhook_deliveries` | terminal delivery error truncated at 30d | — | 90d | 30d |
| `webhook_archive` | body at 30d | 90d | 180d | 30d |
| `idempotency_receipts` | — | — | 24h | 1h |

Per-table overrides: `WA_RETENTION_<TABLE>_DELETE_DAYS`,
`WA_RETENTION_<TABLE>_EMPTY_DAYS`,
`WA_RETENTION_<TABLE>_EMPTY_FAILED_DAYS` (receipts use `_DELETE_HOURS`).
Garbage values fall back to the default with a `retention_policy_warning`
log line; values are clamped to each table's floor and ceiling, and the
empty window can never pass the delete window. `WA_RETENTION_ENABLED=off`
disables sweeps; anything unrecognized leaves retention on with defaults.

## Operator surfaces

- `GET /api/db/retention` — resolved policy (with per-table rationale) and
  the last sweep report.
- `POST /api/db/retention/run` — run a sweep now. Body: `{"dryRun": true}`
  counts candidates without mutating; `{"vacuum": true}` also checkpoints
  and vacuums after a successful sweep. A failed sweep answers 500 with the
  full partial report.
- `GET /api/db/health` — gains a `local` block: database size, freelist,
  per-table bytes/rows, and the last sweep summary.
- `bun run cli doctor` — warns (never fails) when the database or a table
  crosses `WA_RETENTION_DB_WARN_MB` / `WA_RETENTION_TABLE_WARN_MB`, or when
  freed pages exceed a quarter of the file.
- Logs: `retention_table_swept` per table, `retention_sweep_completed` /
  `retention_sweep_failed` per run. A failed sweep also degrades the
  diagnostics `scheduler` worker, so `/api/diagnostics` shows the incident.

## Failure behavior

A failed batch stops its own table only. The report keeps the counts that
did commit, names the error, and the run is marked failed — never "0
deleted". Other tables still sweep, and the next run retries the failed
table from its age predicates, so no manual cleanup is needed.

## Disk space

Deleting rows frees pages to SQLite's freelist; the file stops growing and
new writes reuse the space. The file itself shrinks only on VACUUM. Run
`POST /api/db/retention/run` with `{"vacuum": true}` when the doctor's
freelist warning fires.
