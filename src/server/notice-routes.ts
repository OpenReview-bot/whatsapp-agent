import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { isRecord } from '../domain/sqlite-values';
import {
  OWNER_PERSON_ID,
  isNoticeSeverity,
  type NoticeStore,
  type PersonNotice,
} from '../observability/notices';

/**
 * #925: operator notice center routes — the cockpit bell's surface.
 * Behind the dashboard owner gate like every /api route (not exempted);
 * personId names whose inbox/read state is addressed, defaulting to the
 * owner. Bodies are capped before parsing (FL-072) and the store refuses
 * phone-like text, so responses carry metadata only.
 */

const MAX_BODY_BYTES = 16 * 1024;

function noticeJson(notice: PersonNotice): Record<string, unknown> {
  return {
    id: notice.id,
    key: notice.key,
    kind: notice.kind,
    severity: notice.severity,
    title: notice.title,
    body: notice.body,
    createdAt: notice.createdAt,
    expiresAt: notice.expiresAt,
    role: notice.role,
    readAt: notice.readAt,
  };
}

async function readBody(c: Context): Promise<Record<string, unknown> | Response> {
  try {
    const parsed: unknown = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, MAX_BODY_BYTES));
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    if (error instanceof MediaTooLargeError) return c.json({ error: 'Request body is too large' }, 413);
    return {};
  }
}

function personIdOf(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : OWNER_PERSON_ID;
}

export function registerNoticeRoutes(app: Hono, deps: { notices: NoticeStore }): void {
  const { notices } = deps;

  app.get('/api/notices', (c) => {
    const personId = personIdOf(c.req.query('personId'));
    const rawLimit = Number(c.req.query('limit') ?? 50);
    try {
      const list = notices.listForPerson(personId, {
        limit: Number.isFinite(rawLimit) ? rawLimit : 50,
        unreadOnly: c.req.query('unreadOnly') === '1',
      });
      c.header('Cache-Control', 'no-store');
      return c.json({
        personId,
        unreadCount: notices.unreadCount(personId),
        notices: list.map(noticeJson),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid request' }, 400);
    }
  });

  app.post('/api/notices', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    try {
      const subscribers = Array.isArray(body.subscribers)
        ? body.subscribers.filter((entry): entry is string => typeof entry === 'string')
        : undefined;
      if (Array.isArray(body.subscribers) && subscribers?.length !== body.subscribers.length) {
        return c.json({ error: 'subscribers must be person id strings' }, 400);
      }
      const { notice, created } = notices.raise({
        key: typeof body.key === 'string' ? body.key : '',
        kind: typeof body.kind === 'string' ? body.kind : '',
        severity: isNoticeSeverity(body.severity) ? body.severity : undefined,
        title: typeof body.title === 'string' ? body.title : '',
        body: typeof body.body === 'string' ? body.body : undefined,
        responsible: typeof body.responsible === 'string' ? body.responsible : undefined,
        subscribers,
        expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : undefined,
      });
      return c.json({ created, notice: { id: notice.id, key: notice.key, kind: notice.kind } }, created ? 201 : 200);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid notice' }, 400);
    }
  });

  // Registered before /:id/read so "read-all" is never parsed as an id.
  app.post('/api/notices/read-all', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const personId = personIdOf(body.personId);
    try {
      const marked = notices.markAllRead(personId);
      return c.json({ personId, marked, unreadCount: notices.unreadCount(personId) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid request' }, 400);
    }
  });

  app.post('/api/notices/:id/read', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const personId = personIdOf(body.personId);
    try {
      const marked = notices.markRead(personId, c.req.param('id'));
      if (!marked) return c.json({ error: 'Notice not found for this person' }, 404);
      return c.json({ personId, marked: true, unreadCount: notices.unreadCount(personId) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid request' }, 400);
    }
  });
}
