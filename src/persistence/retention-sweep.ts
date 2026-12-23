import type { Database } from 'bun:sqlite';
import { readSqliteNumber, readSqliteRow, readSqliteText, sqliteTransaction } from '../domain/sqlite-values';
import { describeErrorDetail, logEvent, type SafeLogValue } from '../observability/safe-log';
import type { DiagnosticsCore } from '../observability/diagnostics-core';
import {
  resolveRetentionPolicy,
  retentionCutoffs,
  type ResolvedRetentionPolicy,
  type RetentionCutoffs,
  type RetentionTableName,
} from './retention-policy';
import { SWEEPS, SWEEP_ORDER, countWhere, tableExists } from './retention-sweep-tables';

/**
 * #452: batched retention sweeps for the operational ledgers.
 *
 * DeskcommCRM's sweep discipline, adapted to local SQLite: candidates are
 * paged by a (timestamp, id) cursor in batches of at most `batchSize`, each
 * batch commits in its own short transaction, and a per-run row budget bounds
 * the work so a years-old backlog drains over several runs instead of locking
 * the database once. Every table empties before it deletes. A failed batch
 * stops that table only: the report carries the partial counts and the error,
 * the sweep is marked failed, and the diagnostics scheduler worker degrades —
 * a failure is never reported as "0 deleted".
 *
 * Guards that keep live work untouchable:
 * - inbound jobs: only completed/failed rows; pending and claimed never match.
 * - send intents: only accepted/delivered/read/failed; queued, attempting and
 *   uncertain are in flight and never match. Team intents are never emptied.
 * - events and attempts: deleted only behind a terminal or absent parent.
 * - webhook archive: received/accepted rows are live replay work.
 * - idempotency receipts: deleted only once expired and aged past the window.
 * - erased send intents (payload `{"erased":true}`) are never rewritten.
 */

export type RetentionTableStatus = 'ok' | 'skipped' | 'failed' | 'budget_exhausted';

export interface RetentionTableResult {
  readonly table: RetentionTableName;
  readonly status: RetentionTableStatus;
  readonly emptied: number;
  readonly deleted: number;
  /** Child rows removed with a deleted parent (send attempts/events of deleted intents). */
  readonly cascaded: number;
  readonly skippedRows: number;
  readonly batches: number;
  readonly error?: string;
  readonly reason?: string;
}

export interface RetentionSweepReport {
  readonly ok: boolean;
  readonly disabled: boolean;
  readonly dryRun: boolean;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
  readonly budgetRows: number;
  readonly budgetUsed: number;
  readonly budgetExhausted: boolean;
  readonly freelistBytesBefore: number;
  readonly freelistBytesAfter: number;
  readonly dbBytes: number;
  readonly tables: readonly RetentionTableResult[];
}

export interface RetentionSweepOptions {
  readonly now?: number;
  readonly dryRun?: boolean;
  readonly diagnostics?: DiagnosticsCore;
  readonly onEvent?: (event: string, fields: Record<string, SafeLogValue>) => void;
}

export interface StorageTableSize {
  readonly name: string;
  readonly bytes: number;
  readonly rows: number;
}

export interface StorageSizes {
  readonly dbSizeBytes: number;
  readonly freelistBytes: number;
  readonly pageCount: number;
  readonly pageSize: number;
  readonly tables: readonly StorageTableSize[];
}

export interface Cursor {
  readonly ts: number;
  readonly id: string;
}

export interface CandidateRow {
  readonly id: string;
  readonly ts: number;
  readonly payload?: string;
}

interface EmptyOutcome {
  readonly emptied: number;
  readonly skippedRows: number;
}

interface DeleteOutcome {
  readonly deleted: number;
  readonly cascaded: number;
}

export interface TableSweepDef {
  readonly table: RetentionTableName;
  readonly selectEmpty?: (db: Database, cutoffs: RetentionCutoffs, now: number, cursor: Cursor | null, limit: number) => CandidateRow[];
  readonly applyEmpty?: (db: Database, rows: readonly CandidateRow[], now: number, cutoffs: RetentionCutoffs) => EmptyOutcome;
  readonly countEmpty?: (db: Database, cutoffs: RetentionCutoffs, now: number) => number;
  readonly selectDelete: (db: Database, cutoffs: RetentionCutoffs, now: number, cursor: Cursor | null, limit: number) => CandidateRow[];
  readonly applyDelete: (db: Database, rows: readonly CandidateRow[], now: number, cutoffs: RetentionCutoffs) => DeleteOutcome;
  readonly countDelete: (db: Database, cutoffs: RetentionCutoffs, now: number) => number;
}

function pragmaNumber(db: Database, pragma: string, field: string): number {
  try {
    const row = db.prepare(`PRAGMA ${pragma}`).get();
    return row === null || row === undefined ? 0 : readSqliteNumber(readSqliteRow(row), field);
  } catch {
    return 0;
  }
}

function freelistBytes(db: Database): number {
  return pragmaNumber(db, 'freelist_count', 'freelist_count') * pragmaNumber(db, 'page_size', 'page_size');
}

interface StepTally {
  emptied: number;
  deleted: number;
  cascaded: number;
  skippedRows: number;
  batches: number;
  budgetHit: boolean;
}

/** Runs one step (empty or delete) in cursor-paged short transactions until done or out of budget. */
function runStep(
  db: Database,
  def: TableSweepDef,
  step: 'empty' | 'delete',
  cutoffs: RetentionCutoffs,
  policy: ResolvedRetentionPolicy,
  now: number,
  budget: { remaining: number },
  tally: StepTally,
): void {
  const select = step === 'empty' ? def.selectEmpty : def.selectDelete;
  const apply = step === 'empty' ? def.applyEmpty : def.applyDelete;
  if (!select || !apply) return;
  let cursor: Cursor | null = null;
  for (;;) {
    if (budget.remaining <= 0) {
      tally.budgetHit = true;
      return;
    }
    const limit = Math.min(policy.batchSize, budget.remaining);
    // Hold the write lock across candidate selection and mutation. Otherwise a
    // parent may become live before its child rows are removed by a cascade.
    const batch = sqliteTransaction(db, 'immediate', () => {
      const rows = select(db, cutoffs, now, cursor, limit);
      return rows.length ? { rows, outcome: apply(db, rows, now, cutoffs) } : null;
    });
    if (!batch) return;
    const { rows, outcome } = batch;
    const last = rows[rows.length - 1];
    if (last) cursor = { ts: last.ts, id: last.id };
    tally.batches++;
    budget.remaining -= rows.length;
    if ('emptied' in outcome) {
      const empty = outcome;
      tally.emptied += empty.emptied;
      tally.skippedRows += empty.skippedRows;
    } else {
      const deleted = outcome;
      tally.deleted += deleted.deleted;
      tally.cascaded += deleted.cascaded;
      tally.skippedRows += rows.length - deleted.deleted;
    }
    if (rows.length < limit) return;
    if (budget.remaining <= 0) {
      tally.budgetHit = true;
      return;
    }
  }
}

function sweepTable(
  db: Database,
  def: TableSweepDef,
  policy: ResolvedRetentionPolicy,
  now: number,
  dryRun: boolean,
  budget: { remaining: number },
): RetentionTableResult {
  const base = { table: def.table, emptied: 0, deleted: 0, cascaded: 0, skippedRows: 0, batches: 0 };
  if (!tableExists(db, def.table)) {
    return { ...base, status: 'skipped', reason: 'table_absent' };
  }
  const cutoffs = retentionCutoffs(policy.tables[def.table], now);
  if (dryRun) {
    try {
      return {
        ...base,
        status: 'ok',
        emptied: def.countEmpty ? def.countEmpty(db, cutoffs, now) : 0,
        deleted: def.countDelete(db, cutoffs, now),
      };
    } catch (error) {
      return { ...base, status: 'failed', error: describeErrorDetail(error) };
    }
  }
  if (budget.remaining <= 0) {
    return { ...base, status: 'skipped', reason: 'budget_exhausted' };
  }
  const tally: StepTally = { emptied: 0, deleted: 0, cascaded: 0, skippedRows: 0, batches: 0, budgetHit: false };
  try {
    runStep(db, def, 'empty', cutoffs, policy, now, budget, tally);
    if (!tally.budgetHit) runStep(db, def, 'delete', cutoffs, policy, now, budget, tally);
  } catch (error) {
    return {
      ...base,
      status: 'failed',
      emptied: tally.emptied,
      deleted: tally.deleted,
      cascaded: tally.cascaded,
      skippedRows: tally.skippedRows,
      batches: tally.batches,
      error: describeErrorDetail(error),
    };
  }
  return {
    ...base,
    status: tally.budgetHit ? 'budget_exhausted' : 'ok',
    emptied: tally.emptied,
    deleted: tally.deleted,
    cascaded: tally.cascaded,
    skippedRows: tally.skippedRows,
    batches: tally.batches,
  };
}

/**
 * Runs one retention sweep over every policy table. Synchronous (SQLite is
 * synchronous here); each batch is a short transaction, so the event loop is
 * only ever blocked for one batch at a time between awaits of the caller.
 */
export function runRetentionSweep(
  db: Database,
  policy: ResolvedRetentionPolicy,
  options: RetentionSweepOptions = {},
): RetentionSweepReport {
  const now = options.now ?? Date.now();
  const startedWall = Date.now();
  const dryRun = options.dryRun ?? false;
  const emit = (event: string, fields: Record<string, SafeLogValue>) => {
    logEvent(event.endsWith('_failed') ? 'error' : 'info', event, fields);
    options.onEvent?.(event, fields);
  };
  const freelistBefore = freelistBytes(db);

  if (!policy.enabled) {
    emit('retention_sweep_skipped', { reason: 'disabled' });
    return {
      ok: true, disabled: true, dryRun, startedAt: now, finishedAt: now, durationMs: 0,
      budgetRows: policy.runBudgetRows, budgetUsed: 0, budgetExhausted: false,
      freelistBytesBefore: freelistBefore, freelistBytesAfter: freelistBefore,
      dbBytes: pragmaNumber(db, 'page_count', 'page_count') * pragmaNumber(db, 'page_size', 'page_size'),
      tables: [],
    };
  }

  const budget = { remaining: policy.runBudgetRows };
  const tables: RetentionTableResult[] = [];
  for (const table of SWEEP_ORDER) {
    const result = sweepTable(db, SWEEPS[table], policy, now, dryRun, budget);
    tables.push(result);
    emit('retention_table_swept', {
      table: result.table, status: result.status, emptied: result.emptied,
      deleted: result.deleted, cascaded: result.cascaded, batches: result.batches, dryRun,
    });
  }

  const mutated = tables.some((t) => t.emptied + t.deleted + t.cascaded > 0);
  if (!dryRun && mutated) {
    try {
      db.run('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (error) {
      logEvent('warn', 'retention_checkpoint_failed', { error: describeErrorDetail(error) });
    }
  }

  const failed = tables.filter((t) => t.status === 'failed');
  const ok = failed.length === 0;
  const budgetExhausted = tables.some((t) => t.status === 'budget_exhausted' || t.reason === 'budget_exhausted');
  const finishedAt = Date.now();
  const report: RetentionSweepReport = {
    ok,
    disabled: false,
    dryRun,
    startedAt: now,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedWall),
    budgetRows: policy.runBudgetRows,
    budgetUsed: policy.runBudgetRows - budget.remaining,
    budgetExhausted,
    freelistBytesBefore: freelistBefore,
    freelistBytesAfter: freelistBytes(db),
    dbBytes: pragmaNumber(db, 'page_count', 'page_count') * pragmaNumber(db, 'page_size', 'page_size'),
    tables,
  };

  // A dry run observes; it must not flip worker health either way.
  if (options.diagnostics && !dryRun) {
    options.diagnostics.setWorker({ kind: 'scheduler', enabled: true, state: ok ? 'healthy' : 'degraded' });
  }
  emit(ok ? 'retention_sweep_completed' : 'retention_sweep_failed', {
    ok,
    dryRun,
    emptied: tables.reduce((sum, t) => sum + t.emptied, 0),
    deleted: tables.reduce((sum, t) => sum + t.deleted, 0),
    failedTables: failed.map((t) => t.table).join(',') || undefined,
    budgetExhausted,
    durationMs: report.durationMs,
  });
  return report;
}

/** Per-table sizes from dbstat (index bytes folded into their table), with row counts. */
export function collectStorageSizes(db: Database): StorageSizes {
  const pageSize = pragmaNumber(db, 'page_size', 'page_size');
  const pageCount = pragmaNumber(db, 'page_count', 'page_count');
  const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => readSqliteText(readSqliteRow(row), 'name'));
  const indexOwner = new Map<string, string>();
  for (const row of db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").all()) {
    const record = readSqliteRow(row);
    indexOwner.set(readSqliteText(record, 'name'), readSqliteText(record, 'tbl_name'));
  }
  const bytesByTable = new Map<string, number>();
  try {
    for (const row of db.prepare('SELECT name, SUM(pgsize) AS s FROM dbstat GROUP BY name').all()) {
      const record = readSqliteRow(row);
      const name = readSqliteText(record, 'name');
      const owner = indexOwner.get(name) ?? name;
      bytesByTable.set(owner, (bytesByTable.get(owner) ?? 0) + readSqliteNumber(record, 's'));
    }
  } catch (error) {
    logEvent('warn', 'storage_dbstat_failed', { error: describeErrorDetail(error) });
  }
  const tables = tableNames.map((name) => {
    let rows = 0;
    try {
      rows = countWhere(db, `SELECT COUNT(*) AS c FROM "${name.replaceAll('"', '""')}"`, []);
    } catch {
      rows = 0;
    }
    return { name, bytes: bytesByTable.get(name) ?? 0, rows };
  }).toSorted((a, b) => b.bytes - a.bytes);
  return {
    dbSizeBytes: pageCount * pageSize,
    freelistBytes: freelistBytes(db),
    pageCount,
    pageSize,
    tables,
  };
}

export interface RetentionSchedulerOptions {
  readonly runSweep: (policy: ResolvedRetentionPolicy, options: RetentionSweepOptions) => RetentionSweepReport;
  readonly env?: () => Record<string, string | undefined>;
  readonly diagnostics?: DiagnosticsCore;
  readonly onSweep?: (report: RetentionSweepReport) => void;
  readonly onVacuum?: () => void;
  readonly bootDelayMs?: number;
}

/**
 * Owns the retention lifecycle: a deferred boot sweep, then one sweep per
 * policy interval. Timers are unref'd and cleared on stop(); the policy is
 * re-resolved per run so operator env changes apply without code changes.
 */
export class RetentionScheduler {
  private bootTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private last: RetentionSweepReport | null = null;

  constructor(private readonly options: RetentionSchedulerOptions) {}

  policy(): ResolvedRetentionPolicy {
    return resolveRetentionPolicy(this.options.env ? this.options.env() : process.env);
  }

  lastReport(): RetentionSweepReport | null {
    return this.last;
  }

  runNow(runOptions: { dryRun?: boolean; vacuum?: boolean } = {}): RetentionSweepReport {
    const policy = this.policy();
    const report = this.options.runSweep(policy, {
      dryRun: runOptions.dryRun ?? false,
      diagnostics: this.options.diagnostics,
    });
    if (runOptions.vacuum && report.ok && !report.dryRun) this.options.onVacuum?.();
    this.last = report;
    this.options.onSweep?.(report);
    return report;
  }

  start(): void {
    const policy = this.policy();
    for (const warning of policy.warnings) {
      logEvent('warn', 'retention_policy_warning', { warning });
    }
    if (!policy.enabled) {
      logEvent('info', 'retention_scheduler_disabled', {});
      return;
    }
    const run = () => {
      try {
        this.runNow();
      } catch (error) {
        logEvent('error', 'retention_scheduler_failed', { error: describeErrorDetail(error) });
        this.options.diagnostics?.setWorker({ kind: 'scheduler', enabled: true, state: 'degraded' });
      }
    };
    this.bootTimer = setTimeout(run, this.options.bootDelayMs ?? 60_000);
    this.bootTimer.unref();
    this.intervalTimer = setInterval(run, policy.intervalMs);
    this.intervalTimer.unref();
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.bootTimer = undefined;
    this.intervalTimer = undefined;
  }
}
