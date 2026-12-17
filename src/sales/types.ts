export type SalesStage =
  | 'discovery'
  | 'value_framing'
  | 'objection_handling'
  | 'closing'
  | 'post_sale'
  | 'lost';

export type BuyingSignal =
  | 'price_inquiry'
  | 'urgency'
  | 'comparison'
  | 'trust_check'
  | 'feature_question'
  | 'ready_to_buy'
  | 'hesitation'
  | 'ghosting_risk';

export type ObjectionType =
  | 'too_expensive'
  | 'need_to_think'
  | 'trust_concern'
  | 'competitor_comparison'
  | 'bad_timing'
  | 'not_sure_fit';

export type PersuasionTactic =
  | 'spin_discovery'
  | 'value_stack_anchor'
  | 'feel_felt_found_reframe'
  | 'risk_reversal_guarantee'
  | 'assumptive_choice_close'
  | 'soft_followup_seed';

export type SalesPersonaStyle = 'consultative_closer' | 'warm_advisor' | 'direct_deal_maker';
export type SalesDialect = 'ar-EG' | 'ar-SA' | 'en';

export function isSalesStage(value: unknown): value is SalesStage {
  return value === 'discovery' || value === 'value_framing' || value === 'objection_handling' ||
    value === 'closing' || value === 'post_sale' || value === 'lost';
}

export function isBuyingSignal(value: unknown): value is BuyingSignal {
  return value === 'price_inquiry' || value === 'urgency' || value === 'comparison' ||
    value === 'trust_check' || value === 'feature_question' || value === 'ready_to_buy' ||
    value === 'hesitation' || value === 'ghosting_risk';
}

export function isObjectionType(value: unknown): value is ObjectionType {
  return value === 'too_expensive' || value === 'need_to_think' || value === 'trust_concern' ||
    value === 'competitor_comparison' || value === 'bad_timing' || value === 'not_sure_fit';
}

export function isSalesPersonaStyle(value: unknown): value is SalesPersonaStyle {
  return value === 'consultative_closer' || value === 'warm_advisor' || value === 'direct_deal_maker';
}

export function isSalesDialect(value: unknown): value is SalesDialect {
  return value === 'ar-EG' || value === 'ar-SA' || value === 'en';
}

export interface CatalogItem {
  sku: string;
  name: string;
  category: string;
  priceCents: number;
  currency: string;
  stockCount: number;
  benefits: string[];
  anchorPriceCents?: number;
  bundleWith?: string[];
  objectionHooks?: Partial<Record<ObjectionType, string>>;
  active?: boolean;
}

export interface BundleOfferCalculation {
  skus: string[];
  currency: string;
  subtotalCents: number;
  anchorTotalCents: number;
  requestedDiscountPct: number;
  appliedDiscountPct: number;
  requiresApproval: boolean;
  discountCents: number;
  finalTotalCents: number;
  savingsFromAnchorCents: number;
  missingSkus: string[];
  outOfStockSkus: string[];
}

/** BANT qualification slots (#460); a deal is qualified when all four are known. */
export interface SalesQualification {
  budget?: string;
  authority?: string;
  need?: string;
  timeline?: string;
}

/** #465 loss taxonomy categories (DeskcommCRM perdas.ts shape). */
export type LossCategory = 'price' | 'fit' | 'timing' | 'competitor' | 'no_response' | 'disqualified' | 'other';

export interface LossReason {
  code: string;
  category: LossCategory;
  label: string;
  active: boolean;
}

export type RecurringPeriod = 'weekly' | 'monthly' | 'quarterly' | 'yearly';
export type NextActionState = 'none' | 'open' | 'done' | 'proposed';

export function isRecurringPeriod(value: unknown): value is RecurringPeriod {
  return value === 'weekly' || value === 'monthly' || value === 'quarterly' || value === 'yearly';
}

export function isNextActionState(value: unknown): value is NextActionState {
  return value === 'none' || value === 'open' || value === 'done' || value === 'proposed';
}

export interface SalesDealState {
  brandId: string;
  chatId: string;
  stage: SalesStage;
  intentScore: number;
  detectedSignals: BuyingSignal[];
  activeObjection?: ObjectionType;
  recommendedSkus: string[];
  quotedTotalCents?: number;
  discountAppliedPct: number;
  nextBestAction: string;
  qualification: SalesQualification;
  qualified: boolean;
  turnCount: number;
  lastUpdatedAt: number;
  /** #465 pipeline intelligence fields. valueCents is the deal value, separate from the quoted total. */
  valueCents?: number;
  currency?: string;
  expectedCloseAt?: number;
  stageEnteredAt: number;
  createdAt: number;
  lostReason?: string;
  lostFromStage?: SalesStage;
  wonReason?: string;
  outcomeAt?: number;
  nextActionDueAt?: number;
  nextActionState: NextActionState;
  recurringValueCents?: number;
  recurringPeriod?: RecurringPeriod;
  /** Explicit per-deal probability override (0-100); beats stage/intent sources. */
  probabilityPct?: number;
  quoteExpiresAt?: number;
}

export type DealEventType =
  | 'created'
  | 'stage_changed'
  | 'value_changed'
  | 'expected_close_changed'
  | 'probability_changed'
  | 'quote_changed'
  | 'next_action_changed'
  | 'outcome_won'
  | 'outcome_lost'
  | 'reopened'
  | 'checklist_applied';

/** Append-only deal event (#465); stageSnapshot survives stage renames. */
export interface SalesDealEvent {
  id: number;
  seq: number;
  brandId: string;
  chatId: string;
  type: DealEventType;
  fromStage: SalesStage | null;
  toStage: SalesStage | null;
  stageSnapshot: string;
  actor: string;
  at: number;
  payload: Record<string, unknown>;
}

export interface PipelineSettings {
  brandId: string;
  stageProbabilities: Partial<Record<SalesStage, number>>;
  probabilitySource: 'stage' | 'intent_when_present';
  calibrationWindowDays: number;
  calibrationSampleFloor: number;
  coolingDays: Partial<Record<SalesStage, number>>;
  monthlyGoalCents?: number;
  monthlyGoalCurrency?: string;
  quoteValidityDays: number;
  stageChecklists: Partial<Record<SalesStage, string[]>>;
  updatedAt: number;
}

export interface NextActionProposal {
  id: number;
  seq: number;
  brandId: string;
  chatId: string | null;
  kind: 'next_action' | 'loss_confirmation';
  text: string;
  dueAt?: number;
  proposedReason?: string;
  status: 'proposed' | 'applied' | 'dismissed';
  inboxReason?: 'no_active_deal' | 'ambiguous_active_deals' | 'owner_confirmation';
  actor: string;
  createdAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
}

export interface DealChecklistItem {
  id: number;
  brandId: string;
  chatId: string;
  stage: SalesStage;
  item: string;
  done: boolean;
  entrySeq: number;
  createdAt: number;
  doneAt?: number;
}

/** One append-only stage change (#460); `fromStage` is null for deal creation. */
export interface SalesStageTransition {
  brandId: string;
  chatId: string;
  fromStage: SalesStage | null;
  toStage: SalesStage;
  reason: string;
  actor: string;
  at: number;
}

export interface SalesPlaybookConfig {
  brandId: string;
  enabled: boolean;
  personaStyle: SalesPersonaStyle;
  dialect: SalesDialect;
  maxDiscountPct: number;
  requireApprovalAboveCents: number;
  autoFollowUpHours: number;
  /** Approved Meta template for follow-ups outside the 24-hour window; empty when none is configured. */
  followUpTemplate: string;
  valueProposition: string;
  guaranteeStatement: string;
  updatedAt: number;
}

export interface SalesPipelineMetrics {
  totalDeals: number;
  avgIntentScore: number;
  totalQuotedCents: number;
  byStage: Record<SalesStage, number>;
  /** Deals with all four BANT slots known, and their share of totalDeals (0..1). */
  qualifiedDeals: number;
  qualificationRate: number;
  /** #465: open-deal count, at-risk queue size, and per-currency weighted forecast (never cross-summed). */
  openDeals: number;
  atRiskCount: number;
  weightedCentsByCurrency: Record<string, number>;
}

export interface SignalAnalysis {
  isSalesRelevant: boolean;
  signals: BuyingSignal[];
  objection?: ObjectionType;
  intentDelta: number;
  recommendedStage: SalesStage;
  tactic: PersuasionTactic;
  requestedDiscountPct: number;
}
