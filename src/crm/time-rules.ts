import { CONTACT_STAGES, type ContactStage } from '../domain/types';
import { isRecord } from '../mcp/records';
import { isSalesStage, type SalesStage } from '../sales/types';

/**
 * #926: owner-authored rules that fire on time, not on a message: a deal sitting in a stage too long,
 * a customer who went quiet, no purchase in N days. This first slice only acts inside the cockpit
 * (an owner notice, a tag, a contact stage). It can never message a customer: the action list has no
 * send, and validation refuses one. Each firing has a key, so a rule fires once per contact for one
 * occurrence of its condition and again only when the condition starts over. Inspired by
 * matheusmongarde/zapflow (MIT).
 */
export type TimeCondition =
  | { type: 'deal_stage_age'; stage: SalesStage; hours: number }
  | { type: 'no_customer_message'; days: number }
  | { type: 'no_purchase'; days: number };

export type TimeRuleAction =
  | { type: 'notify_owner'; title: string }
  | { type: 'add_tag'; tagName: string }
  | { type: 'set_stage'; stage: ContactStage };

export interface TimeRule {
  readonly id: string;
  readonly name: string;
  /** Every rule starts off; the owner turns each one on. */
  readonly enabled: boolean;
  readonly condition: TimeCondition;
  readonly actions: readonly TimeRuleAction[];
}

/** What the sweep knows about one contact; a missing time means the condition cannot be judged. */
export interface TimeRuleSnapshot {
  readonly chatId: string;
  readonly dealStage?: SalesStage;
  readonly dealStageEnteredAt?: number;
  readonly lastCustomerMessageAt?: number;
  readonly lastOrderAt?: number;
  /** When the contact was first seen, the start of "no purchase" for a contact who never bought. */
  readonly firstSeenAt?: number;
}

export const MAX_TIME_RULE_ACTIONS = 5;
const MAX_HOURS = 24 * 90;
const MAX_DAYS = 365;
const MAX_NAME = 80;
const MAX_TITLE = 140;
const MAX_TAG = 40;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type TimeRuleCheck = { ok: true; rule: TimeRule } | { ok: false; error: string };

const wholeIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const text = (value: unknown, max: number): string | undefined => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && trimmed.length <= max ? trimmed : undefined;
};

function parseCondition(raw: unknown): TimeCondition | string {
  if (!isRecord(raw)) return 'condition must be an object';
  if (raw.type === 'deal_stage_age') {
    if (!isSalesStage(raw.stage)) return 'condition.stage must be a sales stage';
    if (!wholeIn(raw.hours, 1, MAX_HOURS)) return `condition.hours must be a whole number from 1 to ${MAX_HOURS}`;
    return { type: 'deal_stage_age', stage: raw.stage, hours: raw.hours };
  }
  if (raw.type === 'no_customer_message' || raw.type === 'no_purchase') {
    if (!wholeIn(raw.days, 1, MAX_DAYS)) return `condition.days must be a whole number from 1 to ${MAX_DAYS}`;
    return { type: raw.type, days: raw.days };
  }
  return 'condition.type must be deal_stage_age, no_customer_message or no_purchase';
}

const isContactStage = (value: unknown): value is ContactStage => CONTACT_STAGES.some((stage) => stage === value);

function parseAction(raw: unknown, index: number): TimeRuleAction | string {
  const at = `actions[${index}]`;
  if (!isRecord(raw)) return `${at} must be an object`;
  if (raw.type === 'notify_owner') {
    const title = text(raw.title, MAX_TITLE);
    return title ? { type: 'notify_owner', title } : `${at}.title must be 1 to ${MAX_TITLE} characters`;
  }
  if (raw.type === 'add_tag') {
    const tagName = text(raw.tagName, MAX_TAG);
    return tagName ? { type: 'add_tag', tagName } : `${at}.tagName must be 1 to ${MAX_TAG} characters`;
  }
  if (raw.type === 'set_stage') return isContactStage(raw.stage) ? { type: 'set_stage', stage: raw.stage } : `${at}.stage must be a contact stage`;
  // Sends of any kind belong to a later slice with its own consent and send-ledger rules.
  return `${at}.type must be notify_owner, add_tag or set_stage; time rules cannot message customers`;
}

/** Checks a rule as the owner wrote it. A rule is saved off unless the owner turns it on. */
export function validateTimeRule(raw: unknown, id: string): TimeRuleCheck {
  if (!isRecord(raw)) return { ok: false, error: 'rule must be an object' };
  const name = text(raw.name, MAX_NAME);
  if (!name) return { ok: false, error: `name must be 1 to ${MAX_NAME} characters` };
  const condition = parseCondition(raw.condition);
  if (typeof condition === 'string') return { ok: false, error: condition };
  if (!Array.isArray(raw.actions) || raw.actions.length === 0 || raw.actions.length > MAX_TIME_RULE_ACTIONS) {
    return { ok: false, error: `actions must hold 1 to ${MAX_TIME_RULE_ACTIONS} actions` };
  }
  const actions: TimeRuleAction[] = [];
  for (const [index, entry] of raw.actions.entries()) {
    const action = parseAction(entry, index);
    if (typeof action === 'string') return { ok: false, error: action };
    actions.push(action);
  }
  return { ok: true, rule: { id, name, enabled: raw.enabled === true, condition, actions } };
}

/**
 * The time the condition started for this contact, which anchors the firing key: a deal re-entering
 * the stage, a new customer message or a new order starts a fresh occurrence.
 */
function conditionStart(condition: TimeCondition, snapshot: TimeRuleSnapshot): number | undefined {
  if (condition.type === 'deal_stage_age') return snapshot.dealStage === condition.stage ? snapshot.dealStageEnteredAt : undefined;
  if (condition.type === 'no_customer_message') return snapshot.lastCustomerMessageAt;
  return snapshot.lastOrderAt ?? snapshot.firstSeenAt;
}

const waitMs = (condition: TimeCondition): number => (condition.type === 'deal_stage_age' ? condition.hours * HOUR_MS : condition.days * DAY_MS);

export type TimeRuleVerdict = { fires: true; key: string; since: number } | { fires: false };

/** Whether a rule fires for a contact now, and the key that makes the firing happen once. */
export function evaluateTimeRule(rule: TimeRule, snapshot: TimeRuleSnapshot, now: number): TimeRuleVerdict {
  if (!rule.enabled) return { fires: false };
  const since = conditionStart(rule.condition, snapshot);
  if (since === undefined || !Number.isFinite(since) || since > now) return { fires: false };
  if (now - since < waitMs(rule.condition)) return { fires: false };
  return { fires: true, key: `${rule.id}:${snapshot.chatId}:${since}`, since };
}
