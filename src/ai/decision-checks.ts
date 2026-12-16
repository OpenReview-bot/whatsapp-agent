/**
 * #322: the short, machine-readable answers the model gives before it writes the reply. They sit first in
 * the decision JSON, so the constraints are restated immediately before the text that has to obey them,
 * and code can check them instead of reading a justification written afterwards.
 *
 * Nothing here trusts the model: a check it states badly is dropped, and a check that names a conflict or
 * an unsourced fact is a reason to hold the reply, never a reason to send it.
 */
import { isRecord } from './response-validation';

export interface StatedFact {
  fact: string;
  /** Where it came from, in the model's own words: a catalog id, a source id, the customer's message. */
  source: string;
}

export interface DecisionChecks {
  /** What the customer wants, in one short line. */
  customerNeed?: string;
  /** Rule ids the model says apply; #321 gives them meaning. */
  applicableRuleIds: string[];
  /** A rule the reply would break, stated by the model. Any value holds the reply. */
  hardRuleConflict?: string;
  /** Facts the reply uses, each with its source. */
  factsUsed: StatedFact[];
  /** Commercial claims the reply makes, as the model states them; #320 checks them against evidence. */
  commercialClaims: string[];
  /** Anything else the model judges risky, in one short line. */
  risk?: string;
}

const MAX_TEXT = 300;
const MAX_LIST = 12;

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, MAX_TEXT) : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim().slice(0, MAX_TEXT))
    .slice(0, MAX_LIST);
}

function factsOf(value: unknown): StatedFact[] {
  if (!Array.isArray(value)) return [];
  const facts: StatedFact[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const fact = shortText(entry.fact);
    // A fact the model states with no source is kept with an empty one, so the owner can see what the
    // reply leaned on even when the model did not say where it came from.
    if (fact) facts.push({ fact, source: shortText(entry.source) ?? '' });
  }
  return facts.slice(0, MAX_LIST);
}

/** The checks the model stated, or undefined when it stated none in a shape code can use. */
export function parseDecisionChecks(value: unknown): DecisionChecks | undefined {
  if (!isRecord(value)) return undefined;
  const checks: DecisionChecks = {
    customerNeed: shortText(value.customer_need),
    applicableRuleIds: stringList(value.applicable_rule_ids),
    hardRuleConflict: shortText(value.hard_rule_conflict),
    factsUsed: factsOf(value.facts_used),
    commercialClaims: stringList(value.commercial_claims),
    risk: shortText(value.risk)
  };
  const empty = !checks.customerNeed && !checks.hardRuleConflict && !checks.risk &&
    checks.applicableRuleIds.length === 0 && checks.factsUsed.length === 0 && checks.commercialClaims.length === 0;
  return empty ? undefined : checks;
}

export interface CheckFinding {
  kind: 'rule_conflict' | 'unsourced_fact' | 'stated_risk';
  detail: string;
}

/**
 * What the checks themselves say about sending this reply. A conflict or a risk the model named holds the
 * reply for the owner; a fact with no source is reported but does not hold on its own, because a model
 * that names the customer's own message as the source is right to.
 */
export function checkFindings(checks: DecisionChecks | undefined): CheckFinding[] {
  if (!checks) return [];
  const findings: CheckFinding[] = [];
  if (checks.hardRuleConflict) findings.push({ kind: 'rule_conflict', detail: checks.hardRuleConflict });
  if (checks.risk) findings.push({ kind: 'stated_risk', detail: checks.risk });
  for (const fact of checks.factsUsed) {
    if (!fact.source.trim()) findings.push({ kind: 'unsourced_fact', detail: fact.fact });
  }
  return findings;
}

/** True when a check the model stated is a reason to hold the reply rather than send it. */
export function checksHoldReply(checks: DecisionChecks | undefined): boolean {
  return checkFindings(checks).some((finding) => finding.kind === 'rule_conflict' || finding.kind === 'stated_risk');
}
