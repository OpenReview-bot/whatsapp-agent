import type { ContactStage } from '../domain/types';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import {
  validateContactCardPayload,
  validateLocationPayload,
} from '../domain/location-contact-message';
import type { WebhookDnsLookup } from './webhook-dispatcher';
import type { GuardedSender } from '../security/ssrf-guard';
import type {
  AutomationAction,
  ContactMergeAudit,
  AutomationTrigger,
  CrmTag,
  WebhookDeliveryLog,
  WebhookDeliveryState,
} from './types';

/** Row decoders, label links, tag mutations and webhook drain types of the CRM store. */

export function parseJsonUnknown(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const STAGES: readonly ContactStage[] = ['lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'];

/**
 * #502: one durable link between a WhatsApp label and a CRM tag. The names
 * are the last-synced snapshots: when both sides rename away from the
 * snapshot, the sync can tell a genuine divergence (CRM wins) from a
 * one-sided rename it should simply follow.
 */
export interface LabelLink {
  labelId: string;
  tagId: string;
  labelName: string;
  tagName: string;
  updatedAt: number;
}

export class TagRenameError extends Error {
  readonly code: 'not_found' | 'conflict' | 'invalid';
  constructor(code: 'not_found' | 'conflict' | 'invalid', message: string) {
    super(message);
    this.name = 'TagRenameError';
    this.code = code;
  }
}

/**
 * #502: every tag write the store commits, described once so the label sync
 * service can propagate CRM intent to the phone without each route,
 * automation, and MCP tool re-implementing the push.
 */
export type TagMutation =
  | { type: 'tag_created'; tag: CrmTag }
  | { type: 'tag_renamed'; tag: CrmTag; previousName: string }
  | { type: 'tag_deleted'; tagId: string; name: string; labelId?: string }
  | { type: 'contact_tag_added'; chatId: string; tag: CrmTag }
  | { type: 'contact_tag_removed'; chatId: string; tagId: string; tagName: string }
  | { type: 'contact_tags_set'; chatId: string; tags: CrmTag[]; addedTagIds: string[]; removedTagIds: string[] };

export function decodeTrigger(raw: string | null | undefined): AutomationTrigger {
  const parsed = parseJsonUnknown(raw);
  if (!isRecord(parsed)) return { type: 'new_contact' };
  if ((parsed.type === 'keyword_contains' || parsed.type === 'keyword_exact') && Array.isArray(parsed.keywords)) {
    const keywords = parsed.keywords.filter((k): k is string => typeof k === 'string');
    return {
      type: parsed.type,
      keywords,
      caseSensitive: typeof parsed.caseSensitive === 'boolean' ? parsed.caseSensitive : undefined,
    };
  }
  if (parsed.type === 'regex' && typeof parsed.pattern === 'string') {
    return {
      type: 'regex',
      pattern: parsed.pattern,
      flags: typeof parsed.flags === 'string' ? parsed.flags : undefined,
    };
  }
  if (parsed.type === 'stage_changed') {
    const toStage = STAGES.find((s) => s === parsed.toStage);
    return { type: 'stage_changed', toStage };
  }
  if (parsed.type === 'interactive_selection') {
    const selectionIds = Array.isArray(parsed.selectionIds)
      ? parsed.selectionIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    return { type: 'interactive_selection', ...(selectionIds?.length ? { selectionIds } : {}) };
  }
  if (parsed.type === 'poll_vote' || parsed.type === 'poll_closed') {
    // #497: option indexes are bounded by the poll caps (max 12 options).
    const optionIndexes = Array.isArray(parsed.optionIndexes)
      ? [...new Set(parsed.optionIndexes.filter((index): index is number =>
          typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 12))]
      : undefined;
    if (parsed.type === 'poll_closed') {
      return { type: 'poll_closed', ...(optionIndexes?.length ? { optionIndexes } : {}) };
    }
    const minVotes = typeof parsed.minVotes === 'number' && Number.isInteger(parsed.minVotes) && parsed.minVotes >= 1
      ? parsed.minVotes
      : undefined;
    return {
      type: 'poll_vote',
      ...(optionIndexes?.length ? { optionIndexes } : {}),
      ...(minVotes !== undefined ? { minVotes } : {}),
    };
  }
  return { type: 'new_contact' };
}

export function decodeActions(raw: string | null | undefined): AutomationAction[] {
  const parsed = parseJsonUnknown(raw);
  if (!Array.isArray(parsed)) return [];
  const out: AutomationAction[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (item.type === 'send_text' && typeof item.text === 'string') {
      out.push({ type: 'send_text', text: item.text });
    } else if (item.type === 'send_quick_reply' && typeof item.quickReplyId === 'string') {
      out.push({ type: 'send_quick_reply', quickReplyId: item.quickReplyId });
    } else if (item.type === 'send_interactive') {
      // A stored prompt that no longer validates is dropped, never sent as-is.
      const validated = validateInteractivePayload(item.interactive);
      if (validated.ok) out.push({ type: 'send_interactive', interactive: validated.value });
    } else if (item.type === 'send_poll') {
      // #497: a stored poll that no longer validates is dropped, never sent as-is.
      const validated = validatePollPayload(item.poll);
      if (validated.ok) out.push({ type: 'send_poll', poll: validated.value });
    } else if (item.type === 'send_location') {
      const validated = validateLocationPayload(item.location);
      if (validated.ok) out.push({ type: 'send_location', location: validated.value });
    } else if (item.type === 'send_contact') {
      const validated = validateContactCardPayload(item.contact);
      if (validated.ok) out.push({ type: 'send_contact', contact: validated.value });
    } else if (item.type === 'add_tag' && typeof item.tagName === 'string') {
      out.push({ type: 'add_tag', tagName: item.tagName });
    } else if (item.type === 'set_stage') {
      const stage = STAGES.find((s) => s === item.stage);
      if (stage) out.push({ type: 'set_stage', stage });
    } else if (item.type === 'set_agent_mode' && (item.mode === 'autopilot' || item.mode === 'copilot' || item.mode === 'human')) {
      out.push({ type: 'set_agent_mode', mode: item.mode });
    } else if (item.type === 'fire_webhook' && typeof item.event === 'string') {
      out.push({ type: 'fire_webhook', event: item.event });
    }
  }
  return out;
}

export function decodeContactMerge(row: Record<string, unknown>): ContactMergeAudit {
  const decisions = parseJsonUnknown(typeof row.field_decisions_json === 'string' ? row.field_decisions_json : null);
  const counts = parseJsonUnknown(typeof row.counts_json === 'string' ? row.counts_json : null);
  const snapshot = parseJsonUnknown(typeof row.source_snapshot_json === 'string' ? row.source_snapshot_json : null);
  const countsRecord: Record<string, number | boolean> = {};
  if (isRecord(counts)) {
    for (const [key, value] of Object.entries(counts)) {
      if (typeof value === 'number' || typeof value === 'boolean') countsRecord[key] = value;
    }
  }
  return {
    id: String(row.id),
    survivorChatId: String(row.survivor_chat_id),
    sourceChatId: String(row.source_chat_id),
    canonicalDigits: String(row.canonical_digits),
    actor: String(row.actor),
    idempotencyKey: optStr(row.idempotency_key),
    fieldDecisions: Array.isArray(decisions) ? decisions.filter((d): d is string => typeof d === 'string') : [],
    counts: countsRecord,
    sourceSnapshot: isRecord(snapshot) ? snapshot : {},
    createdAt: Number(row.created_at),
  };
}

export function decodeStringArray(raw: string | null | undefined): string[] {
  const parsed = parseJsonUnknown(raw);
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}

export function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface WebhookDrainSummary {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  expired: number;
  skippedPaused: number;
  logs: WebhookDeliveryLog[];
}

export interface WebhookDrainOptions {
  now?: number;
  limit?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: WebhookDnsLookup;
  senderImpl?: GuardedSender;
  random?: () => number;
  endpointId?: string;
  deliveryIds?: readonly string[];
  shouldContinue?: () => boolean;
}

export function deliveryStateOf(raw: unknown, ok: boolean): WebhookDeliveryState {
  if (raw === 'pending' || raw === 'failed' || raw === 'delivered' || raw === 'dead') return raw;
  return ok ? 'delivered' : 'dead';
}
