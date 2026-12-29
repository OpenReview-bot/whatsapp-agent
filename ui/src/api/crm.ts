import { ApiError } from './client';
import { record, type ResponseContract } from './response-contracts';
import type {
  ContactStage, CrmTagDto, CrmContactDto, LabelSyncStatusDto, LabelSyncReconcileDto, QuickReplyDto,
  AutomationTriggerDto, AutomationActionDto, AutomationRuleDto, ScopedApiKeyDto,
  WebhookEndpointDto, WebhookCatalogEntryDto, WebhookAlertDto, WebhookAlertSummaryDto,
  WebhookDeliveryDto, ContactChatDto, LastInteractionDto, CrmOverviewDto,
  CustomFieldDto, ContactCustomFieldValueDto, CustomFieldEventDto, CustomFieldValueDto,
} from './crm-types';

export type * from './crm-types';

function hasObjectProp(value: unknown, key: string): boolean {
  return record(value) && record(value[key]);
}

function hasArrayProp(value: unknown, key: string): boolean {
  return record(value) && Array.isArray(value[key]);
}

async function crmJson<T>(
  path: string,
  matches: ResponseContract<T>,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers,
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg =
      record(body) && typeof body.error === 'string'
        ? body.error
        : `CRM request failed (${res.status})`;
    throw new ApiError(msg, res.status);
  }
  if (!matches(body)) {
    throw new ApiError('Invalid CRM JSON response', res.status);
  }
  return body;
}

export interface IdentityReviewCandidate {
  id: string;
  firstJid: string;
  secondJid: string;
  reason: 'matching_display_name' | 'import_overlap' | 'transport_candidate';
  createdAt: number;
  candidateOnly: true;
}

export interface IdentityReviewPage {
  reviews: IdentityReviewCandidate[];
  nextCursor: string | null;
}

const REVIEW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const REVIEW_CURSOR = /^\d{1,16}:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const REVIEW_JID = /^\d{5,20}@(?:s\.whatsapp\.net|lid)$/;
const REVIEW_PAGE_SIZE = 25;

function isReviewCandidate(value: unknown): value is IdentityReviewCandidate {
  return record(value) && Object.keys(value).length === 6 &&
    typeof value.id === 'string' && REVIEW_ID.test(value.id) &&
    typeof value.firstJid === 'string' && REVIEW_JID.test(value.firstJid) &&
    typeof value.secondJid === 'string' && REVIEW_JID.test(value.secondJid) && value.secondJid !== value.firstJid &&
    (value.reason === 'matching_display_name' || value.reason === 'import_overlap' || value.reason === 'transport_candidate') &&
    typeof value.createdAt === 'number' && Number.isSafeInteger(value.createdAt) && value.createdAt >= 0 &&
    value.candidateOnly === true;
}

function isReviewPage(value: unknown): value is IdentityReviewPage {
  return record(value) && Object.keys(value).length === 2 &&
    Array.isArray(value.reviews) && value.reviews.length <= REVIEW_PAGE_SIZE && value.reviews.every(isReviewCandidate) &&
    (value.nextCursor === null || (typeof value.nextCursor === 'string' && REVIEW_CURSOR.test(value.nextCursor)));
}

export const crmApi = {
  listIdentityReviews: async (options: { after?: string; signal?: AbortSignal } = {}) => {
    const query = new URLSearchParams({ limit: String(REVIEW_PAGE_SIZE) });
    if (options.after) {
      if (!REVIEW_CURSOR.test(options.after)) throw new ApiError('Invalid identity review cursor', 400);
      query.set('after', options.after);
    }
    return crmJson(`/api/crm/identity-reviews?${query}`, isReviewPage, {
      method: 'GET', redirect: 'error', signal: options.signal,
    });
  },

  getOverview: () =>
    crmJson(
      '/api/crm/overview',
      (v): v is { overview: CrmOverviewDto } => hasObjectProp(v, 'overview'),
    ),

  listContacts: (params?: { stage?: string; tag?: string; search?: string }) => {
    const qs = new URLSearchParams();
    if (params?.stage) qs.set('stage', params.stage);
    if (params?.tag) qs.set('tag', params.tag);
    if (params?.search) qs.set('search', params.search);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return crmJson(
      `/api/crm/contacts${suffix}`,
      (v): v is { contacts: CrmContactDto[] } => hasArrayProp(v, 'contacts'),
    );
  },

  getContactChats: (chatId: string) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/chats`,
      (v): v is { ok: true; chats: ContactChatDto[]; nextCursor: string | null } =>
        record(v) && v.ok === true && Array.isArray(v.chats) &&
        (v.nextCursor === null || typeof v.nextCursor === 'string'),
    ),

  getLastInteraction: (chatId: string) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/last-interaction`,
      (v): v is { ok: true; interaction: LastInteractionDto | null } =>
        record(v) && v.ok === true && (v.interaction === null || record(v.interaction)),
    ),

  updateContactStage: (chatId: string, stage: ContactStage) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/stage`,
      (v): v is { contact: CrmContactDto } => hasObjectProp(v, 'contact'),
      { method: 'PATCH', body: JSON.stringify({ stage }) },
    ),

  importContactsCsv: (csv: string) =>
    crmJson(
      '/api/crm/contacts/import',
      (v): v is {
        imported: number;
        skipped: number;
        duplicates?: unknown[];
        possibleDuplicates?: Array<{ chatId: string; phone?: string; existingChatId: string; reason: string }>;
      } =>
        record(v) && typeof v.imported === 'number' && typeof v.skipped === 'number' &&
        (v.duplicates === undefined || Array.isArray(v.duplicates)) &&
        (v.possibleDuplicates === undefined || Array.isArray(v.possibleDuplicates)),
      { method: 'POST', body: JSON.stringify({ csv }) },
    ),

  exportContactsCsvUrl: () => '/api/crm/contacts/export',

  listTags: () =>
    crmJson('/api/crm/tags', (v): v is { tags: CrmTagDto[] } => hasArrayProp(v, 'tags')),

  addContactTag: (chatId: string, name: string) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/tags`,
      (v): v is { tag: CrmTagDto } => hasObjectProp(v, 'tag'),
      { method: 'POST', body: JSON.stringify({ name }) },
    ),

  setContactTags: (chatId: string, tags: string[]) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/tags`,
      (v): v is { tags: CrmTagDto[] } => hasArrayProp(v, 'tags'),
      { method: 'PUT', body: JSON.stringify({ tags }) },
    ),

  renameTag: (tagId: string, name: string) =>
    crmJson(
      `/api/crm/tags/${encodeURIComponent(tagId)}`,
      (v): v is { tag: CrmTagDto; previousName: string } =>
        hasObjectProp(v, 'tag') && record(v) && typeof v.previousName === 'string',
      { method: 'PATCH', body: JSON.stringify({ name }) },
    ),

  getLabelSyncStatus: () =>
    crmJson(
      '/api/crm/labels/status',
      (v): v is LabelSyncStatusDto =>
        record(v) && typeof v.supported === 'boolean' && typeof v.hydrated === 'boolean' &&
        Array.isArray(v.labels) && Array.isArray(v.recentConflicts),
    ),

  reconcileLabels: (dryRun: boolean) =>
    crmJson(
      '/api/crm/labels/reconcile',
      (v): v is LabelSyncReconcileDto =>
        record(v) && typeof v.supported === 'boolean' && typeof v.dryRun === 'boolean' && Array.isArray(v.conflicts),
      { method: 'POST', body: JSON.stringify({ dryRun }) },
    ),

  listCustomFields: () =>
    crmJson('/api/crm/custom-fields', (v): v is { fields: CustomFieldDto[] } => hasArrayProp(v, 'fields')),

  createCustomField: (input: {
    key: string; label: string; type: CustomFieldDto['type'];
    helpText?: string; required?: boolean; options?: string[];
  }) =>
    crmJson(
      '/api/crm/custom-fields',
      (v): v is { field: CustomFieldDto } => hasObjectProp(v, 'field'),
      { method: 'POST', body: JSON.stringify(input) },
    ),

  updateCustomField: (id: string, patch: {
    label?: string; helpText?: string; required?: boolean; options?: string[]; position?: number;
  }) =>
    crmJson(
      `/api/crm/custom-fields/${encodeURIComponent(id)}`,
      (v): v is { field: CustomFieldDto } => hasObjectProp(v, 'field'),
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),

  archiveCustomField: (id: string) =>
    crmJson(
      `/api/crm/custom-fields/${encodeURIComponent(id)}/archive`,
      (v): v is { field: CustomFieldDto } => hasObjectProp(v, 'field'),
      { method: 'POST' },
    ),

  restoreCustomField: (id: string) =>
    crmJson(
      `/api/crm/custom-fields/${encodeURIComponent(id)}/restore`,
      (v): v is { field: CustomFieldDto } => hasObjectProp(v, 'field'),
      { method: 'POST' },
    ),

  getContactCustomFields: (chatId: string) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/custom-fields`,
      (v): v is { values: ContactCustomFieldValueDto[] } => hasArrayProp(v, 'values'),
    ),

  setContactCustomFields: (chatId: string, values: Record<string, CustomFieldValueDto>) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/custom-fields`,
      (v): v is { values: ContactCustomFieldValueDto[] } => hasArrayProp(v, 'values'),
      { method: 'PUT', body: JSON.stringify({ values }) },
    ),

  listContactCustomFieldEvents: (chatId: string) =>
    crmJson(
      `/api/crm/contacts/${encodeURIComponent(chatId)}/custom-fields/events`,
      (v): v is { events: CustomFieldEventDto[] } => hasArrayProp(v, 'events'),
    ),

  listQuickReplies: () =>
    crmJson(
      '/api/crm/quick-replies',
      (v): v is { quickReplies: QuickReplyDto[] } => hasArrayProp(v, 'quickReplies'),
    ),

  createQuickReply: (input: { title: string; contentText: string; shortcut?: string; category?: string }) =>
    crmJson(
      '/api/crm/quick-replies',
      (v): v is { quickReply: QuickReplyDto } => hasObjectProp(v, 'quickReply'),
      { method: 'POST', body: JSON.stringify(input) },
    ),

  deleteQuickReply: (id: string) =>
    crmJson(
      `/api/crm/quick-replies/${encodeURIComponent(id)}`,
      (v): v is { deleted: boolean } => record(v) && typeof v.deleted === 'boolean',
      { method: 'DELETE' },
    ),

  renderQuickReply: (id: string, chatId?: string) =>
    crmJson(
      `/api/crm/quick-replies/${encodeURIComponent(id)}/render`,
      (v): v is { rendered: string; quickReply: QuickReplyDto } =>
        record(v) && typeof v.rendered === 'string' && hasObjectProp(v, 'quickReply'),
      { method: 'POST', body: JSON.stringify({ chatId }) },
    ),

  listAutomations: () =>
    crmJson(
      '/api/crm/automations',
      (v): v is { automations: AutomationRuleDto[] } => hasArrayProp(v, 'automations'),
    ),

  createAutomation: (input: {
    name: string;
    trigger: AutomationTriggerDto;
    actions: AutomationActionDto[];
    enabled?: boolean;
  }) =>
    crmJson(
      '/api/crm/automations',
      (v): v is { automation: AutomationRuleDto } => hasObjectProp(v, 'automation'),
      { method: 'POST', body: JSON.stringify(input) },
    ),

  toggleAutomation: (id: string, enabled: boolean) =>
    crmJson(
      `/api/crm/automations/${encodeURIComponent(id)}`,
      (v): v is { automation: AutomationRuleDto } => hasObjectProp(v, 'automation'),
      { method: 'PATCH', body: JSON.stringify({ enabled }) },
    ),

  deleteAutomation: (id: string) =>
    crmJson(
      `/api/crm/automations/${encodeURIComponent(id)}`,
      (v): v is { deleted: boolean } => record(v) && typeof v.deleted === 'boolean',
      { method: 'DELETE' },
    ),

  testAutomation: (id: string, text: string) =>
    crmJson(
      `/api/crm/automations/${encodeURIComponent(id)}/test`,
      (v): v is { matched: boolean; actions: AutomationActionDto[] } =>
        record(v) && typeof v.matched === 'boolean' && hasArrayProp(v, 'actions'),
      { method: 'POST', body: JSON.stringify({ event: 'inbound_message', text }) },
    ),

  listApiKeys: () =>
    crmJson(
      '/api/crm/api-keys',
      (v): v is { apiKeys: ScopedApiKeyDto[] } => hasArrayProp(v, 'apiKeys'),
    ),

  createApiKey: (name: string, scopes: string[]) =>
    crmJson(
      '/api/crm/api-keys',
      (v): v is { apiKey: ScopedApiKeyDto; plaintextKey: string } =>
        hasObjectProp(v, 'apiKey') && record(v) && typeof v.plaintextKey === 'string',
      { method: 'POST', body: JSON.stringify({ name, scopes }) },
    ),

  revokeApiKey: (id: string) =>
    crmJson(
      `/api/crm/api-keys/${encodeURIComponent(id)}`,
      (v): v is { revoked: boolean } => record(v) && typeof v.revoked === 'boolean',
      { method: 'DELETE' },
    ),

  listWebhooks: () =>
    crmJson(
      '/api/crm/webhooks',
      (v): v is { webhooks: WebhookEndpointDto[]; catalog?: WebhookCatalogEntryDto[] } => hasArrayProp(v, 'webhooks'),
    ),

  updateWebhookEvents: (id: string, events: string[]) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}/events`,
      (v): v is { webhook: WebhookEndpointDto } => hasObjectProp(v, 'webhook'),
      { method: 'PATCH', body: JSON.stringify({ events }) },
    ),

  createWebhook: (url: string, events: string[]) =>
    crmJson(
      '/api/crm/webhooks',
      (v): v is { webhook: WebhookEndpointDto; secret: string } =>
        hasObjectProp(v, 'webhook') && record(v) && typeof v.secret === 'string',
      { method: 'POST', body: JSON.stringify({ url, events }) },
    ),

  deleteWebhook: (id: string) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}`,
      (v): v is { deleted: boolean } => record(v) && typeof v.deleted === 'boolean',
      { method: 'DELETE' },
    ),

  testWebhook: (id: string, event?: string) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}/test`,
      (v): v is { delivery: { ok: boolean; statusCode?: number; error?: string; durationMs: number } | null } =>
        record(v) && 'delivery' in v,
      { method: 'POST', ...(event ? { body: JSON.stringify({ event }) } : {}) },
    ),

  listWebhookDeliveries: (id: string) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}/deliveries`,
      (v): v is { deliveries: WebhookDeliveryDto[] } => hasArrayProp(v, 'deliveries'),
    ),

  redriveWebhookDelivery: (id: string, deliveryId: string) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/redrive`,
      (v): v is { delivery: WebhookDeliveryDto } => hasObjectProp(v, 'delivery'),
      { method: 'POST' },
    ),

  listWebhookAlerts: () =>
    crmJson(
      '/api/crm/webhooks/alerts',
      (v): v is { alerts: WebhookAlertDto[]; summary: WebhookAlertSummaryDto } => hasArrayProp(v, 'alerts'),
    ),

  acknowledgeWebhookAlert: (id: string) =>
    crmJson(
      `/api/crm/webhooks/alerts/${encodeURIComponent(id)}/acknowledge`,
      (v): v is { alert: WebhookAlertDto; summary: WebhookAlertSummaryDto } => hasObjectProp(v, 'alert'),
      { method: 'POST' },
    ),

  resumeWebhook: (id: string) =>
    crmJson(
      `/api/crm/webhooks/${encodeURIComponent(id)}/resume`,
      (v): v is { webhook: WebhookEndpointDto; probe: WebhookDeliveryDto | null } => hasObjectProp(v, 'webhook'),
      { method: 'POST' },
    ),

  // #504: Chatwoot bridge operator surfaces. Secrets stay server-side
  // (env-only); the client only ever sees presence booleans.
  chatwootStatus: () =>
    crmJson('/api/integrations/chatwoot', (v): v is { status: ChatwootStatusDto } => hasObjectProp(v, 'status')),

  saveChatwootSettings: (settings: ChatwootSettingsDto) =>
    crmJson(
      '/api/integrations/chatwoot/settings',
      (v): v is { status: ChatwootStatusDto } => hasObjectProp(v, 'status'),
      { method: 'PUT', body: JSON.stringify(settings) },
    ),

  testChatwoot: () =>
    crmJson(
      '/api/integrations/chatwoot/test',
      (v): v is { ok: boolean; error?: string; status: ChatwootStatusDto } => record(v) && typeof v.ok === 'boolean',
      { method: 'POST' },
    ),

  drainChatwoot: () =>
    crmJson(
      '/api/integrations/chatwoot/drain',
      (v): v is { summary: ChatwootDrainSummaryDto; status: ChatwootStatusDto } => hasObjectProp(v, 'summary'),
      { method: 'POST' },
    ),

  listChatwootDeliveries: () =>
    crmJson('/api/integrations/chatwoot/deliveries', (v): v is { deliveries: ChatwootDeliveryDto[] } => hasArrayProp(v, 'deliveries')),

  redriveChatwootDelivery: (id: string) =>
    crmJson(
      `/api/integrations/chatwoot/deliveries/${encodeURIComponent(id)}/redrive`,
      (v): v is { delivery: ChatwootDeliveryDto } => hasObjectProp(v, 'delivery'),
      { method: 'POST' },
    ),

  listChatwootAudit: () =>
    crmJson('/api/integrations/chatwoot/audit', (v): v is { audit: ChatwootAuditDto[] } => hasArrayProp(v, 'audit')),

  redriveChatwootDead: () =>
    crmJson(
      '/api/integrations/chatwoot/redrive-dead',
      (v): v is { redriven: number; status: ChatwootStatusDto } => record(v) && typeof v.redriven === 'number',
      { method: 'POST' },
    ),
};

export interface ChatwootInboxRouteDto {
  inboxId: number;
  match: { tag?: string; phonePrefix?: string; chatKind?: 'direct' | 'lid' | 'group' };
}

export interface ChatwootSettingsDto {
  enabled: boolean;
  baseUrl: string;
  accountId: number;
  inboxId: number;
  /** #504 depth: sync configuration. */
  defaultAgentId: number;
  agentMap: Record<string, number>;
  mediaMirror: boolean;
  labelsSync: boolean;
  assignmentSync: boolean;
  statusSync: boolean;
  /** #504 final: multi-inbox routing, group/LID mirroring, snooze timing. */
  inboxRoutes: ChatwootInboxRouteDto[];
  groupMirror: boolean;
  lidMirror: boolean;
  snoozeSync: boolean;
}

export interface ChatwootHealthDto {
  pending: number;
  failed: number;
  dead: number;
  delivered: number;
  mappings: number;
  stagedMedia: number;
  stagedMediaBytes: number;
  snoozed: number;
  overdueSnoozes: number;
  lastSyncAt?: number;
  pausedReason?: string;
  lastError?: string;
}

export interface ChatwootSyncDto {
  labelsSynced: number;
  assignmentsSynced: number;
  statusSynced: number;
  mediaMirrored: number;
  mediaFailed: number;
  unmappedAssignments: number;
  reactionsMirrored: number;
  reactionRemovalsMirrored: number;
  locationsMirrored: number;
  inboundLocationsMirrored: number;
  inboundLocationsBlocked: number;
  inboundContactCardsMirrored: number;
  inboundContactCardsBlocked: number;
  liveUpdatesMirrored: number;
  liveLocationsEnded: number;
  liveUpdatesCoalesced: number;
  liveUpdatesStale: number;
  inboundLiveBlocked: number;
  templatesMirrored: number;
  snoozesExpired: number;
}

export interface ChatwootAuditDto {
  id: string;
  chatId: string;
  kind: 'labels' | 'assignment' | 'status' | 'media' | 'reaction' | 'template' | 'snooze' | 'route' | 'location' | 'contact' | 'live-location';
  origin: 'whatsapp' | 'chatwoot';
  detail: string;
  createdAt: number;
}

export interface ChatwootStatusDto {
  enabled: boolean;
  configured: boolean;
  tokenPresent: boolean;
  webhookSecretPresent: boolean;
  replyBackEnabled: boolean;
  pausedReason?: string;
  lastError?: string;
  lastSyncAt?: number;
  settings: ChatwootSettingsDto;
  health: ChatwootHealthDto;
  sync: ChatwootSyncDto;
}

export interface ChatwootDeliveryDto {
  id: string;
  event: string;
  chatId: string;
  state: 'pending' | 'failed' | 'delivered' | 'dead';
  attemptCount: number;
  nextAttemptAt?: number;
  lastError?: string;
  enqueuedAt: number;
  deliveredAt?: number;
  updatedAt: number;
}

export interface ChatwootDrainSummaryDto {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  expired: number;
  skipped?: string;
}
