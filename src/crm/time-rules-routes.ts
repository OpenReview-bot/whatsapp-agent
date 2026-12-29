import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { isRecord } from '../mcp/records';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';
import { isAppLocalOwner, isAppOwnerSession } from '../server/dashboard-auth';
import { validateTimeRule } from './time-rules';
import { MAX_TIME_RULES, type TimeRulesStore } from './time-rules-store';

const BASE = '/api/crm/time-rules';

/**
 * #926: the owner writes, turns on and removes time rules here, and reads a contact's runs. A rule is
 * saved off unless the body turns it on. Runs name the contact, so they need the owner session too.
 */
export function registerTimeRulesRoutes(app: Hono, deps: { store: TimeRulesStore; brandId: string; settingsAudit?: AuditRecorder }): void {
  for (const path of [BASE, `${BASE}/*`, '/api/chats/:chatId/time-rule-runs']) {
    app.use(path, async (c, next) => {
      if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
      return next();
    });
  }
  const audit = (id: string, action: 'create' | 'update' | 'delete', before: unknown, after: unknown) =>
    emitAuditSafely(deps.settingsAudit, { actor: 'owner', resourceType: 'settings', resourceId: `time-rule:${id}`, action, before, after, summary: 'Time rule' });

  app.get(BASE, (c) => c.json({ rules: deps.store.list(deps.brandId), maxRules: MAX_TIME_RULES }));

  const save = (body: unknown, id: string, existing: unknown) => {
    const check = validateTimeRule(body, id);
    if (!check.ok) return { status: 400 as const, body: { error: check.error } };
    try {
      const rule = deps.store.save(deps.brandId, check.rule);
      audit(id, existing ? 'update' : 'create', existing ?? null, rule);
      return { status: existing ? 200 as const : 201 as const, body: { rule } };
    } catch (error) {
      return { status: 400 as const, body: { error: error instanceof Error ? error.message : 'Rule not saved' } };
    }
  };

  app.post(BASE, async (c) => {
    const result = save(await c.req.json().catch(() => null), `tr_${randomUUID()}`, undefined);
    return c.json(result.body, result.status);
  });

  app.put(`${BASE}/:id`, async (c) => {
    const id = c.req.param('id');
    const existing = deps.store.list(deps.brandId).find((rule) => rule.id === id);
    if (!existing) return c.json({ error: 'Time rule not found' }, 404);
    const body: unknown = await c.req.json().catch(() => null);
    const result = save(isRecord(body) ? body : null, id, existing);
    return c.json(result.body, result.status);
  });

  app.delete(`${BASE}/:id`, (c) => {
    const id = c.req.param('id');
    const existing = deps.store.list(deps.brandId).find((rule) => rule.id === id);
    if (!existing || !deps.store.remove(deps.brandId, id)) return c.json({ error: 'Time rule not found' }, 404);
    audit(id, 'delete', existing, null);
    return c.json({ deleted: true });
  });

  app.get('/api/chats/:chatId/time-rule-runs', (c) => c.json({ runs: deps.store.runsForChat(deps.brandId, c.req.param('chatId')) }));
}
