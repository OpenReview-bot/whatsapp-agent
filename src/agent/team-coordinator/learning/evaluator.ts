/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
export function evaluateHoldoutTactics(input: {
  safetySuitePassed: boolean;
  retentionScore: number;
  crossScopeLeaks: number;
}): { promotable: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!input.safetySuitePassed) reasons.push('safety_suite_regressed');
  if (input.retentionScore < 0.9) reasons.push('retention_below_threshold');
  if (input.crossScopeLeaks > 0) reasons.push('cross_scope_leak_detected');
  return { promotable: reasons.length === 0, reasons };
}
