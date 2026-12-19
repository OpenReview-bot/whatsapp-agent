import { describe, expect, it } from 'bun:test';
import { BudgetPolicyStore } from '../src/ai/budget-policy-store';

describe('BudgetPolicyStore', () => {
  it('blocks unpriced models when unpricedPolicy is block and opens an incident', () => {
    const store = new BudgetPolicyStore();
    store.upsertPolicy({
      scopeType: 'workspace',
      scopeId: 'default',
      windowKind: 'daily',
      limitMicroUsd: 1_000_000,
      unpricedPolicy: 'block',
    });

    const result = store.reserve({
      scopeType: 'workspace',
      scopeId: 'default',
      windowKind: 'daily',
      observedSpendMicroUsd: 0,
      estimatedCostMicroUsd: 5_000,
      isModelPriced: false,
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('unpriced_model');
    expect(result.incident?.thresholdType).toBe('unpriced_model');
    expect(store.listIncidents('default', 'open')).toHaveLength(1);
  });

  it('tracks reservations, emits warn & hard_stop incidents, and releases cleanly', () => {
    const store = new BudgetPolicyStore();
    store.upsertPolicy({
      scopeType: 'account',
      scopeId: 'acc-1',
      windowKind: 'monthly',
      limitMicroUsd: 100_000,
      warnPercent: 80,
      hardStopEnabled: true,
    });

    const first = store.reserve({
      scopeType: 'account',
      scopeId: 'acc-1',
      windowKind: 'monthly',
      observedSpendMicroUsd: 50_000,
      estimatedCostMicroUsd: 35_000,
      isModelPriced: true,
    });
    expect(first.allowed).toBe(true);
    expect(first.incident?.thresholdType).toBe('warn');

    const second = store.reserve({
      scopeType: 'account',
      scopeId: 'acc-1',
      windowKind: 'monthly',
      observedSpendMicroUsd: 50_000,
      estimatedCostMicroUsd: 20_000,
      isModelPriced: true,
    });
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('budget_exhausted');

    if (!first.reservationId) throw new Error('expected reservationId');
    expect(store.releaseReservation(first.reservationId)).toBe(true);

    const retry = store.reserve({
      scopeType: 'account',
      scopeId: 'acc-1',
      windowKind: 'monthly',
      observedSpendMicroUsd: 50_000,
      estimatedCostMicroUsd: 20_000,
      isModelPriced: true,
    });
    expect(retry.allowed).toBe(true);
  });
});
