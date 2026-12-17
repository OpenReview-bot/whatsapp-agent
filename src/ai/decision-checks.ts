/**
 * #322: the short, machine-readable answers the model gives before it writes the reply. They sit first in
 * the decision JSON, so the constraints are restated immediately before the text that has to obey them,
 * and code can check them instead of reading a justification written afterwards.
 *
 * Nothing here trusts the model: a check it states badly is dropped, and a check that names a conflict or
 * risk can hold the reply. An unsourced fact is advisory, and none of the checks can authorize a send.
 */
import { isRecord } from './response-validation';

import type { DecisionChecks, StatedFact } from '../domain/types';

export type { DecisionChecks, StatedFact } from '../domain/types';

const MAX_TEXT = 300;
const MAX_LIST = 12;

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, MAX_TEXT) : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries: string[] = [];
  for (const entry of value) {
    const text = shortText(entry);
    if (text) entries.push(text);
    if (entries.length === MAX_LIST) break;
  }
  return entries;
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
    if (facts.length === MAX_LIST) break;
  }
  return facts;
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
