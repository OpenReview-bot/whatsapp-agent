/**
 * #961: group anti-forward flag HTTP routes. Owner review only: list the
 * deduped flags and resolve one (dismiss, or record that the sender or
 * channel was exempted — the exemption itself is a persona-settings patch).
 * Flag metadata never includes message text, and nothing here deletes a
 * message, mutes a sender, or sends anything.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import {
  ANTI_FORWARD_RESOLUTIONS,
  DEFAULT_FLAGS_LIMIT,
  MAX_FLAGS_LIMIT,
  type AntiForwardResolution,
} from '../domain/group-anti-forward-store';
import { isRecord } from '../domain/sqlite-values';
import { logEvent } from '../observability/safe-log';
import type { ApiDependencies } from './api';
import { boundedQueryInt } from './chat-memory-routes';

const RESOLVE_BODY_MAX_BYTES = 4_096;

export type GroupAntiForwardRouteDeps = Pick<ApiDependencies, 'memoryStore' | 'sse'>;

export interface GroupAntiForwardRouteOptions {
  /** Resolves the authenticated operator actor id for the audit record. */
  resolveActor?: (c: Context) => string;
}

export function registerGroupAntiForwardRoutes(
  app: Hono,
  deps: GroupAntiForwardRouteDeps,
  options: GroupAntiForwardRouteOptions = {},
): void {
  const resolveActor = options.resolveActor ?? (() => 'owner');
  const store = () => deps.memoryStore.getGroupAntiForwardStore();

  app.get('/api/groups/anti-forward/flags', (c) => {
    c.header('Cache-Control', 'no-store');
    const statusRaw = c.req.query('status');
    if (statusRaw !== undefined && statusRaw !== 'open' && statusRaw !== 'resolved') {
      return c.json({ error: 'status must be open or resolved' }, 400);
    }
    const chatId = c.req.query('chatId');
    if (chatId !== undefined && (chatId.length === 0 || chatId.length > 64)) {
      return c.json({ error: 'chatId is invalid' }, 400);
    }
    const limit = boundedQueryInt(c.req.query('limit'), DEFAULT_FLAGS_LIMIT, 1, MAX_FLAGS_LIMIT);
    const flags = store().listFlags({
      ...(statusRaw ? { status: statusRaw } : {}),
      ...(chatId ? { chatId } : {}),
      limit,
    });
    return c.json({ flags, openCount: store().countOpen() });
  });

  app.post('/api/groups/anti-forward/flags/:flagId/resolve', async (c) => {
    c.header('Cache-Control', 'no-store');
    const flagId = c.req.param('flagId') ?? '';
    let raw: string;
    try {
      raw = await readRequestBodyTextWithCap(c.req.raw, RESOLVE_BODY_MAX_BYTES);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'Request body too large' }, 413);
      return c.json({ error: 'Invalid request body' }, 400);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const rawResolution = isRecord(parsed) ? parsed.resolution : undefined;
    const resolution: AntiForwardResolution | undefined =
      ANTI_FORWARD_RESOLUTIONS.find((entry) => entry === rawResolution);
    if (!resolution) {
      return c.json({ error: `resolution must be one of ${ANTI_FORWARD_RESOLUTIONS.join(', ')}` }, 400);
    }
    const flag = store().resolveFlag(flagId, {
      resolution,
      resolvedBy: resolveActor(c),
    });
    if (!flag) return c.json({ error: 'Flag not found' }, 404);
    logEvent('info', 'group_anti_forward_resolved', { flagId: flag.id, resolution: flag.resolution });
    deps.sse.broadcast('group_anti_forward_flag', { flag });
    return c.json({ flag });
  });
}
