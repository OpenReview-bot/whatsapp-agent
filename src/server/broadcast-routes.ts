import type { Hono } from 'hono';
import { isRecord } from '../domain/sqlite-values';
import type { BroadcastOrchestrator, CreateBroadcastInput } from '../agent/broadcast-orchestrator';
import { isAudienceFilter, isRichContent, type BroadcastStore } from '../domain/broadcast-store';
import { isTemplateVariableValuesByChatId } from '../domain/template-variables';
import type { BroadcastFollowUpConfig, BroadcastPacingConfig } from '../domain/broadcast-types';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';

// Boundary validation for optional partial configs: every present field must be
// valid before the orchestrator normalizes it, so bad input never reaches a write.
function isFollowUpInput(value: unknown): value is Partial<BroadcastFollowUpConfig> {
  return isRecord(value)
    && (value.enabled === undefined || typeof value.enabled === 'boolean')
    && (value.delayMinutes === undefined || (typeof value.delayMinutes === 'number' && Number.isFinite(value.delayMinutes)))
    && (value.maxFollowUps === undefined || (typeof value.maxFollowUps === 'number' && Number.isFinite(value.maxFollowUps)))
    && (value.triggerOn === undefined || value.triggerOn === 'read_no_reply' || value.triggerOn === 'delivered_no_reply')
    && (value.messagePrompt === undefined || typeof value.messagePrompt === 'string');
}

function isPacingInput(value: unknown): value is Partial<BroadcastPacingConfig> {
  return isRecord(value)
    && (value.minDelayMs === undefined || (typeof value.minDelayMs === 'number' && Number.isFinite(value.minDelayMs)))
    && (value.maxDelayMs === undefined || (typeof value.maxDelayMs === 'number' && Number.isFinite(value.maxDelayMs)))
    && (value.maxWindowMinutes === undefined || (typeof value.maxWindowMinutes === 'number' && Number.isInteger(value.maxWindowMinutes)))
    && (value.quietHours === undefined || (isRecord(value.quietHours)
      && typeof value.quietHours.from === 'number' && Number.isInteger(value.quietHours.from) && value.quietHours.from >= 0 && value.quietHours.from <= 23
      && typeof value.quietHours.to === 'number' && Number.isInteger(value.quietHours.to) && value.quietHours.to >= 0 && value.quietHours.to <= 23
      && typeof value.quietHours.timeZone === 'string'));
}
import type { BroadcastAudienceFilter } from '../domain/broadcast-types';

// Pagination limits must be positive integers before they reach SQLite's
// bound LIMIT, which rejects fractional values with a datatype mismatch.
// Absent parameter falls back to the default; present-but-invalid is a 400.
// Integers above the store's cap are clamped there (currently 200).
function parseLimitParam(raw: string | undefined, fallback: number): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, value: fallback };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return { ok: false };
  return { ok: true, value };
}

export function registerBroadcastRoutes(
  app: Hono,
  deps: { store: BroadcastStore; orchestrator: BroadcastOrchestrator; settingsAudit?: AuditRecorder }
): void {
  app.get('/api/broadcasts', (c) => {
    const parsed = parseLimitParam(c.req.query('limit'), 50);
    if (!parsed.ok) return c.json({ error: 'Invalid limit: expected a positive integer' }, 400);
    const campaigns = deps.store.listCampaigns(parsed.value);
    return c.json({ campaigns });
  });

  app.post('/api/broadcasts/audience', async (c) => {
    const body = await c.req.json<{ filter?: BroadcastAudienceFilter; audiencePrompt?: string }>().catch(() => null);
    if (!body || !isRecord(body) || (body.filter !== undefined && !isAudienceFilter(body.filter)) || (body.audiencePrompt !== undefined && typeof body.audiencePrompt !== 'string')) return c.json({error:'Invalid audience filter'},400);
    const result = await deps.orchestrator.previewAudience(body.filter ?? {}, body.audiencePrompt);
    return c.json(result);
  });

  app.get('/api/broadcasts/audience', async (c) => {
    const query = c.req.query('query');
    const parsed = parseLimitParam(c.req.query('limit'), 100);
    if (!parsed.ok) return c.json({ error: 'Invalid limit: expected a positive integer' }, 400);
    const result = await deps.orchestrator.previewAudience(
      { ...(query ? { query } : {}), limit: parsed.value },
      query
    );
    return c.json(result);
  });

  app.post('/api/broadcasts', async (c) => {
    const body = await c.req.json<CreateBroadcastInput>().catch(() => null);
    if (!body || typeof body.name !== 'string' || !body.name.trim() || typeof body.goal !== 'string' || !body.goal.trim() || !isRichContent(body.richContent) || (body.audienceFilter !== undefined && !isAudienceFilter(body.audienceFilter)) || (body.audiencePrompt !== undefined && typeof body.audiencePrompt !== 'string') || (body.permissionConfirmed !== undefined && typeof body.permissionConfirmed !== 'boolean')) {
      return c.json({ error: 'Invalid broadcast payload: name and richContent.messageGoal are required' }, 400);
    }
    if (body.followUp !== undefined && !isFollowUpInput(body.followUp)) {
      return c.json({ error: 'Invalid followUp configuration' }, 400);
    }
    if (body.pacing !== undefined && !isPacingInput(body.pacing)) {
      return c.json({ error: 'Invalid pacing configuration' }, 400);
    }
    if (body.templateVariableValuesByChatId !== undefined && !isTemplateVariableValuesByChatId(body.templateVariableValuesByChatId)) {
      return c.json({ error: 'Invalid template variable values' }, 400);
    }
    try {
      const created = await deps.orchestrator.createCampaign({...body,signal:c.req.raw.signal});
      return c.json(created, 201);
    } catch {
      return c.json({error:'Could not prepare campaign. Check audience and model configuration.'},422);
    }
  });

  // #417: synced Meta template lifecycle. Registered before /:id so
  // "templates" is never read as a campaign id.
  app.get('/api/broadcasts/templates', (c) => {
    return c.json(deps.orchestrator.listMetaTemplates());
  });

  app.post('/api/broadcasts/templates/sync', async (c) => {
    const beforeList = deps.orchestrator.listMetaTemplates().templates;
    const beforeByKey = new Map(beforeList.map((tpl) => [`${tpl.name}:${tpl.language}`, tpl]));
    try {
      const result = await deps.orchestrator.syncMetaTemplates();
      const afterSnapshot = deps.orchestrator.listMetaTemplates();
      for (const tpl of afterSnapshot.templates) {
        const key = `${tpl.name}:${tpl.language}`;
        const prev = beforeByKey.get(key);
        emitAuditSafely(deps.settingsAudit, {
          actor: 'owner',
          resourceType: 'template',
          resourceId: key,
          action: prev ? 'update' : 'create',
          before: prev ?? null,
          after: tpl,
          summary: tpl.name,
        });
      }
      return c.json({ ...result, ...afterSnapshot });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Meta template sync failed' }, 502);
    }
  });

  app.get('/api/broadcasts/:id', (c) => {
    const id = c.req.param('id');
    const campaign = deps.store.getCampaign(id);
    if (!campaign) return c.json({ error: 'Broadcast campaign not found' }, 404);
    const recipients = deps.store.listRecipients(id);
    const stats = deps.store.getCampaignStats(id);
    return c.json({ campaign: { ...campaign, stats }, recipients });
  });

  app.patch('/api/broadcasts/:id/recipients/:recipientId', async (c) => {
    const recipientId = c.req.param('recipientId');
    const body = await c.req.json<{ personalizedText?: string; status?: 'draft' | 'approved' | 'skipped' }>().catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);
    if (body.personalizedText !== undefined && typeof body.personalizedText !== 'string') return c.json({error:'Invalid message'},400);
    const recipient = deps.store.getRecipient(recipientId);
    if (!recipient || recipient.campaignId !== c.req.param('id')) return c.json({error:'Recipient not found'},404);
    const updated = deps.store.updateRecipientDraft(recipientId, body);
    if (!updated) return c.json({ error: 'Recipient not found' }, 404);
    return c.json({ recipient: updated });
  });

  app.post('/api/broadcasts/:id/recipients/:recipientId/regenerate', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || (body.name !== undefined && typeof body.name !== 'string')) return c.json({error:'Invalid name override'},400);
    try {
      const recipient = await deps.orchestrator.regenerateDraft(c.req.param('id'),c.req.param('recipientId'),body.name,c.req.raw.signal);
      return c.json({recipient});
    } catch {
      return c.json({error:'Could not regenerate this draft. Check eligibility, model and campaign state.'},409);
    }
  });

  app.post('/api/broadcasts/:id/approve', (c) => {
    const updated = deps.orchestrator.approveCampaign(c.req.param('id'));
    if (!updated) return c.json({ error: 'Broadcast campaign not found' }, 404);
    return c.json({ campaign: updated });
  });

  app.post('/api/broadcasts/:id/pause', (c) => {
    const updated = deps.orchestrator.pauseCampaign(c.req.param('id'));
    if (!updated) return c.json({ error: 'Broadcast campaign not found' }, 404);
    return c.json({ campaign: updated });
  });

  app.post('/api/broadcasts/:id/cancel', (c) => {
    const updated = deps.orchestrator.cancelCampaign(c.req.param('id'));
    if (!updated) return c.json({ error: 'Broadcast campaign not found' }, 404);
    return c.json({ campaign: updated });
  });

  app.post('/api/broadcasts/follow-ups/tick', async (c) => {
    const processed = await deps.orchestrator.tickFollowUps();
    return c.json({ processed });
  });
}
