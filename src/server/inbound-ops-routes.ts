/**
 * Inbound durability operations routes, moved out of api.ts (#270) with no behavior change: the raw
 * inbound archive (list, read, requeue, replay, sweep) and inbound job inspection and requeue.
 */
import type { Hono } from 'hono';
import { isWebhookArchiveStatus, type WebhookArchiveRow } from '../domain/webhook-archive';
import type { ApiDependencies } from './api';

function archiveRowView(row: WebhookArchiveRow, includeRaw = false): Record<string, unknown> {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    receivedAt: row.receivedAt,
    signatureValid: row.signatureValid,
    attempts: row.attempts,
    replayCount: row.replayCount,
    droppedCount: row.droppedCount,
    reasonCode: row.reasonCode,
    lastError: row.lastError,
    truncated: row.truncated,
    historical: row.historical,
    nextAttemptAt: row.nextAttemptAt,
    processedAt: row.processedAt,
    rawBytes: row.rawBody.length,
    ...(includeRaw ? { rawBody: row.rawBody, headers: row.headers } : {}),
  };
}

export type InboundOpsRouteDeps = Pick<ApiDependencies, 'memoryStore' | 'webhookReplay'>;

export function registerInboundOpsRoutes(app: Hono, deps: InboundOpsRouteDeps): void {
  // Inbound durability ops: raw archive + inbound job inspection, requeue, replay.
  app.get('/api/ops/inbound-archive', (c) => {
    const archive = deps.memoryStore.getWebhookArchive();
    const statusParam = c.req.query('status');
    const status = statusParam !== undefined && isWebhookArchiveStatus(statusParam) ? statusParam : undefined;
    const limit = Number(c.req.query('limit') ?? 50);
    return c.json({
      summary: archive.summary(Date.now()),
      rows: archive.list(Number.isFinite(limit) ? limit : 50, status).map(row => archiveRowView(row))
    });
  });

  app.get('/api/ops/inbound-archive/:id', (c) => {
    const row = deps.memoryStore.getWebhookArchive().get(c.req.param('id'));
    if (!row) return c.json({ error: 'Archive row not found' }, 404);
    return c.json({ row: archiveRowView(row, true) });
  });

  app.post('/api/ops/inbound-archive/:id/requeue', async (c) => {
    const archive = deps.memoryStore.getWebhookArchive();
    const id = c.req.param('id');
    const requeued = archive.requeue(id, Date.now());
    if (!requeued) return c.json({ error: 'Archive row not found or not requeueable' }, 404);
    if (deps.webhookReplay) {
      const outcome = await deps.webhookReplay.replayOne(id);
      return c.json({ success: true, outcome, row: archiveRowView(archive.get(id) ?? requeued) });
    }
    return c.json({ success: true, outcome: 'queued', row: archiveRowView(requeued) });
  });

  app.post('/api/ops/inbound-archive/:id/replay', async (c) => {
    if (!deps.webhookReplay) return c.json({ error: 'Replay service unavailable' }, 503);
    const id = c.req.param('id');
    const archive = deps.memoryStore.getWebhookArchive();
    const existing = archive.get(id);
    if (!existing) return c.json({ error: 'Archive row not found' }, 404);
    const outcome = await deps.webhookReplay.replayOne(id);
    return c.json({ success: outcome !== 'skipped', outcome, row: archiveRowView(archive.get(id) ?? existing) });
  });

  app.post('/api/ops/inbound-archive/sweep', async (c) => {
    if (!deps.webhookReplay) return c.json({ error: 'Replay service unavailable' }, 503);
    const result = await deps.webhookReplay.sweep();
    return c.json({
      success: true,
      ...result,
      summary: deps.memoryStore.getWebhookArchive().summary(Date.now())
    });
  });

  app.get('/api/ops/inbound-jobs', (c) => {
    const ledger = deps.memoryStore.getInboundJobLedger();
    const limit = Number(c.req.query('limit') ?? 50);
    const bounded = Number.isFinite(limit) ? limit : 50;
    return c.json({
      failed: ledger.failedCount(),
      jobs: ledger.listByState('failed', bounded).map(job => ({
        id: job.id, chatId: job.chatId, messageId: job.messageId, state: job.state,
        attemptCount: job.attemptCount, lastError: job.lastError, updatedAt: job.updatedAt
      }))
    });
  });

  app.post('/api/ops/inbound-jobs/:id/requeue', (c) => {
    const ledger = deps.memoryStore.getInboundJobLedger();
    const job = ledger.requeue(c.req.param('id'), Date.now());
    if (!job) return c.json({ error: 'Inbound job not found or not failed' }, 404);
    deps.webhookReplay?.refreshAlert();
    return c.json({ success: true, job: { id: job.id, state: job.state, attemptCount: job.attemptCount } });
  });
}
