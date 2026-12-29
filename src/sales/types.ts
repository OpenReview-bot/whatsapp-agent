import type { DeliveryEstimateWindow } from './delivery-estimate';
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

/** Where a catalog row's truth comes from: typed by hand, synced from a feed, or pushed by a store. */
export type CatalogSource = 'manual' | 'feed' | 'store';

export function isCatalogSource(value: unknown): value is CatalogSource {
  return value === 'manual' || value === 'feed' || value === 'store';
}

/** Maximum product photos per catalog item; the first is the cover. */
export const MAX_CATALOG_IMAGES = 5;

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
  /** The id the external system (feed/store) knows this product by; sync matches on it. */
  externalId?: string;
  /** Up to MAX_CATALOG_IMAGES public https photo URLs; index 0 is the cover photo. */
  imageUrls?: string[];
  source?: CatalogSource;
  /** Feed source that owns this row when source is 'feed'; retirement is scoped to it. */
  feedSourceId?: string;
  /** When a feed/store sync last confirmed this row (epoch ms); absent for manual rows. */
  syncedAt?: number;
  /** Owner-approved spoken presentation script, sent as a voice note with recommendations. */
  presentationText?: string;
}

// --- Catalog feed sync (#464) -------------------------------------------

export type FeedFormat = 'json' | 'csv' | 'xml' | 'auto';

export function isFeedFormat(value: unknown): value is FeedFormat {
  return value === 'json' || value === 'csv' || value === 'xml' || value === 'auto';
}

/** Canonical feed fields a mapping can rename. */
export type FeedCanonicalField =
  | 'externalId' | 'sku' | 'name' | 'category' | 'price' | 'compareAtPrice'
  | 'currency' | 'stock' | 'benefits' | 'imageUrls' | 'active' | 'presentationText';

/** Maps a canonical field to the field/header/tag name the merchant's feed uses. */
export type FeedFieldMapping = Partial<Record<FeedCanonicalField, string>>;

export interface CatalogFeedSource {
  id: string;
  brandId: string;
  name: string;
  /** Remote feed URL fetched through the SSRF guard; absent for paste/upload-only sources. */
  url?: string;
  format: FeedFormat;
  mapping: FeedFieldMapping;
  /** Rows in another currency are rejected; the catalog never mixes currencies silently. */
  currency: string;
  /** Price moves beyond this percent are held for owner confirmation instead of applying. */
  priceSwingThresholdPct: number;
  /** Scheduled re-sync cadence; 0 disables scheduled sync for this source. */
  syncIntervalMinutes: number;
  enabled: boolean;
  lastSyncAt?: number;
  lastSyncStatus?: 'planned' | 'applied' | 'failed';
  createdAt: number;
  updatedAt: number;
}

export interface FeedRowRejection {
  rowIndex: number;
  externalId?: string;
  reason: string;
}

export interface FeedRowWarning {
  rowIndex: number;
  externalId?: string;
  reason: string;
}

export interface FeedPlanChange {
  sku: string;
  externalId: string;
  kind: 'added' | 'changed' | 'retired' | 'unchanged';
  before?: { priceCents: number; stockCount: number; name: string };
  after?: CatalogItem;
  /** Absolute price move in percent; null when the old price was 0 and the new one is not. */
  priceSwingPct?: number | null;
  /** True when the swing gate holds this change for owner confirmation. */
  swingHeld?: boolean;
  confirmationId?: string;
}

export interface FeedPlan {
  brandId: string;
  sourceId: string;
  generatedAt: number;
  totalRows: number;
  changes: FeedPlanChange[];
  rejections: FeedRowRejection[];
  warnings: FeedRowWarning[];
  summary: {
    added: number;
    changed: number;
    retired: number;
    unchanged: number;
    rejected: number;
    swingsHeld: number;
  };
}

export interface CatalogSyncRun {
  id: string;
  brandId: string;
  sourceId: string;
  startedAt: number;
  finishedAt?: number;
  status: 'planned' | 'applied' | 'failed';
  dryRun: boolean;
  summary: FeedPlan['summary'];
  heldSwings: string[];
  /** Bounded rejection evidence (first 50 rows) so the health panel can name failed items. */
  rejections?: FeedRowRejection[];
  error?: string;
}

export interface CatalogSyncHealth {
  sources: Array<{
    source: CatalogFeedSource;
    lastRun?: CatalogSyncRun;
    activeItems: number;
    retiredItems: number;
    staleItems: number;
  }>;
  totalStaleItems: number;
  totalRetiredItems: number;
}

// --- Store orders (#464) --------------------------------------------------

export type SalesOrderStatus = 'pending' | 'paid' | 'fulfilled' | 'shipped' | 'delivered' | 'cancelled' | 'refunded';

export function isSalesOrderStatus(value: unknown): value is SalesOrderStatus {
  return value === 'pending' || value === 'paid' || value === 'fulfilled' || value === 'shipped' ||
    value === 'delivered' || value === 'cancelled' || value === 'refunded';
}

export interface SalesOrderItem {
  sku?: string;
  name: string;
  qty: number;
  priceCents: number;
}

export interface SalesOrder {
  id: string;
  brandId: string;
  provider: string;
  externalId: string;
  /** #943: the number the store shows the customer (Shopify #1001), when it differs from the id. */
  orderNumber?: string;
  /** Matched WhatsApp chat; absent while the order is parked for triage. */
  chatId?: string;
  phone?: string;
  customerName?: string;
  status: SalesOrderStatus;
  totalCents: number;
  currency: string;
  items: SalesOrderItem[];
  parked: boolean;
  parkedReason?: string;
  paidAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** A store connection as the owner sees it; the webhook secret is never returned. */
export interface StoreConnection {
  id: string;
  brandId: string;
  provider: string;
  enabled: boolean;
  createdAt: number;
  /** #464: store API credentials are saved (write-only; the values are never returned). */
  apiCredentialsConfigured: boolean;
}

/** One store webhook delivery as the owner sees it: metadata only, never the payload. */
export interface StoreEventSummary {
  id: string;
  provider: string;
  eventId: string;
  eventType: string;
  status: 'pending' | 'processed' | 'ignored' | 'failed';
  /** Failure or ignore reason (e.g. an id-only delivery awaiting store API credentials). */
  error?: string;
  receivedAt: number;
  processedAt?: number;
}

export interface StoreEventCounts {
  byStatus: Record<'pending' | 'processed' | 'ignored' | 'failed', number>;
  /** Ignored id-only deliveries that need store API credentials to become orders. */
  idOnlyIgnored: number;
  lastEventAt?: number;
}

export interface OrderTimelineEntry {
  /** #944: cancellation_* entries come from the customer's cancellation request for the order. */
  kind: 'order_created' | 'payment_confirmed' | 'store_event' | 'order_updated' | 'cancellation_requested' | 'cancellation_approved' | 'cancellation_rejected';
  at: number;
  /** Store event type for store_event entries. */
  eventType?: string;
  status?: string;
  error?: string;
}

export interface OrderTimeline {
  order: SalesOrder;
  entries: OrderTimelineEntry[];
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

/**
 * #465 remainder: owner controls for routing at-risk radar hits to the
 * executive path. Disabled by default so upgrades stay quiet until the
 * owner opts in; the threshold compares against the radar severityScore.
 */
export interface RadarAlertSettings {
  enabled: boolean;
  /** Alert when a deal's radar severityScore reaches this value (0-30). */
  minSeverityScore: number;
  /** Minimum minutes between two alerts for the same deal (15-10080). */
  cooldownMinutes: number;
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
  radarAlerts: RadarAlertSettings;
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
  /** #943: the owner's delivery window in days; absent or null means no estimate is ever stated. */
  deliveryEstimateDays?: DeliveryEstimateWindow | null;
  updatedAt: number;
}

/**
 * #509 remainder: owner-visible warning that follow-ups cannot be scheduled
 * with the current playbook config. Derived from the stored config by
 * `resolveFollowUpConfigWarning`; never persisted.
 */
export interface SalesFollowUpConfigWarning {
  code: 'missing_template' | 'invalid_template';
  /** Machine-readable cause, aligned with the routing refusal reasons. */
  reason: 'no_followup_template' | 'invalid_followup_template';
  /** Owner-facing explanation of what is wrong and what to set. */
  message: string;
  field: 'followUpTemplate';
}

/** Playbook config as owner-facing surfaces see it: stored config plus its derived follow-up warning. */
export interface SalesPlaybookConfigView extends SalesPlaybookConfig {
  followUpConfigWarning: SalesFollowUpConfigWarning | null;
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
  /** #465 remainder: deals with an active executive radar alert right now. */
  radarAlertCount: number;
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
