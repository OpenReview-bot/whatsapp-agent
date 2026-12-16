import type { AgentDecision, AgentMode, AutonomyAction, PolicyConfig } from './types';
import { detectPromptInjection } from './prompt-injection-guard';
import { effectiveThreshold, type CalibratedThreshold } from './autopilot-calibrator';

const AUTHORITY_RANK: Record<string, number> = {
  ignore: 0,
  human: 1,
  draft: 2,
  reply: 3,
  act: 4
};

export interface PermissionEvaluationResult {
  action: AutonomyAction;
  allowed: boolean;
  reason: string;
  matchedRuleId: string | null;
  downgraded: boolean;
}

export function applyModelCeiling(policyAction: AutonomyAction, requestedAction?: AutonomyAction): { action: AutonomyAction; downgraded: boolean } {
  if (!requestedAction) return { action: policyAction, downgraded: false };
  if (policyAction === 'human' || policyAction === 'ignore') {
    return { action: policyAction, downgraded: false };
  }
  if (requestedAction === 'human' || requestedAction === 'ignore') {
    return { action: requestedAction, downgraded: true };
  }

  const policyRank = AUTHORITY_RANK[policyAction] ?? 0;
  const requestedRank = AUTHORITY_RANK[requestedAction] ?? 0;

  if (requestedRank < policyRank) {
    return { action: requestedAction, downgraded: true };
  }
  return { action: policyAction, downgraded: false };
}

export function evaluatePermission(
  policy: PolicyConfig,
  decision: Pick<AgentDecision, 'intent' | 'confidence'> & {
    requestedAction?: AutonomyAction;
    inboundText?: string;
    manipulationDetected?: boolean;
    /**
     * #297: thresholds learned from the owner's own draft decisions, per intent. Absent means the
     * configured minimum is used, which is exactly today's behaviour.
     */
    calibratedThresholds?: ReadonlyMap<string, CalibratedThreshold>;
  }
): PermissionEvaluationResult {
  const injectionAssessment = decision.inboundText
    ? detectPromptInjection(decision.inboundText)
    : undefined;

  if (decision.manipulationDetected || injectionAssessment?.detected) {
    return {
      action: 'human',
      allowed: false,
      reason: 'prompt_injection_detected',
      matchedRuleId: 'security:prompt_injection_guard',
      downgraded: true
    };
  }

  // #297: the bar this intent has earned from the owner's decisions. Calibration can only raise it:
  // effectiveThreshold never returns less than the configured minimum.
  const configured = policy.minConfidence ?? 0.75;
  const minConfidence = decision.calibratedThresholds
    ? effectiveThreshold(decision.calibratedThresholds, decision.intent, configured)
    : configured;
  const confidence = decision.confidence ?? 0;

  if (confidence < minConfidence) {
    return {
      action: 'human',
      allowed: false,
      reason: 'low_confidence',
      matchedRuleId: null,
      downgraded: true
    };
  }

  // Find matching rule by intent
  const matchingRule = policy.rules.find((r) => r.intent === decision.intent || r.intent === '*');

  if (!matchingRule) {
    // The default is a ceiling like a rule's action: it never sends what the moderator chose to hold.
    // A handoff with no rule still reaches the owner as a draft, as #317 holds unmatched intents.
    const requested = decision.requestedAction === 'human' ? 'draft' : decision.requestedAction;
    const ceiling = applyModelCeiling(policy.defaultAction ?? 'human', requested);
    return {
      action: ceiling.action,
      allowed: ceiling.action !== 'human' && ceiling.action !== 'ignore',
      reason: ceiling.downgraded ? 'model_requested_less_autonomy' : 'no_matching_rule',
      matchedRuleId: null,
      downgraded: ceiling.downgraded
    };
  }

  if (matchingRule.effect === 'deny') {
    return {
      action: 'ignore',
      allowed: false,
      reason: 'rule_denied',
      matchedRuleId: matchingRule.id,
      downgraded: true
    };
  }

  if (matchingRule.effect === 'require_approval') {
    return {
      action: 'draft',
      allowed: true,
      reason: 'approval_required',
      matchedRuleId: matchingRule.id,
      downgraded: true
    };
  }

  // Effect is allow
  const targetAction = matchingRule.action ?? 'reply';
  const ceiling = applyModelCeiling(targetAction, decision.requestedAction);

  return {
    action: ceiling.action,
    allowed: true,
    reason: ceiling.downgraded ? 'model_requested_less_autonomy' : 'rule_allowed',
    matchedRuleId: matchingRule.id,
    downgraded: ceiling.downgraded
  };
}

export interface McpToolPermissionInput {
  agentMode: AgentMode;
  risk: 'readOnly' | 'mutating';
  requiresHumanApproval?: boolean;
  /** #439: 'customer' on customer-triggered turns; owner turns keep the legacy read policy. */
  lane?: 'customer' | 'owner';
  /** #439: proven customer-lane scoping of a read; absent means unproven (external/unknown). */
  readScope?: 'chat_scoped' | 'public_catalog' | 'approval' | 'excluded' | 'unknown';
}

export interface McpToolPermissionResult {
  decision: 'execute' | 'require_approval' | 'deny';
  reason: string;
}

/**
 * Evaluates whether an external MCP tool may execute automatically, must pause
 * for Copilot/human approval, or is blocked in human-only mode.
 */
export function evaluateMcpToolPermission(input: McpToolPermissionInput): McpToolPermissionResult {
  if (input.agentMode === 'human') {
    return { decision: 'deny', reason: 'human_mode_active' };
  }

  if (input.risk === 'readOnly') {
    // #439: in a customer-triggered turn a read executes silently only when it is
    // proven chat-scoped or public catalog data. Brand-global and unproven reads
    // hold for owner approval; excluded reads are denied outright.
    if (input.lane === 'customer') {
      if (input.readScope === 'chat_scoped' || input.readScope === 'public_catalog') {
        return { decision: 'execute', reason: 'customer_lane_scoped_read_allowed' };
      }
      if (input.readScope === 'excluded') {
        return { decision: 'deny', reason: 'customer_lane_read_excluded' };
      }
      return { decision: 'require_approval', reason: 'customer_lane_read_requires_approval' };
    }
    return { decision: 'execute', reason: 'readonly_tool_allowed' };
  }

  // Mutating or unknown tools require human approval in copilot mode or when explicitly flagged.
  if (input.agentMode === 'copilot') {
    return { decision: 'require_approval', reason: 'copilot_mutating_approval_required' };
  }

  if (input.requiresHumanApproval) {
    return { decision: 'require_approval', reason: 'tool_requires_human_approval' };
  }

  return { decision: 'execute', reason: 'autopilot_mutating_allowed' };
}
