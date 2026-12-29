import type { Hono } from 'hono';
import {
  isAuditAction,
  isAuditResourceType,
  type AuditAction,
  type AuditResourceType,
} from '../observability/settings-audit';
import type { SettingsAuditStore } from '../observability/settings-audit-store';

export interface AuditRouteDeps {
  readonly auditStore?: SettingsAuditStore;
}

function parseLimit(raw: string | undefined): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, value: 50 };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return { ok: false };
  return { ok: true, value: Math.min(value, 200) };
}

function parseCursor(beforeRaw: string | undefined, beforeIdRaw: string | undefined):
  | { ok: true; beforeCreatedAt?: number; beforeId?: string }
  | { ok: false } {
  if (beforeRaw === undefined || beforeRaw === '') return { ok: true };
  const value = Number(beforeRaw);
  if (!Number.isFinite(value) || value < 0) return { ok: false };
  const beforeId = beforeIdRaw && beforeIdRaw.length <= 200 ? beforeIdRaw : undefined;
  return { ok: true, beforeCreatedAt: value, ...(beforeId ? { beforeId } : {}) };
}

/**
 * Strictly read-only HTTP surface for the unified operator audit log.
 * No POST, PUT, PATCH, or DELETE routes are registered (append-only invariant).
 */
export function registerAuditRoutes(app: Hono, deps: AuditRouteDeps): void {
  app.get('/api/audit', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.auditStore) return c.json({ error: 'Audit log unavailable' }, 503);

    const rawType = c.req.query('resourceType');
    let resourceType: AuditResourceType | undefined;
    if (rawType !== undefined && rawType !== '') {
      if (!isAuditResourceType(rawType)) return c.json({ error: 'Invalid resourceType' }, 400);
      resourceType = rawType;
    }

    const rawAction = c.req.query('action');
    let action: AuditAction | undefined;
    if (rawAction !== undefined && rawAction !== '') {
      if (!isAuditAction(rawAction)) return c.json({ error: 'Invalid action' }, 400);
      action = rawAction;
    }

    const rawResourceId = c.req.query('resourceId');
    if (rawResourceId !== undefined && rawResourceId.length > 200) {
      return c.json({ error: 'Invalid resourceId' }, 400);
    }

    const limit = parseLimit(c.req.query('limit'));
    if (!limit.ok) return c.json({ error: 'Invalid limit: expected a positive integer' }, 400);

    const cursor = parseCursor(c.req.query('before'), c.req.query('beforeId'));
    if (!cursor.ok) return c.json({ error: 'Invalid cursor' }, 400);

    const result = deps.auditStore.list({
      ...(resourceType ? { resourceType } : {}),
      ...(rawResourceId ? { resourceId: rawResourceId } : {}),
      ...(action ? { action } : {}),
      limit: limit.value,
      ...(cursor.beforeCreatedAt !== undefined ? { beforeCreatedAt: cursor.beforeCreatedAt } : {}),
      ...(cursor.beforeId ? { beforeId: cursor.beforeId } : {}),
    });
    return c.json(result);
  });

  app.get('/api/audit/resource/:resourceType/:resourceId', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.auditStore) return c.json({ error: 'Audit log unavailable' }, 503);

    const resourceType = c.req.param('resourceType');
    if (!isAuditResourceType(resourceType)) return c.json({ error: 'Invalid resourceType' }, 400);
    const resourceId = decodeURIComponent(c.req.param('resourceId'));
    if (!resourceId || resourceId.length > 200) return c.json({ error: 'Invalid resourceId' }, 400);

    const limit = parseLimit(c.req.query('limit'));
    if (!limit.ok) return c.json({ error: 'Invalid limit: expected a positive integer' }, 400);

    const cursor = parseCursor(c.req.query('before'), c.req.query('beforeId'));
    if (!cursor.ok) return c.json({ error: 'Invalid cursor' }, 400);

    const result = deps.auditStore.list({
      resourceType,
      resourceId,
      limit: limit.value,
      ...(cursor.beforeCreatedAt !== undefined ? { beforeCreatedAt: cursor.beforeCreatedAt } : {}),
      ...(cursor.beforeId ? { beforeId: cursor.beforeId } : {}),
    });
    return c.json(result);
  });
}
