import type { Context } from 'hono';
import type { IdempotencyReceiptStore } from '../domain/idempotency-receipts';
import type { MemoryStore } from '../domain/memory-store';
import type { IdempotentOutcome } from '../server/idempotency';
import type { ContactDossier, ContactStage } from '../domain/types';
import type { SendIntentService } from '../domain/send-intent-service';
import type { SSEBroadcaster } from '../server/sse';
import { hasApiScope } from './api-keys';
import type { ApiKeyRateLimiter } from './api-rate-limit';
import type { CrmStore } from './crm-store';
import type { AttributionStore } from '../attribution/store';
import { ContactMergeError } from './contact-merge';
import type { AutomationAction, AutomationTrigger, ScopedApiKeyRecord } from './types';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import {
  validateContactCardPayload, validateLocationPayload,
} from '../domain/location-contact-message';
import type { ContactRetrievalDirectory } from './contact-retrieval';
import type { WhatsAppVerificationService } from '../domain/whatsapp-verification';
import type { AuditRecorder } from '../observability/settings-audit';
/** Validation, response helpers and dependencies shared by the CRM route modules. */

export const MAX_CONTACT_IMPORT_BYTES = 4 * 1024 * 1024;

export const VALID_STAGES: readonly ContactStage[] = [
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

export function isRecord(value: unknown): value is Record<string, unknown> {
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
    case 'interactive_selection':
      return trigger.selectionIds === undefined ||
        (Array.isArray(trigger.selectionIds) && trigger.selectionIds.length <= 32 &&
          trigger.selectionIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 256));
    case 'poll_vote':
      return isValidOptionIndexes(trigger.optionIndexes) &&
        (trigger.minVotes === undefined ||
          (typeof trigger.minVotes === 'number' && Number.isSafeInteger(trigger.minVotes) &&
            trigger.minVotes >= 1 && trigger.minVotes <= 100_000));
    case 'poll_closed':
      return isValidOptionIndexes(trigger.optionIndexes);
    default:
      return false;
  }
}

export function isValidOptionIndexes(value: unknown): boolean {
  return value === undefined ||
    (Array.isArray(value) && value.length <= 12 &&
      value.every((index) => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index <= 11));
}

/** #418: stored interactive actions carry the normalized payload, never the raw request shape. */
export function normalizeAutomationActions(actions: AutomationAction[]): AutomationAction[] {
  return actions.map((action) => {
    if (action.type === 'send_interactive') {
      const validated = validateInteractivePayload(action.interactive);
      return validated.ok ? { type: 'send_interactive', interactive: validated.value } : action;
    }
    if (action.type === 'send_poll') {
      const validated = validatePollPayload(action.poll);
      return validated.ok ? { type: 'send_poll', poll: validated.value } : action;
    }
    // #498: stored location/contact actions carry the normalized payload
    // (phones canonicalized) so execution never re-derives identity.
    if (action.type === 'send_location') {
      const validated = validateLocationPayload(action.location);
      return validated.ok ? { type: 'send_location', location: validated.value } : action;
    }
    if (action.type === 'send_contact') {
      const validated = validateContactCardPayload(action.contact);
      return validated.ok ? { type: 'send_contact', contact: validated.value } : action;
    }
    return action;
  });
}

export function isValidAction(action: unknown): action is AutomationAction {
  if (!isRecord(action) || typeof action.type !== 'string') return false;
  switch (action.type) {
    case 'send_text':
      return typeof action.text === 'string' && action.text.trim().length > 0;
    case 'send_quick_reply':
      return typeof action.quickReplyId === 'string' && action.quickReplyId.trim().length > 0;
    case 'send_interactive':
      return validateInteractivePayload(action.interactive).ok;
    case 'send_poll':
      return validatePollPayload(action.poll).ok;
    case 'send_location':
      return validateLocationPayload(action.location).ok;
    case 'send_contact':
      return validateContactCardPayload(action.contact).ok;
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

import type { LabelSource } from './label-reconcile';
import type { LabelSyncService } from './label-sync-service';

/** #448 L2: identity + tags for `contacts:read`; the dossier (and #924
 * custom-field values, owner data like facts) only with `contacts:read:dossier`. */
export function v1ContactView(
  key: ScopedApiKeyRecord,
  dossier: ContactDossier,
  tags: string[],
  customFields: Record<string, unknown> = {},
): Record<string, unknown> {
  if (hasApiScope(key.scopes, 'contacts:read:dossier')) return { ...dossier, tags, customFields };
  return {
    chatId: dossier.chatId, name: dossier.name,
    ...(dossier.phone ? { phone: dossier.phone } : {}),
    ...(dossier.stage ? { stage: dossier.stage } : {}),
    updatedAt: dossier.updatedAt, tags,
  };
}

export const V1_CONTACT_IDENTITY_FIELDS = ['chatId', 'name', 'phone', 'stage', 'updatedAt', 'tags'] as const;

/**
 * #448 L2: a replayed write returns the body stored when it first ran, which
 * may predate the dossier scope split. Narrow its `data` to the identity view
 * when the replaying key lacks `contacts:read:dossier`.
 */
export function scopeReplayedContactOutcome(key: ScopedApiKeyRecord, outcome: IdempotentOutcome): IdempotentOutcome {
  if (outcome.kind !== 'replayed' || hasApiScope(key.scopes, 'contacts:read:dossier')) return outcome;
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.bodyText);
  } catch {
    return outcome;
  }
  if (!isRecord(parsed) || !isRecord(parsed.data)) return outcome;
  const data = parsed.data;
  const narrowed = Object.fromEntries(V1_CONTACT_IDENTITY_FIELDS.filter((field) => field in data).map((field) => [field, data[field]]));
  return { ...outcome, bodyText: JSON.stringify({ ...parsed, data: narrowed }) };
}

export interface CrmRoutesDeps {
  /** #448 L2: test seam for the per-key v1 token bucket. */
  v1RateLimiter?: ApiKeyRateLimiter;
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  sse?: SSEBroadcaster;
  getDelivery?: () => SendIntentService;
  /** #454: receipt store every write below reserves through when a key is sent. */
  idempotency: IdempotencyReceiptStore;
  /** Owner-session segment of the dashboard receipt scope (session epoch or 'owner'). */
  ownerScope: (c: Context) => string;
  /** #502: where WhatsApp labels come from. Absent in a runtime with no label reader yet. */
  labelSource?: LabelSource;
  /** #458 slice 3: stage-transition producer for the flywheel. Best-effort. */
  onStageTransition?: (input: { chatId: string; fromStage?: string; toStage: string; source: string; at: number }) => void;
  /** #582: verified identity components for contact retrieval; meta-cloud runtimes only. */
  contactDirectory?: ContactRetrievalDirectory;
  brandId?: string;
  canonicalizeJid?: (jid: string) => Promise<string> | string;
  /** #493: onWhatsApp verification for import preflight + number-change invalidation. */
  verification?: WhatsAppVerificationService;
  /**
   * #502: the two-way label/tag sync. Absent on transports with no label
   * surface (Meta Cloud): the label routes then answer honestly unsupported
   * instead of pretending a sync ran.
   */
  labelSync?: LabelSyncService;
  /** #463: ad-attribution carry across identity merges, when the runtime captures it. */
  attribution?: { brandId: string; store: AttributionStore };
  /** #903: unified append-only audit log for quick-reply and automation mutations. */
  settingsAudit?: AuditRecorder;
}

export function mergeErrorResponse(c: Context, err: unknown) {
  if (err instanceof ContactMergeError) {
    const status = err.code === 'not_found' ? 404 : err.code === 'ambiguous' ? 409 : 400;
    return c.json({ error: err.message, code: err.code }, status);
  }
  return c.json({ error: err instanceof Error ? err.message : 'Contact merge failed' }, 400);
}

export const credentialAlreadyIssued = {
  status: 409,
  body: { code: 'idempotency_credential_already_issued', error: 'The credential was issued once and cannot be replayed' },
};
