import type { AgentDecision, AgentMode, AutonomyAction, PolicyConfig } from './types';
import { detectPromptInjection } from './prompt-injection-guard';
import { floorFor, withFloor, type CustomerTurnState } from './customer-state';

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
    /** #294: this chat's recent turns, in order; the last one sets the floor with the trajectory. */
    customerStates?: readonly CustomerTurnState[];
  }
): PermissionEvaluationResult {
  // #294: a commercial risk while the customer is cooling off or escalating belongs to the owner. The
  // floor is computed once and applied to whatever this function decided; it can only add caution.
  const floor = decision.customerStates ? floorFor(decision.customerStates) : undefined;
  const applyFloor = (result: PermissionEvaluationResult): PermissionEvaluationResult => {
    if (!floor) return result;
    const action = withFloor(result.action, floor);
    if (action === result.action) return result;
    return {
      action,
      allowed: action !== 'human' && action !== 'ignore',
      reason: `${result.reason}+customer_state_floor`,
      matchedRuleId: result.matchedRuleId,
      downgraded: true
    };
  };
  const injectionAssessment = decision.inboundText
    ? detectPromptInjection(decision.inboundText)
    : undefined;

  if (decision.manipulationDetected || injectionAssessment?.detected) {
    return applyFloor({
      action: 'human',
      allowed: false,
      reason: 'prompt_injection_detected',
      matchedRuleId: 'security:prompt_injection_guard',
      downgraded: true
    });
  }

  const minConfidence = policy.minConfidence ?? 0.75;
  const confidence = decision.confidence ?? 0;

  if (confidence < minConfidence) {
    return applyFloor({
      action: 'human',
      allowed: false,
      reason: 'low_confidence',
      matchedRuleId: null,
      downgraded: true
    });
  }

  // Find matching rule by intent
  const matchingRule = policy.rules.find((r) => r.intent === decision.intent || r.intent === '*');

  if (!matchingRule) {
    // The default is a ceiling like a rule's action: it never sends what the moderator chose to hold.
    // A handoff with no rule still reaches the owner as a draft, as #317 holds unmatched intents.
    const requested = decision.requestedAction === 'human' ? 'draft' : decision.requestedAction;
    const ceiling = applyModelCeiling(policy.defaultAction ?? 'human', requested);
    return applyFloor({
      action: ceiling.action,
      allowed: ceiling.action !== 'human' && ceiling.action !== 'ignore',
      reason: ceiling.downgraded ? 'model_requested_less_autonomy' : 'no_matching_rule',
      matchedRuleId: null,
      downgraded: ceiling.downgraded
    });
  }

  if (matchingRule.effect === 'deny') {
    return applyFloor({
      action: 'ignore',
      allowed: false,
      reason: 'rule_denied',
      matchedRuleId: matchingRule.id,
      downgraded: true
    });
  }

  if (matchingRule.effect === 'require_approval') {
    return applyFloor({
      action: 'draft',
      allowed: true,
      reason: 'approval_required',
      matchedRuleId: matchingRule.id,
      downgraded: true
    });
  }

  // Effect is allow
  const targetAction = matchingRule.action ?? 'reply';
  const ceiling = applyModelCeiling(targetAction, decision.requestedAction);

  return applyFloor({
    action: ceiling.action,
    allowed: true,
    reason: ceiling.downgraded ? 'model_requested_less_autonomy' : 'rule_allowed',
    matchedRuleId: matchingRule.id,
    downgraded: ceiling.downgraded
  });
}

export interface McpToolPermissionInput {
  agentMode: AgentMode;
  risk: 'readOnly' | 'mutating';
  /** true: always hold. false: the server config opted this tool out by name. Absent: fail closed. */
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
    if (input.lane === 'customer' && input.readScope === 'excluded') {
      return { decision: 'deny', reason: 'customer_lane_read_excluded' };
    }
    if (input.requiresHumanApproval === true) {
      return { decision: 'require_approval', reason: 'tool_requires_human_approval' };
    }
    if (input.lane === 'customer') {
      if (input.readScope === 'chat_scoped' || input.readScope === 'public_catalog') {
        return { decision: 'execute', reason: 'customer_lane_scoped_read_allowed' };
      }
      return { decision: 'require_approval', reason: 'customer_lane_read_requires_approval' };
    }
    return { decision: 'execute', reason: 'readonly_tool_allowed' };
  }

  // Copilot cannot opt out of write approval.
  if (input.agentMode === 'copilot') {
    return { decision: 'require_approval', reason: 'copilot_mutating_approval_required' };
  }

  // An external write can run on autopilot only after a per-tool config opt-out.
  if (input.requiresHumanApproval !== false) {
    return {
      decision: 'require_approval',
      reason: input.requiresHumanApproval === true ? 'tool_requires_human_approval' : 'mutating_tool_requires_approval_by_default'
    };
  }

  return { decision: 'execute', reason: 'autopilot_mutating_allowed' };
}
