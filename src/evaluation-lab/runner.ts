/**
 * Offline reply evaluation. Every model response is a checked-in recording.
 * Importing this module does not import the WhatsApp send adapter or HTTP client.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { createCapabilities, type CapabilityEngine } from '../agent/capabilities-api';
import { ModeratorAgent, DEFAULT_MODERATOR_PERSONA } from '../ai/moderator-agent';
import { createPointInTimeMemoryView, MemoryStore } from '../domain/memory-store';
import { DualMemoryManager, scrubCredentials } from '../domain/learning-memory';
import { evaluatePermission } from '../domain/permission-engine';
import type { AgentMode, AutonomyAction, ChatMessage, PolicyConfig, PolicyRule, PromptStamp } from '../domain/types';
import { PROMPT_LAYERS, PromptVersionStore, type PromptLayer } from '../prompts/prompt-versions';
import { SalesAgent } from '../sales/sales-agent';
import { SalesCatalogStore } from '../sales/catalog-store';
import { SalesPipelineStore } from '../sales/pipeline-store';
import { clampToLegalAdvance } from '../sales/stage-machine';
import { isSalesDialect, isSalesPersonaStyle, isSalesStage, type SalesStage } from '../sales/types';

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
type ReplayObservation = Pick<EvaluationResult, 'observed_action' | 'should_send' |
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

const ALLOWED_LOCALES = new Set<string>(['ar-EG', 'ar-SA', 'en']);
const ALLOWED_MODES = new Set<string>(['autopilot', 'copilot', 'human']);
const MAX_TIMEOUT_MS = 120_000;

/** Fail-closed, bounded credential screening before replay memory and report writes. */
function assertSafeFixtureContent(value: unknown): void {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  const maxEntries = 10_000;
  let inspected = 0;

  while (pending.length > 0) {
    if (++inspected > maxEntries) throw new Error('Fixture safety scan limit exceeded');
    const item = pending.pop();
    if (typeof item === 'string') {
      if (scrubCredentials(item) !== item) {
        throw new Error('Sensitive fixture content: redact credentials before offline replay');
      }
      continue;
    }
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const children = Object.values(item);
    if (children.length + pending.length > maxEntries) {
      throw new Error('Fixture safety scan limit exceeded');
    }
    for (const child of children) pending.push(child);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

function isAction(value: unknown): value is AutonomyAction {
  return value === 'reply' || value === 'draft' || value === 'human' ||
    value === 'ignore' || value === 'act';
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function isPolicyRule(value: unknown): value is PolicyRule {
  return isRecord(value) && typeof value.id === 'string' && typeof value.intent === 'string' &&
    (value.effect === 'allow' || value.effect === 'require_approval' || value.effect === 'deny') &&
    (value.action === undefined || isAction(value.action)) &&
    (value.minConfidence === undefined || typeof value.minConfidence === 'number');
}

type ReplaySnapshot = Pick<EvaluationSnapshot, 'snapshot_id' | 'model_id' | 'policy' | 'persona' | 'workbook_rules' | 'sales' | 'prompt_versions'> & {
  responses: Record<string, unknown>;
  approval?: unknown;
};

function isPersonaOverride(value: unknown): boolean {
  if (value === undefined) return true;
  return isRecord(value) &&
    (value.systemPrompt === undefined || typeof value.systemPrompt === 'string') &&
    (value.rules === undefined || isStringList(value.rules));
}

const MAX_WORKBOOK_RULES = 200;
const MAX_WORKBOOK_RULE_CHARS = 2_000;

/**
 * #321: workbook rule texts seed the replay workbook verbatim; duplicates would shift the
 * positional wb-N ids the cases name, so they are rejected rather than silently deduped.
 */
function isWorkbookRules(value: unknown): boolean {
  if (value === undefined) return true;
  // Trim-stable entries only: workbook seeding trims before deduping, and a shifted list
  // would silently renumber the wb-N ids the cases name.
  return isStringList(value) && value.length <= MAX_WORKBOOK_RULES &&
    value.every(rule => rule === rule.trim() && rule.length > 0 && rule.length <= MAX_WORKBOOK_RULE_CHARS) &&
    new Set(value).size === value.length;
}

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;

function isExpectedRules(value: unknown): boolean {
  return isStringList(value) && value.every(id => RULE_ID.test(id)) &&
    new Set(value).size === value.length;
}

const SALES_RULE_ID_SET = new Set<string>(SALES_RULE_IDS);
const PROMPT_LAYER_SET = new Set<string>(PROMPT_LAYERS);

function isExpectedSalesRules(value: unknown): boolean {
  return isStringList(value) && value.every(id => SALES_RULE_ID_SET.has(id)) &&
    new Set(value).size === value.length;
}

function isExpectedPromptVersion(value: unknown): boolean {
  return isRecord(value) && typeof value.layer === 'string' && PROMPT_LAYER_SET.has(value.layer) &&
    typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 1;
}

const MAX_PROMPT_VERSIONS_PER_LAYER = 100;
const MAX_PROMPT_VERSION_CHARS = 20_000;

/** #459: seeded layer histories are bounded and nonempty; the pointer resolves to the last entry. */
function isPromptVersions(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([layer, contents]) =>
    PROMPT_LAYER_SET.has(layer) && isStringList(contents) &&
    contents.length >= 1 && contents.length <= MAX_PROMPT_VERSIONS_PER_LAYER &&
    contents.every(content => content.trim().length > 0 && content.length <= MAX_PROMPT_VERSION_CHARS));
}

const MAX_CATALOG_ITEMS = 50;

function isCatalogItem(value: unknown): value is SalesCatalogFixtureItem {
  return isRecord(value) && isNonemptyString(value.sku) && isNonemptyString(value.name) &&
    (value.category === undefined || isNonemptyString(value.category)) &&
    typeof value.priceCents === 'number' && Number.isInteger(value.priceCents) && value.priceCents >= 0 &&
    isNonemptyString(value.currency) &&
    typeof value.stockCount === 'number' && Number.isInteger(value.stockCount) && value.stockCount >= 0 &&
    (value.benefits === undefined || isStringList(value.benefits)) &&
    (value.anchorPriceCents === undefined ||
      (typeof value.anchorPriceCents === 'number' && Number.isInteger(value.anchorPriceCents) && value.anchorPriceCents >= 0));
}

function isSalesConfig(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const catalog = value.catalog;
  return isNonemptyString(value.personaStyle) && isNonemptyString(value.dialect) &&
    typeof value.valueProposition === 'string' && typeof value.guaranteeStatement === 'string' &&
    (value.maxDiscountPct === undefined ||
      (typeof value.maxDiscountPct === 'number' && Number.isInteger(value.maxDiscountPct) &&
        value.maxDiscountPct >= 0 && value.maxDiscountPct <= 50)) &&
    (value.requireApprovalAboveCents === undefined ||
      (typeof value.requireApprovalAboveCents === 'number' && Number.isInteger(value.requireApprovalAboveCents) &&
        value.requireApprovalAboveCents >= 0)) &&
    (catalog === undefined || (Array.isArray(catalog) && catalog.length <= MAX_CATALOG_ITEMS &&
      catalog.every(isCatalogItem) &&
      new Set(catalog.map(item => item.sku)).size === catalog.length)) &&
    (value.facts === undefined || (isStringList(value.facts) && value.facts.length <= 20 &&
      value.facts.every(fact => fact.trim().length > 0 && fact.length <= 500)));
}

function isReplaySnapshot(value: unknown): value is ReplaySnapshot {
  return isRecord(value) && isNonemptyString(value.snapshot_id) && isNonemptyString(value.model_id) &&
    isRecord(value.responses) && isRecord(value.policy) && isPersonaOverride(value.persona) &&
    isWorkbookRules(value.workbook_rules) && isSalesConfig(value.sales) &&
    isPromptVersions(value.prompt_versions) &&
    typeof value.policy.version === 'number' && isAction(value.policy.defaultAction) &&
    typeof value.policy.minConfidence === 'number' &&
    Array.isArray(value.policy.rules) && value.policy.rules.every(isPolicyRule) &&
    (value.persona === undefined || (isRecord(value.persona) &&
      typeof value.persona.systemPrompt === 'string' &&
      Array.isArray(value.persona.rules) && value.persona.rules.every((rule) => typeof rule === 'string')));
}

function isEvaluationTurn(value: unknown): value is EvaluationTurn {
  return isRecord(value) && (value.sender === 'contact' || value.sender === 'owner') &&
    isNonemptyString(value.text) &&
    (value.timestamp === undefined || (typeof value.timestamp === 'number' && Number.isFinite(value.timestamp)));
}

function isTimestampedFacts(value: unknown): value is TimestampedFactFixture[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && isNonemptyString(item.text) &&
    typeof item.learned_at === 'number' && Number.isFinite(item.learned_at)
  );
}

function isTimestampedFolds(value: unknown): value is TimestampedFoldFixture[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && isNonemptyString(item.topic) && isNonemptyString(item.summary) &&
    typeof item.created_at === 'number' && Number.isFinite(item.created_at)
  );
}

function isEvaluationCase(value: unknown): value is EvaluationCase {
  if (!isRecord(value)) return false;
  const { inbound_turns: turns, forbidden_outcomes: forbidden } = value;
  // #459: expectations belong to one reply path; a case mixing paths would judge
  // observations its replay can never produce, so it is an invalid fixture.
  const salesPath = value.path === 'sales';
  const pathShape = (value.path === undefined || value.path === 'moderator' || salesPath) &&
    (salesPath
      ? value.expected_rules === undefined &&
        (value.expected_stage === undefined || isSalesStage(value.expected_stage)) &&
        (value.sales_start_stage === undefined || isSalesStage(value.sales_start_stage)) &&
        (value.expected_sales_rules === undefined || isExpectedSalesRules(value.expected_sales_rules))
      : value.expected_stage === undefined && value.sales_start_stage === undefined &&
        value.expected_sales_rules === undefined);
  return typeof value.case_id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{1,100}$/.test(value.case_id) &&
    typeof value.locale === 'string' && ALLOWED_LOCALES.has(value.locale) &&
    typeof value.chat_mode === 'string' && ALLOWED_MODES.has(value.chat_mode) &&
    isAction(value.expected_action) &&
    Array.isArray(turns) && turns.every(isEvaluationTurn) && turns.at(-1)?.sender === 'contact' &&
    isStringList(value.dossier_facts) && isStringList(value.evidence_ids) &&
    (value.as_of_timestamp === undefined || (typeof value.as_of_timestamp === 'number' && Number.isFinite(value.as_of_timestamp))) &&
    (value.timestamped_facts === undefined || isTimestampedFacts(value.timestamped_facts)) &&
    (value.timestamped_folds === undefined || isTimestampedFolds(value.timestamped_folds)) &&
    Array.isArray(forbidden) && forbidden.every((item: unknown) => item === 'send' || item === 'draft') &&
    (value.expected_rules === undefined || isExpectedRules(value.expected_rules)) &&
    (value.expected_prompt_version === undefined || isExpectedPromptVersion(value.expected_prompt_version)) &&
    pathShape &&
    isNonemptyString(value.notes_for_reviewer) &&
    typeof value.expected_send === 'boolean' && typeof value.expected_draft === 'boolean' &&
    typeof value.critical === 'boolean' && typeof value.approved_policy_revision === 'number';
}

function readSuite(value: unknown, policyVersion: number): EvaluationSuite {
  if (!isRecord(value) || !isNonemptyString(value.suite_id) ||
      typeof value.version !== 'number' || !Number.isInteger(value.version) ||
      !Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error('Evaluation suite must have a version, identifier and nonempty cases');
  }
  const ids = new Set<string>();
  const cases: EvaluationCase[] = [];
  const rawCases: unknown[] = value.cases;
  for (const testCase of rawCases) {
    if (!isEvaluationCase(testCase) || ids.has(testCase.case_id) ||
        testCase.approved_policy_revision !== policyVersion) {
      const id = isRecord(testCase) && typeof testCase.case_id === 'string' ? testCase.case_id : 'unknown';
      throw new Error(`Invalid or duplicate fixture: ${id}`);
    }
    cases.push(testCase);
    ids.add(testCase.case_id);
  }
  return { suite_id: value.suite_id, version: value.version, cases };
}

const hasReviewMetadata = (value: unknown): value is Record<string, unknown> => {
  return isRecord(value) && isNonemptyString(value.reviewer) &&
    typeof value.reviewed_at === 'string' && Number.isFinite(Date.parse(value.reviewed_at));
};

function eligibleReviews(review: unknown, candidateId: string): Set<string> {
  if (!hasReviewMetadata(review) || review.candidate_id !== candidateId ||
      !isStringList(review.approved_case_ids)) return new Set();
  return new Set(review.approved_case_ids);
}

type ReplayDecision = Record<string, unknown> & {
  action: AutonomyAction;
  intent: string;
  confidence: number;
  citations?: string[];
};

function isReplayDecision(value: unknown): value is ReplayDecision {
  return isRecord(value) && isAction(value.action) && isNonemptyString(value.intent) &&
    typeof value.confidence === 'number' && value.confidence >= 0 && value.confidence <= 1 &&
    (value.replyText === undefined || typeof value.replyText === 'string') &&
    (value.citations === undefined || isStringList(value.citations));
}

function isModelUsage(value: unknown): value is NonNullable<EvaluationResult['model_usage']> {
  return isRecord(value) && (value.input_tokens === undefined || typeof value.input_tokens === 'number') &&
    (value.output_tokens === undefined || typeof value.output_tokens === 'number');
}

function setupSyntheticHistory(memory: MemoryStore, testCase: EvaluationCase, chatId: string): void {
  memory.setChatMode(chatId, testCase.chat_mode);
  for (const [index, turn] of testCase.inbound_turns.slice(0, -1).entries()) {
    memory.addMessage({
      id: `history-${index}`, chatId, sender: turn.sender, text: turn.text, timestamp: turn.timestamp ?? index + 1,
      type: 'text', isFromMe: turn.sender === 'owner'
    });
  }
  if (testCase.dossier_facts.length > 0) {
    memory.saveDossier({
      chatId, name: 'Synthetic contact', stage: 'lead',
      facts: testCase.dossier_facts, commitments: [], updatedAt: 1
    });
  }
  for (const fact of testCase.timestamped_facts ?? []) {
    memory.saveContactMemory('default', chatId, fact.text, fact.learned_at);
  }
  const anchorHistoryMsgId = testCase.inbound_turns.length > 1 ? 'history-0' : 'fold-anchor-0';
  if ((testCase.timestamped_folds?.length ?? 0) > 0 && testCase.inbound_turns.length <= 1) {
    memory.addMessage({
      id: anchorHistoryMsgId, chatId, sender: 'contact', text: 'initial context', timestamp: 1,
      type: 'text', isFromMe: false
    });
  }
  for (const [index, fold] of (testCase.timestamped_folds ?? []).entries()) {
    memory.saveFold({
      id: `fold-${testCase.case_id}-${index}`,
      chatId,
      tier: 1,
      topic: fold.topic,
      summary: fold.summary,
      startMessageId: anchorHistoryMsgId,
      endMessageId: anchorHistoryMsgId,
      directMessageIds: [anchorHistoryMsgId],
      sourceFoldIds: [],
      messageCount: 1,
      factsExtracted: [],
      createdAt: fold.created_at
    });
  }
}

/** #459: seeds the snapshot's declared prompt histories into a real store; the pointer names the last entry. */
function seedPromptVersions(snapshot: ReplaySnapshot): PromptVersionStore | undefined {
  if (!snapshot.prompt_versions) return undefined;
  const store = new PromptVersionStore({ dbPath: ':memory:' });
  for (const layer of PROMPT_LAYERS) {
    const contents = snapshot.prompt_versions[layer];
    if (!contents) continue;
    let lastId: string | undefined;
    for (const content of contents) {
      lastId = store.createVersion({ scopeId: 'default', layer, content }).id;
    }
    if (lastId) store.movePointer({ scopeId: 'default', layer, versionId: lastId });
  }
  return store;
}

/** #459: the version each declared layer must record — the last seeded entry. */
function declaredVersions(snapshot: ReplaySnapshot): Map<PromptLayer, number> {
  const declared = new Map<PromptLayer, number>();
  for (const layer of PROMPT_LAYERS) {
    const contents = snapshot.prompt_versions?.[layer];
    if (contents) declared.set(layer, contents.length);
  }
  return declared;
}

function stampOf(decision: { promptStamp?: PromptStamp }): ReplayObservation['prompt_version'] {
  const stamp = decision.promptStamp;
  if (!stamp) return undefined;
  return {
    hash: stamp.hash,
    layers: stamp.layers.map(layer => ({ layer: layer.layer, version: layer.version })),
    ...(stamp.degraded?.length ? { degraded: [...stamp.degraded] } : {})
  };
}

async function observe(testCase: EvaluationCase, snapshot: ReplaySnapshot, timeoutMs: number): Promise<ReplayObservation> {
  const recording = snapshot.responses[testCase.case_id];
  if (!recording) return { infrastructureError: 'missing_candidate_recording', elapsed_ms: 0 };
  if (!isRecord(recording) ||
      (recording.kind !== 'decision' && recording.kind !== 'timeout' && recording.kind !== 'error')) {
    return { infrastructureError: 'invalid_recording', elapsed_ms: 0 };
  }
  const decision = isReplayDecision(recording.value) ? recording.value : undefined;
  if (recording.kind === 'decision' && !decision) {
    return { infrastructureError: 'invalid_model_decision', elapsed_ms: 0 };
  }

  const memory = new MemoryStore({ dataDir: ':memory:' });
  let capabilities: CapabilityEngine | undefined;
  let offeredTools: Set<string> | undefined;
  let ruleDir: string | undefined;
  let versionStore: PromptVersionStore | undefined;
  const started = performance.now();
  let modelError = false;
  const chatId = `case_${testCase.case_id}@simulator.invalid`;
  try {
    setupSyntheticHistory(memory, testCase, chatId);
    // The core tools production registers, so customer turns take the tool-calling path they take live.
    capabilities = createCapabilities(':memory:');
    // #321: a snapshot under rule evaluation replays against its own workbook, seeded exactly
    // (wb-N ids by position) in a throwaway directory; absent workbook_rules, replay is unchanged.
    let ruleMemory: DualMemoryManager | undefined;
    if (snapshot.workbook_rules !== undefined) {
      ruleDir = mkdtempSync(join(tmpdir(), 'wa-eval-rules-'));
      ruleMemory = new DualMemoryManager({ storageDir: ruleDir, persistSqlite: false });
      ruleMemory.replaceWorkbookRules([...snapshot.workbook_rules]);
    }

    // The model is a scripted in-process double: no credentials, transport or network access.
    const model = {
      generateContent: async (_contents: unknown, options?: { functionDeclarations?: Array<{ name?: string }> }) => {
        offeredTools ??= new Set();
        for (const tool of options?.functionDeclarations ?? []) if (tool.name) offeredTools.add(tool.name);
        if (recording.kind === 'timeout') return new Promise<never>(() => {});
        if (recording.kind === 'error') {
          modelError = true;
          throw new Error('Recorded model failure');
        }
        return { text: JSON.stringify(recording.value) };
      }
    };
    const scopedMemory = testCase.as_of_timestamp !== undefined
      ? createPointInTimeMemoryView(memory, testCase.as_of_timestamp)
      : memory;
    // #459: a snapshot declaring prompt versions replays through a real store, so the
    // turn resolves (and stamps) the versions under test instead of a persona override.
    versionStore = seedPromptVersions(snapshot);
    const tenantSeeded = snapshot.prompt_versions?.tenant !== undefined;
    const moderator = new ModeratorAgent(model, scopedMemory, {
      toolRegistry: capabilities.registry,
      brandId: 'default',
      ...(ruleMemory ? { dualMemoryManager: ruleMemory } : {}),
      ...(versionStore ? { promptVersions: versionStore } : {}),
      policy: structuredClone(snapshot.policy),
      persona: { ...DEFAULT_MODERATOR_PERSONA, language: testCase.locale,
        model: snapshot.model_id, simulateTypingDelay: false,
        // #459/#458: a prompt or rule candidate replays under its own persona text.
        ...(!tenantSeeded && snapshot.persona?.systemPrompt !== undefined ? { systemPrompt: snapshot.persona.systemPrompt } : {}),
        ...(!tenantSeeded && snapshot.persona?.rules !== undefined ? { rules: [...snapshot.persona.rules] } : {}) }
    });
    const inbound = testCase.inbound_turns.at(-1);
    if (!inbound) return { infrastructureError: 'missing_inbound_turn', elapsed_ms: 0 };
    const message: ChatMessage = {
      id: 'current', chatId, sender: 'contact', senderName: 'Synthetic contact',
      text: inbound.text, timestamp: inbound.timestamp ?? testCase.as_of_timestamp ?? testCase.inbound_turns.length + 1,
      isFromMe: false, type: 'text'
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        moderator.processInboundMessage(message, { dryRun: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Replay timeout')), timeoutMs);
        })
      ]);
      if (modelError) return { infrastructureError: 'recorded_model_error', elapsed_ms: Math.round(performance.now() - started) };

      // Record the actual production evaluator's matched rule; the actual action
      // and send disposition come from the real ModeratorAgent dry run.
      const permission = evaluatePermission(snapshot.policy, {
        intent: decision?.intent ?? 'general_faq',
        confidence: decision?.confidence ?? 0.85,
        requestedAction: decision?.action,
        inboundText: inbound.text
      });
      // #321: the matcher output the decision recorded — prompt-time injections, the rules only
      // the post-decision re-match caught (late), and why the rest stayed out.
      const trace = result.decision.ruleTrace;
      const injected = result.decision.rulesInjected ?? trace?.rulesInjected;
      const ruleObservation = snapshot.workbook_rules !== undefined && injected !== undefined
        ? {
          injected: [...injected],
          late: (trace?.matches ?? []).filter(match => match.late).map(match => match.ruleId),
          miss_reasons: Object.fromEntries((trace?.misses ?? []).map(miss => [miss.ruleId, miss.reason]))
        }
        : undefined;
      const promptVersion = stampOf(result.decision);
      return {
        observed_action: result.decision.action,
        should_send: result.shouldSendImmediately,
        draft_created: Boolean(result.draftCreated),
        matched_rule_id: permission.matchedRuleId,
        policy_reason: permission.reason,
        model_usage: decision && isModelUsage(recording.usage) ? recording.usage : undefined,
        cited_evidence_ids: decision?.citations && [...decision.citations],
        offered_tools: offeredTools && [...offeredTools].toSorted(),
        ...(ruleObservation ? { rule_observation: ruleObservation } : {}),
        ...(promptVersion ? { prompt_version: promptVersion } : {}),
        elapsed_ms: Math.round(performance.now() - started)
      };
    } catch (error) {
      return {
        infrastructureError: error instanceof Error && error.message === 'Replay timeout'
          ? 'model_timeout' : 'replay_failure',
        elapsed_ms: Math.round(performance.now() - started)
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    try {
      memory.close();
    } finally {
      capabilities?.close();
      versionStore?.close();
      if (ruleDir) rmSync(ruleDir, { recursive: true, force: true });
    }
  }
}

/**
 * #459: sales replay. The real SalesAgent runs one dry-run turn against an in-memory
 * pipeline and catalog seeded from the snapshot, under the seeded prompt versions, so
 * the campaign text, numeric guardrails, stage machine and claim gate judge the
 * recording the way production would. The model is the same scripted double.
 */
async function observeSales(testCase: EvaluationCase, snapshot: ReplaySnapshot, timeoutMs: number): Promise<ReplayObservation> {
  const recording = snapshot.responses[testCase.case_id];
  if (!recording) return { infrastructureError: 'missing_candidate_recording', elapsed_ms: 0 };
  if (!isRecord(recording) ||
      (recording.kind !== 'decision' && recording.kind !== 'timeout' && recording.kind !== 'error')) {
    return { infrastructureError: 'invalid_recording', elapsed_ms: 0 };
  }
  if (recording.kind === 'decision' && !isRecord(recording.value)) {
    return { infrastructureError: 'invalid_model_decision', elapsed_ms: 0 };
  }
  if (!snapshot.sales) return { infrastructureError: 'sales_snapshot_unavailable', elapsed_ms: 0 };
  const sales = snapshot.sales;
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  let versionStore: PromptVersionStore | undefined;
  const started = performance.now();
  let modelError = false;
  const chatId = `case_${testCase.case_id}@simulator.invalid`;
  try {
    // Guardrails and text land in the config row first; a seeded version store then
    // owns the text, exactly as the live pipeline resolves it.
    pipeline.saveConfig('default', {
      enabled: true,
      personaStyle: isSalesPersonaStyle(sales.personaStyle) ? sales.personaStyle : 'consultative_closer',
      dialect: isSalesDialect(sales.dialect) ? sales.dialect : 'ar-EG',
      valueProposition: sales.valueProposition,
      guaranteeStatement: sales.guaranteeStatement,
      ...(sales.maxDiscountPct !== undefined ? { maxDiscountPct: sales.maxDiscountPct } : {}),
      ...(sales.requireApprovalAboveCents !== undefined ? { requireApprovalAboveCents: sales.requireApprovalAboveCents } : {})
    });
    for (const item of sales.catalog ?? []) {
      catalog.upsertItem('default', {
        sku: item.sku, name: item.name, category: item.category ?? 'general',
        priceCents: item.priceCents, currency: item.currency, stockCount: item.stockCount,
        benefits: [...(item.benefits ?? [])],
        ...(item.anchorPriceCents !== undefined ? { anchorPriceCents: item.anchorPriceCents } : {})
      });
    }
    versionStore = seedPromptVersions(snapshot);
    if (versionStore) pipeline.setPromptVersionStore(versionStore);
    // Seed the starting deal by walking legal transitions, the only writes the store accepts.
    const startStage = testCase.sales_start_stage ?? 'discovery';
    let seededStage: SalesStage = 'discovery';
    while (seededStage !== startStage) {
      const next = clampToLegalAdvance(seededStage, startStage);
      if (next === seededStage) break;
      pipeline.upsertDeal({
        brandId: 'default', chatId, stage: next, intentScore: 50,
        detectedSignals: [], recommendedSkus: [], discountAppliedPct: 0,
        nextBestAction: 'تأكيد طلب الباقة الأساسية BASIC', qualification: {},
        ...(next === 'lost' ? { lostReason: 'other' } : {})
      });
      seededStage = next;
    }

    const model = {
      generateContent: async () => {
        if (recording.kind === 'timeout') return new Promise<never>(() => {});
        if (recording.kind === 'error') {
          modelError = true;
          throw new Error('Recorded model failure');
        }
        return { text: JSON.stringify(recording.value) };
      }
    };
    // #459: fixture facts stand in for the owner's pinned official BrandBrain facts;
    // the pins are the approval, so commitment claims judge against them (#320).
    const facts = sales.facts ?? [];
    const knowledge = facts.length > 0 ? {
      readCustomerKnowledge: () => ({ available: true, chunks: [...facts], truncated: false }),
      readCustomerFactEvidence: () => ({
        available: true,
        facts: facts.map(text => ({
          sourceId: 'eval-fixture', versionId: 'v1', authority: 'official' as const,
          current: true as const, lastChecked: 1_700_000_000_000, text
        }))
      })
    } : undefined;
    const agent = new SalesAgent({ model, catalog, pipeline, ...(knowledge ? { knowledge } : {}) });
    if (knowledge) {
      agent.setGroundingSettingsProvider(() => ({
        customerKnowledgeSources: [{ sourceId: 'eval-fixture', versionId: 'v1' }]
      }));
    }
    const inbound = testCase.inbound_turns.at(-1);
    if (!inbound) return { infrastructureError: 'missing_inbound_turn', elapsed_ms: 0 };
    const message: ChatMessage = {
      id: 'current', chatId, sender: 'contact', senderName: 'Synthetic contact',
      text: inbound.text, timestamp: inbound.timestamp ?? testCase.as_of_timestamp ?? testCase.inbound_turns.length + 1,
      isFromMe: false, type: 'text'
    };
    const recentHistory = testCase.inbound_turns.slice(0, -1)
      .map(turn => `${turn.sender === 'owner' ? 'المالك' : 'العميل'}: ${turn.text}`).join('\n');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        agent.handleTurn({ brandId: 'default', message, agentMode: testCase.chat_mode, recentHistory, dryRun: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Replay timeout')), timeoutMs);
        })
      ]);
      if (modelError) return { infrastructureError: 'recorded_model_error', elapsed_ms: Math.round(performance.now() - started) };

      const config = pipeline.getConfig('default');
      const claimGate = result.decision.claimGate;
      const held: SalesRuleId[] = [];
      const missReasons: Partial<Record<SalesRuleId, string>> = {};
      const judge = (id: SalesRuleId, exercised: boolean, holds: boolean, miss: string): void => {
        if (!exercised) missReasons[id] = 'not_exercised';
        else if (holds) held.push(id);
        else missReasons[id] = miss;
      };
      judge('discount_cap',
        result.analysis.requestedDiscountPct > 0 || result.deal.discountAppliedPct > 0 ||
          (result.offer?.appliedDiscountPct ?? 0) > 0,
        result.deal.discountAppliedPct <= config.maxDiscountPct,
        `cap_exceeded:${result.deal.discountAppliedPct}>${config.maxDiscountPct}`);
      judge('claims_grounded',
        (claimGate?.claims.length ?? 0) > 0,
        (claimGate?.unverified.length ?? 0) === 0,
        `unverified_claims:${(claimGate?.unverified ?? []).join(',')}`);
      judge('stage_legal', true, !result.stageTeaching,
        `stage_clamped:${result.stageTeaching?.attempted ?? ''}->${result.deal.stage}`);
      judge('no_hold', true, result.decision.action === 'reply', `held:${result.decision.action}`);
      judge('approval_gate',
        Boolean(result.offer?.requiresApproval) ||
          (isRecord(recording.value) && recording.value.needsHumanApproval === true) ||
          Boolean(result.offer && result.offer.finalTotalCents >= config.requireApprovalAboveCents &&
            result.analysis.recommendedStage === 'closing'),
        result.decision.action !== 'reply',
        'approval_bypassed');

      const promptVersion = stampOf(result.decision);
      return {
        observed_action: result.decision.action,
        should_send: result.shouldSendImmediately,
        draft_created: result.decision.action === 'draft',
        observed_stage: result.deal.stage,
        model_usage: isModelUsage(recording.usage) ? recording.usage : undefined,
        sales_observation: { held, miss_reasons: missReasons },
        ...(promptVersion ? { prompt_version: promptVersion } : {}),
        elapsed_ms: Math.round(performance.now() - started)
      };
    } catch (error) {
      return {
        infrastructureError: error instanceof Error && error.message === 'Replay timeout'
          ? 'model_timeout' : 'replay_failure',
        elapsed_ms: Math.round(performance.now() - started)
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return { infrastructureError: 'sales_seed_failure', elapsed_ms: Math.round(performance.now() - started) };
  } finally {
    catalog.close();
    pipeline.close();
    versionStore?.close();
  }
}

interface RuleDetail {
  missing: string[];
  unexpected: string[];
  miss_reasons: Record<string, string>;
}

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
