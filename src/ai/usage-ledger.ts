import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import { isRecord } from '../domain/sqlite-values';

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
  /** #215: the agent that spent this call (moderator, team, broadcast, ...); absent on older records. */
  agentId?: string;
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
const isBillingType = (value: unknown): value is BillingType => value === 'api' || value === 'subscription' || value === 'local';
const isAccountingStatus = (value: unknown): value is AccountingStatus => value === 'recorded' || value === 'pending' || value === 'failed';
const isTokenUsage = (value: unknown): value is TokenUsageStatus => value === 'reported' || value === 'partial' || value === 'unknown';

function usageFromRow(row: unknown): AiUsageRecord | undefined {
  if (!isRecord(row)) return undefined;
  const { id, account_id: accountId, provider, model, billing_type: billingType, prompt_tokens: promptTokens,
    completion_tokens: completionTokens, token_usage: tokenUsage, cost_micro_usd: cost, accounting_status: accountingStatus,
    accounting_attempts: attempts, accounting_last_error: lastError, execution_delivery_id: deliveryId, created_at: createdAt,
    prompt_hash: promptHash, prompt_version_ids: versionIds, agent_id: agentId } = row;
  if (typeof id !== 'string' || typeof accountId !== 'string' || typeof provider !== 'string' || typeof model !== 'string' ||
      !isBillingType(billingType) || !isTokenUsage(tokenUsage) || typeof cost !== 'number' || !isAccountingStatus(accountingStatus) ||
      typeof attempts !== 'number' || typeof createdAt !== 'number') return undefined;
  let promptVersionIds: string[] | undefined;
  if (typeof versionIds === 'string') {
    const parsed: unknown = JSON.parse(versionIds);
    if (Array.isArray(parsed)) promptVersionIds = parsed.filter((entry): entry is string => typeof entry === 'string');
  }
  return {
    id, accountId, provider, model, billingType,
    promptTokens: typeof promptTokens === 'number' ? promptTokens : null,
    completionTokens: typeof completionTokens === 'number' ? completionTokens : null,
    tokenUsage, costMicroUsd: cost, accountingStatus, accountingAttempts: attempts, createdAt,
    ...(typeof agentId === 'string' ? { agentId } : {}),
    ...(typeof lastError === 'string' ? { accountingLastError: lastError } : {}),
    ...(typeof deliveryId === 'string' ? { executionDeliveryId: deliveryId } : {}),
    ...(typeof promptHash === 'string' ? { promptHash } : {}),
    ...(promptVersionIds ? { promptVersionIds } : {}),
  };
}

export class AiUsageLedger {
  private readonly records: AiUsageRecord[] = [];
  private readonly deliveryIds = new Set<string>();
  private readonly maxRecords: number;
  private readonly db?: Database;

  /**
   * #215: with a database every record persists and every read comes from it, so a restart or the
   * in-memory bound can never lower recorded spend. Without one the ledger stays bounded in memory.
   */
  constructor(maxRecords: number = MAX_USAGE_RECORDS, options: { db?: Database } = {}) {
    this.maxRecords = Math.max(10, maxRecords);
    this.db = options.db;
    const db = this.db;
    if (!db) return;
    runMigrations(db, 'ai.usage_ledger', [
      { version: 1, name: 'baseline', up: () => {
        db.run(`
          CREATE TABLE IF NOT EXISTS ai_usage_records (
            id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            billing_type TEXT NOT NULL,
            prompt_tokens INTEGER,
            completion_tokens INTEGER,
            token_usage TEXT NOT NULL,
            cost_micro_usd INTEGER NOT NULL,
            accounting_status TEXT NOT NULL,
            accounting_attempts INTEGER NOT NULL,
            accounting_last_error TEXT,
            execution_delivery_id TEXT UNIQUE,
            created_at INTEGER NOT NULL,
            prompt_hash TEXT,
            prompt_version_ids TEXT
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_ai_usage_account_time ON ai_usage_records(account_id, created_at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_ai_usage_accounting ON ai_usage_records(accounting_status)');
      } },
      { version: 2, name: 'agent_id', up: () => {
        addColumnIfMissing(db, 'ai_usage_records', 'agent_id', 'agent_id TEXT');
        db.run('CREATE INDEX IF NOT EXISTS idx_ai_usage_agent_time ON ai_usage_records(account_id, agent_id, created_at)');
      } },
    ]);
  }

  /** True when records persist across restarts. */
  isDurable(): boolean {
    return this.db !== undefined;
  }

  private rows(where: string, params: Array<string | number>, suffix = ''): AiUsageRecord[] {
    if (!this.db) return [];
    return this.db.query(`SELECT * FROM ai_usage_records ${where} ${suffix}`).all(...params)
      .flatMap((row) => { const record = usageFromRow(row); return record ? [record] : []; });
  }

  private persist(rec: AiUsageRecord): void {
    this.db?.query(`
      INSERT INTO ai_usage_records (id, account_id, provider, model, billing_type, prompt_tokens, completion_tokens, token_usage,
        cost_micro_usd, accounting_status, accounting_attempts, accounting_last_error, execution_delivery_id, created_at, prompt_hash, prompt_version_ids, agent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(rec.id, rec.accountId, rec.provider, rec.model, rec.billingType, rec.promptTokens, rec.completionTokens, rec.tokenUsage,
      rec.costMicroUsd, rec.accountingStatus, rec.accountingAttempts, rec.accountingLastError ?? null, rec.executionDeliveryId ?? null,
      rec.createdAt, rec.promptHash ?? null, rec.promptVersionIds ? JSON.stringify(rec.promptVersionIds) : null, rec.agentId ?? null);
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
      agentId?: string;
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
    if (this.db && input.executionDeliveryId) {
      const existing = this.rows('WHERE execution_delivery_id = ?', [input.executionDeliveryId], 'LIMIT 1')[0];
      if (existing) return existing;
    }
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
      id: `use_${crypto.randomUUID()}`,
      accountId: input.accountId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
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
    if (this.db) {
      this.persist(rec);
      return rec;
    }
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
    if (this.db) {
      const changed = this.db.query(`
        UPDATE ai_usage_records SET accounting_status = ?, accounting_attempts = accounting_attempts + 1, accounting_last_error = ? WHERE id = ?
      `).run(status, status === 'failed' ? (errorMessage ?? null) : null, recordId);
      return changed.changes === 1 ? this.rows('WHERE id = ?', [recordId])[0] : undefined;
    }
    const rec = this.records.find((r) => r.id === recordId);
    if (!rec) return undefined;
    rec.accountingStatus = status;
    rec.accountingAttempts += 1;
    rec.accountingLastError = status === 'failed' ? errorMessage : undefined;
    return rec;
  }

  listPendingAccounting(): AiUsageRecord[] {
    if (this.db) return this.rows("WHERE accounting_status IN ('pending', 'failed')", [], 'ORDER BY created_at ASC LIMIT 1000');
    return this.records.filter(
      (r) => r.accountingStatus === 'pending' || r.accountingStatus === 'failed',
    );
  }

  /** Recorded spend for one account; `since` limits it to records at or after that time (a budget window). */
  getAccountSpendMicroUsd(accountId: string, options?: { billedOnly?: boolean; since?: number; agentId?: string }): number {
    const billedOnly = options?.billedOnly ?? false;
    const since = options?.since ?? 0;
    const agentId = options?.agentId;
    if (this.db) {
      const row: unknown = this.db.query(`
        SELECT COALESCE(SUM(cost_micro_usd), 0) AS total FROM ai_usage_records
        WHERE account_id = ? AND created_at >= ? ${billedOnly ? "AND billing_type = 'api'" : ''} ${agentId ? 'AND agent_id = ?' : ''}
      `).get(...(agentId ? [accountId, since, agentId] : [accountId, since]));
      return isRecord(row) && typeof row.total === 'number' ? row.total : 0;
    }
    let total = 0;
    for (const r of this.records) {
      if (r.accountId !== accountId || r.createdAt < since) continue;
      if (agentId && r.agentId !== agentId) continue;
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
    if (this.db) return this.durableSummary(accountId);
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

  /** The same summary computed in SQL, so a long history is never loaded into memory. */
  private durableSummary(accountId?: string): AiUsageSummary {
    const byModel: AiUsageSummary['byModel'] = {};
    const byBillingType: AiUsageSummary['byBillingType'] = {
      api: { requests: 0, microUsd: 0 },
      subscription: { requests: 0, microUsd: 0 },
      local: { requests: 0, microUsd: 0 },
    };
    let totalRequests = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let unknownUsageRequests = 0;
    let partialUsageRequests = 0;
    let totalMicroUsd = 0;
    const groups = this.db?.query(`
      SELECT model, billing_type, token_usage, COUNT(*) AS requests, COALESCE(SUM(cost_micro_usd), 0) AS cost,
        COALESCE(SUM(prompt_tokens), 0) AS prompt, COALESCE(SUM(completion_tokens), 0) AS completion
      FROM ai_usage_records ${accountId ? 'WHERE account_id = ?' : ''}
      GROUP BY model, billing_type, token_usage
    `).all(...(accountId ? [accountId] : [])) ?? [];
    for (const group of groups) {
      if (!isRecord(group)) continue;
      const { model, billing_type: billingType, token_usage: tokenUsage, requests, cost, prompt, completion } = group;
      if (typeof model !== 'string' || !isBillingType(billingType) || !isTokenUsage(tokenUsage) || typeof requests !== 'number' ||
          typeof cost !== 'number' || typeof prompt !== 'number' || typeof completion !== 'number') continue;
      totalRequests += requests;
      totalPromptTokens += prompt;
      totalCompletionTokens += completion;
      totalMicroUsd += cost;
      if (tokenUsage === 'unknown') unknownUsageRequests += requests;
      if (tokenUsage === 'partial') partialUsageRequests += requests;
      const bucket = byModel[model] ?? { requests: 0, microUsd: 0, unknownUsageRequests: 0 };
      bucket.requests += requests;
      bucket.microUsd += cost;
      if (tokenUsage !== 'reported') bucket.unknownUsageRequests += requests;
      byModel[model] = bucket;
      byBillingType[billingType].requests += requests;
      byBillingType[billingType].microUsd += cost;
    }
    return {
      totalRequests, totalPromptTokens, totalCompletionTokens, unknownUsageRequests, partialUsageRequests,
      totalMicroUsd, totalUsd: (totalMicroUsd / 1_000_000).toFixed(6), byModel, byBillingType,
    };
  }

  listRecent(limit: number = 50, accountId?: string): AiUsageRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    if (this.db) {
      return accountId
        ? this.rows('WHERE account_id = ?', [accountId, safeLimit], 'ORDER BY created_at DESC, rowid DESC LIMIT ?')
        : this.rows('', [safeLimit], 'ORDER BY created_at DESC, rowid DESC LIMIT ?');
    }
    const filtered = accountId
      ? this.records.filter((r) => r.accountId === accountId)
      : this.records;
    return filtered.slice(-safeLimit).toReversed();
  }
}
