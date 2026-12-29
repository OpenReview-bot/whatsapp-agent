import type { ContactDossier, ConversationMetrics } from './types';

/** DTOs of the CRM API (contacts, tags, labels, quick replies, automations, API keys, webhooks, overview). Split out of crm.ts for #270. */

export type ContactStage = 'lead' | 'qualified' | 'negotiation' | 'customer' | 'vip' | 'archived';

export interface CrmTagDto {
  id: string;
  name: string;
  color: string;
  createdAt: number;
}

export interface CrmContactDto extends ContactDossier {
  tags: string[];
  /** #463: ad origin (platform + campaign only) when attribution capture is on. */
  origin?: { platform: string; source?: string; medium?: string; campaign?: string };
}

/** #502: one WhatsApp label as the sync status reports it. */
export interface LabelSyncLabelDto {
  labelId: string;
  name: string;
  color?: string;
  tagId?: string;
  tagName?: string;
  memberCount: number;
}

export interface LabelSyncConflictDto {
  code: string;
  detail: string;
  at: number;
}

export interface LabelSyncStatusDto {
  supported: boolean;
  transport: 'baileys' | 'meta-cloud';
  hydrated: boolean;
  labels: LabelSyncLabelDto[];
  unlinkedTags: number;
  lastReconcile?: {
    at: number;
    dryRun: boolean;
    direction: string;
    tagsCreated: number;
    labelsCreated: number;
    labelsRenamed: number;
    associationsAdded: number;
    conflictCount: number;
  };
  recentConflicts: LabelSyncConflictDto[];
  lastError?: string;
  reason?: string;
}

export interface LabelSyncReconcileDto {
  supported: boolean;
  dryRun: boolean;
  direction: string;
  pull?: { tagsCreated: number; associationsAdded: number; renamesAdopted: number; labelsRead: number; membershipsRead: number };
  push?: { labelsCreated?: number; labelsRenamed?: number; associationsAdded?: number; unsupported?: boolean };
  conflicts: LabelSyncConflictDto[];
}

export interface QuickReplyDto {
  id: string;
  title: string;
  shortcut?: string;
  contentText: string;
  category?: string;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

export type AutomationTriggerDto =
  | { type: 'keyword_contains'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'keyword_exact'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'regex'; pattern: string; flags?: string }
  | { type: 'new_contact' }
  | { type: 'stage_changed'; toStage?: ContactStage };

export type AutomationActionDto =
  | { type: 'send_text'; text: string }
  | { type: 'send_quick_reply'; quickReplyId: string }
  | { type: 'add_tag'; tagName: string }
  | { type: 'set_stage'; stage: ContactStage }
  | { type: 'set_agent_mode'; mode: 'autopilot' | 'copilot' | 'human' }
  | { type: 'fire_webhook'; event: string };

export interface AutomationRuleDto {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  trigger: AutomationTriggerDto;
  actions: AutomationActionDto[];
  runCount: number;
  lastRunAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ScopedApiKeyDto {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  revokedAt?: number;
  lastUsedAt?: number;
  createdAt: number;
}

export interface WebhookEndpointDto {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  failureCount: number;
  paused?: boolean;
  pausedReason?: string;
  lastTriggeredAt?: number;
  lastSuccessAt?: number;
  createdAt: number;
}

/** #492: one transport event catalog entry as served with the webhook list. */
export interface WebhookCatalogEntryDto {
  name: string;
  version: number;
  description: string;
  sources: string[];
  fields: Array<{ name: string; required: boolean }>;
}

/** #453: one operator alert per endpoint per kind, deduped until recovery resolves it. */
export interface WebhookAlertDto {
  id: string;
  endpointId: string;
  kind: 'circuit_open' | 'dead_letter';
  message: string;
  createdAt: number;
  resolvedAt?: number;
  acknowledgedAt?: number;
}

export interface WebhookAlertSummaryDto {
  active: number;
  acknowledged: number;
  oldestActiveAgeMs?: number;
}

export interface WebhookDeliveryDto {
  id: string;
  endpointId: string;
  event: string;
  statusCode?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
  createdAt: number;
  state: 'pending' | 'failed' | 'delivered' | 'dead';
  attemptCount: number;
  nextAttemptAt?: number;
  lastError?: string;
}

/** #582: one chat involving a contact (direct or a group they sent in). */
export interface ContactChatDto {
  chatId: string;
  name: string;
  isGroup: boolean;
  unreadCount: number;
  conversationStatus?: string;
  contactMessageCount: number;
  lastContactMessageAt?: number;
  lastMessage?: {
    messageId: string;
    text: string;
    timestamp: number;
    direction: 'inbound' | 'outbound';
    textProvenance: 'customer' | 'owner';
  };
}

/** #582: the most recent message involving a contact, either direction. */
export interface LastInteractionDto {
  messageId: string;
  chatId: string;
  chatName: string;
  isGroup: boolean;
  timestamp: number;
  direction: 'inbound' | 'outbound';
  text: string;
  textProvenance: 'customer' | 'owner';
}

export interface CrmOverviewDto {
  totalContacts: number;
  stageCounts: Record<ContactStage, number>;
  totalTags: number;
  totalQuickReplies: number;
  activeAutomations: number;
  totalAutomationRuns: number;
  activeApiKeys: number;
  activeWebhooks: number;
  /** #453: unresolved, unacknowledged webhook alerts needing attention. */
  activeWebhookAlerts?: number;
  recentDeliveries: {
    total: number;
    succeeded: number;
    failed: number;
    pending?: number;
    dead?: number;
  };
  /** #419: conversation lifecycle counts and first-response aggregates. */
  conversations?: ConversationMetrics;
}

/** #924 owner-defined custom contact fields. */
export type CustomFieldTypeDto = 'text' | 'number' | 'date' | 'option' | 'boolean';

export interface CustomFieldDto {
  id: string;
  key: string;
  label: string;
  type: CustomFieldTypeDto;
  helpText?: string;
  required: boolean;
  options: string[];
  position: number;
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type CustomFieldValueDto = string | number | boolean | null;

export interface ContactCustomFieldValueDto {
  field: CustomFieldDto;
  value: CustomFieldValueDto;
  updatedAt?: number;
}

export interface CustomFieldEventDto {
  id: string;
  fieldId: string;
  fieldKey: string;
  chatId: string;
  before: CustomFieldValueDto;
  after: CustomFieldValueDto;
  actor: string;
  createdAt: number;
}
