/**
 * Proactive intelligence and commitment tracker routes, moved out of api.ts (#270) with no behavior
 * change: the overview, sweeps, opportunity actions, playbook modes, commitments, knowledge gaps and
 * the morning brief.
 */
import type { Hono } from 'hono';
import { isOpportunityKind, isPlaybookMode } from '../agent/proactive-intelligence-store';
import type { ApiDependencies } from './api';

export type ProactiveRouteDeps = Pick<ApiDependencies, 'proactiveCoordinator' | 'proactiveIntelligenceStore'>;

export function registerProactiveRoutes(app: Hono, deps: ProactiveRouteDeps): void {
  // Proactive Intelligence & Commitment Tracker API
  app.get('/api/proactive/overview', (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    return c.json(deps.proactiveCoordinator.getOverview());
  });

  app.post('/api/proactive/sweep', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const result = await deps.proactiveCoordinator.runSweep();
    return c.json({ success: true, ...result, overview: deps.proactiveCoordinator.getOverview() });
  });

  app.post('/api/proactive/opportunities/:id/action', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== 'draft' && action !== 'dismiss' && action !== 'convert' && action !== 'opt_out') {
      return c.json({ error: 'Invalid opportunity action' }, 400);
    }
    const res = deps.proactiveCoordinator.actOnOpportunity(c.req.param('id'), action);
    return res.ok ? c.json({ success: true, opportunity: res.opportunity }) : c.json({ error: 'Not found' }, 404);
  });

  app.put('/api/proactive/playbooks/:kind', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const kind = c.req.param('kind');
    if (!isOpportunityKind(kind)) {
      return c.json({ error: 'Invalid playbook kind' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    if (!isPlaybookMode(body?.mode)) {
      return c.json({ error: 'Invalid playbook mode' }, 400);
    }
    const weeklyCap = typeof body?.weeklyCap === 'number' ? body.weeklyCap : undefined;
    const config = deps.proactiveCoordinator.setPlaybookMode(kind, body.mode, weeklyCap);
    return c.json({ success: true, config });
  });

  app.post('/api/proactive/commitments/:id/fulfill', (c) => {
    if (!deps.proactiveIntelligenceStore) {
      return c.json({ error: 'Proactive intelligence store not enabled' }, 503);
    }
    const fulfilled = deps.proactiveIntelligenceStore.fulfillCommitment(c.req.param('id'));
    return fulfilled ? c.json({ success: true }) : c.json({ error: 'Commitment not found or already closed' }, 404);
  });

  app.post('/api/proactive/knowledge-gaps/:id/:decision{approve|dismiss}', (c) => {
    if (!deps.proactiveIntelligenceStore) {
      return c.json({ error: 'Proactive intelligence store not enabled' }, 503);
    }
    const decision = c.req.param('decision') === 'approve' ? 'approved' : 'dismissed';
    const ok = deps.proactiveIntelligenceStore.resolveKnowledgeGap(c.req.param('id'), decision);
    return ok ? c.json({ success: true, status: decision }) : c.json({ error: 'Knowledge gap not found' }, 404);
  });

  app.post('/api/proactive/brief/send', async (c) => {
    if (!deps.proactiveCoordinator) {
      return c.json({ error: 'Proactive coordinator not enabled' }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const language = body?.language === 'en' ? 'en' : 'ar';
    const result = await deps.proactiveCoordinator.sendMorningBrief(language);
    return c.json({ success: true, ...result });
  });
}
