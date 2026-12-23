/**
 * Database maintenance routes, moved out of api.ts (#270) with no behavior change: storage health,
 * retention status and runs, idempotency receipts, and the media cache with its sweep.
 */
import type { Hono } from 'hono';
import { IDEMPOTENCY_RESERVATION_MS, IDEMPOTENCY_TTL_MS } from '../domain/idempotency-receipts';
import { isRecord } from '../domain/sqlite-values';
import { describeErrorDetail } from '../observability/safe-log';
import type { ResolvedRetentionPolicy } from '../persistence/retention-policy';
import { RetentionScheduler, type RetentionSweepReport } from '../persistence/retention-sweep';
import type { ApiDependencies } from './api';

/** #452: compact sweep summary for the health surface; the full report lives on /api/db/retention. */
function summarizeSweep(report: RetentionSweepReport): Record<string, unknown> {
  return {
    ok: report.ok,
    dryRun: report.dryRun,
    startedAt: report.startedAt,
    durationMs: report.durationMs,
    emptied: report.tables.reduce((sum, t) => sum + t.emptied, 0),
    deleted: report.tables.reduce((sum, t) => sum + t.deleted, 0),
    budgetExhausted: report.budgetExhausted,
    failedTables: report.tables.filter((t) => t.status === 'failed').map((t) => t.table),
  };
}

/** #452: operator-readable resolved retention policy, rationale included. */
function serializeRetentionPolicy(policy: ResolvedRetentionPolicy): Record<string, unknown> {
  return {
    enabled: policy.enabled,
    batchSize: policy.batchSize,
    runBudgetRows: policy.runBudgetRows,
    intervalMs: policy.intervalMs,
    dbWarnBytes: policy.dbWarnBytes,
    tableWarnBytes: policy.tableWarnBytes,
    warnings: policy.warnings,
    tables: Object.fromEntries(Object.values(policy.tables).map((t) => [t.table, {
      ...(t.emptyAfterMs === undefined ? {} : { emptyAfterMs: t.emptyAfterMs }),
      ...(t.emptyFailedAfterMs === undefined ? {} : { emptyFailedAfterMs: t.emptyFailedAfterMs }),
      deleteAfterMs: t.deleteAfterMs,
      floorMs: t.floorMs,
      ceilingMs: t.ceilingMs,
      rationale: t.rationale,
    }])),
  };
}


export type DatabaseRouteDeps = Pick<ApiDependencies, 'mediaRetrieval' | 'memoryStore' | 'retention' | 'diagnostics'>;

export function registerDatabaseRoutes(app: Hono, deps: DatabaseRouteDeps, idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>): void {
  // #452: retention lifecycle. The runtime passes its started scheduler; an
  // unstarted one keeps the operator routes functional in embedded/test use.
  const retention = deps.retention ?? new RetentionScheduler({
    runSweep: (policy, options) => deps.memoryStore.runRetentionSweep(policy, options),
    diagnostics: deps.diagnostics,
    onVacuum: () => deps.memoryStore.checkpointAndVacuum(),
  });

  app.get('/api/db/health', async (c) => {
    const { testDatabaseConnection } = await import('./supabase');
    const health = await testDatabaseConnection();
    // #452: local SQLite breakdown alongside the Supabase probe, so growth is
    // visible where it actually happens. A local failure never masks the probe.
    let local: Record<string, unknown>;
    try {
      const sizes = deps.memoryStore.getTableSizeBreakdown();
      const last = retention.lastReport();
      local = {
        dbSizeBytes: sizes.dbSizeBytes,
        freelistBytes: sizes.freelistBytes,
        pageCount: sizes.pageCount,
        tables: sizes.tables,
        retention: {
          enabled: retention.policy().enabled,
          lastSweep: last ? summarizeSweep(last) : null,
        },
      };
    } catch (err) {
      local = { error: describeErrorDetail(err) };
    }
    return c.json({ ...health, local });
  });

  // #452: retention operator surface — resolved policy, last sweep, manual run.
  app.get('/api/db/retention', (c) => {
    return c.json({
      policy: serializeRetentionPolicy(retention.policy()),
      lastSweep: retention.lastReport(),
    });
  });

  app.post('/api/db/retention/run', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const dryRun = isRecord(body) && body.dryRun === true;
    const vacuum = isRecord(body) && body.vacuum === true;
    const report = retention.runNow({ dryRun, vacuum });
    // A failed sweep answers 500 with the full partial report: failure surfaces.
    return c.json(report, report.ok ? 200 : 500);
  });

  // #454: operator view of the idempotency receipt ledger — how many keys
  // are in flight vs replayable, and the windows that bound them. Counts
  // only: keys and stored bodies never leave through this surface.
  app.get('/api/db/idempotency', (c) => {
    return c.json({
      receipts: idempotency.counts(),
      ttlMs: IDEMPOTENCY_TTL_MS,
      reservationMs: IDEMPOTENCY_RESERVATION_MS,
    });
  });

  // #579: media descriptor/cache operator surface — counts and bytes only,
  // never retrieval material or file paths.
  app.get('/api/db/media', (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    return c.json(deps.mediaRetrieval.stats());
  });

  app.post('/api/db/media/sweep', async (c) => {
    if (!deps.mediaRetrieval) return c.json({ error: 'Media retrieval is not configured' }, 503);
    return c.json(await deps.mediaRetrieval.sweepCache());
  });
}
