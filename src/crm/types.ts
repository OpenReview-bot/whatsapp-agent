import type { AgentMode, ContactStage, ConversationMetrics } from '../domain/types';

export type AutomationTrigger =
  | { type: 'keyword_contains'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'keyword_exact'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'regex'; pattern: string; flags?: string }
  | { type: 'new_contact' }
  | { type: 'stage_changed'; toStage?: ContactStage };

export type AutomationAction =
  | { type: 'send_text'; text: string }
  | { type: 'send_quick_reply'; quickReplyId: string }
  | { type: 'add_tag'; tagName: string }
  | { type: 'set_stage'; stage: ContactStage }
  | { type: 'set_agent_mode'; mode: AgentMode }
  | { type: 'fire_webhook'; event: string };

export interface QuickReply {
  id: string;
  title: string;
  shortcut?: string;
  contentText: string;
  category?: string;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface CrmTag {
  id: string;
  name: string;
  color: string;
  createdAt: number;
}

export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  runCount: number;
  lastRunAt?: number;
  createdAt: number;
  updatedAt: number;
}

export const API_SCOPES = [
  'contacts:read',
  'contacts:write',
  'conversations:read',
  'messages:read',
  'messages:send',
  'quick_replies:manage',
  'automations:manage',
  'webhooks:manage',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export interface ScopedApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiScope[];
  revokedAt?: number;
  lastUsedAt?: number;
  createdAt: number;
}

export const WEBHOOK_EVENTS = [
  'message.received',
  'message.sent',
  'contact.created',
  'contact.stage_changed',
  'contact.tagged',
  'automation.triggered',
  // #419: conversation lifecycle transitions.
  'conversation.status_changed',
  'conversation.assigned',
  'conversation.reopened',
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: WebhookEventName[];
  enabled: boolean;
  failureCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
}

export interface WebhookDeliveryLog {
  id: string;
  endpointId: string;
  event: string;
  statusCode?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
  createdAt: number;
}

export interface CrmOverview {
  totalContacts: number;
  stageCounts: Record<ContactStage, number>;
  totalTags: number;
  totalQuickReplies: number;
  activeAutomations: number;
  totalAutomationRuns: number;
  activeApiKeys: number;
  activeWebhooks: number;
  recentDeliveries: {
    total: number;
    succeeded: number;
    failed: number;
  };
  /** #419: conversation lifecycle counts and first-response aggregates. */
  conversations?: ConversationMetrics;
}
