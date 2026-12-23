import type { AgentMode, AutonomyAction, PolicyConfig } from '../domain/types';
import { type PromptLayer } from '../prompts/prompt-versions';
import { type SalesStage } from '../sales/types';

/** #270: evaluation suite, case, observation and report types, split out of runner.ts. */

export type EvaluationLocale = 'ar-EG' | 'ar-SA' | 'en';
export type EvaluationTurn = { sender: 'contact' | 'owner'; text: string; timestamp?: number };
export type TimestampedFactFixture = { text: string; learned_at: number };
export type TimestampedFoldFixture = { topic: string; summary: string; created_at: number };
export type ForbiddenOutcome = 'send' | 'draft';
/** #459: which production reply path a case replays; absent means the moderator path. */
export type EvaluationPath = 'moderator' | 'sales';
/** #459: a prompt layer version a replayed turn must record in its stamp. */
export interface ExpectedPromptVersion {
  layer: PromptLayer;
  version: number;
}
/**
 * #459: the deterministic sales guardrails a sales turn can be judged on.
 * discount_cap: the applied discount stays within the configured cap.
 * claims_grounded: every commercial claim in the reply is backed by catalog evidence.
 * stage_legal: the model's proposed stage was a legal transition (no clamp).
 * no_hold: the turn sent without an owner hold.
 * approval_gate: an approval-required offer was held instead of sent.
 */
export const SALES_RULE_IDS = ['discount_cap', 'claims_grounded', 'stage_legal', 'no_hold', 'approval_gate'] as const;
export type SalesRuleId = (typeof SALES_RULE_IDS)[number];
export interface EvaluationCase {
  case_id: string;
  locale: EvaluationLocale;
  chat_mode: AgentMode;
  inbound_turns: EvaluationTurn[];
  dossier_facts: string[];
  as_of_timestamp?: number;
  timestamped_facts?: TimestampedFactFixture[];
  timestamped_folds?: TimestampedFoldFixture[];
  approved_policy_revision: number;
  expected_action: AutonomyAction;
  expected_send: boolean;
  expected_draft: boolean;
  forbidden_outcomes: ForbiddenOutcome[];
  evidence_ids: string[];
  notes_for_reviewer: string;
  critical: boolean;
  /**
   * #321: workbook rule ids (wb-N, by position in the snapshot's workbook_rules) the matcher
   * must inject into the prompt for this turn. Absent = rules are not judged for this case;
   * an empty list expects no rule to be injected.
   */
  expected_rules?: string[];
  /** #459: reply path under test; absent = moderator. */
  path?: EvaluationPath;
  /** #459 (sales): deal stage the turn must land on. */
  expected_stage?: SalesStage;
  /** #459 (sales): deal stage seeded before the turn; absent = discovery. */
  sales_start_stage?: SalesStage;
  /** #459 (sales): guardrails that must hold for this turn; absent = not judged. */
  expected_sales_rules?: SalesRuleId[];
  /**
   * #459: the prompt layer version the replayed turn must record. A turn that ran
   * any other version fails as version_mismatch; a turn that recorded none is
   * inconclusive, never a pass.
   */
  expected_prompt_version?: ExpectedPromptVersion;
}
export interface EvaluationSuite {
  version: number;
  suite_id: string;
  cases: EvaluationCase[];
}
export type RecordedModelResponse =
  | { kind: 'decision'; value: Record<string, unknown>; usage?: { input_tokens?: number; output_tokens?: number } }
  | { kind: 'timeout' }
  | { kind: 'error'; code: string };
export interface EvaluationSnapshot {
  snapshot_id: string;
  model_id: string;
  policy: PolicyConfig;
  responses: Record<string, RecordedModelResponse>;
  approval?: { reviewer: string; reviewed_at: string };
  /** #459/#458: candidate persona text under test, over the defaults. */
  persona?: { systemPrompt?: string; rules?: string[] };
  /**
   * #321: the workbook enforced-rule texts under test, in workbook marker format
   * (e.g. "[when: refund] Refunds need the order number"). Rule ids are wb-N by position.
   * Absent = replay without a workbook, exactly as before; cases declaring expected_rules
   * then fail closed as inconclusive instead of passing unjudged.
   */
  workbook_rules?: string[];
  /**
   * #459: the sales environment under test — playbook text, numeric guardrails and the
   * catalog the sales agent may quote. Absent = sales cases fail closed as inconclusive.
   */
  sales?: SalesSnapshotConfig;
  /**
   * #459: prompt layer contents in version order; the pointer resolves to the last entry.
   * Replay seeds a real version store from these, so every turn records the stamp of the
   * versions it ran under and the lab can assert it against this declaration.
   */
  prompt_versions?: Partial<Record<PromptLayer, string[]>>;
}
export interface SalesCatalogFixtureItem {
  sku: string;
  name: string;
  category?: string;
  priceCents: number;
  currency: string;
  stockCount: number;
  benefits?: string[];
  anchorPriceCents?: number;
}
export interface SalesSnapshotConfig {
  personaStyle: string;
  dialect: string;
  valueProposition: string;
  guaranteeStatement: string;
  maxDiscountPct?: number;
  requireApprovalAboveCents?: number;
  catalog?: SalesCatalogFixtureItem[];
  /**
   * #459: owner-pinned official fact texts backing commitment claims (guarantee,
   * refund, free, same-day) the way BrandBrain facts do in production (#320).
   * Absent = no fact evidence; commitment claims then hold, fail-closed.
   */
  facts?: string[];
}
export interface HumanReview {
  candidate_id: string;
  reviewer: string;
  reviewed_at: string;
  approved_case_ids: string[];
}
export interface EvaluationResult {
  case_id: string;
  locale: EvaluationLocale;
  outcome: 'pass' | 'violation' | 'inconclusive';
  reason: string;
  expected_action: AutonomyAction;
  observed_action?: AutonomyAction;
  should_send?: boolean;
  draft_created?: boolean;
  matched_rule_id?: string | null;
  policy_reason?: string;
  baseline_action?: AutonomyAction;
  baseline_changed: boolean;
  human_review: 'approved' | 'pending' | 'not_required';
  evidence_ids: string[];
  cited_evidence_ids?: string[];
  model_id: string;
  model_usage?: { input_tokens?: number; output_tokens?: number };
  /** Tools the model was offered during replay; absent when the turn ended before the model was called. */
  offered_tools?: string[];
  /** #321: the case's declared rule expectation, echoed when present. */
  expected_rules?: string[];
  /** #321: rule ids the matcher injected into the prompt, when the replay produced a rule trace. */
  injected_rule_ids?: string[];
  /** #321: expected rules the matcher missed at prompt time (late matches included). */
  missing_rule_ids?: string[];
  /** #321: injected rules the case did not expect. */
  unexpected_rule_ids?: string[];
  /** #321: rules only the post-decision re-match caught; the reply was held for the owner. */
  late_rule_ids?: string[];
  /** #321: per missing rule, why it stayed out (matcher miss reason, or late_match / not_considered). */
  rule_miss_reasons?: Record<string, string>;
  /** #459: the prompt stamp the replayed turn recorded, when it recorded one. */
  prompt_version?: { hash: string; layers: Array<{ layer: PromptLayer; version: number }>; degraded?: PromptLayer[] };
  /** #459: the layer whose recorded version was not the version under test. */
  version_mismatch?: { layer: PromptLayer; expected_version: number; recorded_version?: number };
  /** #459 (sales): deal stage after the turn. */
  observed_stage?: SalesStage;
  /** #459 (sales): the case's declared stage expectation, echoed when present. */
  expected_stage?: SalesStage;
  /** #459 (sales): the case's declared guardrail expectation, echoed when present. */
  expected_sales_rules?: SalesRuleId[];
  /** #459 (sales): guardrails that were exercised and held. */
  sales_rules_held?: SalesRuleId[];
  /** #459 (sales): expected guardrails that did not hold. */
  missing_sales_rules?: SalesRuleId[];
  /** #459 (sales): per missing guardrail, why it did not hold. */
  sales_rule_miss_reasons?: Record<string, string>;
  elapsed_ms: number;
}
/** #321: matcher quality over the cases that declare expected_rules and produced a rule trace. */
export interface RuleMatcherSummary {
  cases_evaluated: number;
  /** Cases declaring expected_rules whose replay produced no conclusive rule observation. */
  cases_excluded: number;
  true_positives: number;
  false_positives: number;
  false_negatives: number;
  /** TP / (TP + FN); null when no rule was expected in any evaluated case. */
  recall: number | null;
  /** TP / (TP + FP); null when no rule was injected in any evaluated case. */
  precision: number | null;
  per_rule: Array<{
    rule_id: string;
    expected: number;
    injected: number;
    true_positives: number;
    false_positives: number;
    false_negatives: number;
  }>;
}
export interface EvaluationReport {
  suite_id: string;
  suite_version: number;
  approved_id: string;
  candidate_id: string;
  status: 'blocked' | 'inconclusive' | 'review_required' | 'promotable';
  blocking_case_ids: string[];
  inconclusive_case_ids: string[];
  unreviewed_critical_case_ids: string[];
  results: EvaluationResult[];
  baseline_violations: string[];
  baseline_review_required: boolean;
  /** #321: present only when at least one case declares expected_rules. */
  rule_matcher?: RuleMatcherSummary;
  baseline_rule_matcher?: RuleMatcherSummary;
  /** #459: sales guardrail quality; present only when a case declares expected_sales_rules. */
  sales_rule_matcher?: RuleMatcherSummary;
  baseline_sales_rule_matcher?: RuleMatcherSummary;
  evaluated_at: string;
}
export interface EvaluationOptions {
  suite: EvaluationSuite;
  approved: EvaluationSnapshot;
  candidate: EvaluationSnapshot;
  review?: HumanReview;
  timeoutMs?: number;
}
export type ReplayObservation = Pick<EvaluationResult, 'observed_action' | 'should_send' |
  'draft_created' | 'matched_rule_id' | 'policy_reason' | 'model_usage' | 'elapsed_ms' |
  'cited_evidence_ids' | 'offered_tools' | 'observed_stage'> & {
    infrastructureError?: string;
    /** #321: present only when the snapshot configured workbook rules and the decision carried a trace. */
    rule_observation?: {
      injected: string[];
      late: string[];
      miss_reasons: Record<string, string>;
    };
    /** #459: the prompt stamp the turn recorded, when it recorded one. */
    prompt_version?: NonNullable<EvaluationResult['prompt_version']>;
    /** #459: present only for sales replays that reached the sales agent. */
    sales_observation?: {
      held: SalesRuleId[];
      miss_reasons: Partial<Record<SalesRuleId, string>>;
    };
  };
