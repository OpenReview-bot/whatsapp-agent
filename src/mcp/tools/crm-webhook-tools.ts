import { normalizeApiScopes } from '../../crm/api-keys';
import { checkWebhookUrlDeliverable, normalizeWebhookEvents } from '../../crm/webhook-dispatcher';
import { CATALOG_EVENT_NAMES, catalogSampleData, isCatalogEvent, publicEventCatalog } from '../../domain/event-catalog';
import { ChatwootBridge } from '../../integrations/chatwoot/chatwoot-bridge';
import { chatwootEnvConfig } from '../../integrations/chatwoot/chatwoot-types';
import {
  type McpToolDefinition,
  optionalNumber,
  optionalString,
  requiredString,
} from '../tool-registry';

/**
 * CRM webhook, API key and Chatwoot mirror tools, listed after the other CRM tools. Split out of
 * crm-extended.ts for #270.
 */
export const crmWebhookTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_list_webhooks',
    description: 'List configured CRM outbound webhook endpoints and the transport event catalog they can subscribe to.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      webhooks: ctx.memoryStore.getCrmStore().listWebhooks().map(({ id, url, events, enabled, createdAt }) => ({
        id,
        url,
        events,
        enabled,
        createdAt,
      })),
      catalog: publicEventCatalog(),
    }),
  },
  {
    name: 'whatsapp_list_webhook_alerts',
    description: 'List CRM webhook operator alerts (circuit-breaker trips and dead-letters), deduped per endpoint and auto-resolved on recovery, with active/acknowledged counts.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const store = ctx.memoryStore.getCrmStore();
      return { alerts: store.listWebhookAlerts(), summary: store.webhookAlertSummary() };
    },
  },
  {
    name: 'whatsapp_acknowledge_webhook_alert',
    description: 'Acknowledge (mute) one unresolved CRM webhook alert. Acknowledging never resolves it — recovery still resolves and re-arms the alert. Idempotent per alert.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Webhook alert ID from whatsapp_list_webhook_alerts' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const store = ctx.memoryStore.getCrmStore();
      const alert = store.acknowledgeWebhookAlert(id);
      if (!alert) throw new Error('Webhook alert not found or already resolved');
      return { alert, summary: store.webhookAlertSummary() };
    },
  },
  {
    name: 'whatsapp_create_webhook',
    description: 'Register a new CRM outbound webhook endpoint subscribed to catalog events (returns signing secret once on creation). Deliveries carry the versioned catalog envelope; the durable outbox retries with a ladder and circuit-breaker.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTPS webhook target URL' },
        events: {
          type: 'array',
          items: { type: 'string', enum: [...CATALOG_EVENT_NAMES] },
          description: 'Subscribed catalog event names (see whatsapp_list_webhooks catalog for descriptions and payload fields)',
        },
      },
      required: ['url', 'events'],
    },
    handler: async (args, ctx) => {
      const urlCheck = await checkWebhookUrlDeliverable(args.url);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.message);
      }
      const events = normalizeWebhookEvents(args.events);
      if (!events || events.length === 0) {
        throw new Error('events must be a non-empty array of valid webhook event names');
      }
      const { endpoint, secret } = ctx.memoryStore.getCrmStore().createWebhook(urlCheck.url, events);
      return {
        webhook: { id: endpoint.id, url: endpoint.url, events: endpoint.events, enabled: endpoint.enabled, createdAt: endpoint.createdAt },
        secretNote: 'Store this signing secret securely; it will not be shown again.',
        signingSecret: secret,
      };
    },
  },
  {
    name: 'whatsapp_update_webhook_events',
    description: 'Replace the catalog event subscriptions of a CRM outbound webhook endpoint.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Webhook ID' },
        events: {
          type: 'array',
          items: { type: 'string', enum: [...CATALOG_EVENT_NAMES] },
          description: 'New subscribed catalog event names',
        },
      },
      required: ['id', 'events'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const events = normalizeWebhookEvents(args.events);
      if (!events || events.length === 0) {
        throw new Error('events must be a non-empty array of valid webhook event names');
      }
      const webhook = ctx.memoryStore.getCrmStore().updateWebhookEvents(id, events);
      if (!webhook) throw new Error('Webhook not found');
      return { webhook: { id: webhook.id, url: webhook.url, events: webhook.events, enabled: webhook.enabled, createdAt: webhook.createdAt } };
    },
  },
  {
    name: 'whatsapp_test_webhook',
    description: 'Send a test delivery to a CRM webhook endpoint: a catalog sample in the real versioned envelope when `event` is given, otherwise the legacy webhook.test probe.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Webhook ID' },
        event: { type: 'string', enum: [...CATALOG_EVENT_NAMES], description: 'Optional catalog event to sample' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const store = ctx.memoryStore.getCrmStore();
      if (!store.getWebhook(id)) throw new Error('Webhook not found');
      const event = optionalString(args.event, 'event');
      if (event !== undefined && !isCatalogEvent(event)) {
        throw new Error('event must be a valid catalog event name');
      }
      const logs = event === undefined
        ? await store.dispatchWebhookEvent('webhook.test', { message: 'Test delivery from whatsapp-agent CRM' }, { endpointId: id })
        : await store.dispatchWebhookEvent(event, { ...catalogSampleData(event), sample: true }, { endpointId: id });
      return { delivery: logs[0] ?? null };
    },
  },
  {
    name: 'whatsapp_delete_webhook',
    description: 'Delete a CRM outbound webhook endpoint by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Webhook ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      return { success: ctx.memoryStore.getCrmStore().deleteWebhook(id), id };
    },
  },
  {
    name: 'whatsapp_get_webhook_deliveries',
    description: 'Inspect recent delivery logs for a CRM webhook endpoint.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Webhook ID' },
        limit: { type: 'number', description: 'Max delivery logs (default 30)' },
      },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const limit = Math.max(1, Math.min(100, optionalNumber(args.limit, 'limit') ?? 30));
      return { deliveries: ctx.memoryStore.getCrmStore().listWebhookDeliveries(id, limit) };
    },
  },
  {
    name: 'whatsapp_redrive_webhook_delivery',
    description:
      'Redrive a dead or failed CRM webhook delivery: starts a fresh retry chain under the same delivery id (X-WA-Delivery-Id), so receivers can dedupe. Deliveries are durable and at-least-once; redrive only works while the payload is stored.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { deliveryId: { type: 'string', description: 'Delivery ledger ID' } },
      required: ['deliveryId'],
    },
    handler: async (args, ctx) => {
      const deliveryId = requiredString(args.deliveryId, 'deliveryId');
      const delivery = ctx.memoryStore.getCrmStore().redriveWebhookDelivery(deliveryId);
      if (!delivery) {
        throw new Error('Delivery not found, already delivered, or has no stored payload to redrive');
      }
      return { delivery };
    },
  },
  {
    name: 'whatsapp_resume_webhook',
    description:
      'Resume a circuit-breaker-paused CRM webhook endpoint. The oldest queued delivery is attempted at once as a half-open probe: success closes the breaker, failure re-pauses the endpoint.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Webhook ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      const resumed = await ctx.memoryStore.getCrmStore().resumeWebhookEndpoint(id);
      if (!resumed) throw new Error('Webhook not found');
      return { webhook: resumed.endpoint, probe: resumed.probe ?? null };
    },
  },
  {
    name: 'whatsapp_list_api_keys',
    description: 'List scoped CRM API keys (metadata and prefixes only; never exposes raw secret hashes).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      apiKeys: ctx.memoryStore.getCrmStore().listApiKeys().map(({ id, name, keyPrefix, scopes, createdAt, lastUsedAt }) => ({
        id,
        name,
        keyPrefix,
        scopes,
        createdAt,
        lastUsedAt,
      })),
    }),
  },
  {
    name: 'whatsapp_create_api_key',
    description: 'Create a scoped CRM API key.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Human-readable key name' },
        scopes: { type: 'array', items: { type: 'string' }, description: 'Granted API scopes' },
      },
      required: ['name', 'scopes'],
    },
    handler: async (args, ctx) => {
      const name = requiredString(args.name, 'name').trim();
      if (!name) throw new Error('name is required');
      const scopes = normalizeApiScopes(args.scopes);
      if (!scopes || scopes.length === 0) {
        throw new Error('scopes must be a non-empty array of valid API scopes');
      }
      const { record, plaintextKey } = ctx.memoryStore.getCrmStore().createApiKey(name, scopes);
      return {
        record: { id: record.id, name: record.name, keyPrefix: record.keyPrefix, scopes: record.scopes, createdAt: record.createdAt },
        plaintextKey,
      };
    },
  },
  {
    name: 'whatsapp_delete_api_key',
    description: 'Revoke and delete a scoped CRM API key by ID.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'API key ID' } },
      required: ['id'],
    },
    handler: async (args, ctx) => {
      const id = requiredString(args.id, 'id');
      return { success: ctx.memoryStore.getCrmStore().revokeApiKey(id), id };
    },
  },
  {
    name: 'whatsapp_chatwoot_status',
    description: 'Read the Chatwoot bridge status (#504): enabled/configured state, settings (inbox routes, group/LID mirroring, snooze sync), mirror health (pending/failed/dead counts, snoozed and overdue snoozes), sync counters (labels, assignments, statuses, media mirrored/failed, unmapped assignments, reactions, templates, expired snoozes), pause reason, and last sync. Secrets are env-only and never returned.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const env = chatwootEnvConfig();
      const bridge = new ChatwootBridge({
        store: ctx.memoryStore.getChatwootStore(),
        apiToken: env.apiToken,
        webhookSecret: env.webhookSecret,
        contactName: () => undefined,
        getDelivery: () => undefined,
        setChatMode: () => undefined,
        expireHeldDrafts: () => [],
      });
      return { status: bridge.status() };
    },
  },
  {
    name: 'whatsapp_chatwoot_redrive_dead',
    description: 'Redrive every dead-lettered Chatwoot mirror delivery (#504) under its original idempotency key. Fix the bridge configuration first; redriven rows retry on the normal ladder.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const store = ctx.memoryStore.getChatwootStore();
      return { redriven: store.redriveAllDead(), health: store.health() };
    },
  },
];
