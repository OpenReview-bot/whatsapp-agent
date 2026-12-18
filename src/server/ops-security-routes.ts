import type { Context, Hono } from 'hono';
import type { MemoryStore } from '../domain/memory-store';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { AiTrafficRadar } from './ai-traffic-radar';
import { auditKeyTransparency } from '../security/key-transparency';
import { canSendFreeformMessage, getReplyWindowStatus } from '../crm/compliance-guard';
import { isJevConfigured } from '../ai/model-router';
import {
  applyFastDecisionStateChange,
  buildFastDecisionOperatorCards,
  type FastDecisionRunner,
} from '../ai/fast-decision/runner';

export interface OpsSecurityRouteDeps {
  memoryStore: MemoryStore;
  usageLedger: AiUsageLedger;
  trafficRadar: AiTrafficRadar;
  /** #456: owner-session check for fast-decision promotion; defaults to deny. */
  isOwnerSession?: (c: Context) => boolean;
  /** #456: live runner for breaker state and env-aware effective states. */
  fastDecisionRunner?: FastDecisionRunner;
}

/**
 * Registers clean-room security, compliance, AI usage, and traffic radar endpoints.
 */
export function registerOpsSecurityRoutes(app: Hono, deps: OpsSecurityRouteDeps): void {
  app.get('/api/security/key-transparency', async (c) => {
    const allowFallback = c.req.query('fallback') !== 'false';
    try {
      const report = await auditKeyTransparency({ allowFallback });
      return c.json(report);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Key transparency audit failed' },
        502,
      );
    }
  });

  app.get('/api/crm/contacts/:chatId/compliance', (c) => {
    const chatId = c.req.param('chatId');
    const chat = deps.memoryStore.getChat(chatId);
    const messages = deps.memoryStore.getMessages(chatId, 25);
    const lastInbound = messages.toReversed().find((m) => !m.isFromMe);
    const lastInboundAtMs = lastInbound?.timestamp ?? 0;
    const window = getReplyWindowStatus(lastInboundAtMs);
    const eligibility = canSendFreeformMessage({
      lastInboundAtMs,
      optedOut: false,
    });
    return c.json({
      chatId,
      knownChat: Boolean(chat),
      lastInboundAtMs,
      window,
      eligibility,
    });
  });

  app.get('/api/ai/usage', (c) => {
    const accountId = c.req.query('accountId') || undefined;
    const summary = deps.usageLedger.summary(accountId);
    const recent = deps.usageLedger.listRecent(25, accountId);
    return c.json({ summary, recent });
  });

  // #456: Jev fast-decision operator surface — per-task lifecycle state, concordance
  // evidence, coverage, latency, cost, blockers, and the promotion checklist.
  app.get('/api/ai/fast-decisions', (c) => {
    const tasks = deps.fastDecisionRunner
      ? deps.fastDecisionRunner.operatorCards()
      : buildFastDecisionOperatorCards(deps.memoryStore.getFastDecisionStore(), { jevConfigured: isJevConfigured() });
    return c.json({ tasks });
  });

  app.post('/api/ai/fast-decisions/:taskId/state', async (c) => {
    if (!deps.isOwnerSession?.(c)) {
      return c.json({ error: 'Owner session required', code: 'owner_required' }, 403);
    }
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const body = typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? Object.fromEntries(Object.entries(rawBody))
      : {};
    const runner = deps.fastDecisionRunner;
    const result = applyFastDecisionStateChange(
      deps.memoryStore.getFastDecisionStore(),
      c.req.param('taskId'),
      {
        state: body.state,
        confirm: body.confirm,
        acknowledgeBlockers: body.acknowledgeBlockers,
        reason: body.reason,
      },
      {
        jevConfigured: isJevConfigured(),
        ...(runner
          ? {
              breakerState: (taskId: string) => runner.breakerSnapshot(taskId),
              resolveState: (task) => runner.resolution(task.id),
            }
          : {}),
      },
    );
    if (!result.ok) {
      const status = result.code === 'unknown_task' ? 404
        : result.code === 'blockers_unacknowledged' ? 409
        : result.code === 'observe_only' ? 422
        : 400;
      return c.json({ error: 'Fast-decision state change refused', code: result.code, blockers: result.blockers, checklist: result.checklist ?? [] }, status);
    }
    return c.json({ task: result.card });
  });

  app.get('/api/ops/ai-traffic', (c) => {
    const limitParam = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    return c.json({
      summary: deps.trafficRadar.getSummary(),
      events: deps.trafficRadar.listEvents(limit),
    });
  });

  app.post('/api/ops/ai-traffic/inspect', async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const body = typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? Object.fromEntries(Object.entries(rawBody))
      : {};
    const path = typeof body.path === 'string' && body.path.startsWith('/') ? body.path : '/start';
    const headers = new Headers();
    if (typeof body.userAgent === 'string') headers.set('user-agent', body.userAgent);
    if (typeof body.referer === 'string') headers.set('referer', body.referer);
    const syntheticReq = new Request(`https://localhost${path}`, { headers });
    return c.json(deps.trafficRadar.inspectRequest(syntheticReq));
  });
}
