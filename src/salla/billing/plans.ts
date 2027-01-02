/**
 * Salla plan tiers (docs/salla/04 §5.1): what each plan may use and its monthly AI ceiling.
 *
 * The ceiling is the limit the merchant's account process enforces (see plan-enforcer.ts); the chat
 * counts are what the plan is sold on and are shown to the merchant, not counted separately. Every
 * feature also needs a live subscription: a paused, expired or uninstalled tenant may use none.
 */
import type { SallaTenantRecord } from '../db/tenant-row';
import type { SallaPlanTier } from '../db/schema';

export type SallaPlanFeature = 'autopilot' | 'codConfirmation' | 'cartRecovery' | 'voiceReplies';

export interface SallaPlan {
  tier: SallaPlanTier;
  /** The plan's name as the merchant sees it in the cockpit. */
  labelAr: string;
  monthlyBudgetMicroUsd: number;
  /** The conversations a month the plan is sold with, or null for no stated limit. */
  monthlyChats: number | null;
  features: Readonly<Record<SallaPlanFeature, boolean>>;
}

const PLAN_SHAPES: Readonly<Record<SallaPlanTier, Omit<SallaPlan, 'tier' | 'monthlyBudgetMicroUsd'>>> = {
  trial: {
    labelAr: 'التجربة المجانية', monthlyChats: 50,
    features: { autopilot: false, codConfirmation: false, cartRecovery: false, voiceReplies: false },
  },
  starter: {
    labelAr: 'الأساسية', monthlyChats: 400,
    features: { autopilot: true, codConfirmation: true, cartRecovery: false, voiceReplies: false },
  },
  growth: {
    labelAr: 'النمو', monthlyChats: 1_500,
    features: { autopilot: true, codConfirmation: true, cartRecovery: true, voiceReplies: true },
  },
  enterprise: {
    labelAr: 'المتقدمة', monthlyChats: null,
    features: { autopilot: true, codConfirmation: true, cartRecovery: true, voiceReplies: true },
  },
};

export function planFor(tier: SallaPlanTier, budgets: Readonly<Record<SallaPlanTier, number>>): SallaPlan {
  return { tier, monthlyBudgetMicroUsd: budgets[tier], ...PLAN_SHAPES[tier] };
}

/** The subscription is live: active, and its Salla tokens are not revoked. */
export function subscriptionLive(tenant: SallaTenantRecord): boolean {
  return tenant.subscriptionStatus === 'active' && !tenant.tokensRevoked;
}

/** Whether the tenant's plan includes `feature` right now. */
export function planAllows(tenant: SallaTenantRecord, feature: SallaPlanFeature): boolean {
  return subscriptionLive(tenant) && PLAN_SHAPES[tenant.planTier].features[feature];
}
