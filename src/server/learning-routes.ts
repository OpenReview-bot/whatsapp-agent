/**
 * Continuous learning and memory reflection routes, moved out of api.ts (#270) with no behavior
 * change: the workbook and notebook state, manual reflection, enforced rules, compaction proposals,
 * the RSI world model and the harness store.
 */
import type { Hono } from 'hono';
import { parsedRulePreview, ruleTextContinuousIssue, ruleTextValuesIssue } from '../domain/conditional-rules';
import type { ApiDependencies } from './api';

export type LearningRouteDeps = Pick<ApiDependencies,
  'dualMemoryManager' | 'moderatorAgent' | 'memoryStore' | 'reflectionWorker' | 'reflectionEngine' | 'rsiLedger' | 'jepaWorldModel' | 'rsiOrchestrator'>;

export function registerLearningRoutes(app: Hono, deps: LearningRouteDeps): void {
  // Continuous Learning & Memory Reflection API
  app.get('/api/learning/state', (c) => {
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    const wb = memoryManager.getWorkbook();
    const nb = memoryManager.getNotebook();
    const reflections = deps.memoryStore.getReflectionRuns(undefined, 10);
    return c.json({
      workbook: wb,
      notebook: nb,
      needsCompaction: memoryManager.needsCompaction(),
      pendingCompaction: memoryManager.getPendingCompaction() ?? null,
      recentReflections: reflections
    });
  });

  app.post('/api/learning/reflect', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const chatId = body?.chatId;
    if (deps.reflectionWorker && chatId) {
      const result = await deps.reflectionWorker.reflectOnThread(chatId, 'manual_api');
      return c.json({ success: true, result });
    } else if (deps.reflectionWorker) {
      const sweep = await deps.reflectionWorker.sweepColdThreads();
      return c.json({ success: true, sweep });
    }
    return c.json({ error: 'Reflection worker not available' }, 400);
  });

  app.put('/api/learning/rules', async (c) => {
    const body = await c.req.json();
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    if (typeof body?.rule === 'string' && body.rule.trim()) {
      // #321: a [values:] marker with no readable approved value is rejected at write time, and
      // the parsed condition/values come back so the owner sees what the rule will do. A
      // continuous marker with no readable window length is rejected the same way.
      const valuesIssue = ruleTextValuesIssue(body.rule);
      if (valuesIssue) return c.json({ error: valuesIssue }, 400);
      const continuousIssue = ruleTextContinuousIssue(body.rule);
      if (continuousIssue) return c.json({ error: continuousIssue }, 400);
      memoryManager.addEnforcedRule(body.rule);
      return c.json({ success: true, workbook: memoryManager.getWorkbook(), parsed: parsedRulePreview(body.rule) });
    }
    return c.json({ error: 'Invalid rule string' }, 400);
  });

  app.post('/api/learning/compact', async (c) => {
    const engine = deps.reflectionEngine;
    if (!engine) {
      return c.json({ error: 'Reflection engine not initialized' }, 400);
    }
    const proposal = await engine.performCompaction();
    return c.json({ success: true, proposal: proposal ?? null });
  });

  app.post('/api/learning/compaction/:id/:decision{approve|reject}', (c) => {
    const engine = deps.reflectionEngine;
    if (!engine) {
      return c.json({ error: 'Reflection engine not initialized' }, 400);
    }
    const decision = c.req.param('decision') === 'approve' ? 'approve' : 'reject';
    const { status } = engine.resolveCompaction(c.req.param('id'), decision);
    const httpStatus = { applied: 200, rejected: 200, not_found: 404, stale: 409, blocked: 422 } as const;
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    return c.json({ status, workbook: memoryManager?.getWorkbook() }, httpStatus[status]);
  });

  app.get('/api/learning/rsi/status', (c) => {
    const brandId = c.req.query('brandId') || 'default';
    if (!deps.rsiLedger || !deps.jepaWorldModel) {
      return c.json({ error: 'RSI world model not initialized' }, 404);
    }
    const recentTransitions = deps.rsiLedger.getRecentTransitions(brandId, 100);
    const opfDiagnostics = deps.jepaWorldModel.computeOpfDiagnostics(recentTransitions);
    return c.json({
      brandId,
      latestGeneration: deps.rsiLedger.getLatestPromotedGeneration(brandId),
      recentGenerations: deps.rsiLedger.getRecentGenerations(brandId, 10),
      recentTransitions: recentTransitions.slice(0, 20),
      opfDiagnostics
    });
  });

  app.post('/api/learning/rsi/cycle', async (c) => {
    if (!deps.rsiOrchestrator) {
      return c.json({ error: 'RSI orchestrator not initialized' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const brandId = typeof body?.brandId === 'string' && body.brandId.trim() ? body.brandId.trim() : 'default';
    const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
    const result = deps.rsiOrchestrator.runCycle({
      brandId,
      chatId: typeof body?.chatId === 'string' ? body.chatId : undefined,
      candidates,
      feedbackType: body?.feedbackType,
      intent: typeof body?.intent === 'string' ? body.intent : undefined
    });
    return c.json({ success: true, result });
  });

  app.get('/api/learning/harness', (c) => {
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    if (!memoryManager) {
      return c.json({ error: 'Dual memory manager not initialized' }, 404);
    }
    const query = c.req.query('q') || '';
    const chatId = c.req.query('chatId') || undefined;
    const store = memoryManager.getHarnessStore();
    const entries = query
      ? store.rankEntries(query, { chatId, limit: 25 })
      : store.listEntries({ chatId });
    return c.json({ entries });
  });

  app.post('/api/learning/rsi/rollback', async (c) => {
    if (!deps.rsiOrchestrator) {
      return c.json({ error: 'RSI orchestrator not initialized' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const brandId = typeof body?.brandId === 'string' && body.brandId.trim() ? body.brandId.trim() : 'default';
    const generationId = Number(body?.generationId);
    if (!Number.isSafeInteger(generationId) || generationId < 1) {
      return c.json({ error: 'Invalid generationId' }, 400);
    }
    const outcome = deps.rsiOrchestrator.rollbackGeneration(brandId, generationId);
    return outcome.rolledBack
      ? c.json({ success: true, ...outcome })
      : c.json({ success: false, ...outcome }, 404);
  });
}
