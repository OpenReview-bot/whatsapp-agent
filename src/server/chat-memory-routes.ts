/**
 * Per-chat memory and context routes, moved out of api.ts (#270) with no behavior change: context
 * folds and fold jobs, the context budget, memory and enterprise-memory search, the memory and
 * context graphs, and the history coverage and older-history backfill endpoints.
 */
import type { Hono } from 'hono';
import { readRequestBodyTextWithCap, MediaTooLargeError } from '../agent/media-bounds';
import type { ApiDependencies } from './api';

export type ChatMemoryRouteDeps = Pick<ApiDependencies,
  'whatsappClient' | 'memoryStore' | 'moderatorAgent' | 'historyBackfill'>;

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A whole-number query value clamped to [min, max]. A missing, empty or non-numeric value falls
 * back to the default, so `limit=abc` never reaches the store as NaN (SQLite rejects a NaN LIMIT).
 */
export function boundedQueryInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function registerChatMemoryRoutes(app: Hono, deps: ChatMemoryRouteDeps): void {
  app.get('/api/chats/:chatId/folds', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    c.header('Cache-Control', 'no-store');
    const rawTier = c.req.query('tier');
    const tier = rawTier === undefined || rawTier === '' ? undefined : Number(rawTier);
    if (tier !== undefined && tier !== 1 && tier !== 2 && tier !== 3) {
      return c.json({ error: 'Invalid tier: expected 1, 2 or 3' }, 400);
    }
    return c.json({ chatId, folds: deps.memoryStore.getFolds(chatId, tier) });
  });

  app.get('/api/chats/:chatId/context-status', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    c.header('Cache-Control', 'no-store');
    const engine = typeof deps.moderatorAgent?.getContextFoldEngine === 'function'
      ? deps.moderatorAgent.getContextFoldEngine()
      : null;
    const maybePreferredModel = deps.moderatorAgent && 'getPreferredModel' in deps.moderatorAgent ? deps.moderatorAgent.getPreferredModel : undefined;
    const model = typeof deps.moderatorAgent?.getPersona === 'function'
      ? deps.moderatorAgent.getPersona()?.model
      : (typeof maybePreferredModel === 'function'
        ? maybePreferredModel.call(deps.moderatorAgent)
        : undefined);
    const status = engine?.getContextBudgetStatus(chatId, model);
    return c.json({ chatId, status: status ?? null });
  });

  app.get('/api/chats/:chatId/memory-search', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = c.req.query('query') ?? c.req.query('q') ?? '';
    const limit = boundedQueryInt(c.req.query('limit'), 25, 1, 50);
    c.header('Cache-Control', 'no-store');
    return c.json({ chatId, query, results: deps.memoryStore.searchMemory(chatId, query, limit) });
  });

  app.get('/api/chats/:chatId/enterprise-memory', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = (c.req.query('query') ?? c.req.query('q') ?? '').trim();
    const limit = boundedQueryInt(c.req.query('limit'), 15, 1, 50);
    c.header('Cache-Control', 'no-store');
    if (query) {
      const results = await deps.memoryStore.searchEnterpriseMemory({ scope: 'contact', scopeId: chatId, query, limit });
      return c.json({ chatId, query, results });
    }
    const memories = deps.memoryStore.getEnterpriseMemories({ scope: 'contact', scopeId: chatId, limit });
    return c.json({ chatId, memories });
  });

  app.post('/api/chats/:chatId/enterprise-memory/consolidate', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || !('text' in body) || typeof body.text !== 'string' || !body.text.trim()) {
      return c.json({ error: 'text is required' }, 400);
    }
    const rawCat = 'category' in body && typeof body.category === 'string' ? body.category : 'fact';
    const category = rawCat === 'fact' || rawCat === 'preference' || rawCat === 'entity' || rawCat === 'event' || rawCat === 'procedure' ? rawCat : 'fact';
    const decision = await deps.memoryStore.consolidateMemory({
      scope: 'contact',
      scopeId: chatId,
      text: body.text,
      category
    });
    return c.json({ chatId, decision });
  });

  app.get('/api/chats/:chatId/memory-graph', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const query = (c.req.query('query') ?? c.req.query('q') ?? '').trim();
    const depth = boundedQueryInt(c.req.query('depth'), 2, 1, 3);
    const rawAsOf = c.req.query('asOf');
    const asOf = rawAsOf === undefined ? undefined : Number(rawAsOf);
    if (rawAsOf !== undefined && (!rawAsOf.trim() || !Number.isFinite(asOf))) {
      return c.json({ error: 'Invalid asOf timestamp' }, 400);
    }
    const rawKnownAt = c.req.query('knownAt');
    const knownAt = rawKnownAt === undefined ? undefined : Number(rawKnownAt);
    if (rawKnownAt !== undefined && (!rawKnownAt.trim() || !Number.isFinite(knownAt))) {
      return c.json({ error: 'Invalid knownAt timestamp' }, 400);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({
      chatId,
      query,
      graph: deps.memoryStore.getMemoryGraphNeighbors('default', chatId, query, depth, 30, asOf, knownAt)
    });
  });

  app.get('/api/chats/:chatId/context-graph', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const asOfRaw = c.req.query('asOf');
    const asOfTimestamp = asOfRaw && Number.isFinite(Number(asOfRaw)) ? Number(asOfRaw) : undefined;
    const boundedContext = deps.memoryStore.getBounded1HopContext(chatId, {
      brandId: 'default',
      maxMessages: 10,
      maxFacts: 3,
      asOfTimestamp
    });
    const preResolved = deps.memoryStore.getPreResolvedContext('default', chatId);
    const predictiveScore = deps.memoryStore.getPredictiveScoreStore().get('default', chatId);
    c.header('Cache-Control', 'no-store');
    return c.json({ chatId, boundedContext, preResolved, predictiveScore });
  });

  app.get('/api/chats/:chatId/folds/:foldId/decompress', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const foldId = c.req.param('foldId');
    const fold = deps.memoryStore.getFold(foldId);
    if (!fold || fold.chatId !== chatId) return c.json({ error: 'Fold not found' }, 404);
    const raw = deps.memoryStore.getFoldMessages(foldId);
    const aroundId = c.req.query('around');
    if (aroundId && !fold.directMessageIds.includes(aroundId)) {
      return c.json({ error: 'Message outside fold' }, 400);
    }
    const messages = aroundId
      ? deps.memoryStore.getMessageWindow(chatId, aroundId, 2)
      : raw;
    c.header('Cache-Control', 'no-store');
    return c.json({ foldId, chatId, total: raw.length, messages });
  });

  app.post('/api/chats/:chatId/fold-now', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const engine = deps.moderatorAgent.getContextFoldEngine();
    if (!engine) return c.json({ error: 'Context folding is disabled' }, 503);
    const job = engine.requestCompression(chatId);
    if (!job) return c.json({ error: 'Compression queue is full. Try again later.' }, 503);
    return c.json({ chatId, status: 'scheduled', jobId: job.id }, 202);
  });

  app.get('/api/chats/:chatId/fold-jobs/:jobId', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const engine = deps.moderatorAgent.getContextFoldEngine();
    if (!engine) return c.json({ error: 'Context folding is disabled' }, 503);
    const job = engine.getCompressionJob(chatId, c.req.param('jobId'));
    if (!job) return c.json({ error: 'Compression job not found or expired' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({
      chatId, jobId: job.id, status: job.status,
      fold: job.fold ? { id: job.fold.id, tier: job.fold.tier, messageCount: job.fold.messageCount } : null,
      context: job.status === 'processing' ? null : engine.getContextBudgetStatus(chatId, deps.moderatorAgent.getPersona().model)
    });
  });

  // #580: history coverage — how far back local history reaches, per chat
  // and as a rollup, plus the on-demand older-history fetch.
  app.get('/api/chats/:chatId/history-coverage', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const coverage = deps.memoryStore.getHistoryCoverage(chatId);
    if (!coverage) return c.json({ error: 'Chat not found' }, 404);
    return c.json({
      coverage,
      historyBackfill: deps.historyBackfill?.capability() ?? {
        supported: false,
        reason: 'History backfill is not composed in this runtime',
      },
    });
  });

  app.post('/api/chats/:chatId/history-backfill', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    if (!deps.memoryStore.getHistoryCoverage(chatId)) return c.json({ error: 'Chat not found' }, 404);
    if (!deps.historyBackfill) {
      return c.json({
        status: 'unsupported', chatId, requested: 0, received: 0, stored: 0,
        reason: 'History backfill is not composed in this runtime',
      }, 501);
    }
    let count: number | undefined;
    try {
      const raw = await readRequestBodyTextWithCap(c.req.raw, 4096);
      const body: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (isRecordValue(body) && body.count !== undefined) {
        if (typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 1) {
          return c.json({ error: 'count must be a positive integer' }, 400);
        }
        count = body.count;
      }
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Request body too large' }, 413);
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const result = await deps.historyBackfill.fetchOlderHistory(chatId, count);
    if (result.status === 'unsupported') return c.json(result, 501);
    if (result.status === 'failed') return c.json(result, 502);
    return c.json(result);
  });

  app.get('/api/history-coverage', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 100;
    return c.json({
      rollup: deps.memoryStore.getHistoryCoverageRollup(limit),
      historyBackfill: deps.historyBackfill?.capability() ?? {
        supported: false,
        reason: 'History backfill is not composed in this runtime',
      },
    });
  });
}
