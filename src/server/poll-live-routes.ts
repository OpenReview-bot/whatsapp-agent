/**
 * Owner poll and live-location routes, moved out of api.ts (#270) with no behavior change: listing,
 * reading and closing polls (#497), and starting, updating, stopping and reading a live-location
 * share (#504).
 */
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { mapPollClosed } from '../domain/event-catalog';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import type { LiveShareService } from '../domain/live-share-service';
import { validateLiveShareStart, validateLiveShareUpdate } from '../domain/location-contact-message';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';
import { respondIdempotent, runIdempotent } from './idempotency';

export type PollLiveRouteDeps = Pick<ApiDependencies, 'whatsappClient' | 'memoryStore' | 'sse' | 'onPollClosed' | 'liveShares'>;

export interface PollLiveRouteContext {
  isVerifiedDashboardOwner: DashboardAuth;
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
  /** Expires held drafts once a human send for the chat is accepted. */
  supersedeHeldDraftsAfterHumanSend: (chatId: string, state: string, createdAt: number) => void;
}

/** #504: the wire view of a live-share session (coordinates are the owner's own). */
function liveShareSessionView(session: ReturnType<LiveShareService['getActive']>) {
  return session ? {
    id: session.id, chatId: session.chatId, state: session.state,
    ...(session.anchorMessageId ? { anchorMessageId: session.anchorMessageId } : {}),
    ...(session.caption ? { caption: session.caption } : {}),
    durationSeconds: session.durationSeconds, startedAt: session.startedAt, expiresAt: session.expiresAt,
    ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
    ...(session.endReason ? { endReason: session.endReason } : {}),
    lastSequence: session.lastSequence, lastClientSequence: session.lastClientSequence,
    latitude: session.lastLatitude, longitude: session.lastLongitude,
    lastSentAt: session.lastSentAt, lastUpdateAt: session.lastUpdateAt,
  } : null;
}

export function registerPollLiveRoutes(app: Hono, deps: PollLiveRouteDeps, context: PollLiveRouteContext): void {
  const { isVerifiedDashboardOwner, idempotency, ownerScope, supersedeHeldDraftsAfterHumanSend } = context;
  app.get('/api/chats/:chatId/polls', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const rawLimit = Number(c.req.query('limit') ?? 20);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20;
    c.header('Cache-Control', 'private, no-store');
    return c.json({ polls: deps.memoryStore.getPollStore().listPolls(chatId, limit) });
  });

  app.get('/api/chats/:chatId/polls/:pollMessageId', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const results = deps.memoryStore.getPollStore().getResults(chatId, c.req.param('pollMessageId'));
    if (!results) return c.json({ error: 'Poll not found' }, 404);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ poll: results });
  });

  app.post('/api/chats/:chatId/polls/:pollMessageId/close', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    const pollMessageId = c.req.param('pollMessageId');
    const pollStore = deps.memoryStore.getPollStore();
    const existing = pollStore.getResults(chatId, pollMessageId);
    if (!existing) return c.json({ error: 'Poll not found' }, 404);
    const closed = pollStore.closePoll(chatId, pollMessageId, Date.now(), 'owner');
    if (closed) {
      deps.sse.broadcast('poll_updated', { chatId, pollMessageId, results: closed });
      try {
        const emission = mapPollClosed({
          chatId, pollMessageId, reason: 'owner',
          totalVoters: closed.totalVoters,
          tallies: closed.options.map((option) => ({ index: option.index, votes: option.votes })),
          closedAt: closed.closedAt,
        });
        deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
      } catch (err) {
        logEvent('warn', 'catalog_event_emit_failed', { event: 'poll.closed', error: describeErrorDetail(err) });
      }
      deps.onPollClosed?.(closed);
      return c.json({ poll: closed, alreadyClosed: false });
    }
    return c.json({ poll: existing, alreadyClosed: true });
  });

  // #504: owner live-location shares. Baileys-only (Meta has no live
  // surface); the service enforces sequence discipline and the bounded
  // wire rate, and every send rides the ledger like a location pin.
  const liveShareChatId = async (c: Context): Promise<string> => {
    let chatId: string = c.req.param('chatId') ?? '';
    if (deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    return chatId;
  };
  app.post('/api/chats/:chatId/live-location/start', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const liveShares = deps.liveShares;
    if (!liveShares?.available) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const body: unknown = await c.req.json().catch(() => null);
    const validated = validateLiveShareStart(body);
    if (!validated.ok) return c.json({ error: 'Invalid live-location start', fields: validated.errors }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('Idempotency-Key'));
    if (!keyInfo.key || keyInfo.invalid) return c.json({ error: 'A valid Idempotency-Key is required' }, 400);
    const scope = `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/live-location/start`;
    const sourceId = 'live-start:' + createHash('sha256').update(JSON.stringify([scope, keyInfo.key])).digest('hex');
    const outcome = await runIdempotent(idempotency, {
      scope, key: keyInfo.key, invalidKey: keyInfo.invalid, identity: { chatId, start: validated.value },
      chatId, route: 'POST /api/chats/:chatId/live-location/start'
    }, async () => {
      try {
        const started = await liveShares.start(chatId, validated.value, { sourceKind: 'ui', sourceId });
        supersedeHeldDraftsAfterHumanSend(chatId, 'accepted', started.session.createdAt);
        return { status: 200, body: { session: liveShareSessionView(started.session) } };
      } catch (error) {
        return { status: 409, body: { error: error instanceof Error ? error.message : 'Unable to start live location' }, store: false };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.post('/api/chats/:chatId/live-location/update', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares?.available) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const body: unknown = await c.req.json().catch(() => null);
    const validated = validateLiveShareUpdate(body);
    if (!validated.ok) return c.json({ error: 'Invalid live-location update', fields: validated.errors }, 400);
    const result = await deps.liveShares.update(chatId, validated.value);
    if (result.outcome === 'no_active_session') return c.json({ error: 'No active live-location session', outcome: result.outcome }, 409);
    return c.json({ outcome: result.outcome, session: liveShareSessionView(result.session) });
  });

  app.post('/api/chats/:chatId/live-location/stop', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    const result = await deps.liveShares.stop(chatId);
    return c.json({ outcome: result.outcome, session: liveShareSessionView(result.session) });
  });

  app.get('/api/chats/:chatId/live-location', async (c) => {
    if (!isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    if (!deps.liveShares) return c.json({ error: 'Live-location delivery unavailable' }, 503);
    const chatId = await liveShareChatId(c);
    return c.json({ session: liveShareSessionView(deps.liveShares.getActive(chatId)) });
  });
}
