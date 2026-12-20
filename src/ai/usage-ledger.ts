const MAX_USAGE_RECORDS = 10_000;

const MODEL_PRICE_PER_1M_MICRO_USD: Readonly<Record<string, { input: number; output: number }>> = {
  'gemini-2.5-flash': { input: 150_000, output: 600_000 },
  'gemini-2.5-pro': { input: 1_250_000, output: 10_000_000 },
  'gemini-2.0-flash': { input: 100_000, output: 400_000 },
  'gpt-4o-mini': { input: 150_000, output: 600_000 },
  'gpt-4o': { input: 2_500_000, output: 10_000_000 },
  'claude-3-7-sonnet': { input: 3_000_000, output: 15_000_000 },
  'llama-3.3-70b-versatile': { input: 590_000, output: 790_000 },
  'rules-v1': { input: 0, output: 0 },
};

const DEFAULT_RATE = { input: 200_000, output: 800_000 };

export type BillingType = 'api' | 'subscription' | 'local';
export type AccountingStatus = 'recorded' | 'pending' | 'failed';
export type UnpricedUsagePolicy = 'warn' | 'block';
/**
 * #459: whether the entry's token counts are the provider's own numbers.
 * `reported` = both counts came from the provider (a reported 0 is a real
 * zero); `partial` = only one count was reported; `unknown` = neither was.
 * Unreported counts are null, never 0, so an unknown can never be read as
 * a free turn.
 */
export type TokenUsageStatus = 'reported' | 'partial' | 'unknown';

export interface AiUsageRecord {
  id: string;
  accountId: string;
  provider: string;
  model: string;
  billingType: BillingType;
  /** Provider-reported prompt tokens; null when the provider did not report them. */
  promptTokens: number | null;
  /** Provider-reported completion tokens; null when the provider did not report them. */
  completionTokens: number | null;
  tokenUsage: TokenUsageStatus;
  costMicroUsd: number;
  accountingStatus: AccountingStatus;
  accountingAttempts: number;
  accountingLastError?: string;
  executionDeliveryId?: string;
  createdAt: number;
  /** #459: the composed prompt hash of the turn this entry paid for. */
  promptHash?: string;
  /** #459: the prompt version ids (per layer) pinned at that turn's start. */
  promptVersionIds?: string[];
}

export interface AiUsageSummary {
  totalRequests: number;
  /** Sum of reported prompt tokens only; unreported counts never enter the total. */
  totalPromptTokens: number;
  /** Sum of reported completion tokens only; unreported counts never enter the total. */
  totalCompletionTokens: number;
  /** Entries whose provider reported neither count; their cost is unknown, not zero. */
  unknownUsageRequests: number;
  /** Entries whose provider reported only one count; their cost is unknown, not zero. */
  partialUsageRequests: number;
  totalMicroUsd: number;
  totalUsd: string;
  byModel: Record<string, { requests: number; microUsd: number; unknownUsageRequests: number }>;
  byBillingType: Record<BillingType, { requests: number; microUsd: number }>;
}

/** Provider usage as the LlmProvider seam reports it (#258): either count may be absent. */
export interface ProviderTokenUsage {
  promptTokens?: number;
  candidatesTokens?: number;
}

export interface AggregatedTokenUsage {
  /** Summed prompt tokens, or null unless every model call reported them. */
  promptTokens: number | null;
  /** Summed completion tokens, or null unless every model call reported them. */
  completionTokens: number | null;
  modelCalls: number;
}

function reportedCount(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * #459: folds one turn's per-call provider usage into the counts its ledger
 * entry carries. A field is summed only when every model call reported it;
 * a single silent call makes the field null rather than understating the
 * turn, and invalid provider numbers count as unreported.
 */
export function aggregateTokenUsage(
  usages: ReadonlyArray<ProviderTokenUsage | undefined>,
): AggregatedTokenUsage {
  let promptTokens: number | null = usages.length > 0 ? 0 : null;
  let completionTokens: number | null = usages.length > 0 ? 0 : null;
  for (const usage of usages) {
    const prompt = reportedCount(usage?.promptTokens);
    const completion = reportedCount(usage?.candidatesTokens);
    promptTokens = promptTokens === null || prompt === null ? null : promptTokens + prompt;
    completionTokens = completionTokens === null || completion === null ? null : completionTokens + completion;
  }
  return { promptTokens, completionTokens, modelCalls: usages.length };
}

export interface BudgetAdmissionResult {
  allowed: boolean;
  reason?: 'budget_exhausted' | 'unpriced_model';
}

/**
 * Bounded micro-USD token and cost ledger with per-account budget enforcement,
 * billing-type attribution, and decoupled accounting retry markers.
 */
export class AiUsageLedger {
  private readonly records: AiUsageRecord[] = [];
  private readonly deliveryIds = new Set<string>();
  private readonly maxRecords: number;

  constructor(maxRecords: number = MAX_USAGE_RECORDS) {
    this.maxRecords = Math.max(10, maxRecords);
  }

  isModelPriced(model: string): boolean {
    return Object.prototype.hasOwnProperty.call(MODEL_PRICE_PER_1M_MICRO_USD, model);
  }

  calculateMicroUsd(model: string, promptTokens: number, completionTokens: number): number {
    const safePrompt = Math.max(0, Number.isFinite(promptTokens) ? promptTokens : 0);
    const safeCompletion = Math.max(0, Number.isFinite(completionTokens) ? completionTokens : 0);
    const rate = MODEL_PRICE_PER_1M_MICRO_USD[model] ?? DEFAULT_RATE;
    const inCost = (safePrompt / 1_000_000) * rate.input;
    const outCost = (safeCompletion / 1_000_000) * rate.output;
    return Math.round(inCost + outCost);
  }

  record(
    input: {
      accountId: string;
      provider: string;
      model: string;
      /** Provider-reported counts; null (or an invalid number) records an honest unknown. */
      promptTokens: number | null;
      completionTokens: number | null;
      billingType?: BillingType;
      accountingStatus?: AccountingStatus;
      executionDeliveryId?: string;
      promptHash?: string;
      promptVersionIds?: string[];
    },
    now: number = Date.now(),
  ): AiUsageRecord {
    if (input.executionDeliveryId && this.deliveryIds.has(input.executionDeliveryId)) {
      const existing = this.records.find((r) => r.executionDeliveryId === input.executionDeliveryId);
      if (existing) return existing;
    }

    const promptTokens = reportedCount(input.promptTokens);
    const completionTokens = reportedCount(input.completionTokens);
    const tokenUsage: TokenUsageStatus =
      promptTokens !== null && completionTokens !== null
        ? 'reported'
        : promptTokens === null && completionTokens === null
          ? 'unknown'
          : 'partial';
    const billingType: BillingType = input.billingType ?? 'api';
    // Cost is priced only from fully reported counts; a partial or unknown
    // entry keeps cost 0 beside its tokenUsage marker instead of inventing
    // a price for tokens nobody counted.
    const costMicroUsd =
      billingType === 'local' || promptTokens === null || completionTokens === null
        ? 0
        : this.calculateMicroUsd(input.model, promptTokens, completionTokens);
    const rec: AiUsageRecord = {
      id: `use_${crypto.randomUUID().slice(0, 8)}`,
      accountId: input.accountId,
      provider: input.provider,
      model: input.model,
      billingType,
      promptTokens,
      completionTokens,
      tokenUsage,
      costMicroUsd,
      accountingStatus: input.accountingStatus ?? 'recorded',
      accountingAttempts: 1,
      executionDeliveryId: input.executionDeliveryId,
      createdAt: now,
      ...(input.promptHash ? { promptHash: input.promptHash } : {}),
      ...(input.promptVersionIds ? { promptVersionIds: [...input.promptVersionIds] } : {}),
    };
    if (this.records.length >= this.maxRecords) {
      const evicted = this.records.shift();
      if (evicted?.executionDeliveryId) {
        this.deliveryIds.delete(evicted.executionDeliveryId);
      }
    }
    this.records.push(rec);
    if (rec.executionDeliveryId) {
      this.deliveryIds.add(rec.executionDeliveryId);
    }
    return rec;
  }

  markAccountingResult(
    recordId: string,
    status: AccountingStatus,
    errorMessage?: string,
  ): AiUsageRecord | undefined {
    const rec = this.records.find((r) => r.id === recordId);
    if (!rec) return undefined;
    rec.accountingStatus = status;
    rec.accountingAttempts += 1;
    rec.accountingLastError = status === 'failed' ? errorMessage : undefined;
    return rec;
  }

  listPendingAccounting(): AiUsageRecord[] {
    return this.records.filter(
      (r) => r.accountingStatus === 'pending' || r.accountingStatus === 'failed',
    );
  }

  getAccountSpendMicroUsd(accountId: string, options?: { billedOnly?: boolean }): number {
    const billedOnly = options?.billedOnly ?? false;
    let total = 0;
    for (const r of this.records) {
      if (r.accountId !== accountId) continue;
      if (billedOnly && r.billingType !== 'api') continue;
      total += r.costMicroUsd;
    }
    return total;
  }

  canAfford(
    accountId: string,
    budgetMicroUsd: number,
    options?: { billedOnly?: boolean },
  ): boolean {
    if (!Number.isFinite(budgetMicroUsd) || budgetMicroUsd <= 0) return true;
    return this.getAccountSpendMicroUsd(accountId, options) < budgetMicroUsd;
  }

  checkBudgetAdmission(input: {
    accountId: string;
    model: string;
    budgetMicroUsd: number;
    billingType?: BillingType;
    unpricedPolicy?: UnpricedUsagePolicy;
  }): BudgetAdmissionResult {
    const billingType = input.billingType ?? 'api';
    const unpricedPolicy = input.unpricedPolicy ?? 'warn';
    if (billingType === 'api' && unpricedPolicy === 'block' && !this.isModelPriced(input.model)) {
      return { allowed: false, reason: 'unpriced_model' };
    }
    if (billingType === 'api' && !this.canAfford(input.accountId, input.budgetMicroUsd, { billedOnly: true })) {
      return { allowed: false, reason: 'budget_exhausted' };
    }
    return { allowed: true };
  }

  summary(accountId?: string): AiUsageSummary {
    const filtered = accountId
      ? this.records.filter((r) => r.accountId === accountId)
      : this.records;

    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let unknownUsageRequests = 0;
    let partialUsageRequests = 0;
    let totalMicroUsd = 0;
    const byModel: Record<string, { requests: number; microUsd: number; unknownUsageRequests: number }> = {};
    const byBillingType: Record<BillingType, { requests: number; microUsd: number }> = {
      api: { requests: 0, microUsd: 0 },
      subscription: { requests: 0, microUsd: 0 },
      local: { requests: 0, microUsd: 0 },
    };

    for (const r of filtered) {
      if (r.promptTokens !== null) totalPromptTokens += r.promptTokens;
      if (r.completionTokens !== null) totalCompletionTokens += r.completionTokens;
      if (r.tokenUsage === 'unknown') unknownUsageRequests += 1;
      if (r.tokenUsage === 'partial') partialUsageRequests += 1;
      totalMicroUsd += r.costMicroUsd;
      const bucket = byModel[r.model] ?? { requests: 0, microUsd: 0, unknownUsageRequests: 0 };
      bucket.requests += 1;
      bucket.microUsd += r.costMicroUsd;
      if (r.tokenUsage !== 'reported') bucket.unknownUsageRequests += 1;
      byModel[r.model] = bucket;

      byBillingType[r.billingType].requests += 1;
      byBillingType[r.billingType].microUsd += r.costMicroUsd;
    }

    return {
      totalRequests: filtered.length,
      totalPromptTokens,
      totalCompletionTokens,
      unknownUsageRequests,
      partialUsageRequests,
      totalMicroUsd,
      totalUsd: (totalMicroUsd / 1_000_000).toFixed(6),
      byModel,
      byBillingType,
    };
  }

  listRecent(limit: number = 50, accountId?: string): AiUsageRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const filtered = accountId
      ? this.records.filter((r) => r.accountId === accountId)
      : this.records;
    return filtered.slice(-safeLimit).toReversed();
  }
}
