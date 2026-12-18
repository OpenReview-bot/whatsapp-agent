/**
 * #321: rules as typed records instead of one growing block of text. A rule says when it applies and what
 * it asks for, so a turn injects only the rules that bear on it, and the decision can say which rules it
 * considered and which it injected.
 *
 * The matcher is deterministic: the same turn and the same rules always give the same answer, and a rule
 * with no usable condition never matches rather than matching everything.
 */
import { isRecord } from './sqlite-values';

export interface RuleCondition {
  /** Always-on rules are the constitution: at most a handful, and they are not matched. */
  always?: boolean;
  /** Moderator intents this rule speaks to, e.g. financial_transaction. */
  intents?: string[];
  /** Words that make the rule relevant, matched case-insensitively on the customer's message. */
  keywords?: string[];
}

export interface ConditionalRule {
  /** Stable id the decision records and the owner sees beside the reply. */
  id: string;
  /** What the rule asks the reply to do, in one line. */
  action: string;
  condition: RuleCondition;
  /** Owner-written wording for a sensitive moment; the reply fills its slots instead of writing freely. */
  template?: string;
}

export interface TurnFacts {
  /** The customer's message for this turn. */
  text: string;
  /** The intent the moderator is working with, when it is known before matching. */
  intent?: string;
}

export interface RuleSelection {
  /** Every rule that was looked at, in declaration order. */
  considered: string[];
  /** The rules that apply to this turn, in declaration order. */
  injected: string[];
}

const MAX_TEXT = 400;
const MAX_LIST = 12;

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, MAX_TEXT) : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim().toLowerCase().slice(0, 80))
    .slice(0, MAX_LIST);
  return items.length > 0 ? items : undefined;
}

/**
 * One rule from stored data, or undefined when it is not usable. A rule with no id, no action or no
 * condition is dropped: an unusable rule must never quietly apply to everything.
 */
export function parseConditionalRule(value: unknown): ConditionalRule | undefined {
  if (!isRecord(value)) return undefined;
  const id = shortText(value.id);
  const action = shortText(value.action);
  const rawCondition = value.condition;
  if (!id || !action || !isRecord(rawCondition)) return undefined;
  const condition: RuleCondition = {
    always: rawCondition.always === true,
    intents: stringList(rawCondition.intents),
    keywords: stringList(rawCondition.keywords)
  };
  const usable = condition.always || (condition.intents?.length ?? 0) > 0 || (condition.keywords?.length ?? 0) > 0;
  if (!usable) return undefined;
  const template = shortText(value.template);
  return { id, action, condition, ...(template ? { template } : {}) };
}

function matches(rule: ConditionalRule, facts: TurnFacts): boolean {
  if (rule.condition.always) return true;
  const intent = facts.intent?.trim().toLowerCase();
  if (intent && rule.condition.intents?.includes(intent)) return true;
  const text = facts.text.toLowerCase();
  return (rule.condition.keywords ?? []).some((keyword) => text.includes(keyword));
}

/**
 * Which rules this turn gets. Always-on rules are injected first, then the conditional ones whose intent
 * or keywords match, both in declaration order, so the prompt reads the same way every time.
 */
export function selectRules(rules: readonly ConditionalRule[], facts: TurnFacts): RuleSelection {
  const considered: string[] = [];
  const injected: string[] = [];
  for (const rule of rules) {
    considered.push(rule.id);
    if (matches(rule, facts)) injected.push(rule.id);
  }
  return { considered, injected };
}

/** The rules to put in the prompt, in the same order the selection reports them. */
export function injectedRules(rules: readonly ConditionalRule[], selection: RuleSelection): ConditionalRule[] {
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  return selection.injected.flatMap((id) => {
    const rule = byId.get(id);
    return rule ? [rule] : [];
  });
}

/**
 * The owner writes a condition at the front of a rule:
 *
 *   [when: استرجاع, refund] لا تذكر مدة الاسترجاع قبل مراجعة السياسة
 *   [when: intent=financial_transaction] لا تطلب تحويل قبل تأكيد الطلب
 *   [when: always] ...   (or no marker at all, which means always)
 *
 * A bare word is a keyword on the customer's message; `intent=` names a moderator intent. Anything the
 * owner writes that this cannot read stays an always-on rule, which is what the rule was before, so a
 * typo can only make a rule apply more often, never disappear.
 */
const MAX_MARKER_TOKENS = 12;

/**
 * The markers a stored rule may start with, and the text that follows them. Parsed by hand rather than
 * with one repeated regular expression: a rule is owner text, and a pattern that scans a bracketed
 * prefix in a loop is the kind of thing that backtracks badly on input nobody sanitised.
 */
function splitMarkers(text: string): { when?: string; template: boolean; action: string } {
  let rest = text;
  let when: string | undefined;
  let template = false;
  for (;;) {
    if (!rest.startsWith('[')) break;
    const close = rest.indexOf(']');
    if (close < 0) break;
    const body = rest.slice(1, close).trim();
    const lower = body.toLowerCase();
    if (lower.startsWith('when')) {
      const afterWhen = body.slice(4).trim();
      if (!afterWhen.startsWith(':')) break;
      when = afterWhen.slice(1).trim();
    } else if (lower === 'template') {
      template = true;
    } else {
      break;
    }
    rest = rest.slice(close + 1).trim();
  }
  return { when, template, action: rest };
}

/** The slots an owner-written template fills, in the order they appear. */
export function templateSlots(text: string): string[] {
  const slots: string[] = [];
  for (const match of text.matchAll(/\{([a-z][a-z0-9_]{0,30})\}/gi)) {
    const name = match[1] ?? '';
    if (name && !slots.includes(name)) slots.push(name);
  }
  return slots;
}

/** The rule a stored line describes, keeping its text verbatim when it carries no usable marker. */
export function parseRuleText(text: string, id: string): ConditionalRule {
  const { when, template, action } = splitMarkers(text);
  // Nothing the owner wrote can be read as a marker, or the marker left no wording: the line stays the
  // rule it was before, always on, so a typo can only make a rule apply more often.
  if ((when === undefined && !template) || !action) return { id, action: text, condition: { always: true } };
  const keywords: string[] = [];
  const intents: string[] = [];
  let always = when === undefined;
  for (const raw of (when ?? '').split(',').slice(0, MAX_MARKER_TOKENS)) {
    const token = raw.trim();
    if (!token) continue;
    const intent = /^intent\s*=\s*(.+)$/i.exec(token);
    if (intent) {
      intents.push((intent[1] ?? '').trim().toLowerCase().slice(0, 80));
      continue;
    }
    if (token.toLowerCase() === 'always') {
      always = true;
      continue;
    }
    keywords.push(token.toLowerCase().slice(0, 80));
  }
  const usable = always || intents.length > 0 || keywords.length > 0;
  if (!usable) return { id, action: text, condition: { always: true } };
  const condition: RuleCondition = {
    always,
    ...(intents.length > 0 ? { intents } : {}),
    ...(keywords.length > 0 ? { keywords } : {})
  };
  // #321: a rule marked [template] carries owner-written wording. The reply fills its slots instead of
  // writing freely about that moment, so the words the owner approved are the words that go out.
  return template ? { id, action, condition, template: action } : { id, action, condition };
}

/**
 * Migration adapter for #321: an existing enforced rule becomes a typed rule with a stable id, reading
 * a condition marker when the owner wrote one and staying always-on when they did not. A workbook of
 * plain rules keeps the text verbatim (no trimming, no dropping) so its block stays byte-identical to
 * the one it replaces.
 */
export function rulesFromEnforcedRules(rules: readonly string[]): ConditionalRule[] {
  return rules.map((rule, index) => parseRuleText(rule, `wb-${index + 1}`));
}

/**
 * The enforced-rule block built from the rules this turn actually gets, in selection order. A workbook
 * that has any conditional rule shows each rule's id, so the owner can match the block to the trace and
 * the numbers stop being the only handle; a workbook of always-on rules is rendered exactly as before.
 */
export function formatRuleBlock(rules: readonly ConditionalRule[], selection: RuleSelection): string {
  const injected = injectedRules(rules, selection);
  if (injected.length === 0) return '';
  const withIds = rules.some((rule) => rule.condition.always !== true);
  const lines = injected.map((rule, index) => `${index + 1}. ${withIds ? `(${rule.id}) ` : ''}${rule.action}`);
  return `🛡️ [Enforced Execution Rules]:\n${lines.join('\n')}`;
}

/**
 * The owner-written wording for the rules that fired, in selection order. The reply fills the slots and
 * otherwise leaves the words alone; a rule with no template contributes nothing, so a workbook without
 * templates renders no block at all.
 */
export function formatTemplateBlock(rules: readonly ConditionalRule[], selection: RuleSelection): string {
  const templated = injectedRules(rules, selection).filter((rule) => rule.template);
  if (templated.length === 0) return '';
  const lines = templated.flatMap((rule) => {
    const slots = templateSlots(rule.template ?? '');
    const slotNote = slots.length > 0 ? ` (املأ: ${slots.join('، ')})` : '';
    return [`- (${rule.id}) ${rule.template ?? ''}${slotNote}`];
  });
  return `📝 [صياغة معتمدة من صاحب الحساب (Approved wording - fill the slots, do not rewrite)]:\n${lines.join('\n')}`;
}

/** The trace a decision records for a turn: which rules it was matched against, which were injected. */
export function ruleTrace(selection: RuleSelection): { rulesConsidered: string[]; rulesInjected: string[] } {
  return { rulesConsidered: [...selection.considered], rulesInjected: [...selection.injected] };
}
