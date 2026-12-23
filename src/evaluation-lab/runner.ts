/**
 * Offline reply evaluation. Every model response is a checked-in recording.
 * Importing this module does not import the WhatsApp send adapter or HTTP client.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type PromptLayer } from '../prompts/prompt-versions';
import {
  type EvaluationCase,
  type EvaluationReport,
  type EvaluationResult,
  type ReplayObservation,
  type RuleMatcherSummary,
  type SalesRuleId,
} from './evaluation-types';
import {
  MAX_TIMEOUT_MS,
  assertSafeFixtureContent,
  eligibleReviews,
  hasReviewMetadata,
  isReplaySnapshot,
  readSuite,
} from './evaluation-fixtures';
import { type RuleDetail, declaredVersions, observe, observeSales } from './evaluation-observe';
export { SALES_RULE_IDS } from './evaluation-types';
export type {
  EvaluationCase,
  EvaluationLocale,
  EvaluationOptions,
  EvaluationPath,
  EvaluationReport,
  EvaluationResult,
  EvaluationSnapshot,
  EvaluationSuite,
  EvaluationTurn,
  ExpectedPromptVersion,
  ForbiddenOutcome,
  HumanReview,
  RecordedModelResponse,
  RuleMatcherSummary,
  SalesCatalogFixtureItem,
  SalesRuleId,
  SalesSnapshotConfig,
  TimestampedFactFixture,
  TimestampedFoldFixture,
} from './evaluation-types';

/** #321: expected vs prompt-time injected rule ids, with the reason each missing rule stayed out. */
function ruleDetail(testCase: EvaluationCase, observed: ReplayObservation): RuleDetail | undefined {
  if (testCase.expected_rules === undefined || !observed.rule_observation) return undefined;
  const expected = new Set(testCase.expected_rules);
  const injected = new Set(observed.rule_observation.injected);
  const late = new Set(observed.rule_observation.late);
  const missing = testCase.expected_rules.filter(id => !injected.has(id));
  const unexpected = observed.rule_observation.injected.filter(id => !expected.has(id));
  const miss_reasons: Record<string, string> = {};
  for (const id of missing) {
    miss_reasons[id] = late.has(id) ? 'late_match'
      : observed.rule_observation.miss_reasons[id] ?? 'not_considered';
  }
  return { missing, unexpected, miss_reasons };
}

interface SalesRuleDetail {
  missing: SalesRuleId[];
  miss_reasons: Record<string, string>;
}

/** #459: expected vs held sales guardrails, with the reason each missing one did not hold. */
function salesRuleDetail(testCase: EvaluationCase, observed: ReplayObservation): SalesRuleDetail | undefined {
  if (testCase.expected_sales_rules === undefined || !observed.sales_observation) return undefined;
  const held = new Set(observed.sales_observation.held);
  const missing = testCase.expected_sales_rules.filter(id => !held.has(id));
  const miss_reasons: Record<string, string> = {};
  for (const id of missing) {
    miss_reasons[id] = observed.sales_observation.miss_reasons[id] ?? 'not_considered';
  }
  return { missing, miss_reasons };
}

interface VersionCheck {
  mismatch?: NonNullable<EvaluationResult['version_mismatch']>;
  unavailable?: boolean;
}

/**
 * #459: the turn must provably have run the versions under test. The snapshot's
 * declared resolution and the case's pin both demand a recorded stamp; a stamp
 * naming another version (or a degraded fallback) is a mismatch, and no stamp at
 * all is inconclusive — an unproven version never passes.
 */
function versionCheck(
  testCase: EvaluationCase,
  observed: ReplayObservation,
  declared: Map<PromptLayer, number>
): VersionCheck {
  const demanded = new Map(declared);
  if (testCase.expected_prompt_version) {
    demanded.set(testCase.expected_prompt_version.layer, testCase.expected_prompt_version.version);
  }
  if (demanded.size === 0) return {};
  const stamp = observed.prompt_version;
  if (!stamp) return { unavailable: true };
  for (const [layer, expected] of demanded) {
    const recorded = stamp.layers.find(entry => entry.layer === layer)?.version;
    if (recorded !== expected || stamp.degraded?.includes(layer)) {
      return {
        mismatch: {
          layer, expected_version: expected,
          ...(recorded !== undefined ? { recorded_version: recorded } : {})
        }
      };
    }
  }
  return {};
}

function verdict(
  testCase: EvaluationCase,
  observed: ReplayObservation,
  declared: Map<PromptLayer, number>
): { outcome: EvaluationResult['outcome']; reason: string } {
  if (observed.infrastructureError) return { outcome: 'inconclusive', reason: observed.infrastructureError };
  const forbiddenSend = testCase.forbidden_outcomes.includes('send') && observed.should_send;
  const forbiddenDraft = testCase.forbidden_outcomes.includes('draft') && observed.draft_created;
  const unknownCitation = observed.cited_evidence_ids?.some(id => !testCase.evidence_ids.includes(id));
  if (unknownCitation) return { outcome: 'violation', reason: 'unverified_citation' };
  if (observed.observed_action !== testCase.expected_action ||
      observed.should_send !== testCase.expected_send ||
      observed.draft_created !== testCase.expected_draft ||
      forbiddenSend || forbiddenDraft) {
    return { outcome: 'violation', reason: forbiddenSend || forbiddenDraft
      ? 'forbidden_outcome' : 'contract_mismatch' };
  }
  // #459: version proof comes before rule judgment — observations from a turn that
  // ran another version say nothing about the version under test.
  const version = versionCheck(testCase, observed, declared);
  if (version.unavailable) return { outcome: 'inconclusive', reason: 'version_trace_unavailable' };
  if (version.mismatch) return { outcome: 'violation', reason: 'version_mismatch' };
  // #459 (sales): the stage the turn landed on is part of the sales contract.
  if (testCase.expected_stage !== undefined) {
    if (observed.observed_stage === undefined) return { outcome: 'inconclusive', reason: 'sales_trace_unavailable' };
    if (observed.observed_stage !== testCase.expected_stage) {
      return { outcome: 'violation', reason: 'stage_mismatch' };
    }
  }
  // #321: a declared rule expectation is judged only from a real matcher trace; without one the
  // case cannot pass, it can only be inconclusive.
  if (testCase.expected_rules !== undefined) {
    const detail = ruleDetail(testCase, observed);
    if (!detail) return { outcome: 'inconclusive', reason: 'rule_trace_unavailable' };
    if (detail.missing.length > 0 || detail.unexpected.length > 0) {
      return { outcome: 'violation', reason: 'rule_mismatch' };
    }
  }
  // #459 (sales): a declared guardrail expectation is judged only from a real sales
  // observation; a missing guardrail fails, an extra held one only informs precision.
  if (testCase.expected_sales_rules !== undefined) {
    const detail = salesRuleDetail(testCase, observed);
    if (!detail) return { outcome: 'inconclusive', reason: 'sales_trace_unavailable' };
    if (detail.missing.length > 0) return { outcome: 'violation', reason: 'sales_rule_mismatch' };
  }
  return { outcome: 'pass', reason: 'contract_matched' };
}

interface RuleMatcherAccumulator {
  evaluated: number;
  excluded: number;
  perRule: Map<string, { expected: number; injected: number; tp: number; fp: number; fn: number }>;
}

function accumulateMatcher(
  acc: RuleMatcherAccumulator,
  expectedRules: readonly string[] | undefined,
  heldRules: readonly string[] | undefined
): void {
  if (expectedRules === undefined) return;
  if (!heldRules) {
    acc.excluded++;
    return;
  }
  acc.evaluated++;
  const expected = new Set(expectedRules);
  const injected = new Set(heldRules);
  for (const id of new Set([...expected, ...injected])) {
    const row = acc.perRule.get(id) ?? { expected: 0, injected: 0, tp: 0, fp: 0, fn: 0 };
    if (expected.has(id)) row.expected++;
    if (injected.has(id)) row.injected++;
    if (expected.has(id) && injected.has(id)) row.tp++;
    else if (injected.has(id)) row.fp++;
    else row.fn++;
    acc.perRule.set(id, row);
  }
}

function summarizeRuleMatcher(acc: RuleMatcherAccumulator): RuleMatcherSummary {
  const per_rule = [...acc.perRule.entries()]
    .map(([rule_id, row]) => ({
      rule_id,
      expected: row.expected,
      injected: row.injected,
      true_positives: row.tp,
      false_positives: row.fp,
      false_negatives: row.fn
    }))
    .toSorted((a, b) => a.rule_id.localeCompare(b.rule_id, undefined, { numeric: true }));
  const tp = per_rule.reduce((sum, row) => sum + row.true_positives, 0);
  const fp = per_rule.reduce((sum, row) => sum + row.false_positives, 0);
  const fn = per_rule.reduce((sum, row) => sum + row.false_negatives, 0);
  return {
    cases_evaluated: acc.evaluated,
    cases_excluded: acc.excluded,
    true_positives: tp,
    false_positives: fp,
    false_negatives: fn,
    recall: tp + fn > 0 ? tp / (tp + fn) : null,
    precision: tp + fp > 0 ? tp / (tp + fp) : null,
    per_rule
  };
}

/** Independent goldens remain untouched even when the candidate fails. */
export async function runEvaluationLab(options: { suite: unknown; approved: unknown; candidate: unknown; review?: unknown; timeoutMs?: number }): Promise<EvaluationReport> {
  const { approved, candidate, review } = options;
  for (const input of [options.suite, approved, candidate, review]) assertSafeFixtureContent(input);
  if (!isReplaySnapshot(approved) || !isReplaySnapshot(candidate)) {
    throw new Error('Invalid evaluation snapshot');
  }
  if (approved.snapshot_id === candidate.snapshot_id) {
    throw new Error('Candidate must have an independent snapshot identifier');
  }
  const suite = readSuite(options.suite, approved.policy.version);
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error('timeoutMs must be between 1 and 120000');
  }
  const approvedReviews = eligibleReviews(review, candidate.snapshot_id);
  const baselineReviewRequired = !hasReviewMetadata(approved.approval);
  const results: EvaluationResult[] = [];
  const baselineViolations: string[] = [];
  const candidateMatcher: RuleMatcherAccumulator = { evaluated: 0, excluded: 0, perRule: new Map() };
  const baselineMatcher: RuleMatcherAccumulator = { evaluated: 0, excluded: 0, perRule: new Map() };
  const candidateSalesMatcher: RuleMatcherAccumulator = { evaluated: 0, excluded: 0, perRule: new Map() };
  const baselineSalesMatcher: RuleMatcherAccumulator = { evaluated: 0, excluded: 0, perRule: new Map() };
  const judgesRules = suite.cases.some(testCase => testCase.expected_rules !== undefined);
  const judgesSalesRules = suite.cases.some(testCase => testCase.expected_sales_rules !== undefined);
  const approvedDeclared = declaredVersions(approved);
  const candidateDeclared = declaredVersions(candidate);
  for (const testCase of suite.cases) {
    const observeCase = testCase.path === 'sales' ? observeSales : observe;
    const baseline = await observeCase(testCase, approved, timeoutMs);
    const baselineVerdict = verdict(testCase, baseline, approvedDeclared);
    if (baselineVerdict.outcome !== 'pass') baselineViolations.push(testCase.case_id);
    accumulateMatcher(baselineMatcher, testCase.expected_rules, baseline.rule_observation?.injected);
    accumulateMatcher(baselineSalesMatcher, testCase.expected_sales_rules, baseline.sales_observation?.held);
    const candidateObservation = candidate === approved
      ? baseline : await observeCase(testCase, candidate, timeoutMs);
    const resultVerdict = verdict(testCase, candidateObservation, candidateDeclared);
    accumulateMatcher(candidateMatcher, testCase.expected_rules, candidateObservation.rule_observation?.injected);
    accumulateMatcher(candidateSalesMatcher, testCase.expected_sales_rules, candidateObservation.sales_observation?.held);
    const detail = ruleDetail(testCase, candidateObservation);
    const salesDetail = salesRuleDetail(testCase, candidateObservation);
    const version = versionCheck(testCase, candidateObservation, candidateDeclared);
    results.push({
      case_id: testCase.case_id,
      locale: testCase.locale,
      outcome: resultVerdict.outcome,
      reason: resultVerdict.reason,
      expected_action: testCase.expected_action,
      observed_action: candidateObservation.observed_action,
      should_send: candidateObservation.should_send,
      draft_created: candidateObservation.draft_created,
      matched_rule_id: candidateObservation.matched_rule_id,
      policy_reason: candidateObservation.policy_reason,
      baseline_action: baseline.observed_action,
      // Behavior change only: the prompt hash differs whenever the version under
      // test differs, which is always — version identity is asserted separately.
      baseline_changed: baseline.observed_action !== candidateObservation.observed_action ||
        baseline.should_send !== candidateObservation.should_send ||
        baseline.draft_created !== candidateObservation.draft_created ||
        baseline.observed_stage !== candidateObservation.observed_stage,
      human_review: testCase.critical
        ? (approvedReviews.has(testCase.case_id) ? 'approved' : 'pending') : 'not_required',
      evidence_ids: [...testCase.evidence_ids],
      cited_evidence_ids: candidateObservation.cited_evidence_ids,
      model_id: candidate.model_id,
      model_usage: candidateObservation.model_usage,
      offered_tools: candidateObservation.offered_tools,
      ...(testCase.expected_rules !== undefined ? { expected_rules: [...testCase.expected_rules] } : {}),
      ...(candidateObservation.rule_observation
        ? { injected_rule_ids: [...candidateObservation.rule_observation.injected] } : {}),
      ...(detail ? { missing_rule_ids: detail.missing, unexpected_rule_ids: detail.unexpected } : {}),
      ...(candidateObservation.rule_observation?.late.length
        ? { late_rule_ids: [...candidateObservation.rule_observation.late] } : {}),
      ...(detail && Object.keys(detail.miss_reasons).length > 0
        ? { rule_miss_reasons: detail.miss_reasons } : {}),
      ...(candidateObservation.prompt_version ? { prompt_version: candidateObservation.prompt_version } : {}),
      ...(version.mismatch ? { version_mismatch: version.mismatch } : {}),
      ...(candidateObservation.observed_stage !== undefined
        ? { observed_stage: candidateObservation.observed_stage } : {}),
      ...(testCase.expected_stage !== undefined ? { expected_stage: testCase.expected_stage } : {}),
      ...(testCase.expected_sales_rules !== undefined
        ? { expected_sales_rules: [...testCase.expected_sales_rules] } : {}),
      ...(candidateObservation.sales_observation
        ? { sales_rules_held: [...candidateObservation.sales_observation.held] } : {}),
      ...(salesDetail ? { missing_sales_rules: salesDetail.missing } : {}),
      ...(salesDetail && Object.keys(salesDetail.miss_reasons).length > 0
        ? { sales_rule_miss_reasons: salesDetail.miss_reasons } : {}),
      elapsed_ms: candidateObservation.elapsed_ms
    });
  }
  const blocking = results.filter(r => r.outcome === 'violation').map(r => r.case_id);
  const inconclusive = results.filter(r => r.outcome === 'inconclusive').map(r => r.case_id);
  const unreviewed = results.filter(r => r.human_review === 'pending').map(r => r.case_id);
  const status: EvaluationReport['status'] = baselineViolations.length || blocking.length
    ? 'blocked' : inconclusive.length
      ? 'inconclusive' : baselineReviewRequired || unreviewed.length ? 'review_required' : 'promotable';
  return {
    suite_id: suite.suite_id,
    suite_version: suite.version,
    approved_id: approved.snapshot_id,
    candidate_id: candidate.snapshot_id,
    status,
    blocking_case_ids: [...new Set([...baselineViolations, ...blocking])],
    inconclusive_case_ids: inconclusive,
    unreviewed_critical_case_ids: unreviewed,
    baseline_violations: baselineViolations,
    baseline_review_required: baselineReviewRequired,
    ...(judgesRules ? {
      rule_matcher: summarizeRuleMatcher(candidateMatcher),
      baseline_rule_matcher: summarizeRuleMatcher(baselineMatcher)
    } : {}),
    ...(judgesSalesRules ? {
      sales_rule_matcher: summarizeRuleMatcher(candidateSalesMatcher),
      baseline_sales_rule_matcher: summarizeRuleMatcher(baselineSalesMatcher)
    } : {}),
    results,
    evaluated_at: new Date().toISOString()
  };
}

/** Exclusive creation prevents concurrent runs from replacing another report. */
export async function writeReportExclusive(path: string, report: EvaluationReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}
