/**
 * #215 slice 2: per-agent budget admission and usage recording at the provider seam.
 *
 * Every agent that calls a model through this wrapper is admitted against the workspace, account
 * and its own agent budget before the call, and its provider-reported usage is recorded under its
 * agent id afterwards. A denied call never reaches the provider: it fails with a typed
 * `BudgetDeniedError`, which the provider error taxonomy treats as terminal, so no fallback model
 * is tried in its place.
 */
import type { BudgetPolicyStore, BudgetAgentId } from './budget-policy-store';
import type { LlmGenerateOptions, LlmGenerateResult, LlmMessage, LlmProvider } from './providers/llm-provider';
import type { AiUsageLedger } from './usage-ledger';

export class BudgetDeniedError extends Error {
  constructor(readonly agentId: BudgetAgentId, readonly code: 'budget_exhausted' | 'unpriced_model') {
    super(`Budget policy denied ${agentId} model call: ${code}`);
    this.name = 'BudgetDeniedError';
  }
}

export interface MeterOptions {
  agentId: BudgetAgentId;
  workspaceId: string;
  ledger: AiUsageLedger;
  budgets: BudgetPolicyStore;
  now?: () => number;
}

/** Wraps a provider so one agent's calls are budget-admitted and recorded under its own id. */
export function meterProvider(base: LlmProvider, options: MeterOptions): LlmProvider {
  const now = options.now ?? Date.now;
  const generate = async (messages: LlmMessage[], generateOptions?: LlmGenerateOptions): Promise<LlmGenerateResult> => {
    const model = generateOptions?.model ?? base.models.defaultModel;
    const admission = options.budgets.admit({
      workspaceId: options.workspaceId,
      accountId: options.workspaceId,
      agentId: options.agentId,
      spendSince: (since, scope) => options.ledger.getAccountSpendMicroUsd(options.workspaceId, {
        billedOnly: true, since, ...(scope.scopeType === 'agent' ? { agentId: scope.scopeId } : {}),
      }),
      estimatedCostMicroUsd: 0,
      isModelPriced: options.ledger.isModelPriced(model),
    }, now());
    if (!admission.allowed) throw new BudgetDeniedError(options.agentId, admission.reason ?? 'budget_exhausted');
    try {
      const result = await base.generate(messages, generateOptions);
      options.ledger.record({
        accountId: options.workspaceId,
        agentId: options.agentId,
        provider: base.id,
        model: result.modelId ?? model,
        promptTokens: result.usage?.promptTokens ?? null,
        completionTokens: result.usage?.candidatesTokens ?? null,
      }, now());
      return result;
    } finally {
      for (const reservationId of admission.reservationIds) options.budgets.releaseReservation(reservationId, now());
    }
  };
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'generate') return generate;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
