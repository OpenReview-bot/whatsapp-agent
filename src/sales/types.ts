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
