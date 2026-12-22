import type { Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { aggregateGaps } from '../flywheel/gaps';
import { reconstructGroundingTrace } from '../flywheel/traces';
import { FlywheelApplyError, type FlywheelApplyService } from '../flywheel/apply';
import type { FlywheelStore } from '../flywheel/flywheel-store';
import type { FlywheelCatalogEmission, FlywheelWorker } from '../flywheel/worker';
import { isRecord } from '../domain/sqlite-values';
import {
  FLYWHEEL_DIMENSIONS,
  type FlywheelDimension,
  type FlywheelSettings,
  type JudgeTurn,
  type LessonState,
  type ProposalState,
} from '../flywheel/types';

const REVIEW_BODY_CAP_BYTES = 8 * 1024;

export const FLYWHEEL_APPLY_DISABLED_REASON =
  'The apply service is not wired in this runtime profile (prompt versions, workbook, or brand knowledge unavailable). Proposals stay records here; review or reject them.';

export interface FlywheelRouteDeps {
  store: FlywheelStore;
  brandId: string;
  settings: () => FlywheelSettings;
  worker?: FlywheelWorker;
  buildTurns?: () => JudgeTurn[];
  emitCatalog?: (emission: FlywheelCatalogEmission) => void;
  /** #458 slice 2: owner-gated apply service; absent profiles keep apply disabled. */
  apply?: FlywheelApplyService;
  /** #458 slice 3: per-model billed cost totals for the route-quality join. */
  costByModel?: () => Record<string, { requests: number; microUsd: number }>;
}

function routeQualityWithCost(deps: FlywheelRouteDeps) {
  const costs = deps.costByModel?.() ?? {};
  return deps.store.routeQuality({ brandId: deps.brandId }).map((stat) => {
    const cost = costs[stat.selectedModel];
    const enriched = Object.assign({}, stat);
    if (cost && cost.requests > 0) enriched.avgCostMicroUsd = Math.round(cost.microUsd / cost.requests);
    return enriched;
  });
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
  const now = Date.now();
  const routerStats = deps.store.routerStats({ brandId: deps.brandId });
  const routerRecorded = routerStats.matched + routerStats.noMatch + routerStats.failed > 0;
  const handoffStats = deps.store.handoffStats({ brandId: deps.brandId });
  return aggregateGaps({
    retrievalObservations: observations,
    verdicts,
    sources: [
      { name: 'retrieval', complete: observations.length > 0, reason: observations.length > 0 ? undefined : 'no retrieval observations recorded yet' },
      { name: 'router', complete: routerRecorded, reason: routerRecorded ? undefined : 'no route decisions recorded yet' },
    ],
    routerStats,
    routeQuality: routeQualityWithCost(deps),
    handoffStats: { handoffs: handoffStats.handoffs, turns: verdicts.length + handoffStats.handoffs },
    costStats: {
      modelCalls: deps.store.judgeModelCallsSince(deps.brandId, dayStart.getTime()),
      judgedTurns: verdicts.length,
    },
    lessonStats: deps.store.listLessons({ brandId: deps.brandId }).map((lesson) => ({
      lessonId: lesson.id,
      failureClass: lesson.failureClass,
      state: lesson.state,
      regressionSuspected: lesson.regressionSuspectedAt !== undefined,
      reviewDue: lesson.state === 'active' && now > lesson.reviewBy,
    })),
  });
}

async function readJsonBody(request: Request): Promise<{ body: Record<string, unknown> } | { error: 'body_too_large' | 'invalid_json' }> {
  try {
    const text = await readRequestBodyTextWithCap(request, REVIEW_BODY_CAP_BYTES);
    const parsed: unknown = text ? JSON.parse(text) : null;
    return { body: isRecord(parsed) ? parsed : {} };
  } catch (error) {
    if (error instanceof MediaTooLargeError) return { error: 'body_too_large' };
    return { error: 'invalid_json' };
  }
}

function applyErrorStatus(error: FlywheelApplyError): 400 | 404 | 409 | 503 {
  switch (error.code) {
    case 'not_found':
    case 'lesson_not_found': return 404;
    case 'invalid_bullet':
    case 'override_reason_required': return 400;
    case 'apply_unavailable': return 503;
    default: return 409;
  }
}

/**
 * #458 owner surface: Evolution gaps, proposal review queue, and (slice 2)
 * human-gated apply with lessons + audit. Profiles without the apply
 * service wired keep apply disabled with an honest reason.
 */
export function registerFlywheelRoutes(app: Hono, deps: FlywheelRouteDeps): void {
  app.get('/api/flywheel/overview', (c) => {
    const counts = verdictCounts(deps.store, deps.brandId);
    return c.json({
      settings: deps.settings(),
      verdictCounts: { total: counts.total, byDimension: counts.byDimension },
      gaps: gapsFor(deps),
      proposals: deps.store.listProposals({ brandId: deps.brandId }),
      lessons: deps.store.listLessons({ brandId: deps.brandId }),
      audit: deps.store.listLessonAudit({ brandId: deps.brandId, limit: 50 }),
      routeQuality: routeQualityWithCost(deps),
      routerStats: deps.store.routerStats({ brandId: deps.brandId }),
      handoffStats: deps.store.handoffStats({ brandId: deps.brandId }),
      recentHandoffs: deps.store.listTurnEvents({ brandId: deps.brandId, kind: 'handoff_started', limit: 20 }),
      stageStats: deps.store.stageStats({ brandId: deps.brandId }),
      applyEnabled: deps.apply !== undefined,
      applyDisabledReason: deps.apply ? '' : FLYWHEEL_APPLY_DISABLED_REASON,
    });
  });

  app.get('/api/flywheel/gaps', (c) => c.json({ gaps: gapsFor(deps) }));

  app.get('/api/flywheel/routes', (c) => c.json({
    routeQuality: routeQualityWithCost(deps),
    routerStats: deps.store.routerStats({ brandId: deps.brandId }),
  }));

  app.get('/api/flywheel/handoffs', (c) => c.json({
    handoffStats: deps.store.handoffStats({ brandId: deps.brandId }),
    handoffs: deps.store.listTurnEvents({ brandId: deps.brandId, kind: 'handoff_started', limit: 50 }),
    stageStats: deps.store.stageStats({ brandId: deps.brandId }),
  }));

  app.get('/api/flywheel/traces/:id', (c) => {
    const turnId = c.req.param('id');
    const recorded = deps.store.getGroundingTrace({ brandId: deps.brandId, turnId });
    if (recorded) {
      return c.json({
        trace: reconstructGroundingTrace(deps.store, {
          brandId: deps.brandId, chatId: recorded.chatId,
          inboundMessageId: recorded.inboundMessageId,
          ...(recorded.replyMessageId ? { replyMessageId: recorded.replyMessageId } : {}),
          replyTimestamp: recorded.recordedAt,
        }),
      });
    }
    const route = deps.store.getRouteRecord({ brandId: deps.brandId, inboundMessageId: turnId });
    if (!route) return c.json({ error: 'not_found', detail: 'No grounding trace or route record for this turn' }, 404);
    return c.json({
      trace: reconstructGroundingTrace(deps.store, {
        brandId: deps.brandId, chatId: route.chatId,
        inboundMessageId: route.inboundMessageId, replyTimestamp: route.decidedAt,
      }),
    });
  });

  app.get('/api/flywheel/verdicts', (c) => {
    const dimensionParam = c.req.query('dimension');
    const dimension = FLYWHEEL_DIMENSIONS.find((entry): entry is FlywheelDimension => entry === dimensionParam);
    return c.json({ verdicts: deps.store.listVerdicts({ brandId: deps.brandId, dimension }) });
  });

  app.get('/api/flywheel/proposals', (c) => {
    const stateParam = c.req.query('state');
    const state: ProposalState | undefined = stateParam === 'proposed' || stateParam === 'reviewed' || stateParam === 'rejected' || stateParam === 'applied'
      ? stateParam
      : undefined;
    return c.json({ proposals: deps.store.listProposals({ brandId: deps.brandId, state }) });
  });

  app.get('/api/flywheel/lessons', (c) => {
    const stateParam = c.req.query('state');
    const state: LessonState | undefined = stateParam === 'active' || stateParam === 'reverted' || stateParam === 'superseded'
      ? stateParam
      : undefined;
    return c.json({ lessons: deps.store.listLessons({ brandId: deps.brandId, state }) });
  });

  app.get('/api/flywheel/lessons/:id/audit', (c) => {
    const lesson = deps.store.getLesson(c.req.param('id'));
    if (!lesson) return c.json({ error: 'not_found' }, 404);
    return c.json({ audit: deps.store.listLessonAudit({ brandId: deps.brandId, proposalId: lesson.proposalId }) });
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

  app.post('/api/flywheel/proposals/:id/apply', async (c) => {
    const proposal = deps.store.getProposal(c.req.param('id'));
    if (!proposal) return c.json({ error: 'not_found' }, 404);
    if (!deps.apply) {
      return c.json({ error: 'apply_disabled', reason: FLYWHEEL_APPLY_DISABLED_REASON, proposal }, 409);
    }
    const parsed = await readJsonBody(c.req.raw);
    if ('error' in parsed) return c.json({ error: parsed.error }, parsed.error === 'body_too_large' ? 413 : 400);
    const body = parsed.body;
    try {
      const outcome = await deps.apply.applyProposal(proposal.id, {
        actor: 'owner',
        ...(typeof body.editedBullet === 'string' ? { editedBullet: body.editedBullet.slice(0, 2000) } : {}),
        ...(typeof body.reviewByDays === 'number' ? { reviewByDays: body.reviewByDays } : {}),
        ...(body.overrideGate === true ? { overrideGate: true } : {}),
        ...(typeof body.overrideReason === 'string' ? { overrideReason: body.overrideReason.slice(0, 500) } : {}),
        ...(body.acknowledgeConflicts === true ? { acknowledgeConflicts: true } : {}),
      });
      if (outcome.kind === 'gate_blocked') {
        return c.json({ error: 'gate_blocked', gate: outcome.gate, proposal: outcome.proposal }, 422);
      }
      if (outcome.kind === 'manual') {
        return c.json({ outcome: 'manual', detail: outcome.detail, proposal: outcome.proposal });
      }
      return c.json({ outcome: 'applied', lesson: outcome.lesson, proposal: outcome.proposal, conflicts: outcome.conflicts });
    } catch (error) {
      if (error instanceof FlywheelApplyError) {
        return c.json({ error: error.code, detail: error.message, ...(error.conflicts ? { conflicts: error.conflicts } : {}) }, applyErrorStatus(error));
      }
      throw error;
    }
  });

  app.post('/api/flywheel/lessons/:id/revert', async (c) => {
    if (!deps.apply) return c.json({ error: 'apply_disabled', reason: FLYWHEEL_APPLY_DISABLED_REASON }, 409);
    const parsed = await readJsonBody(c.req.raw);
    if ('error' in parsed) return c.json({ error: parsed.error }, parsed.error === 'body_too_large' ? 413 : 400);
    try {
      const lesson = await deps.apply.revertLesson(c.req.param('id'), {
        actor: 'owner',
        ...(typeof parsed.body.reason === 'string' ? { reason: parsed.body.reason.slice(0, 500) } : {}),
      });
      return c.json({ lesson });
    } catch (error) {
      if (error instanceof FlywheelApplyError) {
        return c.json({ error: error.code, detail: error.message }, applyErrorStatus(error));
      }
      throw error;
    }
  });

  app.post('/api/flywheel/run', async (c) => {
    if (!deps.worker || !deps.buildTurns) {
      return c.json({ error: 'flywheel_unavailable', detail: 'The flywheel worker is not wired in this runtime profile.' }, 503);
    }
    const summary = await deps.worker.runOnce(deps.buildTurns());
    return c.json({ summary });
  });
}
