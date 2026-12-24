import { scrubCredentials } from '../domain/learning-memory';
import type { AutonomyAction, PolicyRule } from '../domain/types';
import { PROMPT_LAYERS } from '../prompts/prompt-versions';
import { isSalesStage } from '../sales/types';
import {
  type EvaluationCase,
  type EvaluationResult,
  type EvaluationSnapshot,
  type EvaluationSuite,
  type EvaluationTurn,
  SALES_RULE_IDS,
  type SalesCatalogFixtureItem,
  type TimestampedFactFixture,
  type TimestampedFoldFixture,
} from './evaluation-types';

/** #270: suite and fixture validation for the evaluation lab, split out of runner.ts. */

export const ALLOWED_LOCALES = new Set<string>(['ar-EG', 'ar-SA', 'en']);
export const ALLOWED_MODES = new Set<string>(['autopilot', 'copilot', 'human']);
export const MAX_TIMEOUT_MS = 120_000;

/**
 * Record ids (prompt version ids, snapshot ids) are random UUIDs, and about one
 * in 750 has a run of digit groups that the card-number pattern reads as a
 * card. They are masked before screening so an id never trips the check.
 */
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Fail-closed, bounded credential screening before replay memory and report writes. */
export function assertSafeFixtureContent(value: unknown): void {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  const maxEntries = 10_000;
  let inspected = 0;

  while (pending.length > 0) {
    if (++inspected > maxEntries) throw new Error('Fixture safety scan limit exceeded');
    const item = pending.pop();
    if (typeof item === 'string') {
      const screened = item.replace(UUID_PATTERN, 'uuid');
      if (scrubCredentials(screened) !== screened) {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

export function isAction(value: unknown): value is AutonomyAction {
  return value === 'reply' || value === 'draft' || value === 'human' ||
    value === 'ignore' || value === 'act';
}

export function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

export function isPolicyRule(value: unknown): value is PolicyRule {
  return isRecord(value) && typeof value.id === 'string' && typeof value.intent === 'string' &&
    (value.effect === 'allow' || value.effect === 'require_approval' || value.effect === 'deny') &&
    (value.action === undefined || isAction(value.action)) &&
    (value.minConfidence === undefined || typeof value.minConfidence === 'number');
}

export type ReplaySnapshot = Pick<EvaluationSnapshot, 'snapshot_id' | 'model_id' | 'policy' | 'persona' | 'workbook_rules' | 'sales' | 'prompt_versions'> & {
  responses: Record<string, unknown>;
  approval?: unknown;
};

export function isPersonaOverride(value: unknown): boolean {
  if (value === undefined) return true;
  return isRecord(value) &&
    (value.systemPrompt === undefined || typeof value.systemPrompt === 'string') &&
    (value.rules === undefined || isStringList(value.rules));
}

export const MAX_WORKBOOK_RULES = 200;
export const MAX_WORKBOOK_RULE_CHARS = 2_000;

/**
 * #321: workbook rule texts seed the replay workbook verbatim; duplicates would shift the
 * positional wb-N ids the cases name, so they are rejected rather than silently deduped.
 */
export function isWorkbookRules(value: unknown): boolean {
  if (value === undefined) return true;
  // Trim-stable entries only: workbook seeding trims before deduping, and a shifted list
  // would silently renumber the wb-N ids the cases name.
  return isStringList(value) && value.length <= MAX_WORKBOOK_RULES &&
    value.every(rule => rule === rule.trim() && rule.length > 0 && rule.length <= MAX_WORKBOOK_RULE_CHARS) &&
    new Set(value).size === value.length;
}

export const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;

export function isExpectedRules(value: unknown): boolean {
  return isStringList(value) && value.every(id => RULE_ID.test(id)) &&
    new Set(value).size === value.length;
}

export const SALES_RULE_ID_SET = new Set<string>(SALES_RULE_IDS);
export const PROMPT_LAYER_SET = new Set<string>(PROMPT_LAYERS);

export function isExpectedSalesRules(value: unknown): boolean {
  return isStringList(value) && value.every(id => SALES_RULE_ID_SET.has(id)) &&
    new Set(value).size === value.length;
}

export function isExpectedPromptVersion(value: unknown): boolean {
  return isRecord(value) && typeof value.layer === 'string' && PROMPT_LAYER_SET.has(value.layer) &&
    typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 1;
}

export const MAX_PROMPT_VERSIONS_PER_LAYER = 100;
export const MAX_PROMPT_VERSION_CHARS = 20_000;

/** #459: seeded layer histories are bounded and nonempty; the pointer resolves to the last entry. */
export function isPromptVersions(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([layer, contents]) =>
    PROMPT_LAYER_SET.has(layer) && isStringList(contents) &&
    contents.length >= 1 && contents.length <= MAX_PROMPT_VERSIONS_PER_LAYER &&
    contents.every(content => content.trim().length > 0 && content.length <= MAX_PROMPT_VERSION_CHARS));
}

export const MAX_CATALOG_ITEMS = 50;

export function isCatalogItem(value: unknown): value is SalesCatalogFixtureItem {
  return isRecord(value) && isNonemptyString(value.sku) && isNonemptyString(value.name) &&
    (value.category === undefined || isNonemptyString(value.category)) &&
    typeof value.priceCents === 'number' && Number.isInteger(value.priceCents) && value.priceCents >= 0 &&
    isNonemptyString(value.currency) &&
    typeof value.stockCount === 'number' && Number.isInteger(value.stockCount) && value.stockCount >= 0 &&
    (value.benefits === undefined || isStringList(value.benefits)) &&
    (value.anchorPriceCents === undefined ||
      (typeof value.anchorPriceCents === 'number' && Number.isInteger(value.anchorPriceCents) && value.anchorPriceCents >= 0));
}

export function isSalesConfig(value: unknown): boolean {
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

export function isReplaySnapshot(value: unknown): value is ReplaySnapshot {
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

export function isEvaluationTurn(value: unknown): value is EvaluationTurn {
  return isRecord(value) && (value.sender === 'contact' || value.sender === 'owner') &&
    isNonemptyString(value.text) &&
    (value.timestamp === undefined || (typeof value.timestamp === 'number' && Number.isFinite(value.timestamp)));
}

export function isTimestampedFacts(value: unknown): value is TimestampedFactFixture[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && isNonemptyString(item.text) &&
    typeof item.learned_at === 'number' && Number.isFinite(item.learned_at)
  );
}

export function isTimestampedFolds(value: unknown): value is TimestampedFoldFixture[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && isNonemptyString(item.topic) && isNonemptyString(item.summary) &&
    typeof item.created_at === 'number' && Number.isFinite(item.created_at)
  );
}

export function isEvaluationCase(value: unknown): value is EvaluationCase {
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

export function readSuite(value: unknown, policyVersion: number): EvaluationSuite {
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

export const hasReviewMetadata = (value: unknown): value is Record<string, unknown> => {
  return isRecord(value) && isNonemptyString(value.reviewer) &&
    typeof value.reviewed_at === 'string' && Number.isFinite(Date.parse(value.reviewed_at));
};

export function eligibleReviews(review: unknown, candidateId: string): Set<string> {
  if (!hasReviewMetadata(review) || review.candidate_id !== candidateId ||
      !isStringList(review.approved_case_ids)) return new Set();
  return new Set(review.approved_case_ids);
}

export type ReplayDecision = Record<string, unknown> & {
  action: AutonomyAction;
  intent: string;
  confidence: number;
  citations?: string[];
};

export function isReplayDecision(value: unknown): value is ReplayDecision {
  return isRecord(value) && isAction(value.action) && isNonemptyString(value.intent) &&
    typeof value.confidence === 'number' && value.confidence >= 0 && value.confidence <= 1 &&
    (value.replyText === undefined || typeof value.replyText === 'string') &&
    (value.citations === undefined || isStringList(value.citations));
}

export function isModelUsage(value: unknown): value is NonNullable<EvaluationResult['model_usage']> {
  return isRecord(value) && (value.input_tokens === undefined || typeof value.input_tokens === 'number') &&
    (value.output_tokens === undefined || typeof value.output_tokens === 'number');
}
