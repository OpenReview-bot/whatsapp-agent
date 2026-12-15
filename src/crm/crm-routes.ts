import type { Context, Hono } from 'hono';
import type { MemoryStore } from '../domain/memory-store';
import type { ContactDossier, ContactStage } from '../domain/types';
import type { SendIntentService } from '../domain/send-intent-service';
import type { SSEBroadcaster } from '../server/sse';
import { hasApiScope, looksLikeScopedApiKey, normalizeApiScopes } from './api-keys';
import { evaluateAutomations, interpolateTemplate } from './automation-engine';
import type { CrmStore } from './crm-store';
import { exportContactsToCsv, parseContactsCsv } from './csv';
import { applyPhoneBackfill } from './contact-backfill';
import { applyContactMerge, ContactMergeError, findDuplicateGroups, planContactMerge } from './contact-merge';
import { canonicalizePhoneDigits, normalizePhoneToChatId, phoneSearchMatches, phoneVariantChatIds, samePhoneIdentity } from './phone';
import type { ApiScope, AutomationAction, AutomationTrigger, ScopedApiKeyRecord } from './types';
import { checkWebhookUrl, normalizeWebhookEvents } from './webhook-dispatcher';

const VALID_STAGES: readonly ContactStage[] = [
  'lead',
  'qualified',
  'negotiation',
  'customer',
  'vip',
  'archived',
];

export function parseStage(value: unknown): ContactStage | undefined {
  return VALID_STAGES.find((s) => s === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidTrigger(trigger: unknown): trigger is AutomationTrigger {
  if (!isRecord(trigger) || typeof trigger.type !== 'string') return false;
  switch (trigger.type) {
    case 'keyword_contains':
    case 'keyword_exact':
      return Array.isArray(trigger.keywords) && trigger.keywords.some((k) => typeof k === 'string' && k.trim().length > 0);
    case 'regex':
      return typeof trigger.pattern === 'string' && trigger.pattern.trim().length > 0 && trigger.pattern.length <= 128;
    case 'new_contact':
      return true;
    case 'stage_changed':
      return trigger.toStage === undefined || parseStage(trigger.toStage) !== undefined;
    default:
      return false;
  }
}

export function isValidAction(action: unknown): action is AutomationAction {
  if (!isRecord(action) || typeof action.type !== 'string') return false;
  switch (action.type) {
    case 'send_text':
      return typeof action.text === 'string' && action.text.trim().length > 0;
    case 'send_quick_reply':
      return typeof action.quickReplyId === 'string' && action.quickReplyId.trim().length > 0;
    case 'add_tag':
      return typeof action.tagName === 'string' && action.tagName.trim().length > 0;
    case 'set_stage':
      return parseStage(action.stage) !== undefined;
    case 'set_agent_mode':
      return action.mode === 'autopilot' || action.mode === 'copilot' || action.mode === 'human';
    case 'fire_webhook':
      return typeof action.event === 'string' && action.event.trim().length > 0;
    default:
      return false;
  }
}

export interface CrmRoutesDeps {
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  sse?: SSEBroadcaster;
  getDelivery?: () => SendIntentService;
}

function mergeErrorResponse(c: Context, err: unknown) {
  if (err instanceof ContactMergeError) {
    const status = err.code === 'not_found' ? 404 : err.code === 'ambiguous' ? 409 : 400;
    return c.json({ error: err.message, code: err.code }, status);
  }
  return c.json({ error: err instanceof Error ? err.message : 'Contact merge failed' }, 400);
}

export function registerCrmRoutes(app: Hono, deps: CrmRoutesDeps): void {
  const { crmStore, memoryStore } = deps;

  // --- CRM Overview ---
  app.get('/api/crm/overview', (c) => {
    const dossiers = memoryStore.listDossiers();
    return c.json({ overview: crmStore.getOverview(dossiers) });
  });

  // --- Contacts + Stages + Tags + CSV ---
  app.get('/api/crm/contacts', (c) => {
    const stageFilter = c.req.query('stage')?.trim();
    const tagFilter = c.req.query('tag')?.trim();
    const search = c.req.query('search')?.trim().toLowerCase();

    const dossiers = memoryStore.listDossiers();
    const tagsByChatId = crmStore.listAllContactTagNames();
    const tagMatchChatIds = tagFilter ? new Set(crmStore.listChatIdsByTag(tagFilter)) : null;

    const contacts = dossiers
      .filter((d) => {
        if (stageFilter && stageFilter !== 'all' && d.stage !== stageFilter) return false;
        if (tagMatchChatIds && !tagMatchChatIds.has(d.chatId)) return false;
        if (search) {
          const hay = `${d.name} ${d.phone ?? ''} ${d.chatId}`.toLowerCase();
          const phoneMatch = phoneSearchMatches(search, d.chatId) || (d.phone ? phoneSearchMatches(search, d.phone) : false);
          if (!hay.includes(search) && !phoneMatch) return false;
        }
        return true;
      })
      .map((d) => Object.assign({}, d, { tags: tagsByChatId.get(d.chatId) ?? [] }));

    return c.json({ contacts });
  });

  app.patch('/api/crm/contacts/:chatId/stage', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    const stage = parseStage(isRecord(body) ? body.stage : undefined);
    if (!stage) {
      return c.json({ error: 'Invalid stage' }, 400);
    }
    const existing = memoryStore.getDossier(chatId);
    const next: ContactDossier = existing
      ? { ...existing, stage, updatedAt: Date.now() }
      : {
          chatId,
          name: chatId.split('@')[0] || chatId,
          stage,
          facts: [],
          commitments: [],
          updatedAt: Date.now(),
        };
    memoryStore.saveDossier(next);
    deps.sse?.broadcast('dossier_updated', { chatId, stage });
    void crmStore.dispatchWebhookEvent('contact.stage_changed', { chatId, stage });
    return c.json({ contact: { ...next, tags: crmStore.getContactTags(chatId).map((t) => t.name) } });
  });

  app.get('/api/crm/contacts/export', (c) => {
    const dossiers = memoryStore.listDossiers();
    const tagsByChatId = crmStore.listAllContactTagNames();
    const csv = exportContactsToCsv(dossiers, tagsByChatId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="whatsapp-contacts.csv"');
    return c.body(csv);
  });

  app.post('/api/crm/contacts/import', async (c) => {
    const body = await c.req.json().catch(() => null);
    const csv = typeof body?.csv === 'string' ? body.csv : '';
    if (!csv.trim()) {
      return c.json({ error: 'csv text is required' }, 400);
    }
    const { rows, skipped } = parseContactsCsv(csv);
    let imported = 0;
    const possibleDuplicates: Array<{ chatId: string; phone?: string; existingChatId: string; reason: string }> = [];
    const seenChatIds = new Set<string>();
    // Existing dossiers by canonical digits (chat id first, then phone field),
    // so a contact stored under a non-phone JID still matches by its number.
    const existingByDigits = new Map<string, string>();
    for (const dossier of memoryStore.listAllDossiers()) {
      const chatDigits = canonicalizePhoneDigits(dossier.chatId);
      if (chatDigits && !existingByDigits.has(chatDigits)) existingByDigits.set(chatDigits, dossier.chatId);
    }
    for (const dossier of memoryStore.listAllDossiers()) {
      const phoneDigits = dossier.phone ? canonicalizePhoneDigits(dossier.phone) : null;
      if (phoneDigits && !existingByDigits.has(phoneDigits)) existingByDigits.set(phoneDigits, dossier.chatId);
    }
    for (const row of rows) {
      // Same canonical number twice in one file (any format): report, don't overwrite.
      if (seenChatIds.has(row.chatId)) {
        possibleDuplicates.push({ chatId: row.chatId, phone: row.phone, existingChatId: row.chatId, reason: 'in_file' });
        continue;
      }
      seenChatIds.add(row.chatId);
      const existing = memoryStore.getDossier(row.chatId);
      if (!existing) {
        // A variant stored form (e.g. legacy trunk-0 JID) already holds this
        // person: surface it instead of silently creating a second dossier.
        const variantMatch = phoneVariantChatIds(row.phone ?? row.chatId)
          .slice(1)
          .find((variantChatId) => memoryStore.getDossier(variantChatId));
        if (variantMatch) {
          possibleDuplicates.push({ chatId: row.chatId, phone: row.phone, existingChatId: variantMatch, reason: 'variant_chat_id' });
          continue;
        }
        const rowDigits = canonicalizePhoneDigits(row.phone ?? row.chatId);
        const phoneFieldMatch = rowDigits ? existingByDigits.get(rowDigits) : undefined;
        if (phoneFieldMatch && phoneFieldMatch !== row.chatId) {
          possibleDuplicates.push({ chatId: row.chatId, phone: row.phone, existingChatId: phoneFieldMatch, reason: 'phone_field' });
          continue;
        }
      }
      memoryStore.saveDossier({
        chatId: row.chatId,
        name: row.name,
        phone: row.phone ?? existing?.phone,
        stage: row.stage,
        facts: existing?.facts ?? [],
        commitments: existing?.commitments ?? [],
        preferredTone: existing?.preferredTone,
        notes: row.notes ?? existing?.notes,
        updatedAt: Date.now(),
      });
      for (const tag of row.tags) {
        crmStore.addTagToContact(row.chatId, tag);
      }
      imported += 1;
    }
    deps.sse?.broadcast('dossier_updated', { imported });
    return c.json({ imported, skipped, possibleDuplicates });
  });

  // --- Contact dedupe: duplicates, merge, backfill (#414) ---

  app.get('/api/crm/contacts/duplicates', (c) => {
    return c.json({ groups: findDuplicateGroups(memoryStore) });
  });

  app.get('/api/crm/contacts/merges', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 500) : 100;
    return c.json({ merges: crmStore.listContactMerges(limit) });
  });

  app.post('/api/crm/contacts/merge/preview', async (c) => {
    const body = await c.req.json().catch(() => null);
    const sourceChatId = typeof body?.sourceChatId === 'string' ? body.sourceChatId : '';
    if (!sourceChatId) return c.json({ error: 'sourceChatId is required' }, 400);
    try {
      const plan = planContactMerge(memoryStore, crmStore, {
        sourceChatId,
        survivorChatId: typeof body?.survivorChatId === 'string' ? body.survivorChatId : undefined,
      });
      return c.json({ ...plan, dryRun: true });
    } catch (err) {
      return mergeErrorResponse(c, err);
    }
  });

  app.post('/api/crm/contacts/merge', async (c) => {
    const body = await c.req.json().catch(() => null);
    const sourceChatId = typeof body?.sourceChatId === 'string' ? body.sourceChatId : '';
    if (!sourceChatId) return c.json({ error: 'sourceChatId is required' }, 400);
    if (body?.confirm !== true) {
      return c.json({ error: 'confirm: true is required to apply a merge; use /merge/preview for a dry run' }, 400);
    }
    try {
      const result = applyContactMerge(memoryStore, crmStore, {
        sourceChatId,
        survivorChatId: typeof body?.survivorChatId === 'string' ? body.survivorChatId : undefined,
        acknowledgeAmbiguous: body?.acknowledgeAmbiguous === true,
        idempotencyKey: typeof body?.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
        actor: typeof body?.actor === 'string' ? body.actor : 'dashboard',
      });
      deps.sse?.broadcast('dossier_updated', { chatId: result.survivorChatId, mergedFrom: result.sourceChatId });
      return c.json({
        merged: !result.alreadyMerged,
        alreadyMerged: result.alreadyMerged,
        survivorChatId: result.survivorChatId,
        sourceChatId: result.sourceChatId,
        contact: result.dossier ? { ...result.dossier, tags: result.tags } : null,
        audit: result.audit,
      });
    } catch (err) {
      return mergeErrorResponse(c, err);
    }
  });

  app.post('/api/crm/contacts/backfill', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const dryRun = body?.dryRun !== false;
    if (!dryRun && body?.confirm !== true) {
      return c.json({ error: 'confirm: true is required to apply the backfill' }, 400);
    }
    const report = applyPhoneBackfill(memoryStore, crmStore, {
      dryRun,
      batchSize: typeof body?.batchSize === 'number' ? body.batchSize : undefined,
      cursor: typeof body?.cursor === 'string' ? body.cursor : undefined,
      actor: typeof body?.actor === 'string' ? body.actor : 'dashboard',
    });
    if (!dryRun && report.renamed > 0) deps.sse?.broadcast('dossier_updated', { backfillRenamed: report.renamed });
    return c.json(report);
  });

  // --- Tags ---
  app.get('/api/crm/tags', (c) => {
    return c.json({ tags: crmStore.listTags() });
  });

  app.post('/api/crm/tags', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const color = typeof body?.color === 'string' ? body.color.trim() : '#10b981';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const tag = crmStore.findOrCreateTag(name, color);
    return c.json({ tag }, 201);
  });

  app.delete('/api/crm/tags/:id', (c) => {
    const deleted = crmStore.deleteTag(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Tag not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/crm/contacts/:chatId/tags', (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    return c.json({ tags: crmStore.getContactTags(chatId) });
  });

  app.put('/api/crm/contacts/:chatId/tags', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    if (!Array.isArray(body?.tags) || !body.tags.every((t: unknown) => typeof t === 'string')) {
      return c.json({ error: 'tags must be an array of strings' }, 400);
    }
    const tags = crmStore.setContactTags(chatId, body.tags);
    void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tags: tags.map((t) => t.name) });
    return c.json({ tags });
  });

  app.post('/api/crm/contacts/:chatId/tags', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const tag = crmStore.addTagToContact(chatId, name, typeof body?.color === 'string' ? body.color : undefined);
    void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tag: tag.name });
    return c.json({ tag }, 201);
  });

  app.delete('/api/crm/contacts/:chatId/tags/:tagId', (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const removed = crmStore.removeTagFromContact(chatId, c.req.param('tagId'));
    if (!removed) return c.json({ error: 'Contact tag not found' }, 404);
    return c.json({ removed: true });
  });

  // --- Quick Replies ---
  app.get('/api/crm/quick-replies', (c) => {
    return c.json({ quickReplies: crmStore.listQuickReplies() });
  });

  app.post('/api/crm/quick-replies', async (c) => {
    const body = await c.req.json().catch(() => null);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const contentText = typeof body?.contentText === 'string' ? body.contentText.trim() : '';
    if (!title || !contentText) {
      return c.json({ error: 'title and contentText are required' }, 400);
    }
    const quickReply = crmStore.createQuickReply({
      title,
      contentText,
      shortcut: typeof body?.shortcut === 'string' ? body.shortcut : undefined,
      category: typeof body?.category === 'string' ? body.category : undefined,
    });
    return c.json({ quickReply }, 201);
  });

  app.patch('/api/crm/quick-replies/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    try {
      const updated = crmStore.updateQuickReply(c.req.param('id'), {
        title: typeof body.title === 'string' ? body.title : undefined,
        contentText: typeof body.contentText === 'string' ? body.contentText : undefined,
        shortcut: typeof body.shortcut === 'string' || body.shortcut === null ? body.shortcut : undefined,
        category: typeof body.category === 'string' || body.category === null ? body.category : undefined,
      });
      if (!updated) return c.json({ error: 'Quick reply not found' }, 404);
      return c.json({ quickReply: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid quick reply update' }, 400);
    }
  });

  app.delete('/api/crm/quick-replies/:id', (c) => {
    const deleted = crmStore.deleteQuickReply(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Quick reply not found' }, 404);
    return c.json({ deleted: true });
  });

  app.post('/api/crm/quick-replies/:id/render', async (c) => {
    const qr = crmStore.getQuickReply(c.req.param('id'));
    if (!qr) return c.json({ error: 'Quick reply not found' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const chatId = typeof body?.chatId === 'string' ? body.chatId : undefined;
    const dossier = chatId ? memoryStore.getDossier(chatId) : undefined;
    const rendered = interpolateTemplate(qr.contentText, dossier);
    crmStore.incrementQuickReplyUsage(qr.id);
    return c.json({ rendered, quickReply: qr });
  });

  // --- Automations ---
  app.get('/api/crm/automations', (c) => {
    return c.json({ automations: crmStore.listAutomations() });
  });

  app.post('/api/crm/automations', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: 'Automation name is required' }, 400);
    }
    if (!isValidTrigger(body.trigger)) {
      return c.json({ error: 'Invalid automation trigger' }, 400);
    }
    if (!Array.isArray(body.actions) || body.actions.length === 0 || !body.actions.every(isValidAction)) {
      return c.json({ error: 'Invalid automation actions' }, 400);
    }
    const automation = crmStore.createAutomation({
      name: body.name,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : 100,
      trigger: body.trigger,
      actions: body.actions,
    });
    return c.json({ automation }, 201);
  });

  app.patch('/api/crm/automations/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    if (body.trigger !== undefined && !isValidTrigger(body.trigger)) {
      return c.json({ error: 'Invalid automation trigger' }, 400);
    }
    if (body.actions !== undefined && (!Array.isArray(body.actions) || body.actions.length === 0 || !body.actions.every(isValidAction))) {
      return c.json({ error: 'Invalid automation actions' }, 400);
    }
    const updated = crmStore.updateAutomation(c.req.param('id'), {
      name: typeof body.name === 'string' ? body.name : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : undefined,
      trigger: body.trigger,
      actions: body.actions,
    });
    if (!updated) return c.json({ error: 'Automation not found' }, 404);
    return c.json({ automation: updated });
  });

  app.delete('/api/crm/automations/:id', (c) => {
    const deleted = crmStore.deleteAutomation(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Automation not found' }, 404);
    return c.json({ deleted: true });
  });

  app.post('/api/crm/automations/:id/test', async (c) => {
    const rule = crmStore.getAutomation(c.req.param('id'));
    if (!rule) return c.json({ error: 'Automation not found' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const event = body?.event === 'new_contact' || body?.event === 'stage_changed' ? body.event : 'inbound_message';
    const matches = evaluateAutomations([{ ...rule, enabled: true }], {
      event,
      text: typeof body?.text === 'string' ? body.text : '',
      toStage: parseStage(body?.toStage),
    });
    return c.json({ matched: matches.length > 0, actions: matches[0]?.actions ?? [] });
  });

  // --- Scoped API Keys ---
  app.get('/api/crm/api-keys', (c) => {
    return c.json({ apiKeys: crmStore.listApiKeys() });
  });

  app.post('/api/crm/api-keys', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'API key name is required' }, 400);
    const scopes = normalizeApiScopes(body?.scopes ?? []);
    if (!scopes) return c.json({ error: 'Invalid scopes list' }, 400);
    const created = crmStore.createApiKey(name, scopes);
    return c.json({ apiKey: created.record, plaintextKey: created.plaintextKey }, 201);
  });

  app.delete('/api/crm/api-keys/:id', (c) => {
    const revoked = crmStore.revokeApiKey(c.req.param('id'));
    if (!revoked) return c.json({ error: 'API key not found or already revoked' }, 404);
    return c.json({ revoked: true });
  });

  // --- Outbound Webhooks ---
  app.get('/api/crm/webhooks', (c) => {
    return c.json({ webhooks: crmStore.listWebhooks() });
  });

  app.post('/api/crm/webhooks', async (c) => {
    const body = await c.req.json().catch(() => null);
    const urlCheck = checkWebhookUrl(body?.url);
    if (!urlCheck.ok) return c.json({ error: urlCheck.message }, 400);
    const events = normalizeWebhookEvents(body?.events);
    if (!events) return c.json({ error: 'events must be a non-empty array of valid webhook event names' }, 400);
    const created = crmStore.createWebhook(urlCheck.url, events);
    return c.json({ webhook: created.endpoint, secret: created.secret }, 201);
  });

  app.delete('/api/crm/webhooks/:id', (c) => {
    const deleted = crmStore.deleteWebhook(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/crm/webhooks/:id/deliveries', (c) => {
    return c.json({ deliveries: crmStore.listWebhookDeliveries(c.req.param('id')) });
  });

  app.post('/api/crm/webhooks/:id/test', async (c) => {
    const endpointId = c.req.param('id');
    const exists = crmStore.listWebhooks().some((w) => w.id === endpointId);
    if (!exists) return c.json({ error: 'Webhook not found' }, 404);
    const logs = await crmStore.dispatchWebhookEvent(
      'webhook.test',
      { message: 'Test delivery from whatsapp-agent CRM' },
      { endpointId },
    );
    return c.json({ delivery: logs[0] ?? null });
  });

  // --- Public Scoped REST API (/api/v1/*) ---
  const authenticateV1 = (
    c: Context,
    requiredScope?: ApiScope,
  ): { ok: true; key: ScopedApiKeyRecord } | { ok: false; res: Response } => {
    const auth = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    const token = match?.[1]?.trim();
    if (!token || !looksLikeScopedApiKey(token)) {
      return {
        ok: false,
        res: c.json({ error: { code: 'unauthorized', message: 'Valid scoped API key required' } }, 401),
      };
    }
    const key = crmStore.verifyApiKey(token);
    if (!key) {
      return {
        ok: false,
        res: c.json({ error: { code: 'unauthorized', message: 'Invalid or revoked API key' } }, 401),
      };
    }
    if (requiredScope && !hasApiScope(key.scopes, requiredScope)) {
      return {
        ok: false,
        res: c.json(
          { error: { code: 'forbidden', message: `Missing required scope '${requiredScope}'` } },
          403,
        ),
      };
    }
    return { ok: true, key };
  };

  app.get('/api/v1/me', (c) => {
    const auth = authenticateV1(c);
    if (!auth.ok) return auth.res;
    return c.json({ data: { key: auth.key } });
  });

  app.get('/api/v1/contacts', (c) => {
    const auth = authenticateV1(c, 'contacts:read');
    if (!auth.ok) return auth.res;
    const tag = c.req.query('tag')?.trim();
    const phoneQuery = c.req.query('phone')?.trim();
    let phoneDigits: string | null = null;
    if (phoneQuery) {
      phoneDigits = canonicalizePhoneDigits(phoneQuery);
      if (!phoneDigits) {
        return c.json({ error: { code: 'bad_request', message: 'Valid phone is required' } }, 400);
      }
    }
    const tagIds = tag ? new Set(crmStore.listChatIdsByTag(tag)) : null;
    const tagsMap = crmStore.listAllContactTagNames();
    const contacts = (phoneDigits ? memoryStore.listAllDossiers() : memoryStore.listDossiers())
      .filter((d) => !tagIds || tagIds.has(d.chatId))
      .filter((d) => !phoneDigits || samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.chatId) || (d.phone ? samePhoneIdentity(`${phoneDigits}@s.whatsapp.net`, d.phone) : false))
      .map((d) => Object.assign({}, d, { tags: tagsMap.get(d.chatId) ?? [] }));
    return c.json(phoneDigits ? { data: contacts, canonicalChatId: `${phoneDigits}@s.whatsapp.net` } : { data: contacts });
  });

  app.post('/api/v1/contacts', async (c) => {
    const auth = authenticateV1(c, 'contacts:write');
    if (!auth.ok) return auth.res;
    const body = await c.req.json().catch(() => null);
    const phoneOrJid = typeof body?.phone === 'string' ? body.phone : typeof body?.chatId === 'string' ? body.chatId : '';
    const normalized = normalizePhoneToChatId(phoneOrJid);
    if (!normalized) {
      return c.json({ error: { code: 'bad_request', message: 'Valid phone or chatId is required' } }, 400);
    }
    const existing = memoryStore.getDossier(normalized.chatId);
    if (!existing) {
      const variantMatch = phoneVariantChatIds(normalized.phone ?? normalized.chatId)
        .slice(1)
        .map((variantChatId) => memoryStore.getDossier(variantChatId))
        .find((dossier) => dossier);
      if (variantMatch) {
        return c.json(
          {
            data: { ...variantMatch, tags: crmStore.getContactTags(variantMatch.chatId).map((t) => t.name) },
            possibleDuplicate: true,
            existingChatId: variantMatch.chatId,
          },
          200,
        );
      }
      const phoneFieldMatch = memoryStore
        .listAllDossiers()
        .find((d) => d.chatId !== normalized.chatId && d.phone && samePhoneIdentity(normalized.chatId, d.phone));
      if (phoneFieldMatch) {
        return c.json(
          {
            data: { ...phoneFieldMatch, tags: crmStore.getContactTags(phoneFieldMatch.chatId).map((t) => t.name) },
            possibleDuplicate: true,
            ambiguous: true,
            existingChatId: phoneFieldMatch.chatId,
          },
          200,
        );
      }
    }
    const stageCandidate = parseStage(isRecord(body) ? body.stage : undefined);
    const dossier: ContactDossier = {
      chatId: normalized.chatId,
      name: typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing?.name ?? normalized.phone ?? normalized.chatId,
      phone: normalized.phone ?? existing?.phone,
      stage: stageCandidate ?? existing?.stage ?? 'lead',
      facts: existing?.facts ?? [],
      commitments: existing?.commitments ?? [],
      preferredTone: existing?.preferredTone,
      notes: typeof body?.notes === 'string' ? body.notes : existing?.notes,
      updatedAt: Date.now(),
    };
    memoryStore.saveDossier(dossier);
    if (Array.isArray(body?.tags)) {
      for (const t of body.tags) {
        if (typeof t === 'string' && t.trim()) crmStore.addTagToContact(normalized.chatId, t);
      }
    }
    return c.json({ data: { ...dossier, tags: crmStore.getContactTags(normalized.chatId).map((t) => t.name) } }, 201);
  });

  app.get('/api/v1/conversations', (c) => {
    const auth = authenticateV1(c, 'conversations:read');
    if (!auth.ok) return auth.res;
    return c.json({ data: memoryStore.listChats() });
  });

  app.get('/api/v1/conversations/:chatId/messages', (c) => {
    const auth = authenticateV1(c, 'messages:read');
    if (!auth.ok) return auth.res;
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 200) : 50;
    return c.json({ data: memoryStore.getMessages(chatId, limit) });
  });

  app.post('/api/v1/messages', async (c) => {
    const auth = authenticateV1(c, 'messages:send');
    if (!auth.ok) return auth.res;
    if (!deps.getDelivery) {
      return c.json({ error: { code: 'unavailable', message: 'Outbound messaging is unavailable' } }, 503);
    }
    const body = await c.req.json().catch(() => null);
    const to = typeof body?.to === 'string' ? body.to : typeof body?.chatId === 'string' ? body.chatId : '';
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const normalized = normalizePhoneToChatId(to);
    if (!normalized || !text) {
      return c.json({ error: { code: 'bad_request', message: 'Valid to/chatId and text are required' } }, 400);
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || crypto.randomUUID();
    const result = await deps.getDelivery().sendText({
      chatId: normalized.chatId,
      text,
      sourceKind: 'mcp',
      sourceId: `api_v1:${idempotencyKey}`,
      sourceRevision: 1,
      actionKind: 'text',
      policyRevision: 1,
    });
    void crmStore.dispatchWebhookEvent('message.sent', { chatId: normalized.chatId, text, status: result.intent.state });
    const variantHeld = phoneVariantChatIds(normalized.phone ?? normalized.chatId)
      .slice(1)
      .find((variantChatId) => memoryStore.getDossier(variantChatId) || memoryStore.getChat(variantChatId));
    return c.json(
      variantHeld ? { data: result, possibleDuplicateExistingChatId: variantHeld } : { data: result },
      200,
    );
  });
}
