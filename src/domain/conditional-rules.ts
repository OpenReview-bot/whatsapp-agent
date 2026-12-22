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
  /**
   * #321: how many turns of this chat the rule stays injected once it matches, counting the
   * matching turn. Absent means 1, the behaviour every existing rule already has.
   */
  continuousTurns?: number;
  /** Promise kinds this rule allows the reply to make when it fires (#320 commitment sources). */
  commitments?: RuleCommitment[];
}

/** The window a bare `continuous` marker opens: the matching turn and the two after it. */
export const DEFAULT_CONTINUOUS_TURNS = 3;
/** A window longer than this is a condition the owner should write, not a carry. */
export const MAX_CONTINUOUS_TURNS = 50;
/**
 * #321: at most this many conditional rules ride one turn, carried ones included, so continuity
 * can never quietly grow the prompt back into the block conditional rules replaced. Always-on
 * rules are exempt: the constitution cap in ./constitution governs those.
 */
export const MAX_CONDITIONAL_RULES_PER_TURN = 8;

/** One chat's open window for a continuous rule, as the matcher reads it at turn start. */
export interface ContinuousWindow {
  /** Turns the window still covers, including the turn being matched. */
  turnsRemaining: number;
}

/** A window after a turn: what the next turn of the chat inherits. */
export interface ContinuousWindowState {
  ruleId: string;
  /** Turns left after this turn; the window is gone when this would reach zero. */
  turnsRemaining: number;
  /** The rule's full window, so a surface can show progress without re-reading the rule. */
  continuousTurns: number;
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
  /** #321: this chat's open continuous-rule windows at turn start, keyed by rule id. */
  continuousWindows?: ReadonlyMap<string, ContinuousWindow>;
}

export interface RuleMatch {
  ruleId: string;
  via: 'always' | 'intent' | 'keyword' | 'continuous';
  /** The keyword or intent that matched, when the rule fired on a condition. */
  detail?: string;
  intentSource?: 'previous_turn' | 'classified';
  /** #321: true when the rule rode its window instead of matching this turn's facts. */
  carried?: true;
  /** Turns the window covered including this one, when the rule was carried. */
  turnsRemaining?: number;
  /** The rule's full window, when the rule is continuous. */
  continuousTurns?: number;
}

export interface RuleMiss {
  ruleId: string;
  reason: 'intent_unknown' | 'intent_mismatch' | 'keyword_miss' | 'cap_overflow';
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
  /** #321: conditional rules that matched but the per-turn cap kept out of the prompt. */
  overflow: string[];
  /** #321: the windows the next turn of this chat inherits, in declaration order. */
  windowsAfter: ContinuousWindowState[];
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
  const continuousTurns = parseContinuousTurns(value.continuousTurns);
  const commitments = Array.isArray(value.commitments)
    ? parseCommitmentList(value.commitments.filter((entry): entry is string => typeof entry === 'string').join(','))
    : undefined;
  return {
    id, action, condition,
    ...(template ? { template } : {}),
    ...(allowedValues ? { allowedValues } : {}),
    ...(continuousTurns ? { continuousTurns } : {}),
    ...(commitments ? { commitments } : {})
  };
}

/** A stored window length, or undefined when it is not a bounded whole number of turns. */
export function parseContinuousTurns(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= MAX_CONTINUOUS_TURNS
    ? value
    : undefined;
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
 *
 * #321 continuity: a continuous rule that does not match this turn still rides its open window, so
 * a refund rule matched two turns ago keeps governing the follow-up. A fresh match refreshes the
 * window to the rule's full length; a carried turn spends one turn of it, spent even when the
 * per-turn cap keeps the rule out, because the conversation moved on either way. Conditional
 * injections are capped at MAX_CONDITIONAL_RULES_PER_TURN, fresh matches before carried ones, and
 * what the cap keeps out is recorded as a cap_overflow miss rather than dropped silently. Windows
 * for rules that no longer exist or are no longer continuous end here: editing a rule ends its
 * window, so a window can never outlive the rule that opened it.
 */
export function selectRules(rules: readonly ConditionalRule[], facts: TurnFacts): RuleSelection {
  const considered: string[] = [];
  const fresh: Array<{ rule: ConditionalRule; match: RuleMatch }> = [];
  const carried: Array<{ rule: ConditionalRule; match: RuleMatch }> = [];
  const misses: RuleMiss[] = [];
  const windows = facts.continuousWindows;
  for (const rule of rules) {
    considered.push(rule.id);
    const outcome = evaluate(rule, facts);
    if (outcome.match) {
      fresh.push({ rule, match: annotateContinuous(rule, outcome.match) });
      continue;
    }
    const window = rule.continuousTurns && rule.continuousTurns > 1 ? windows?.get(rule.id) : undefined;
    if (window && window.turnsRemaining > 0) {
      carried.push({
        rule,
        match: {
          ruleId: rule.id,
          via: 'continuous',
          carried: true,
          turnsRemaining: window.turnsRemaining,
          continuousTurns: rule.continuousTurns
        }
      });
      continue;
    }
    if (outcome.miss) misses.push(outcome.miss);
  }
  // The cap counts conditional injections only; always-on rules answer to the constitution cap.
  const alwaysMatches = fresh.filter(({ rule }) => rule.condition.always);
  const conditional = [...fresh.filter(({ rule }) => !rule.condition.always), ...carried];
  const admitted = conditional.slice(0, MAX_CONDITIONAL_RULES_PER_TURN);
  const overflowed = conditional.slice(MAX_CONDITIONAL_RULES_PER_TURN);
  const admittedIds = new Set([...alwaysMatches, ...admitted].map(({ rule }) => rule.id));
  const overflow = overflowed.map(({ rule }) => rule.id);
  for (const { rule, match } of overflowed) {
    misses.push({ ruleId: rule.id, reason: 'cap_overflow', detail: match.via });
  }
  const injected = rules.filter((rule) => admittedIds.has(rule.id)).map((rule) => rule.id);
  const matchById = new Map([...alwaysMatches, ...admitted].map(({ rule, match }) => [rule.id, match]));
  const matches = injected.flatMap((id) => {
    const match = matchById.get(id);
    return match ? [match] : [];
  });
  const intent = facts.intent?.trim().toLowerCase() || undefined;
  return {
    considered,
    injected,
    matches,
    misses,
    overflow,
    windowsAfter: windowsAfterTurn(rules, fresh, carried, admittedIds, windows),
    ...(intent ? { intent, intentSource: facts.intentSource ?? 'classified' } : {})
  };
}

function annotateContinuous(rule: ConditionalRule, match: RuleMatch): RuleMatch {
  return rule.continuousTurns && rule.continuousTurns > 1 && !rule.condition.always
    ? { ...match, continuousTurns: rule.continuousTurns }
    : match;
}

/**
 * The windows the next turn inherits. A fresh match that reached the prompt (or was always going
 * to: an always rule opens no window) refreshes to the full window minus this turn; a carried
 * rule spends one turn whether or not the cap admitted it; a fresh match the cap kept out opens
 * nothing, because the reply was not written under it.
 */
function windowsAfterTurn(
  rules: readonly ConditionalRule[],
  fresh: Array<{ rule: ConditionalRule; match: RuleMatch }>,
  carried: Array<{ rule: ConditionalRule; match: RuleMatch }>,
  admittedIds: ReadonlySet<string>,
  windows: ReadonlyMap<string, ContinuousWindow> | undefined
): ContinuousWindowState[] {
  const after: ContinuousWindowState[] = [];
  const freshIds = new Set(fresh.map(({ rule }) => rule.id));
  const carriedIds = new Set(carried.map(({ rule }) => rule.id));
  for (const rule of rules) {
    if (!rule.continuousTurns || rule.continuousTurns <= 1 || rule.condition.always) continue;
    if (freshIds.has(rule.id)) {
      if (admittedIds.has(rule.id)) {
        after.push({ ruleId: rule.id, turnsRemaining: rule.continuousTurns - 1, continuousTurns: rule.continuousTurns });
      }
      continue;
    }
    if (carriedIds.has(rule.id)) {
      const remaining = (windows?.get(rule.id)?.turnsRemaining ?? 0) - 1;
      if (remaining > 0) after.push({ ruleId: rule.id, turnsRemaining: remaining, continuousTurns: rule.continuousTurns });
    }
  }
  return after;
}

/**
 * The windows to persist after a turn whose classified intent re-matched the rules: the prompt
 * selection's windows, with any rule the late match freshly revealed refreshed, because that rule
 * held the reply and the next turn must write under it. A late match the cap kept out refreshes
 * nothing, for the same reason a prompt-time overflow opens nothing.
 */
export function resolveContinuousWindows(
  rules: readonly ConditionalRule[],
  promptSelection: RuleSelection,
  lateSelection?: RuleSelection
): ContinuousWindowState[] {
  if (!lateSelection) return promptSelection.windowsAfter;
  const byId = new Map(promptSelection.windowsAfter.map((window) => [window.ruleId, window]));
  const lateInjected = new Set(lateSelection.injected);
  for (const match of lateSelection.matches) {
    if (match.carried || !lateInjected.has(match.ruleId)) continue;
    const rule = rules.find((candidate) => candidate.id === match.ruleId);
    if (!rule?.continuousTurns || rule.continuousTurns <= 1 || rule.condition.always) continue;
    byId.set(rule.id, { ruleId: rule.id, turnsRemaining: rule.continuousTurns - 1, continuousTurns: rule.continuousTurns });
  }
  return rules.flatMap((rule) => {
    const window = byId.get(rule.id);
    return window ? [window] : [];
  });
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
function splitMarkers(text: string): { when?: string; values?: string; allows?: string; continuous?: string; template: boolean; action: string } {
  let rest = text;
  let when: string | undefined;
  let values: string | undefined;
  let allows: string | undefined;
  let continuous: string | undefined;
  let template = false;
  for (;;) {
    if (!rest.startsWith('[')) break;
    const close = rest.indexOf(']');
    if (close < 0) break;
    const body = rest.slice(1, close).trim();
    const lower = body.toLowerCase();
    if (lower.startsWith('when') || lower.startsWith('values') || lower.startsWith('allows') || lower.startsWith('continuous')) {
      const nameLength = lower.startsWith('when') ? 4 : lower.startsWith('continuous') ? 10 : 6;
      const afterName = body.slice(nameLength).trim();
      if (!afterName.startsWith(':')) break;
      if (lower.startsWith('when')) when = afterName.slice(1).trim();
      else if (lower.startsWith('values')) values = afterName.slice(1).trim();
      else if (lower.startsWith('continuous')) continuous = afterName.slice(1).trim();
      else allows = afterName.slice(1).trim();
    } else if (lower === 'template') {
      template = true;
    } else {
      break;
    }
    rest = rest.slice(close + 1).trim();
  }
  return { when, values, allows, continuous, template, action: rest };
}

/**
 * The window a `[continuous: N]` marker or a `continuous` token in `[when:]` names, or undefined
 * when the text names none. A bare `continuous` opens the default window; `continuous=N` and the
 * marker name the length. An unreadable length reads as no window here and is rejected at write
 * time by ruleTextContinuousIssue, so a typo is fixed rather than silently shortening a window.
 */
function continuousFromMarkers(continuous: string | undefined, when: string | undefined): number | undefined {
  const marker = continuous?.trim();
  if (marker) {
    const turns = Number(marker);
    return Number.isInteger(turns) && turns > 1 && turns <= MAX_CONTINUOUS_TURNS ? turns : undefined;
  }
  for (const raw of (when ?? '').split(',').slice(0, MAX_MARKER_TOKENS)) {
    const token = raw.trim();
    if (token.toLowerCase() === 'continuous') return DEFAULT_CONTINUOUS_TURNS;
    const named = /^continuous\s*=\s*(.+)$/i.exec(token);
    if (named) {
      const turns = Number((named[1] ?? '').trim());
      return Number.isInteger(turns) && turns > 1 && turns <= MAX_CONTINUOUS_TURNS ? turns : undefined;
    }
  }
  return undefined;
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
  const { when, values, allows, continuous, template, action } = splitMarkers(text);
  // Nothing the owner wrote can be read as a marker, or the marker left no wording: the line stays the
  // rule it was before, always on, so a typo can only make a rule apply more often.
  if ((when === undefined && values === undefined && allows === undefined && continuous === undefined && !template) || !action) return { id, action: text, condition: { always: true } };
  const allowedValues = values === undefined ? undefined : parseAllowedValueList(values);
  const continuousTurns = continuousFromMarkers(continuous, when);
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
    // #321: continuity is a window on the rule, not a keyword the customer can say.
    if (token.toLowerCase() === 'continuous' || /^continuous\s*=/i.test(token)) continue;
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
  // A continuous marker on an always rule is kept on the record but opens no window: always rules
  // are already in every turn, and the matcher never windows them.
  const base: ConditionalRule = {
    id, action, condition,
    ...(allowedValues ? { allowedValues } : {}),
    ...(continuousTurns ? { continuousTurns } : {}),
    ...(commitments ? { commitments } : {})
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
    ...(late ? { late: true } : {}),
    ...(match.carried ? { carried: true as const } : {}),
    ...(match.turnsRemaining ? { turnsRemaining: match.turnsRemaining } : {}),
    ...(match.continuousTurns ? { continuousTurns: match.continuousTurns } : {}),
    ...(rule.commitments?.length ? { commitments: rule.commitments } : {})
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
  // #321: the windows the next turn inherits, resolved through the late match, so the dashboard
  // can show which rules are still governing this chat and for how many more turns.
  const continuousWindows = resolveContinuousWindows(rules, selection, lateSelection);
  return {
    rulesConsidered: [...selection.considered],
    rulesInjected: [...selection.injected],
    matches,
    misses,
    ...(intent ? { intent } : {}),
    ...(intentSource ? { intentSource } : {}),
    ...(continuousWindows.length > 0 ? { continuousWindows } : {})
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

/**
 * Why a stored rule's continuous marker cannot be accepted, when it cannot: a window the owner
 * named that is not a whole number of turns inside the bound. Owner surfaces reject it so a typo
 * is fixed at write time instead of silently leaving the rule at one turn.
 */
export function ruleTextContinuousIssue(text: string): string | undefined {
  const { when, continuous } = splitMarkers(text);
  const named: string[] = [];
  if (continuous !== undefined) named.push(continuous.trim());
  for (const raw of (when ?? '').split(',').slice(0, MAX_MARKER_TOKENS)) {
    const namedToken = /^continuous\s*=\s*(.+)$/i.exec(raw.trim());
    if (namedToken) named.push((namedToken[1] ?? '').trim());
  }
  for (const value of named) {
    const turns = Number(value);
    if (!Number.isInteger(turns) || turns < 2 || turns > MAX_CONTINUOUS_TURNS) {
      return `The continuous marker needs a whole number of turns between 2 and ${MAX_CONTINUOUS_TURNS}; write [continuous: 3] or continuous=3.`;
    }
  }
  return undefined;
}

/** What an owner surface shows back after a rule is saved: the condition and values as understood. */
export function parsedRulePreview(text: string): {
  condition: RuleCondition;
  allowedValues?: RuleAllowedValue[];
  commitments?: RuleCommitment[];
  template?: boolean;
  continuousTurns?: number;
} {
  const parsed = parseRuleText(text, 'preview');
  return {
    condition: parsed.condition,
    ...(parsed.allowedValues ? { allowedValues: parsed.allowedValues } : {}),
    ...(parsed.template ? { template: true } : {}),
    ...(parsed.continuousTurns ? { continuousTurns: parsed.continuousTurns } : {}),
    ...(parsed.commitments ? { commitments: parsed.commitments } : {})
  };
}
