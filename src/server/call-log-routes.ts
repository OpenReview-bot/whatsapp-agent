/**
 * Inbound call log routes (#500), moved out of api.ts (#270) with no behavior change: the filtered,
 * paged call list and a single call by id.
 */
import type { Hono } from 'hono';
import { CALL_STATUSES } from '../domain/call-log-store';
import type { ApiDependencies } from './api';

export type CallLogRouteDeps = Pick<ApiDependencies, 'memoryStore'>;

export function registerCallLogRoutes(app: Hono, deps: CallLogRouteDeps): void {
  // #500: the inbound call log. Read-only; calls arrive from the transport,
  // never from the API. Filters mirror the store's list contract.
  app.get('/api/calls', (c) => {
    const statusParam = c.req.query('status');
    const status = statusParam === undefined ? undefined : CALL_STATUSES.find((candidate) => candidate === statusParam);
    if (statusParam !== undefined && !status) {
      return c.json({ error: `status must be one of ${CALL_STATUSES.join(', ')}` }, 400);
    }
    const chatIdParam = c.req.query('chatId');
    if (chatIdParam !== undefined && (chatIdParam.length === 0 || chatIdParam.length > 128)) {
      return c.json({ error: 'chatId must be 1-128 characters' }, 400);
    }
    const limitParam = c.req.query('limit');
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: 'limit must be an integer between 1 and 200' }, 400);
    }
    const offsetParam = c.req.query('offset');
    const offset = offsetParam === undefined ? 0 : Number(offsetParam);
    if (!Number.isInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative integer' }, 400);
    }
    const { calls, total } = deps.memoryStore.getCallLogStore().list({
      ...(chatIdParam ? { chatId: chatIdParam } : {}),
      ...(status ? { status } : {}),
      limit,
      offset,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ calls, total, limit, offset });
  });

  app.get('/api/calls/:callId', (c) => {
    const callId = c.req.param('callId');
    const call = callId.length <= 128 ? deps.memoryStore.getCallLogStore().get(callId) : undefined;
    if (!call) return c.json({ error: 'Call not found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ call });
  });
}
