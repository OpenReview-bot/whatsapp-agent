import type { Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { aggregateGaps } from '../flywheel/gaps';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { FlywheelCatalogEmission, FlywheelWorker } from '../flywheel/worker';
import { isRecord } from '../domain/sqlite-values';
import {
  FLYWHEEL_DIMENSIONS,
  type FlywheelDimension,
  type FlywheelSettings,
  type JudgeTurn,
  type ProposalState,
} from '../flywheel/types';

const REVIEW_BODY_CAP_BYTES = 8 * 1024;

export const FLYWHEEL_APPLY_DISABLED_REASON =
  'Apply is slice 2 of #458: proposals stay records until the owner-gated apply path (brand-memory entry or new prompt version) ships. Review or reject them here.';

export interface FlywheelRouteDeps {
  store: FlywheelStore;
  brandId: string;
  settings: () => FlywheelSettings;
  worker?: FlywheelWorker;
  buildTurns?: () => JudgeTurn[];
  emitCatalog?: (emission: FlywheelCatalogEmission) => void;
}

function verdictCounts(store: FlywheelStore, brandId: string) {
  const verdicts = store.listVerdicts({ brandId, limit: 1000 });
  const byDimension = FLYWHEEL_DIMENSIONS.map((dimension) => {
    const scoped = verdicts.filter((verdict) => verdict.dimension === dimension);
    return {
      dimension,
      yes: scoped.filter((verdict) => verdict.verdict === 'yes').length,
      no: scoped.filter((verdict) => verdict.verdict === 'no').length,
      unknown: scoped.filter((verdict) => verdict.verdict === 'unknown').length,
    };
  });
  return { total: verdicts.length, byDimension, verdicts };
}

function gapsFor(deps: FlywheelRouteDeps) {
  const observations = deps.store.listRetrievalObservations({ brandId: deps.brandId });
  const verdicts = deps.store.listVerdicts({ brandId: deps.brandId, limit: 1000 });
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  return aggregateGaps({
    retrievalObservations: observations,
    verdicts,
    sources: [
      { name: 'retrieval', complete: observations.length > 0, reason: observations.length > 0 ? undefined : 'no retrieval observations recorded yet' },
      { name: 'router', complete: false, reason: 'router match accounting is not recorded yet' },
    ],
    costStats: {
      modelCalls: deps.store.judgeModelCallsSince(deps.brandId, dayStart.getTime()),
      judgedTurns: verdicts.length,
    },
  });
}

/**
 * #458 slice 1 owner surface: Evolution gaps + proposal review queue.
 * Read-only end to end — the apply route answers 409 with the slice-2
 * reason instead of pretending to apply.
 */
export function registerFlywheelRoutes(app: Hono, deps: FlywheelRouteDeps): void {
  app.get('/api/flywheel/overview', (c) => {
    const counts = verdictCounts(deps.store, deps.brandId);
    return c.json({
      settings: deps.settings(),
      verdictCounts: { total: counts.total, byDimension: counts.byDimension },
      gaps: gapsFor(deps),
      proposals: deps.store.listProposals({ brandId: deps.brandId }),
      applyEnabled: false,
      applyDisabledReason: FLYWHEEL_APPLY_DISABLED_REASON,
    });
  });

  app.get('/api/flywheel/gaps', (c) => c.json({ gaps: gapsFor(deps) }));

  app.get('/api/flywheel/verdicts', (c) => {
    const dimensionParam = c.req.query('dimension');
    const dimension = FLYWHEEL_DIMENSIONS.find((entry): entry is FlywheelDimension => entry === dimensionParam);
    return c.json({ verdicts: deps.store.listVerdicts({ brandId: deps.brandId, dimension }) });
  });

  app.get('/api/flywheel/proposals', (c) => {
    const stateParam = c.req.query('state');
    const state: ProposalState | undefined = stateParam === 'proposed' || stateParam === 'reviewed' || stateParam === 'rejected'
      ? stateParam
      : undefined;
    return c.json({ proposals: deps.store.listProposals({ brandId: deps.brandId, state }) });
  });

  app.post('/api/flywheel/proposals/:id/review', async (c) => {
    let body: unknown;
    try {
      const text = await readRequestBodyTextWithCap(c.req.raw, REVIEW_BODY_CAP_BYTES);
      body = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof MediaTooLargeError) return c.json({ error: 'body_too_large' }, 413);
      return c.json({ error: 'invalid_json' }, 400);
    }
    const record = isRecord(body) ? body : {};
    const state = record.state;
    if (state !== 'reviewed' && state !== 'rejected') {
      return c.json({ error: 'invalid_state', detail: 'state must be reviewed or rejected' }, 400);
    }
    const note = typeof record.note === 'string' ? record.note.slice(0, 500) : undefined;
    const proposal = deps.store.reviewProposal(c.req.param('id'), state, note);
    if (!proposal) return c.json({ error: 'not_found' }, 404);
    deps.emitCatalog?.({
      event: 'flywheel.proposal_reviewed',
      data: { proposalId: proposal.id, state: proposal.state },
    });
    return c.json({ proposal });
  });

  app.post('/api/flywheel/proposals/:id/apply', (c) => {
    const proposal = deps.store.getProposal(c.req.param('id'));
    if (!proposal) return c.json({ error: 'not_found' }, 404);
    return c.json({ error: 'apply_disabled', reason: FLYWHEEL_APPLY_DISABLED_REASON, proposal }, 409);
  });

  app.post('/api/flywheel/run', async (c) => {
    if (!deps.worker || !deps.buildTurns) {
      return c.json({ error: 'flywheel_unavailable', detail: 'The flywheel worker is not wired in this runtime profile.' }, 503);
    }
    const summary = await deps.worker.runOnce(deps.buildTurns());
    return c.json({ summary });
  });
}
