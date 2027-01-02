/**
 * Puts each merchant's plan ceiling where the merchant's own account process enforces it
 * (docs/salla/04 §5).
 *
 * The account process admits every model call against the monthly workspace policy in its own
 * database, and a refused call turns the turn over to a person (`budget_hold`): no model spend, the
 * chat stays open for the merchant. So the host writes one monthly policy there, keyed by the
 * tenant's brand, and reads the same ledger back for the cockpit's quota bar.
 *
 * A tenant whose subscription is not live gets the smallest ceiling the policy store honours
 * (1 micro-USD). A tenant that has spent anything this month is refused at once; one with no spend
 * yet may finish a single call before the ledger crosses it.
 */
import { BudgetPolicyStore, budgetWindowStart, nextWindowStart } from '../../ai/budget-policy-store';
import { AiUsageLedger } from '../../ai/usage-ledger';
import type { SallaControlStore } from '../db/repository';
import type { SallaPlanTier } from '../db/schema';
import type { SallaTenantRecord } from '../db/tenant-row';
import type { SallaTenantStores } from '../tenant-stores';
import { planFor, subscriptionLive } from './plans';

export const PAUSED_CEILING_MICRO_USD = 1;

export interface SallaQuota {
  limitMicroUsd: number;
  spentMicroUsd: number;
  /** Whole percent of the month's ceiling still unspent, 0 to 100. */
  remainingPercent: number;
  exhausted: boolean;
  resetsAtMs: number;
}

export interface PlanEnforcerDeps {
  store: SallaControlStore;
  tenants: SallaTenantStores;
  budgets: Readonly<Record<SallaPlanTier, number>>;
  now: () => number;
}

export class SallaPlanEnforcer {
  constructor(private readonly deps: PlanEnforcerDeps) {}

  /** The ceiling this tenant should run under now. */
  ceilingFor(tenant: SallaTenantRecord): number {
    return subscriptionLive(tenant) ? planFor(tenant.planTier, this.deps.budgets).monthlyBudgetMicroUsd : PAUSED_CEILING_MICRO_USD;
  }

  /** Writes the tenant's monthly ceiling into its account database. Returns the ceiling, or undefined for an unknown tenant. */
  applyPlan(merchantId: string): number | undefined {
    const tenant = this.deps.store.getTenant(merchantId);
    if (!tenant) return undefined;
    const ceiling = this.ceilingFor(tenant);
    this.deps.tenants.withMainDatabase(merchantId, (db) => {
      new BudgetPolicyStore({ db }).upsertPolicy({
        workspaceId: tenant.fableBrandId, scopeType: 'workspace', scopeId: tenant.fableBrandId, windowKind: 'monthly',
        limitMicroUsd: ceiling, hardStopEnabled: true, unpricedPolicy: 'block', warnPercent: 80,
      }, this.deps.now());
    });
    return ceiling;
  }

  /** This month's spend against the ceiling, read from the tenant's own ledger. */
  quota(merchantId: string): SallaQuota | undefined {
    const tenant = this.deps.store.getTenant(merchantId);
    if (!tenant) return undefined;
    const now = this.deps.now();
    const limitMicroUsd = this.ceilingFor(tenant);
    const since = budgetWindowStart('monthly', now);
    const spentMicroUsd = this.deps.tenants.withMainDatabase(merchantId, (db) =>
      new AiUsageLedger(undefined, { db }).getAccountSpendMicroUsd(tenant.fableBrandId, { billedOnly: true, since }));
    const remaining = Math.max(0, limitMicroUsd - spentMicroUsd);
    return {
      limitMicroUsd, spentMicroUsd,
      remainingPercent: Math.floor((remaining * 100) / limitMicroUsd),
      exhausted: spentMicroUsd >= limitMicroUsd,
      resetsAtMs: nextWindowStart('monthly', now),
    };
  }
}
