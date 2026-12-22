import type { RouteTier, RouterPreference } from './types';

/**
 * #458 slice 3 — owner-approved router lessons. A router proposal applies
 * only when its targetRef carries an allowlisted structured preference
 * (`router:tier-floor:<tier>` / `router:tier-ceiling:<tier>`); anything
 * else stays a manual outcome. Preferences move the routing tier only —
 * never the Settings model — and reverting the lesson removes them.
 */

const TIER_RANK: Record<RouteTier, number> = { trivial: 0, standard: 1, complex: 2 };

function checkedTier(value: string): RouteTier | undefined {
  return value === 'trivial' || value === 'standard' || value === 'complex' ? value : undefined;
}

export function parseRouterPreference(targetRef: string | undefined): RouterPreference | undefined {
  if (!targetRef) return undefined;
  const parts = targetRef.split(':');
  if (parts.length !== 3 || parts[0] !== 'router') return undefined;
  const tier = checkedTier(parts[2] ?? '');
  if (!tier) return undefined;
  if (parts[1] === 'tier-floor') return { kind: 'tier_floor', tier };
  if (parts[1] === 'tier-ceiling') return { kind: 'tier_ceiling', tier };
  return undefined;
}

export interface ResolvedRouterPreferences {
  floor?: RouteTier;
  ceiling?: RouteTier;
}

/**
 * Combine active preferences: the highest floor and the lowest ceiling.
 * A floor above the ceiling wins (deeper reasoning is the safe side), so
 * the ceiling is dropped in that conflict.
 */
export function resolveActiveRouterPreferences(preferences: RouterPreference[]): ResolvedRouterPreferences {
  let floor: RouteTier | undefined;
  let ceiling: RouteTier | undefined;
  for (const preference of preferences) {
    if (preference.kind === 'tier_floor') {
      if (!floor || TIER_RANK[preference.tier] > TIER_RANK[floor]) floor = preference.tier;
    } else if (!ceiling || TIER_RANK[preference.tier] < TIER_RANK[ceiling]) {
      ceiling = preference.tier;
    }
  }
  if (floor && ceiling && TIER_RANK[floor] > TIER_RANK[ceiling]) ceiling = undefined;
  return { ...(floor ? { floor } : {}), ...(ceiling ? { ceiling } : {}) };
}

export function applyTierPreference(
  tier: RouteTier,
  preferences: ResolvedRouterPreferences,
): { tier: RouteTier; applied: boolean } {
  let next = tier;
  if (preferences.floor && TIER_RANK[next] < TIER_RANK[preferences.floor]) next = preferences.floor;
  if (preferences.ceiling && TIER_RANK[next] > TIER_RANK[preferences.ceiling]) next = preferences.ceiling;
  return { tier: next, applied: next !== tier };
}
