/**
 * Owner-triggered historical claim-trace backfill (#320 remainder). Dry-run by
 * default; applying requires an explicit `confirm: true`, mirroring the #414
 * contact backfill. The status route is the audit/progress surface: the run
 * ledger plus a live pending scan (paired / ambiguous / unpaired counts).
 */

import type { Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { claimBackfillStatus, runClaimGateBackfill } from '../domain/claim-gate-backfill';
import type { MemoryStore } from '../domain/memory-store';

const MAX_BACKFILL_BODY_BYTES = 16 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function registerClaimBackfillRoutes(app: Hono, deps: { memoryStore: MemoryStore }): void {
  app.post('/api/claims/backfill', async (c) => {
    let body: unknown = {};
    try {
      const text = await readRequestBodyTextWithCap(c.req.raw, MAX_BACKFILL_BODY_BYTES);
      body = text.trim() ? JSON.parse(text) : {};
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Backfill request is too large' }, 413);
      return c.json({ error: 'Backfill request body must be JSON' }, 400);
    }
    const input = isRecord(body) ? body : {};
    const dryRun = input.dryRun !== false;
    if (!dryRun && input.confirm !== true) {
      return c.json({ error: 'confirm: true is required to apply the backfill' }, 400);
    }
    const report = runClaimGateBackfill(deps.memoryStore, {
      dryRun,
      batchSize: typeof input.batchSize === 'number' ? input.batchSize : undefined,
      cursor: typeof input.cursor === 'string' ? input.cursor : undefined,
      actor: typeof input.actor === 'string' ? input.actor : 'dashboard',
    });
    return c.json(report);
  });

  app.get('/api/claims/backfill/status', (c) => {
    return c.json(claimBackfillStatus(deps.memoryStore));
  });
}
