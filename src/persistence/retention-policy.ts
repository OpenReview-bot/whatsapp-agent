/**
 * #452: retention lifecycle for the operational ledgers.
 *
 * DeskcommCRM's `lib/retencao/politica.ts` discipline, adapted to local SQLite:
 * every heavy ledger table gets an empty-after window (heavy payload columns
 * are stripped, the forensic row stays), a delete-after window, a floor the
 * delete window can never go below, and a hard ceiling. Environment garbage
 * resolves to the safe side (the default) with a warning instead of throwing
 * at boot, so a typo can never take the agent down or silently disable
 * retention.
 *
 * Scope is an allowlist of operational ledgers only. Contact data, opt-out
 * suppression rows, and team data are never retention targets: data-subject
 * erasure (see data-subject/inventory.ts) owns contact lifetimes, and an
 * opt-out must outlive everything. Retention only ever removes or empties
 * rows by age and terminal state; it never inserts, so it cannot resurrect
 * anything an erasure removed.
 *
 * Operator knobs (all optional):
 *   WA_RETENTION_ENABLED=false|off|0|no   disable sweeps entirely
 *   WA_RETENTION_BATCH_SIZE               rows per short transaction (default 500)
 *   WA_RETENTION_RUN_BUDGET               rows per sweep run (default 20000)
 *   WA_RETENTION_INTERVAL_HOURS           sweep cadence (default 6)
 *   WA_RETENTION_DB_WARN_MB               doctor database-size warning (default 512)
 *   WA_RETENTION_TABLE_WARN_MB            doctor per-table warning (default 128)
 *   WA_RETENTION_<TABLE>_DELETE_DAYS      per-table delete window (receipts: _DELETE_HOURS)
 *   WA_RETENTION_<TABLE>_EMPTY_DAYS       per-table empty window
 *   WA_RETENTION_<TABLE>_EMPTY_FAILED_DAYS  failed/dead rows keep payloads longer
 */

export const RETENTION_TABLES = [
  'inbound_jobs',
  'inbound_job_events',
  'send_intents',
  'send_attempts',
  'send_intent_events',
  'crm_webhook_deliveries',
  'webhook_archive',
  'idempotency_receipts',
  'settings_audit_log',
] as const;

export type RetentionTableName = (typeof RETENTION_TABLES)[number];

export interface ResolvedTablePolicy {
  readonly table: RetentionTableName;
  /** Strip heavy payload columns after this age; undefined when the table has no empty step. */
  readonly emptyAfterMs?: number;
  /** Failed/dead rows keep their payload this long for debugging before emptying. */
  readonly emptyFailedAfterMs?: number;
  readonly deleteAfterMs: number;
  /** The delete window can never resolve below this, whatever the environment says. */
  readonly floorMs: number;
  readonly ceilingMs: number;
  readonly rationale: string;
}

export interface ResolvedRetentionPolicy {
  readonly enabled: boolean;
  readonly batchSize: number;
  readonly runBudgetRows: number;
  readonly intervalMs: number;
  readonly dbWarnBytes: number;
  readonly tableWarnBytes: number;
  readonly freelistWarnRatio: number;
  readonly freelistWarnMinBytes: number;
  readonly tables: Readonly<Record<RetentionTableName, ResolvedTablePolicy>>;
  readonly warnings: readonly string[];
}

export interface RetentionCutoffs {
  readonly emptyBefore?: number;
  readonly emptyFailedBefore?: number;
  readonly deleteBefore: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MB = 1024 * 1024;

interface TableSpec {
  readonly unit: 'days' | 'hours';
  readonly emptyDefault?: number;
  readonly emptyFloor?: number;
  readonly emptyFailedDefault?: number;
  readonly emptyFailedFloor?: number;
  readonly deleteDefault: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly rationale: string;
}

const TABLE_SPECS: Readonly<Record<RetentionTableName, TableSpec>> = {
  inbound_jobs: {
    unit: 'days',
    emptyDefault: 7, emptyFloor: 1,
    emptyFailedDefault: 30, emptyFailedFloor: 7,
    deleteDefault: 90, floor: 30, ceiling: 730,
    rationale: 'payload_json duplicates the messages row and carries serialized media bytes; completed work never re-reads them, failed work keeps a month for debugging, then the row itself ages out',
  },
  inbound_job_events: {
    unit: 'days',
    deleteDefault: 180, floor: 30, ceiling: 730,
    rationale: 'state-transition audit for inbound jobs; kept past the job row so a deleted job still leaves a forensic trail, never deleted while its job is live',
  },
  send_intents: {
    unit: 'days',
    emptyDefault: 30, emptyFloor: 7,
    deleteDefault: 365, floor: 90, ceiling: 1095,
    rationale: 'the delivery ledger: payload text and sticker bytes are emptied after a month while the row keeps state, hash and native id for dedupe and disputes; team intents are never emptied because their payload is approval-digest evidence',
  },
  send_attempts: {
    unit: 'days',
    deleteDefault: 90, floor: 30, ceiling: 730,
    rationale: 'per-attempt timing and outcome rows; useful for delivery debugging for a quarter, then noise',
  },
  send_intent_events: {
    unit: 'days',
    deleteDefault: 180, floor: 30, ceiling: 730,
    rationale: 'state-transition audit for send intents; outlives attempts, never deleted while its intent is still in flight',
  },
  crm_webhook_deliveries: {
    unit: 'days',
    emptyDefault: 30, emptyFloor: 7,
    deleteDefault: 90, floor: 30, ceiling: 730,
    rationale: 'outbound webhook delivery results; long error text is truncated after a month, the status row stays a quarter for integration debugging',
  },
  webhook_archive: {
    unit: 'days',
    emptyDefault: 30, emptyFloor: 7,
    emptyFailedDefault: 90, emptyFailedFloor: 30,
    deleteDefault: 180, floor: 30, ceiling: 730,
    rationale: 'raw provider bodies from the inbound-durability archive (#450): processed bodies empty after a month, dead/error bodies stay a quarter for replay forensics, rows delete at half a year; received/accepted rows are live work and never touched',
  },
  idempotency_receipts: {
    unit: 'hours',
    deleteDefault: 24, floor: 1, ceiling: 168,
    rationale: 'API write receipts (#454): replay protection lives 24h by design; the one-hour floor keeps a mis-set window from breaking in-flight retries, and the week ceiling bounds stored response bodies',
  },
  settings_audit_log: {
    unit: 'days',
    deleteDefault: 180, floor: 30, ceiling: 1095,
    rationale: 'append-only operator settings audit diffs (#903): kept half a year for support debugging, then aged out by policy without exposing any update or delete route',
  },
};

function envName(table: RetentionTableName, suffix: string): string {
  return `WA_RETENTION_${table.toUpperCase()}_${suffix}`;
}

/**
 * One bounded duration from the environment. Garbage (non-numeric, non-positive,
 * non-finite) resolves to the default with a warning; a real value is clamped
 * to [floorMs, ceilingMs] with a warning when clamped.
 */
function boundedDuration(
  env: Record<string, string | undefined>,
  name: string,
  unitMs: number,
  fallbackMs: number,
  floorMs: number,
  ceilingMs: number,
  warnings: string[],
): number {
  const raw = env[name];
  if (raw === undefined) return fallbackMs;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) {
    warnings.push(`${name}="${raw}" is not a positive number; using the default`);
    return fallbackMs;
  }
  const ms = value * unitMs;
  if (ms < floorMs) {
    warnings.push(`${name}="${raw}" is below the retention floor; clamped to the floor`);
    return floorMs;
  }
  if (ms > ceilingMs) {
    warnings.push(`${name}="${raw}" exceeds the retention ceiling; clamped to the ceiling`);
    return ceilingMs;
  }
  return ms;
}

function boundedInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  floor: number,
  ceiling: number,
  warnings: string[],
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) {
    warnings.push(`${name}="${raw}" is not a positive number; using the default`);
    return fallback;
  }
  const rounded = Math.floor(value);
  if (rounded < floor) {
    warnings.push(`${name}="${raw}" is below the minimum; clamped`);
    return floor;
  }
  if (rounded > ceiling) {
    warnings.push(`${name}="${raw}" exceeds the maximum; clamped`);
    return ceiling;
  }
  return rounded;
}

function resolveEnabled(env: Record<string, string | undefined>, warnings: string[]): boolean {
  const raw = env.WA_RETENTION_ENABLED;
  if (raw === undefined) return true;
  const word = raw.trim().toLowerCase();
  if (['false', '0', 'off', 'no'].includes(word)) return false;
  if (['true', '1', 'on', 'yes'].includes(word)) return true;
  warnings.push(`WA_RETENTION_ENABLED="${raw}" is not a recognized switch; retention stays on with defaults`);
  return true;
}

function resolveTable(
  table: RetentionTableName,
  env: Record<string, string | undefined>,
  warnings: string[],
): ResolvedTablePolicy {
  const spec = TABLE_SPECS[table];
  const unitMs = spec.unit === 'days' ? DAY_MS : HOUR_MS;
  const unitSuffix = spec.unit === 'days' ? 'DAYS' : 'HOURS';
  const floorMs = spec.floor * unitMs;
  const ceilingMs = spec.ceiling * unitMs;

  const deleteAfterMs = boundedDuration(
    env, envName(table, `DELETE_${unitSuffix}`), unitMs, spec.deleteDefault * unitMs, floorMs, ceilingMs, warnings,
  );

  let emptyAfterMs: number | undefined;
  if (spec.emptyDefault !== undefined) {
    emptyAfterMs = boundedDuration(
      env, envName(table, `EMPTY_${unitSuffix}`), unitMs,
      spec.emptyDefault * unitMs, (spec.emptyFloor ?? 1) * unitMs, ceilingMs, warnings,
    );
    if (emptyAfterMs > deleteAfterMs) {
      warnings.push(`${envName(table, `EMPTY_${unitSuffix}`)} exceeds the delete window; clamped so emptying still precedes deletion`);
      emptyAfterMs = deleteAfterMs;
    }
  }

  let emptyFailedAfterMs: number | undefined;
  if (spec.emptyFailedDefault !== undefined) {
    emptyFailedAfterMs = boundedDuration(
      env, envName(table, `EMPTY_FAILED_${unitSuffix}`), unitMs,
      spec.emptyFailedDefault * unitMs, (spec.emptyFailedFloor ?? 1) * unitMs, ceilingMs, warnings,
    );
    if (emptyAfterMs !== undefined && emptyFailedAfterMs < emptyAfterMs) {
      warnings.push(`${envName(table, `EMPTY_FAILED_${unitSuffix}`)} is sooner than the completed-row empty window; raised to match it`);
      emptyFailedAfterMs = emptyAfterMs;
    }
    if (emptyFailedAfterMs > deleteAfterMs) emptyFailedAfterMs = deleteAfterMs;
  }

  return {
    table,
    ...(emptyAfterMs === undefined ? {} : { emptyAfterMs }),
    ...(emptyFailedAfterMs === undefined ? {} : { emptyFailedAfterMs }),
    deleteAfterMs,
    floorMs,
    ceilingMs,
    rationale: spec.rationale,
  };
}

/** Resolves the full retention policy from environment values. Never throws. */
export function resolveRetentionPolicy(env: Record<string, string | undefined>): ResolvedRetentionPolicy {
  const warnings: string[] = [];
  const tables: Record<RetentionTableName, ResolvedTablePolicy> = {
    inbound_jobs: resolveTable('inbound_jobs', env, warnings),
    inbound_job_events: resolveTable('inbound_job_events', env, warnings),
    send_intents: resolveTable('send_intents', env, warnings),
    send_attempts: resolveTable('send_attempts', env, warnings),
    send_intent_events: resolveTable('send_intent_events', env, warnings),
    crm_webhook_deliveries: resolveTable('crm_webhook_deliveries', env, warnings),
    webhook_archive: resolveTable('webhook_archive', env, warnings),
    idempotency_receipts: resolveTable('idempotency_receipts', env, warnings),
    settings_audit_log: resolveTable('settings_audit_log', env, warnings),
  };
  return {
    enabled: resolveEnabled(env, warnings),
    batchSize: boundedInteger(env, 'WA_RETENTION_BATCH_SIZE', 500, 1, 5_000, warnings),
    runBudgetRows: boundedInteger(env, 'WA_RETENTION_RUN_BUDGET', 20_000, 100, 200_000, warnings),
    intervalMs: boundedDuration(env, 'WA_RETENTION_INTERVAL_HOURS', HOUR_MS, 6 * HOUR_MS, HOUR_MS, 168 * HOUR_MS, warnings),
    dbWarnBytes: boundedInteger(env, 'WA_RETENTION_DB_WARN_MB', 512, 16, 1_048_576, warnings) * MB,
    tableWarnBytes: boundedInteger(env, 'WA_RETENTION_TABLE_WARN_MB', 128, 1, 1_048_576, warnings) * MB,
    freelistWarnRatio: 0.25,
    freelistWarnMinBytes: 16 * MB,
    tables,
    warnings,
  };
}

/** Age cutoffs for one table at `now`: rows older than a cutoff are candidates for that step. */
export function retentionCutoffs(policy: ResolvedTablePolicy, now: number): RetentionCutoffs {
  return {
    ...(policy.emptyAfterMs === undefined ? {} : { emptyBefore: now - policy.emptyAfterMs }),
    ...(policy.emptyFailedAfterMs === undefined ? {} : { emptyFailedBefore: now - policy.emptyFailedAfterMs }),
    deleteBefore: now - policy.deleteAfterMs,
  };
}
