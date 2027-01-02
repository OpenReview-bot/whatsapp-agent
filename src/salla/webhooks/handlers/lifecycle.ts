/**
 * Salla app lifecycle events (docs/salla/01 §5.3, docs/salla/02 §5.2).
 *
 * - `app.store.authorize`: tokens were sealed at ingest; here the store profile is read.
 * - `app.installed`: recorded only; the authorize event carries what matters.
 * - `app.uninstalled`: both token columns become the revocation tombstone, the tenant is marked
 *   uninstalled, every waiting cart reminder, COD prompt and outbox message is stopped, and its
 *   account is suspended, so no process can act for the store any more. Bumping the authorization
 *   generation also voids every merchant cockpit session at once.
 * - `app.subscription.started` / `renewed`: active, with the plan Salla names when it is a known tier.
 * - `app.subscription.expired` / `canceled`: proactive work stops and chats fall back to people.
 *
 * Salla's subscription payload fields are not fully documented; the plan is read from the first
 * of `plan_name`, `plan_type` or `plan.name` that names a known tier, and an unknown plan keeps the
 * tenant's current tier.
 */
import { isRecord } from '../../../mcp/records';
import type { SallaControlStore, SallaTenantRecord } from '../../db/repository';
import { PLAN_TIERS, type SallaPlanTier } from '../../db/schema';
import type { SallaTenantProvisioner } from '../../auth/tenant-provisioner';

export interface LifecycleDeps {
  store: SallaControlStore;
  provisioner: SallaTenantProvisioner;
  now: () => number;
}

export type SallaChatMode = 'ai' | 'human';

export interface TenantRuntimeGate {
  /** Model calls are allowed for this tenant's chats. */
  aiAllowed: boolean;
  /** Proactive sends (cart reminders, COD prompts, broadcasts) are allowed. */
  outboundAllowed: boolean;
  chatMode: SallaChatMode;
}

/** What a tenant may do now: anything but an active, connected subscription hands chats to people. */
export function tenantRuntimeGate(tenant: SallaTenantRecord | undefined): TenantRuntimeGate {
  const live = tenant !== undefined && tenant.subscriptionStatus === 'active' && !tenant.tokensRevoked;
  return { aiAllowed: live, outboundAllowed: live, chatMode: live ? 'ai' : 'human' };
}

/** The tier a subscription payload names, or undefined when it names none we know. */
export function planTierFromSubscription(data: Record<string, unknown>): SallaPlanTier | undefined {
  const candidates = [data.plan_name, data.plan_type, isRecord(data.plan) ? data.plan.name : undefined];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim().toLowerCase();
    const tier = PLAN_TIERS.find((id) => id === name);
    if (tier) return tier;
  }
  return undefined;
}

export function handleUninstalled(deps: LifecycleDeps, merchantId: string): void {
  const tenant = deps.store.getTenant(merchantId);
  if (!tenant) return;
  const now = deps.now();
  deps.store.revokeTokens(merchantId, 'uninstalled', now);
  deps.store.commerce.cancelPendingForMerchant(merchantId, now);
  deps.provisioner.suspendAccount(tenant.fableAccountId, now);
}

export function handleSubscription(deps: LifecycleDeps, merchantId: string, event: string, data: Record<string, unknown>): void {
  if (!deps.store.getTenant(merchantId)) return;
  const now = deps.now();
  if (event === 'app.subscription.started' || event === 'app.subscription.renewed') {
    deps.store.setSubscription(merchantId, 'active', planTierFromSubscription(data), now);
  } else if (event === 'app.subscription.expired') {
    deps.store.setSubscription(merchantId, 'expired', undefined, now);
  } else if (event === 'app.subscription.canceled' || event === 'app.subscription.cancelled') {
    deps.store.setSubscription(merchantId, 'cancelled', undefined, now);
  }
}

export const SUBSCRIPTION_EVENTS: readonly string[] = [
  'app.subscription.started', 'app.subscription.renewed', 'app.subscription.expired', 'app.subscription.canceled', 'app.subscription.cancelled',
];
