import type { AgentDraft } from './types';

/**
 * #946: which guard stopped a pending draft, as one answer the owner panel can print.
 *
 * The draft already records the raw material - the gate verdict, the hold, the claim-gate
 * trace, the pending tool call - but a draft can carry several of them at once, and
 * `gate.reason` is a code, sometimes composed with a suffix. This maps that material to a
 * single closed guard id plus the few numbers the panel needs to say what happened.
 *
 * The id set is closed on purpose: the wording lives in the UI, where the rest of the
 * dashboard copy is bilingual, so nothing here formats text and nothing here can drift
 * into a second source of truth for a sentence.
 */

export type DraftHoldGuard =
  | 'autopilot_reply_cap'
  | 'automation_standdown'
  | 'prompt_injection'
  | 'tool_approval'
  | 'planner_preview'
  | 'claim_gate'
  | 'rule_checks'
  | 'low_confidence'
  | 'rule_denied'
  | 'human_mode'
  | 'approval_required'
  | 'no_matching_rule'
  | 'model_requested_hold'
  | 'proactive_draft'
  | 'predictive_score'
  | 'acknowledgement_rule'
  | 'sales_held'
  | 'operator_claim_gate'
  | 'unknown';

/** Facts the panel reads; only the numbers and ids the line needs, never prose. */
export interface DraftHoldFacts {
  used?: number | null;
  cap?: number;
  disposition?: 'dispatched' | 'unknown';
  ruleIds?: string[];
  unverifiedCount?: number;
  confidence?: number;
  minConfidence?: number;
  tool?: string;
  matchedRuleId?: string;
}

export interface DraftHoldExplanation {
  guard: DraftHoldGuard;
  facts: DraftHoldFacts;
}

/** Tool-approval reasons: a gated call is waiting for the owner's yes. */
const TOOL_APPROVAL_REASONS = new Set([
  'tool_approval_required',
  'tool_requires_human_approval',
  'copilot_mutating_approval_required',
  'mutating_tool_requires_approval_by_default',
  'customer_lane_read_requires_approval',
]);

/** Reasons that name themselves as the guard. */
const SELF_NAMED_GUARDS: ReadonlySet<string> = new Set([
  'proactive_draft',
  'predictive_score',
  'acknowledgement_rule',
  'sales_held',
  'operator_claim_gate',
]);

function isSelfNamedGuard(reason: string): reason is DraftHoldGuard {
  return SELF_NAMED_GUARDS.has(reason);
}

/**
 * The gate composes reasons with `+` when a later rule tightens an earlier verdict
 * (for example `low_confidence+customer_state_floor`). The first segment is the guard;
 * the suffixes only say what tightened it, which the panel does not print.
 */
function baseReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const [base] = reason.split('+');
  return base || undefined;
}

export function explainDraftHold(draft: Pick<AgentDraft, 'hold' | 'gate' | 'claimGate' | 'toolCall' | 'confidence'>): DraftHoldExplanation {
  const hold = draft.hold;
  if (hold?.kind === 'reply_cap') {
    return { guard: 'autopilot_reply_cap', facts: { used: hold.used, cap: hold.cap } };
  }
  if (hold?.kind === 'automation_standdown') {
    return { guard: 'automation_standdown', facts: { disposition: hold.disposition, ruleIds: hold.ruleIds } };
  }

  const reason = baseReason(draft.gate?.reason);

  // The two hold kinds also appear as a bare gate reason on drafts written before the hold
  // object was carried, or by a path that records the verdict only.
  if (reason === 'automation_standdown') return { guard: 'automation_standdown', facts: {} };
  if (reason === 'autopilot_reply_cap' || reason === 'autopilot_reply_cap_unavailable') {
    return { guard: 'autopilot_reply_cap', facts: {} };
  }

  // A detected injection is the strongest statement the panel can make: the turn was held
  // for what the message tried to do, whatever else the draft also carries.
  if (reason === 'prompt_injection_detected') return { guard: 'prompt_injection', facts: {} };

  if (draft.toolCall) return { guard: 'tool_approval', facts: { tool: draft.toolCall.namespacedName } };
  if (reason && TOOL_APPROVAL_REASONS.has(reason)) return { guard: 'tool_approval', facts: {} };

  if (reason === 'planner_preview_required') return { guard: 'planner_preview', facts: {} };

  // The gate writes its features even when it did not apply (gate.action 'human' or 'ignore').
  const applied = draft.gate?.action !== 'human' && draft.gate?.action !== 'ignore';
  const unverified = applied ? (draft.claimGate?.unverified.length ?? draft.gate?.features?.claimGateUnverified ?? 0) : 0;
  if (applied && (unverified > 0 || draft.gate?.features?.claimGateHeld)) {
    return { guard: 'claim_gate', facts: { unverifiedCount: unverified } };
  }

  const matchedRuleId = draft.gate?.matchedRuleId ?? undefined;
  if (applied && draft.gate?.features?.checksHeld) {
    return { guard: 'rule_checks', facts: matchedRuleId ? { matchedRuleId } : {} };
  }

  if (reason === 'low_confidence') {
    return {
      guard: 'low_confidence',
      facts: {
        confidence: draft.confidence,
        ...(draft.gate?.minConfidence === undefined ? {} : { minConfidence: draft.gate.minConfidence }),
      },
    };
  }
  if (reason === 'rule_denied') {
    return { guard: 'rule_denied', facts: matchedRuleId ? { matchedRuleId } : {} };
  }
  if (reason === 'human_mode_active') return { guard: 'human_mode', facts: {} };
  if (reason === 'approval_required') {
    return { guard: 'approval_required', facts: matchedRuleId ? { matchedRuleId } : {} };
  }
  if (reason === 'no_matching_rule') return { guard: 'no_matching_rule', facts: {} };
  if (reason === 'model_requested_less_autonomy') return { guard: 'model_requested_hold', facts: {} };

  if (reason && isSelfNamedGuard(reason)) return { guard: reason, facts: {} };

  // Honest answer for a draft written by a build that knew a reason this one does not.
  return { guard: 'unknown', facts: {} };
}

/** Attaches the single `heldBy` explanation without mutating the draft. */
export function withDraftHold<T extends Pick<AgentDraft, 'hold' | 'gate' | 'claimGate' | 'toolCall' | 'confidence'>>(
  draft: T,
): T & { heldBy: DraftHoldExplanation } {
  return Object.assign({}, draft, { heldBy: explainDraftHold(draft) });
}
