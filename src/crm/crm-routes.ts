import type { Hono } from 'hono';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import { respondIdempotent, runIdempotent } from '../server/idempotency';
import { normalizeApiScopes } from './api-keys';
import { evaluateAutomations, interpolateTemplate } from './automation-engine';
import type { CrmStore } from './crm-store';
import { checkWebhookUrlDeliverable, normalizeWebhookEvents } from './webhook-dispatcher';
import { catalogSampleData, isCatalogEvent, publicEventCatalog } from '../domain/event-catalog';
import {
  contactRetrievalDepsFromMemoryStore,
  createContactRetrieval,
} from './contact-retrieval';
import { LabelSourceUnavailableError } from './label-reconcile';
import type { LabelSyncDirection } from './label-sync-service';
import { TagRenameError } from './crm-store';
import { emitAuditSafely } from '../observability/settings-audit';
import {
  type CrmRoutesDeps,
  credentialAlreadyIssued,
  isRecord,
  isValidAction,
  isValidTrigger,
  normalizeAutomationActions,
  parseStage,
} from './crm-route-support';
export {
  isValidAction,
  isValidTrigger,
  normalizeAutomationActions,
  parseStage,
  scopeReplayedContactOutcome,
} from './crm-route-support';
export type { CrmRoutesDeps } from './crm-route-support';

/** Stores whose alert sinks already carry the SSE broadcast (#453). */
const alertSseWired = new WeakSet<CrmStore>();

import { registerCrmContactRoutes } from './crm-contact-routes';
import { registerCrmCustomFieldRoutes } from './crm-custom-field-routes';
import { registerCrmV1Routes } from './crm-v1-routes';

export function registerCrmRoutes(app: Hono, deps: CrmRoutesDeps): void {
  const { crmStore, memoryStore } = deps;
  const retrieval = () => createContactRetrieval(contactRetrievalDepsFromMemoryStore(memoryStore, {
    directory: deps.contactDirectory,
    brandId: deps.brandId,
    canonicalizeJid: deps.canonicalizeJid,
  }));
  // #492: SSE parity for catalog emissions when this surface owns the stream.
  if (deps.sse && !crmStore.onCatalogEvent) {
    const sse = deps.sse;
    crmStore.onCatalogEvent = (envelope) => sse.broadcast(envelope.event, envelope);
  }

  // #453: webhook operator alerts reach the owner live over SSE, mirroring
  // transport_alert. Compose onto any sink the runtime already set (the
  // log sink) instead of replacing it — once per store, so a second
  // registration cannot double-broadcast. Payloads carry the alert and
  // the counts; endpoint URLs and secrets never ride the stream.
  if (deps.sse && !alertSseWired.has(crmStore)) {
    alertSseWired.add(crmStore);
    const sse = deps.sse;
    const priorAlert = crmStore.onWebhookAlert;
    crmStore.onWebhookAlert = (alert) => {
      priorAlert?.(alert);
      sse.broadcast('crm_webhook_alert', { alert, summary: crmStore.webhookAlertSummary() });
    };
    const priorResolved = crmStore.onWebhookAlertResolved;
    crmStore.onWebhookAlertResolved = (alert) => {
      priorResolved?.(alert);
      sse.broadcast('crm_webhook_alert_resolved', { alert, summary: crmStore.webhookAlertSummary() });
    };
    const priorAcknowledged = crmStore.onWebhookAlertAcknowledged;
    crmStore.onWebhookAlertAcknowledged = (alert) => {
      priorAcknowledged?.(alert);
      sse.broadcast('crm_webhook_alert', { alert, summary: crmStore.webhookAlertSummary() });
    };
  }

  // #502: reconcile WhatsApp labels into CRM tags. Owner-triggered rather than automatic,
  // because it writes tags; a dry run reports what it would do and writes nothing.
  // #502: two-way label/tag sync. Reconcile is owner-triggered here (the
  // service also runs it on connect and periodically); a dry run reports
  // what both directions would do and writes nothing. Conflicts ride along
  // in the response and the status endpoint so the owner sees every
  // divergence the policy refused to guess at.
  app.get('/api/crm/labels/status', (c) => {
    if (!deps.labelSync) {
      return c.json({
        supported: false,
        transport: 'meta-cloud',
        hydrated: false,
        labels: [],
        unlinkedTags: crmStore.listTags().length,
        recentConflicts: [],
        reason: 'Meta Cloud API exposes no WhatsApp label endpoints; CRM tags stay local to the CRM',
      });
    }
    return c.json(deps.labelSync.status());
  });

  app.post('/api/crm/labels/reconcile', async (c) => {
    if (!deps.labelSync) {
      return c.json({
        supported: false,
        error: 'WhatsApp labels are not supported by this transport; CRM tags stay local to the CRM',
      }, 503);
    }
    const raw: unknown = await c.req.json().catch(() => ({}));
    const dryRun = isRecord(raw) && raw.dryRun === true;
    const rawDirection = isRecord(raw) ? raw.direction : undefined;
    const direction: LabelSyncDirection | undefined =
      rawDirection === undefined ? 'two-way'
        : rawDirection === 'two-way' || rawDirection === 'pull' || rawDirection === 'push' ? rawDirection
          : undefined;
    if (!direction) return c.json({ error: 'direction must be two-way, pull, or push' }, 400);
    try {
      const result = await deps.labelSync.reconcile({ dryRun, direction });
      return c.json({ supported: true, ...result });
    } catch (error) {
      if (error instanceof LabelSourceUnavailableError) {
        return c.json({ supported: true, hydrated: false, error: error.message }, 503);
      }
      throw error;
    }
  });

  registerCrmContactRoutes(app, deps, retrieval);
  registerCrmCustomFieldRoutes(app, deps);

  // --- Tags ---
  app.get('/api/crm/tags', (c) => {
    return c.json({ tags: crmStore.listTags() });
  });

  app.post('/api/crm/tags', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const color = typeof body?.color === 'string' ? body.color.trim() : '#10b981';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/tags`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { name, color },
      route: 'POST /api/crm/tags',
    }, async () => ({ status: 201, body: { tag: crmStore.findOrCreateTag(name, color) } }));
    return respondIdempotent(c, outcome, 'dashboard');
  });

  // #502: rename a tag in place; the store's mutation hook propagates the
  // new name to the linked WhatsApp label (CRM wins on rename).
  app.patch('/api/crm/tags/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name : '';
    try {
      const result = crmStore.renameTag(c.req.param('id'), name);
      return c.json({ tag: result.tag, previousName: result.previousName });
    } catch (error) {
      if (error instanceof TagRenameError) {
        const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
        return c.json({ error: error.message, code: error.code }, status);
      }
      throw error;
    }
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
    const before = crmStore.getContactTags(chatId).map((t) => t.name);
    const tags = crmStore.setContactTags(chatId, body.tags);
    const after = tags.map((t) => t.name);
    void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tags: after });
    // #504: removals inside a set-replace are untagged events, so label
    // sync consumers can shrink the remote set.
    const removed = before.filter((name) => !after.includes(name));
    if (removed.length > 0) {
      void crmStore.dispatchWebhookEvent('contact.untagged', { chatId, tag: removed[0], tags: after });
    }
    return c.json({ tags });
  });

  app.post('/api/crm/contacts/:chatId/tags', async (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'Tag name is required' }, 400);
    const color = typeof body?.color === 'string' ? body.color : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/contacts/:chatId/tags`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, name, color },
      chatId,
      route: 'POST /api/crm/contacts/:chatId/tags',
    }, async () => {
      const tag = crmStore.addTagToContact(chatId, name, color);
      void crmStore.dispatchWebhookEvent('contact.tagged', { chatId, tag: tag.name });
      return { status: 201, body: { tag } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/contacts/:chatId/tags/:tagId', (c) => {
    const chatId = decodeURIComponent(c.req.param('chatId'));
    const tag = crmStore.getContactTags(chatId).find((t) => t.id === c.req.param('tagId'));
    const removed = crmStore.removeTagFromContact(chatId, c.req.param('tagId'));
    if (!removed) return c.json({ error: 'Contact tag not found' }, 404);
    // #504: tag removal reaches catalog subscribers (label sync shrinks).
    void crmStore.dispatchWebhookEvent('contact.untagged', {
      chatId, tag: tag?.name, tags: crmStore.getContactTags(chatId).map((t) => t.name),
    });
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
    const input = {
      title,
      contentText,
      shortcut: typeof body?.shortcut === 'string' ? body.shortcut : undefined,
      category: typeof body?.category === 'string' ? body.category : undefined,
    };
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/quick-replies`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: input,
      route: 'POST /api/crm/quick-replies',
    }, async () => {
      const quickReply = crmStore.createQuickReply(input);
      emitAuditSafely(deps.settingsAudit, {
        actor: 'owner',
        resourceType: 'quick_reply',
        resourceId: quickReply.id,
        action: 'create',
        before: null,
        after: quickReply,
        summary: quickReply.title,
      });
      return { status: 201, body: { quickReply } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.patch('/api/crm/quick-replies/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    try {
      const id = c.req.param('id');
      const before = crmStore.getQuickReply(id);
      const updated = crmStore.updateQuickReply(id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        contentText: typeof body.contentText === 'string' ? body.contentText : undefined,
        shortcut: typeof body.shortcut === 'string' || body.shortcut === null ? body.shortcut : undefined,
        category: typeof body.category === 'string' || body.category === null ? body.category : undefined,
      });
      if (!updated) return c.json({ error: 'Quick reply not found' }, 404);
      emitAuditSafely(deps.settingsAudit, {
        actor: 'owner',
        resourceType: 'quick_reply',
        resourceId: updated.id,
        action: 'update',
        before: before ?? null,
        after: updated,
        summary: updated.title,
      });
      return c.json({ quickReply: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid quick reply update' }, 400);
    }
  });

  app.delete('/api/crm/quick-replies/:id', (c) => {
    const id = c.req.param('id');
    const before = crmStore.getQuickReply(id);
    const deleted = crmStore.deleteQuickReply(id);
    if (!deleted) return c.json({ error: 'Quick reply not found' }, 404);
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'quick_reply',
      resourceId: id,
      action: 'delete',
      before: before ?? null,
      after: null,
      summary: before?.title,
    });
    return c.json({ deleted: true });
  });

  app.post('/api/crm/quick-replies/:id/render', async (c) => {
    const qr = crmStore.getQuickReply(c.req.param('id'));
    if (!qr) return c.json({ error: 'Quick reply not found' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const chatId = typeof body?.chatId === 'string' ? body.chatId : undefined;
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/quick-replies/:id/render`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { quickReplyId: qr.id, chatId },
      chatId,
      route: 'POST /api/crm/quick-replies/:id/render',
    }, async () => {
      const dossier = chatId ? memoryStore.getDossier(chatId) : undefined;
      const rendered = interpolateTemplate(qr.contentText, dossier);
      crmStore.incrementQuickReplyUsage(qr.id);
      return { status: 200, body: { rendered, quickReply: qr } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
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
    const input = {
      name: body.name,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : 100,
      trigger: body.trigger,
      actions: normalizeAutomationActions(body.actions),
    };
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/automations`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: input,
      route: 'POST /api/crm/automations',
    }, async () => {
      const automation = crmStore.createAutomation(input);
      emitAuditSafely(deps.settingsAudit, {
        actor: 'owner',
        resourceType: 'automation',
        resourceId: automation.id,
        action: 'create',
        before: null,
        after: automation,
        summary: automation.name,
      });
      return { status: 201, body: { automation } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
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
    const id = c.req.param('id');
    const before = crmStore.getAutomation(id);
    const updated = crmStore.updateAutomation(id, {
      name: typeof body.name === 'string' ? body.name : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      priority: typeof body.priority === 'number' && Number.isFinite(body.priority) ? body.priority : undefined,
      trigger: body.trigger,
      actions: Array.isArray(body.actions) ? normalizeAutomationActions(body.actions) : body.actions,
    });
    if (!updated) return c.json({ error: 'Automation not found' }, 404);
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'automation',
      resourceId: updated.id,
      action: 'update',
      before: before ?? null,
      after: updated,
      summary: updated.name,
    });
    return c.json({ automation: updated });
  });

  app.delete('/api/crm/automations/:id', (c) => {
    const id = c.req.param('id');
    const before = crmStore.getAutomation(id);
    const deleted = crmStore.deleteAutomation(id);
    if (!deleted) return c.json({ error: 'Automation not found' }, 404);
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'automation',
      resourceId: id,
      action: 'delete',
      before: before ?? null,
      after: null,
      summary: before?.name,
    });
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
      // #418: a test selectionId stands in for a matched tap on that choice.
      ...(typeof body?.selectionId === 'string' && body.selectionId.trim()
        ? {
            selection: {
              status: 'matched' as const, tapKind: 'button_reply' as const,
              selectedId: body.selectionId.trim(), selectedTitle: body.selectionId.trim()
            }
          }
        : {}),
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
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/api-keys`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { name, scopes },
      route: 'POST /api/crm/api-keys',
    }, async () => {
      const created = crmStore.createApiKey(name, scopes);
      return { status: 201, body: { apiKey: created.record, plaintextKey: created.plaintextKey }, replay: credentialAlreadyIssued };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/api-keys/:id', (c) => {
    const revoked = crmStore.revokeApiKey(c.req.param('id'));
    if (!revoked) return c.json({ error: 'API key not found or already revoked' }, 404);
    return c.json({ revoked: true });
  });

  // --- Outbound Webhooks ---
  app.get('/api/crm/webhooks', (c) => {
    // #492: the catalog rides along so pickers render names + descriptions
    // from the single source of truth instead of a hardcoded list.
    return c.json({ webhooks: crmStore.listWebhooks(), catalog: publicEventCatalog() });
  });

  app.patch('/api/crm/webhooks/:id/events', async (c) => {
    const body = await c.req.json().catch(() => null);
    const events = normalizeWebhookEvents(body?.events);
    if (!events) return c.json({ error: 'events must be a non-empty array of valid webhook event names' }, 400);
    const updated = crmStore.updateWebhookEvents(c.req.param('id'), events);
    if (!updated) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: updated });
  });

  app.post('/api/crm/webhooks', async (c) => {
    const body = await c.req.json().catch(() => null);
    const urlCheck = await checkWebhookUrlDeliverable(body?.url);
    if (!urlCheck.ok) return c.json({ error: urlCheck.message }, 400);
    const events = normalizeWebhookEvents(body?.events);
    if (!events) return c.json({ error: 'events must be a non-empty array of valid webhook event names' }, 400);
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/webhooks`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { url: urlCheck.url, events },
      route: 'POST /api/crm/webhooks',
    }, async () => {
      const created = crmStore.createWebhook(urlCheck.url, events);
      return { status: 201, body: { webhook: created.endpoint, secret: created.secret }, replay: credentialAlreadyIssued };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  app.delete('/api/crm/webhooks/:id', (c) => {
    const deleted = crmStore.deleteWebhook(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/crm/webhooks/:id/deliveries', (c) => {
    return c.json({ deliveries: crmStore.listWebhookDeliveries(c.req.param('id')) });
  });

  app.get('/api/crm/webhooks/alerts', (c) => {
    return c.json({ alerts: crmStore.listWebhookAlerts(), summary: crmStore.webhookAlertSummary() });
  });

  // #453: acknowledging mutes an alert without resolving it; recovery
  // still resolves (and re-arms) it. Idempotent per alert.
  app.post('/api/crm/webhooks/alerts/:id/acknowledge', (c) => {
    const alert = crmStore.acknowledgeWebhookAlert(c.req.param('id'));
    if (!alert) return c.json({ error: 'Webhook alert not found or already resolved' }, 404);
    return c.json({ alert, summary: crmStore.webhookAlertSummary() });
  });

  app.post('/api/crm/webhooks/:id/deliveries/:deliveryId/redrive', (c) => {
    const delivery = crmStore.getWebhookDelivery(c.req.param('deliveryId'));
    if (!delivery || delivery.endpointId !== c.req.param('id')) {
      return c.json({ error: 'Webhook delivery not found' }, 404);
    }
    const redriven = crmStore.redriveWebhookDelivery(delivery.id);
    if (!redriven) {
      return c.json({ error: 'Delivery cannot be redriven (already delivered or no stored payload)' }, 409);
    }
    return c.json({ delivery: redriven });
  });

  app.post('/api/crm/webhooks/:id/resume', async (c) => {
    const resumed = await crmStore.resumeWebhookEndpoint(c.req.param('id'));
    if (!resumed) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: resumed.endpoint, probe: resumed.probe ?? null });
  });

  app.post('/api/crm/webhooks/:id/disable', async (c) => {
    const disabled = await crmStore.setWebhookEnabled(c.req.param('id'), false);
    if (!disabled) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: disabled.endpoint });
  });

  app.post('/api/crm/webhooks/:id/test', async (c) => {
    const endpointId = c.req.param('id');
    const exists = crmStore.listWebhooks().some((w) => w.id === endpointId);
    if (!exists) return c.json({ error: 'Webhook not found' }, 404);
    // #492: `{ event }` sends a catalog sample in the real envelope shape;
    // no body keeps the legacy `webhook.test` probe.
    const body = await c.req.json().catch(() => null);
    const requestedEvent: unknown = body?.event;
    if (requestedEvent !== undefined && !isCatalogEvent(requestedEvent)) {
      return c.json({ error: 'event must be a valid catalog event name' }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(c.req.header('idempotency-key'));
    const outcome = await runIdempotent(deps.idempotency, {
      scope: `dashboard:${deps.ownerScope(c)}:POST /api/crm/webhooks/:id/test`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { endpointId, event: requestedEvent ?? 'webhook.test' },
      route: 'POST /api/crm/webhooks/:id/test',
    }, async () => {
      const logs = requestedEvent === undefined
        ? await crmStore.dispatchWebhookEvent(
          'webhook.test',
          { message: 'Test delivery from whatsapp-agent CRM' },
          { endpointId },
        )
        : await crmStore.dispatchWebhookEvent(
          requestedEvent,
          { ...catalogSampleData(requestedEvent), sample: true },
          { endpointId },
        );
      return { status: 200, body: { delivery: logs[0] ?? null } };
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });

  registerCrmV1Routes(app, deps);
}
