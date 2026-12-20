/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import type { MemoryKind } from './contracts';

export function evaluateMemoryPromotion(input: {
  actorKind: 'owner' | 'participant' | 'model';
  kind: MemoryKind;
  hasOwnerApproval: boolean;
  hasSourceEvents: boolean;
}): { allowed: boolean; reasonCode: string } {
  if (!input.hasSourceEvents) {
    return { allowed: false, reasonCode: 'missing_source_attribution' };
  }
  if (input.actorKind === 'participant' && (input.kind === 'owner_rule' || input.kind === 'role')) {
    return { allowed: false, reasonCode: 'participant_cannot_promote_owner_rule' };
  }
  if ((input.kind === 'owner_rule' || input.kind === 'role' || input.kind === 'tactic') && !input.hasOwnerApproval) {
    return { allowed: false, reasonCode: 'owner_approval_required' };
  }
  return { allowed: true, reasonCode: 'promotion_allowed' };
}
