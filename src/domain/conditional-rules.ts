/**
 * #321: rules as typed records instead of one growing block of text. A rule says when it applies and what
 * it asks for, so a turn injects only the rules that bear on it, and the decision can say which rules it
 * considered and which it injected.
 *
 * The matcher is deterministic: the same turn and the same rules always give the same answer, and a rule
 * with no usable condition never matches rather than matching everything.
 */
import { isRecord } from './sqlite-values';
import type { DecisionRuleTrace, RuleTraceMatch, RuleTraceMiss } from './types';

/**
 * Storage (#321 remainder): rules stay in the workbook, which is the single source of truth the
 * Supabase-backed learning state already persists (FL-001). This module is the typed schema over
 * that storage: every read parses owner text into a ConditionalRule and drops what it cannot read,
 * so the workbook gains typed conditions, templates and approved values without a second store
 * splitting the truth. The `agent_rules` table from the issue's first data model is therefore not
 * built; per-turn traces, which are operational records like drafts, do get their own table.
 */

export interface RuleCondition {
  /** Always-on rules are the constitution: at most a handful, and they are not matched. */
  always?: boolean;
  /** Moderator intents this rule speaks to, e.g. financial_transaction. */
  intents?: string[];
  /** Words that make the rule relevant, matched case-insensitively on the customer's message. */
  keywords?: string[];
}

/**
 * A value the owner approved in advance: an amount or a percentage a reply may state without
 * waiting for the owner, consumed by the claim gate (#320) as evidence when the rule fires.
 */
export type RuleAllowedValue =
  | { kind: 'amount'; value: number; currency?: string }
  | { kind: 'percent'; value: number };

export interface ConditionalRule {
  /** Stable id the decision records and the owner sees beside the reply. */
  id: string;
  /** What the rule asks the reply to do, in one line. */
  action: string;
  condition: RuleCondition;
  /** Owner-written wording for a sensitive moment; the reply fills its slots instead of writing freely. */
  template?: string;
  /** Values this rule approves for the claim gate when it fires (#320 evidence). */
  allowedValues?: RuleAllowedValue[];
  /** Promise kinds this rule allows the reply to make when it fires (#320 commitment sources). */
  commitments?: RuleCommitment[];
}

/** A promise kind an owner rule may allow: free, a guarantee, a refund, or same-day delivery. */
export type RuleCommitment = 'free' | 'guarantee' | 'refund' | 'same_day';

const COMMITMENT_WORDS: Record<string, RuleCommitment> = {
  free: 'free', 'مجاني': 'free', 'مجانا': 'free', 'مجاناً': 'free',
  guarantee: 'guarantee', warranty: 'guarantee', 'ضمان': 'guarantee',
  refund: 'refund', 'استرجاع': 'refund', 'استرداد': 'refund',
  same_day: 'same_day', 'same-day': 'same_day', 'نفس اليوم': 'same_day',
};

/** The promise kinds an `[allows:]` list names, or undefined when none can be read. */
function parseCommitmentList(text: string): RuleCommitment[] | undefined {
  const commitments: RuleCommitment[] = [];
  for (const raw of text.split(',').slice(0, MAX_LIST)) {
    const commitment = COMMITMENT_WORDS[raw.trim().toLowerCase()];
    if (commitment && !commitments.includes(commitment)) commitments.push(commitment);
  }
  return commitments.length > 0 ? commitments : undefined;
}

export interface TurnFacts {
  /** The customer's message for this turn. */
  text: string;
  /** The intent the moderator is working with, when it is known before matching. */
  intent?: string;
  /** Where that intent came from: carried from the previous turn, or classified this turn. */
  intentSource?: 'previous_turn' | 'classified';
}

export interface RuleMatch {
  ruleId: string;
  via: 'always' | 'intent' | 'keyword';
  /** The keyword or intent that matched, when the rule fired on a condition. */
  detail?: string;
  intentSource?: 'previous_turn' | 'classified';
}

export interface RuleMiss {
  ruleId: string;
  reason: 'intent_unknown' | 'intent_mismatch' | 'keyword_miss';
  detail?: string;
}

export interface RuleSelection {
  /** Every rule that was looked at, in declaration order. */
  considered: string[];
  /** The rules that apply to this turn, in declaration order. */
  injected: string[];
  /** Why each injected rule fired, in declaration order. */
  matches: RuleMatch[];
  /** Why each rule that did not fire stayed out, in declaration order. */
  misses: RuleMiss[];
  /** The intent matching used, when one was known. */
  intent?: string;
  intentSource?: 'previous_turn' | 'classified';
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
  const allowedValues = parseAllowedValues(value.allowedValues);
  const commitments = Array.isArray(value.commitments)
    ? parseCommitmentList(value.commitments.filter((entry): entry is string => typeof entry === 'string').join(','))
    : undefined;
  return {
    id, action, condition,
    ...(template ? { template } : {}),
    ...(allowedValues ? { allowedValues } : {}),
    ...(commitments ? { commitments } : {}),
  };
}

const MAX_AMOUNT = 1_000_000_000;
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * The approved values a stored rule carries, or undefined when none survive. An entry that cannot
 * back a claim (a non-positive amount, a percent outside 0-100, a currency that is not a code) is
 * dropped rather than widening the gate's evidence on a typo.
 */
export function parseAllowedValues(value: unknown): RuleAllowedValue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values: RuleAllowedValue[] = [];
  for (const entry of value.slice(0, MAX_LIST)) {
    if (!isRecord(entry) || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) continue;
    if (entry.kind === 'percent') {
      if (entry.value > 0 && entry.value <= 100) values.push({ kind: 'percent', value: entry.value });
      continue;
    }
    if (entry.kind !== 'amount' || entry.value <= 0 || entry.value > MAX_AMOUNT) continue;
    if (entry.currency === undefined) {
      values.push({ kind: 'amount', value: entry.value });
      continue;
    }
    if (typeof entry.currency !== 'string') continue;
    const currency = entry.currency.trim().toUpperCase();
    if (CURRENCY_CODE.test(currency)) values.push({ kind: 'amount', value: entry.value, currency });
  }
  return values.length > 0 ? values : undefined;
}

/** Currency words an owner may write after an approved amount, with the code each one means. */
const VALUE_CURRENCIES: Array<[RegExp, string]> = [
  [/^(?:جنيه(?:ات|ا)?|جنية|ج\.م|جم|EGP)$/iu, 'EGP'],
  [/^(?:ريال(?:ات)?\s*قطري|ر\.ق|QAR)$/iu, 'QAR'],
  [/^(?:ريال(?:ات)?|ر\.س|SAR)$/iu, 'SAR'],
  [/^(?:دراهم|درهم|AED)$/iu, 'AED'],
  [/^(?:دولار(?:ات)?|USD|\$)$/iu, 'USD'],
  [/^(?:يورو|euros?|EUR|€)$/iu, 'EUR'],
  [/^(?:GBP|£)$/iu, 'GBP']
];

const VALUE_NUMBER = /^(\d{1,3}(?:[,٬]\d{3})+|\d+)(?:[.٫](\d+))?$/;

/**
 * One `[values:]` entry: `500 EGP`, `250 جنيه`, `10%`, or a bare amount. Anything else is ignored,
 * so an unreadable entry can only leave a claim held for the owner, never approve a wrong value.
 */
function parseAllowedValueToken(raw: string): RuleAllowedValue | undefined {
  const token = raw.trim();
  if (!token) return undefined;
  const percent = /^(.+?)\s*(?:%|٪)$/.exec(token);
  const numberPart = (percent ? percent[1] ?? '' : token.split(/\s+/)[0] ?? '').trim();
  const match = VALUE_NUMBER.exec(numberPart.replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit))));
  if (!match) return undefined;
  const value = Number(`${(match[1] ?? '').replace(/[,٬]/g, '')}.${match[2] ?? '0'}`);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (percent) return value <= 100 ? { kind: 'percent', value } : undefined;
  if (value > MAX_AMOUNT) return undefined;
  const currencyWord = token.slice(numberPart.length).trim();
  if (!currencyWord) return { kind: 'amount', value };
  const currency = VALUE_CURRENCIES.find(([pattern]) => pattern.test(currencyWord))?.[1];
  return currency ? { kind: 'amount', value, currency } : undefined;
}

function parseAllowedValueList(text: string): RuleAllowedValue[] | undefined {
  const values = text.split(',').slice(0, MAX_LIST)
    .flatMap((token) => {
      const parsed = parseAllowedValueToken(token);
      return parsed ? [parsed] : [];
    });
  return values.length > 0 ? values : undefined;
}

/**
 * Why a rule fired for this turn, or why it stayed out. An intent-conditioned rule fires only on a
 * known intent: with no intent to match against it stays out and the miss says the intent was
 * unknown, so a missing classification can never silently widen or drop a rule.
 */
function evaluate(rule: ConditionalRule, facts: TurnFacts): { match?: RuleMatch; miss?: RuleMiss } {
  if (rule.condition.always) return { match: { ruleId: rule.id, via: 'always' } };
  const intent = facts.intent?.trim().toLowerCase() || undefined;
  if (intent && rule.condition.intents?.includes(intent)) {
    return { match: { ruleId: rule.id, via: 'intent', detail: intent, intentSource: facts.intentSource ?? 'classified' } };
  }
  const text = facts.text.toLowerCase();
  const keyword = (rule.condition.keywords ?? []).find((entry) => text.includes(entry));
  if (keyword) return { match: { ruleId: rule.id, via: 'keyword', detail: keyword } };
  if ((rule.condition.intents?.length ?? 0) > 0) {
    return { miss: intent
      ? { ruleId: rule.id, reason: 'intent_mismatch', detail: intent }
      : { ruleId: rule.id, reason: 'intent_unknown' } };
  }
  return { miss: { ruleId: rule.id, reason: 'keyword_miss' } };
}

/**
 * Which rules this turn gets, and why. Always-on rules are injected first, then the conditional ones
 * whose intent or keywords match, both in declaration order, so the prompt reads the same way every
 * time; every rule that stays out carries the reason it stayed out.
 */
export function selectRules(rules: readonly ConditionalRule[], facts: TurnFacts): RuleSelection {
  const considered: string[] = [];
  const injected: string[] = [];
  const matches: RuleMatch[] = [];
  const misses: RuleMiss[] = [];
  for (const rule of rules) {
    considered.push(rule.id);
    const outcome = evaluate(rule, facts);
    if (outcome.match) {
      injected.push(rule.id);
      matches.push(outcome.match);
    } else if (outcome.miss) {
      misses.push(outcome.miss);
    }
  }
  const intent = facts.intent?.trim().toLowerCase() || undefined;
  return { considered, injected, matches, misses, ...(intent ? { intent, intentSource: facts.intentSource ?? 'classified' } : {}) };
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
function splitMarkers(text: string): { when?: string; values?: string; allows?: string; template: boolean; action: string } {
  let rest = text;
  let when: string | undefined;
  let values: string | undefined;
  let allows: string | undefined;
  let template = false;
  for (;;) {
    if (!rest.startsWith('[')) break;
    const close = rest.indexOf(']');
    if (close < 0) break;
    const body = rest.slice(1, close).trim();
    const lower = body.toLowerCase();
    if (lower.startsWith('when') || lower.startsWith('values') || lower.startsWith('allows')) {
      const nameLength = lower.startsWith('when') ? 4 : 6;
      const afterName = body.slice(nameLength).trim();
      if (!afterName.startsWith(':')) break;
      if (lower.startsWith('when')) when = afterName.slice(1).trim();
      else if (lower.startsWith('values')) values = afterName.slice(1).trim();
      else allows = afterName.slice(1).trim();
    } else if (lower === 'template') {
      template = true;
    } else {
      break;
    }
    rest = rest.slice(close + 1).trim();
  }
  return { when, values, allows, template, action: rest };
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
  const { when, values, allows, template, action } = splitMarkers(text);
  // Nothing the owner wrote can be read as a marker, or the marker left no wording: the line stays the
  // rule it was before, always on, so a typo can only make a rule apply more often.
  if ((when === undefined && values === undefined && allows === undefined && !template) || !action) return { id, action: text, condition: { always: true } };
  const allowedValues = values === undefined ? undefined : parseAllowedValueList(values);
  const commitments = allows === undefined ? undefined : parseCommitmentList(allows);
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
  const base: ConditionalRule = {
    id, action, condition,
    ...(allowedValues ? { allowedValues } : {}),
    ...(commitments ? { commitments } : {}),
  };
  return template ? { ...base, template: action } : base;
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
  const lines = injected.map((rule, index) => {
    const values = rule.allowedValues?.length
      ? ` (قيم معتمدة من صاحب الحساب: ${rule.allowedValues.map(formatAllowedValue).join('، ')})`
      : '';
    const promises = rule.commitments?.length
      ? ` (وعود مسموحة من صاحب الحساب: ${rule.commitments.join('، ')})`
      : '';
    return `${index + 1}. ${withIds ? `(${rule.id}) ` : ''}${rule.action}${values}${promises}`;
  });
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

/** One approved value as the owner and the model read it: `500 EGP`, `250`, or `10%`. */
export function formatAllowedValue(value: RuleAllowedValue): string {
  return value.kind === 'percent' ? `${value.value}%` : value.currency ? `${value.value} ${value.currency}` : `${value.value}`;
}

function traceMatch(rule: ConditionalRule, match: RuleMatch, late: boolean): RuleTraceMatch {
  return {
    ruleId: rule.id,
    via: match.via,
    ...(match.detail ? { detail: match.detail } : {}),
    ...(match.intentSource ? { intentSource: match.intentSource } : {}),
    action: rule.action.slice(0, 200),
    ...(rule.template ? { template: true } : {}),
    ...(rule.allowedValues?.length ? { allowedValues: rule.allowedValues } : {}),
    ...(rule.commitments?.length ? { commitments: rule.commitments } : {}),
    ...(late ? { late: true } : {})
  };
}

/**
 * The full trace a decision records and the dashboard renders: which rules fired and on what
 * condition, the text each fired rule injected, and why the rest stayed out. `lateSelection` is the
 * re-match after the model named its intent: rules it reveals were not in the prompt, so they are
 * recorded as late matches beside the prompt-time ones, and the misses are the final ones.
 */
export function decisionRuleTrace(
  rules: readonly ConditionalRule[],
  selection: RuleSelection,
  lateSelection?: RuleSelection
): DecisionRuleTrace {
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const prompted = new Set(selection.injected);
  const matches: RuleTraceMatch[] = selection.matches.flatMap((match) => {
    const rule = byId.get(match.ruleId);
    return rule ? [traceMatch(rule, match, false)] : [];
  });
  const lateMatches = (lateSelection?.matches ?? []).filter((match) => !prompted.has(match.ruleId));
  for (const match of lateMatches) {
    const rule = byId.get(match.ruleId);
    if (rule) matches.push(traceMatch(rule, match, true));
  }
  const finalSelection = lateSelection ?? selection;
  // A rule that stayed out of the prompt because no intent was known keeps that reason: it is the
  // one that explains the prompt, even when the classified intent later names a different intent.
  const promptMisses = new Map(selection.misses.map((miss) => [miss.ruleId, miss]));
  const misses: RuleTraceMiss[] = finalSelection.misses.map((miss) => {
    const promptMiss = promptMisses.get(miss.ruleId);
    if (promptMiss?.reason === 'intent_unknown' && miss.reason === 'intent_mismatch') {
      return { ruleId: miss.ruleId, reason: 'intent_unknown' as const };
    }
    return {
      ruleId: miss.ruleId,
      reason: miss.reason,
      ...(miss.detail ? { detail: miss.detail } : {})
    };
  });
  const intent = finalSelection.intent ?? selection.intent;
  const intentSource = finalSelection.intentSource ?? selection.intentSource;
  return {
    rulesConsidered: [...selection.considered],
    rulesInjected: [...selection.injected],
    matches,
    misses,
    ...(intent ? { intent } : {}),
    ...(intentSource ? { intentSource } : {})
  };
}

/**
 * The claim-gate evidence the rules that fired contribute (#320): only injected rules approve
 * values, each labelled with the rule that approved it so the owner can see the source.
 */
export function evidenceFromRules(
  rules: readonly ConditionalRule[],
  selection: RuleSelection
): {
  amounts: Array<{ value: number; currency?: string; source: string }>;
  percents: Array<{ value: number; source: string }>;
  commitments: Array<{ commitment: RuleCommitment; source: string }>;
  labels: string[];
} {
  const amounts: Array<{ value: number; currency?: string; source: string }> = [];
  const percents: Array<{ value: number; source: string }> = [];
  const commitments: Array<{ commitment: RuleCommitment; source: string }> = [];
  const labels: string[] = [];
  for (const rule of injectedRules(rules, selection)) {
    for (const value of rule.allowedValues ?? []) {
      if (value.kind === 'percent') percents.push({ value: value.value, source: `owner-rule:${rule.id}` });
      else amounts.push({ value: value.value, ...(value.currency ? { currency: value.currency } : {}), source: `owner-rule:${rule.id}` });
      labels.push(`rule ${rule.id}: ${formatAllowedValue(value)}`);
    }
    for (const commitment of rule.commitments ?? []) {
      commitments.push({ commitment, source: `owner-rule:${rule.id}` });
      labels.push(`rule ${rule.id}: ${commitment} allowed`);
    }
  }
  return { amounts, percents, commitments, labels };
}

/**
 * Why a stored rule's `[values:]` marker cannot be accepted, when it cannot: a marker the owner
 * wrote that carries no readable approved value. Owner surfaces reject it so a typo is fixed at
 * write time instead of silently leaving every claim held.
 */
export function ruleTextValuesIssue(text: string): string | undefined {
  const { values, allows } = splitMarkers(text);
  if (values !== undefined && !parseAllowedValueList(values)) {
    return 'The [values:] marker has no readable approved value; write amounts like 500 EGP or percents like 10%.';
  }
  if (allows !== undefined && !parseCommitmentList(allows)) {
    return 'The [allows:] marker names no readable promise; write free, guarantee, refund or same_day.';
  }
  return undefined;
}

/** What an owner surface shows back after a rule is saved: the condition and values as understood. */
export function parsedRulePreview(text: string): {
  condition: RuleCondition;
  allowedValues?: RuleAllowedValue[];
  commitments?: RuleCommitment[];
  template?: boolean;
} {
  const parsed = parseRuleText(text, 'preview');
  return {
    condition: parsed.condition,
    ...(parsed.allowedValues ? { allowedValues: parsed.allowedValues } : {}),
    ...(parsed.commitments ? { commitments: parsed.commitments } : {}),
    ...(parsed.template ? { template: true } : {})
  };
}
