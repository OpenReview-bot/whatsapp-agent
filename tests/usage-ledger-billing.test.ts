import { describe, expect, it } from 'bun:test';
import { AiUsageLedger } from '../src/ai/usage-ledger';

describe('AiUsageLedger billing attribution & decoupled accounting', () => {
  it('excludes subscription and local turns from billedOnly spend caps', () => {
    const ledger = new AiUsageLedger();
    ledger.record({
      accountId: 'acc-1',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      billingType: 'subscription',
      promptTokens: 1_000_000,
      completionTokens: 100_000,
    });
    ledger.record({
      accountId: 'acc-1',
      provider: 'ollama',
      model: 'llama-3.3-70b-versatile',
      billingType: 'local',
      promptTokens: 500_000,
      completionTokens: 50_000,
    });

    expect(ledger.getAccountSpendMicroUsd('acc-1', { billedOnly: true })).toBe(0);
    expect(
      ledger.checkBudgetAdmission({
        accountId: 'acc-1',
        model: 'gpt-4o-mini',
        budgetMicroUsd: 1_000,
        billingType: 'api',
      }),
    ).toEqual({ allowed: true });

    const sum = ledger.summary('acc-1');
    expect(sum.byBillingType.subscription.requests).toBe(1);
    expect(sum.byBillingType.local.requests).toBe(1);
    expect(sum.byBillingType.local.microUsd).toBe(0);
  });

  it('fails closed on unpriced models when unpricedPolicy is block', () => {
    const ledger = new AiUsageLedger();
    expect(ledger.isModelPriced('gemini-2.5-flash')).toBe(true);
    expect(ledger.isModelPriced('unknown-future-model-v9')).toBe(false);

    expect(
      ledger.checkBudgetAdmission({
        accountId: 'acc-1',
        model: 'unknown-future-model-v9',
        budgetMicroUsd: 1_000_000,
        unpricedPolicy: 'block',
      }),
    ).toEqual({ allowed: false, reason: 'unpriced_model' });

    expect(
      ledger.checkBudgetAdmission({
        accountId: 'acc-1',
        model: 'unknown-future-model-v9',
        budgetMicroUsd: 1_000_000,
        unpricedPolicy: 'warn',
      }),
    ).toEqual({ allowed: true });
  });

  it('deduplicates records by executionDeliveryId and tracks accounting retries', () => {
    const ledger = new AiUsageLedger();
    const first = ledger.record({
      accountId: 'acc-1',
      provider: 'google',
      model: 'gemini-2.5-flash',
      promptTokens: 1_000,
      completionTokens: 500,
      accountingStatus: 'pending',
      executionDeliveryId: 'deliv-123',
    });
    const dup = ledger.record({
      accountId: 'acc-1',
      provider: 'google',
      model: 'gemini-2.5-flash',
      promptTokens: 1_000,
      completionTokens: 500,
      executionDeliveryId: 'deliv-123',
    });

    expect(dup.id).toBe(first.id);
    expect(ledger.summary('acc-1').totalRequests).toBe(1);
    expect(ledger.listPendingAccounting().map((r) => r.id)).toEqual([first.id]);

    ledger.markAccountingResult(first.id, 'failed', 'db timeout');
    expect(ledger.listPendingAccounting()[0]?.accountingAttempts).toBe(2);
    expect(ledger.listPendingAccounting()[0]?.accountingLastError).toBe('db timeout');

    ledger.markAccountingResult(first.id, 'recorded');
    expect(ledger.listPendingAccounting()).toEqual([]);
  });
});
