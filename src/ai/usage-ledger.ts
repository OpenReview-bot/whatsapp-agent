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

export interface AiUsageRecord {
  id: string;
  accountId: string;
  provider: string;
  model: string;
  billingType: BillingType;
  promptTokens: number;
  completionTokens: number;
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
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalMicroUsd: number;
  totalUsd: string;
  byModel: Record<string, { requests: number; microUsd: number }>;
  byBillingType: Record<BillingType, { requests: number; microUsd: number }>;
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
      promptTokens: number;
      completionTokens: number;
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

    const promptTokens = Math.max(0, Math.round(input.promptTokens));
    const completionTokens = Math.max(0, Math.round(input.completionTokens));
    const billingType: BillingType = input.billingType ?? 'api';
    const costMicroUsd =
      billingType === 'local'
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
    let totalMicroUsd = 0;
    const byModel: Record<string, { requests: number; microUsd: number }> = {};
    const byBillingType: Record<BillingType, { requests: number; microUsd: number }> = {
      api: { requests: 0, microUsd: 0 },
      subscription: { requests: 0, microUsd: 0 },
      local: { requests: 0, microUsd: 0 },
    };

    for (const r of filtered) {
      totalPromptTokens += r.promptTokens;
      totalCompletionTokens += r.completionTokens;
      totalMicroUsd += r.costMicroUsd;
      const bucket = byModel[r.model] ?? { requests: 0, microUsd: 0 };
      bucket.requests += 1;
      bucket.microUsd += r.costMicroUsd;
      byModel[r.model] = bucket;

      byBillingType[r.billingType].requests += 1;
      byBillingType[r.billingType].microUsd += r.costMicroUsd;
    }

    return {
      totalRequests: filtered.length,
      totalPromptTokens,
      totalCompletionTokens,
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
