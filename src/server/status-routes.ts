import type { Hono } from 'hono';
import type { StatusService } from '../agent/status-service';
import { isAudienceFilter } from '../domain/broadcast-store';
import { isRecord } from '../domain/sqlite-values';
import { STATUS_POST_KINDS, type StatusPostInput } from '../domain/status-store';

/**
 * #499: owner API for WhatsApp Status posts. Every body is validated at
 * the boundary before it reaches the service, so malformed input never
 * reaches a write; service state errors surface as 409, missing posts as
 * 404, and an unsupported transport as 422 with the honest reason.
 */

function parseLimitParam(raw: string | undefined, fallback: number): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, value: fallback };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return { ok: false };
  return { ok: true, value };
}

function parseStatusPostInput(body: unknown): StatusPostInput | undefined {
  if (!isRecord(body)) return undefined;
  const kind = STATUS_POST_KINDS.find((candidate) => candidate === body.kind);
  if (!kind) return undefined;
  if (typeof body.text !== 'string') return undefined;
  if (body.mediaUrl !== undefined && typeof body.mediaUrl !== 'string') return undefined;
  if (body.backgroundColor !== undefined && typeof body.backgroundColor !== 'string') return undefined;
  if (body.font !== undefined && (typeof body.font !== 'number' || !Number.isInteger(body.font))) return undefined;
  if (body.audienceFilter !== undefined && !isAudienceFilter(body.audienceFilter)) return undefined;
  if (typeof body.scheduledAt !== 'number' || !Number.isSafeInteger(body.scheduledAt)) return undefined;
  return {
    kind,
    text: body.text,
    ...(typeof body.mediaUrl === 'string' ? { mediaUrl: body.mediaUrl } : {}),
    ...(typeof body.backgroundColor === 'string' ? { backgroundColor: body.backgroundColor } : {}),
    ...(typeof body.font === 'number' ? { font: body.font } : {}),
    audienceFilter: isAudienceFilter(body.audienceFilter) ? body.audienceFilter : {},
    scheduledAt: body.scheduledAt,
    createdBy: 'owner',
  };
}

function parseScheduledAt(body: unknown): number | undefined {
  if (!isRecord(body)) return undefined;
  return typeof body.scheduledAt === 'number' && Number.isSafeInteger(body.scheduledAt)
    ? body.scheduledAt
    : undefined;
}

export function registerStatusRoutes(app: Hono, deps: { service: StatusService }): void {
  app.get('/api/status-posts', (c) => {
    const parsed = parseLimitParam(c.req.query('limit'), 50);
    if (!parsed.ok) return c.json({ error: 'Invalid limit: expected a positive integer' }, 400);
    const posts = deps.service.listPosts(parsed.value)
      .map((post) => Object.assign({}, post, { stats: deps.service.stats(post.id) }));
    return c.json({ posts });
  });

  // Registered before /:id so "audience" is never read as a post id.
  app.post('/api/status-posts/audience', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || (body.filter !== undefined && !isAudienceFilter(body.filter))) {
      return c.json({ error: 'Invalid audience filter' }, 400);
    }
    const result = deps.service.previewAudience(isAudienceFilter(body.filter) ? body.filter : {});
    return c.json(result);
  });

  app.post('/api/status-posts', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const input = parseStatusPostInput(body);
    if (!input) {
      return c.json({ error: 'Invalid status post: kind, text, and scheduledAt are required' }, 400);
    }
    try {
      const post = await deps.service.createPost(input);
      return c.json({ post: { ...post, stats: deps.service.stats(post.id) } }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not create status post';
      const unsupported = message.includes('not supported on this transport');
      return c.json({ error: message }, unsupported ? 422 : 400);
    }
  });

  app.get('/api/status-posts/:id', (c) => {
    const id = c.req.param('id');
    const post = deps.service.getPost(id);
    if (!post) return c.json({ error: 'Status post not found' }, 404);
    return c.json({ post: { ...post, stats: deps.service.stats(id) }, views: deps.service.listViews(id) });
  });

  app.post('/api/status-posts/:id/cancel', (c) => {
    const id = c.req.param('id');
    if (!deps.service.getPost(id)) return c.json({ error: 'Status post not found' }, 404);
    try {
      const post = deps.service.cancelPost(id);
      return c.json({ post: { ...post, stats: deps.service.stats(post.id) } });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Cancel failed' }, 409);
    }
  });

  app.post('/api/status-posts/:id/reschedule', async (c) => {
    const id = c.req.param('id');
    const body: unknown = await c.req.json().catch(() => null);
    const scheduledAt = parseScheduledAt(body);
    if (scheduledAt === undefined) return c.json({ error: 'Invalid scheduledAt' }, 400);
    if (!deps.service.getPost(id)) return c.json({ error: 'Status post not found' }, 404);
    try {
      const post = await deps.service.reschedulePost(id, scheduledAt);
      return c.json({ post: { ...post, stats: deps.service.stats(post.id) } });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Reschedule failed' }, 409);
    }
  });

  app.post('/api/status-posts/:id/repost', async (c) => {
    const id = c.req.param('id');
    const body: unknown = await c.req.json().catch(() => null);
    const scheduledAt = body === null ? undefined : parseScheduledAt(body);
    if (body !== null && scheduledAt === undefined) return c.json({ error: 'Invalid scheduledAt' }, 400);
    if (!deps.service.getPost(id)) return c.json({ error: 'Status post not found' }, 404);
    try {
      const post = await deps.service.repostUncertain(id, scheduledAt);
      return c.json({ post: { ...post, stats: deps.service.stats(post.id) } });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Repost failed' }, 409);
    }
  });

  app.post('/api/status-posts/:id/delete', async (c) => {
    const id = c.req.param('id');
    if (!deps.service.getPost(id)) return c.json({ error: 'Status post not found' }, 404);
    try {
      const post = await deps.service.deletePost(id);
      return c.json({ post: { ...post, stats: deps.service.stats(post.id) } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Delete failed';
      return c.json({ error: message }, message.includes('not available') ? 422 : 409);
    }
  });
}
