import type { AgentMode, ContactStage, ConversationMetrics } from '../domain/types';
import type { InteractivePayload } from '../domain/interactive-message';
import type { PollPayload } from '../domain/poll-message';
import type { ContactCardPayload, LocationPayload } from '../domain/location-contact-message';
import { CATALOG_EVENT_NAMES, type CatalogEventName } from '../domain/event-catalog';

export type AutomationTrigger =
  | { type: 'keyword_contains'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'keyword_exact'; keywords: string[]; caseSensitive?: boolean }
  | { type: 'regex'; pattern: string; flags?: string }
  | { type: 'new_contact' }
  | { type: 'stage_changed'; toStage?: ContactStage }
  /** #418: fires on a matched interactive tap; selectionIds narrows to specific choices. */
  | { type: 'interactive_selection'; selectionIds?: string[] }
  /**
   * #497: fires on an applied poll vote. optionIndexes narrows to specific
   * options; minVotes fires only on the vote that crosses that tally for a
   * (narrowed) option, so a threshold action runs once per crossing.
   */
  | { type: 'poll_vote'; optionIndexes?: number[]; minVotes?: number }
  /** #497: fires once when a poll closes; optionIndexes narrows to polls whose winning option matches. */
  | { type: 'poll_closed'; optionIndexes?: number[] };

export type AutomationAction =
  | { type: 'send_text'; text: string }
  | { type: 'send_quick_reply'; quickReplyId: string }
  /** #418: offers reply buttons/a list; the payload is validated like every interactive send. */
  | { type: 'send_interactive'; interactive: InteractivePayload }
  /** #497: sends a native poll; the payload is validated like every poll send. */
  | { type: 'send_poll'; poll: PollPayload }
  /** #498: sends a native location pin; coordinates validated like every location send. */
  | { type: 'send_location'; location: LocationPayload }
  /** #498: sends a native contact card with owner-selected fields only. */
  | { type: 'send_contact'; contact: ContactCardPayload }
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

/**
 * #448 L2: only scopes that a v1 route checks. `contacts:read` returns
 * identity and tags; `contacts:read:dossier` adds facts, commitments, notes
 * and tone. The unwired manage scopes were removed: stored keys that carry
 * them simply lose a grant that never granted anything.
 */
export const API_SCOPES = [
  'contacts:read',
  'contacts:read:dossier',
  'contacts:write',
  'conversations:read',
  'messages:read',
  'messages:send',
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

/**
 * #492: webhook event names are the transport event catalog
 * (`src/domain/event-catalog.ts`) — the legacy CRM/conversation events plus
 * typed transport lifecycle events, one source of truth for validation,
 * the UI picker, and the MCP tools.
 */
export const WEBHOOK_EVENTS = CATALOG_EVENT_NAMES;

export type WebhookEventName = CatalogEventName;

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: WebhookEventName[];
  enabled: boolean;
  /** Consecutive failed attempts; reset by any successful delivery. */
  failureCount: number;
  /** Circuit-breaker state: paused endpoints receive no attempts until resumed. */
  paused: boolean;
  pausedReason?: string;
  pausedAt?: number;
  lastTriggeredAt?: number;
  lastSuccessAt?: number;
  createdAt: number;
}

/**
 * Delivery ledger state (#453): `pending` = enqueued, not yet attempted;
 * `failed` = attempted, transient failure, retry scheduled; `delivered`
 * = receiver answered 2xx; `dead` = permanent failure, ladder exhausted,
 * or queued past 24h — redrivable while its payload is stored.
 */
export type WebhookDeliveryState = 'pending' | 'failed' | 'delivered' | 'dead';

export interface WebhookDeliveryLog {
  id: string;
  endpointId: string;
  event: string;
  statusCode?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
  createdAt: number;
  state: WebhookDeliveryState;
  attemptCount: number;
  nextAttemptAt?: number;
  lastError?: string;
  /** Stored event data (the `data` member of the signed body), when kept for redrive. */
  payload?: Record<string, unknown>;
  deliveredAt?: number;
  updatedAt?: number;
}

export type WebhookAlertKind = 'circuit_open' | 'dead_letter';

/**
 * One operator alert per endpoint per kind, deduped while unresolved and
 * re-armed when the endpoint recovers (DeskcommCRM
 * `aviso-de-evento-morto.ts` semantics).
 */
export interface WebhookAlert {
  id: string;
  endpointId: string;
  kind: WebhookAlertKind;
  message: string;
  createdAt: number;
  resolvedAt?: number;
  /** Operator muted this alert; it stays unresolved (and deduped) until recovery. */
  acknowledgedAt?: number;
}

/** Operator-facing webhook alert counts: `active` still needs attention. */
export interface WebhookAlertSummary {
  /** Unresolved and unacknowledged alerts. */
  active: number;
  /** Unresolved alerts the operator already muted. */
  acknowledged: number;
  /** Age of the oldest unresolved alert, when any. */
  oldestActiveAgeMs?: number;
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
  /** #453: unresolved, unacknowledged webhook alerts needing operator attention. */
  activeWebhookAlerts: number;
  recentDeliveries: {
    total: number;
    succeeded: number;
    /** Deliveries in the dead-letter state. */
    failed: number;
    /** Deliveries still in flight (pending or awaiting a retry). */
    pending: number;
    dead: number;
  };
  /** #419: conversation lifecycle counts and first-response aggregates. */
  conversations?: ConversationMetrics;
}

/** Audit row for an applied contact merge (#414); the source snapshot keeps the merged-away dossier reconstructable. */
export interface ContactMergeAudit {
  id: string;
  survivorChatId: string;
  sourceChatId: string;
  canonicalDigits: string;
  actor: string;
  idempotencyKey?: string;
  fieldDecisions: string[];
  counts: Record<string, number | boolean>;
  sourceSnapshot: Record<string, unknown>;
  createdAt: number;
}
