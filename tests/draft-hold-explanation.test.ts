import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { explainDraftHold, withDraftHold } from '../src/domain/draft-hold-explanation';
import type { DraftHoldGuard } from '../src/domain/draft-hold-explanation';
import type { AgentDraft } from '../src/domain/types';

// #946: a pending draft can be stopped by any of several guards, but only the two hold kinds
// carry an owner-facing line. These tests pin the single answer the panel shows, and the
// precedence when a draft carries more than one signal at once.

function draft(over: Partial<AgentDraft> = {}): AgentDraft {
  return {
    id: 'd1',
    chatId: 'c1',
    incomingMessageId: 'm1',
    incomingText: 'hi',
    proposedReply: 'hello',
    reasoning: 'answer',
    confidence: 0.9,
    status: 'pending',
    createdAt: 1,
    ...over,
  };
}

describe('explainDraftHold', () => {
  it('names the autopilot reply cap and carries the count', () => {
    const explanation = explainDraftHold(draft({
      hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap', used: 40, cap: 40, heldAt: 1, handoffNote: 'note' },
    }));
    expect(explanation.guard).toBe('autopilot_reply_cap');
    expect(explanation.facts).toEqual({ used: 40, cap: 40 });
  });

  it('keeps the reply cap when the count could not be verified', () => {
    const explanation = explainDraftHold(draft({
      hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap_unavailable', used: null, cap: 40, heldAt: 1, handoffNote: 'note' },
    }));
    expect(explanation.guard).toBe('autopilot_reply_cap');
    expect(explanation.facts).toEqual({ used: null, cap: 40 });
  });

  it('names the automation standdown with what the dispatch read back', () => {
    const explanation = explainDraftHold(draft({
      hold: {
        kind: 'automation_standdown',
        reason: 'automation_dispatch_unknown',
        disposition: 'unknown',
        ruleIds: ['r1', 'r2'],
        heldAt: 1,
        handoffNote: 'note',
      },
    }));
    expect(explanation.guard).toBe('automation_standdown');
    expect(explanation.facts).toEqual({ disposition: 'unknown', ruleIds: ['r1', 'r2'] });
  });

  it('puts an explicit hold ahead of an unverified claim on the same draft', () => {
    const explanation = explainDraftHold(draft({
      hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap', used: 40, cap: 40, heldAt: 1, handoffNote: 'note' },
      claimGate: { claims: ['x'], unverified: ['x'], evidence: [] },
      gate: { action: 'draft', reason: 'low_confidence', features: { claimGateHeld: true } },
    }));
    expect(explanation.guard).toBe('autopilot_reply_cap');
  });

  it('names a prompt-injection hold before the confidence that came with it', () => {
    const explanation = explainDraftHold(draft({
      confidence: 0.1,
      gate: { action: 'draft', reason: 'prompt_injection_detected', minConfidence: 0.75 },
    }));
    expect(explanation.guard).toBe('prompt_injection');
    expect(explanation.facts).toEqual({});
  });

  it('names a tool approval from the pending call', () => {
    const explanation = explainDraftHold(draft({
      toolCall: { namespacedName: 'crm.update_lead', serverName: 'crm', toolName: 'update_lead', args: {}, risk: 'mutating' },
      gate: { action: 'draft', reason: 'tool_approval_required', features: { toolDraft: true } },
    }));
    expect(explanation.guard).toBe('tool_approval');
    expect(explanation.facts).toEqual({ tool: 'crm.update_lead' });
  });

  it('names a tool approval from the gate reason alone', () => {
    const explanation = explainDraftHold(draft({
      gate: { action: 'draft', reason: 'copilot_mutating_approval_required' },
    }));
    expect(explanation.guard).toBe('tool_approval');
    expect(explanation.facts).toEqual({});
  });

  it('names the planner preview that a draft came from', () => {
    const explanation = explainDraftHold(draft({
      gate: { action: 'draft', reason: 'planner_preview_required', features: { toolDraft: true } },
    }));
    expect(explanation.guard).toBe('planner_preview');
  });

  it('names the claim gate and counts the claims it could not back', () => {
    const explanation = explainDraftHold(draft({
      claimGate: { claims: ['free shipping', 'in stock'], unverified: ['free shipping'], evidence: [] },
      gate: { action: 'draft', reason: 'sales_held', features: { claimGateHeld: true, claimGateUnverified: 1 } },
    }));
    expect(explanation.guard).toBe('claim_gate');
    expect(explanation.facts).toEqual({ unverifiedCount: 1 });
  });

  it('names rule checks when a rule held the reply', () => {
    const explanation = explainDraftHold(draft({
      gate: { action: 'draft', reason: 'approval_required', matchedRuleId: 'rule-7', features: { checksHeld: true } },
    }));
    expect(explanation.guard).toBe('rule_checks');
    expect(explanation.facts).toEqual({ matchedRuleId: 'rule-7' });
  });

  it('names low confidence and carries both numbers', () => {
    const explanation = explainDraftHold(draft({
      confidence: 0.4,
      gate: { action: 'draft', reason: 'low_confidence', minConfidence: 0.75 },
    }));
    expect(explanation.guard).toBe('low_confidence');
    expect(explanation.facts).toEqual({ confidence: 0.4, minConfidence: 0.75 });
  });

  it('reads a reason the gate composed with the customer-state floor', () => {
    const explanation = explainDraftHold(draft({
      confidence: 0.4,
      gate: { action: 'draft', reason: 'low_confidence+customer_state_floor', minConfidence: 0.75 },
    }));
    expect(explanation.guard).toBe('low_confidence');
  });

  it('names a rule denial', () => {
    const explanation = explainDraftHold(draft({
      gate: { action: 'draft', reason: 'rule_denied', matchedRuleId: 'rule-3' },
    }));
    expect(explanation.guard).toBe('rule_denied');
    expect(explanation.facts).toEqual({ matchedRuleId: 'rule-3' });
  });

  it('names a rule that requires the owner\'s approval', () => {
    const explanation = explainDraftHold(draft({ gate: { action: 'draft', reason: 'approval_required', matchedRuleId: 'rule-9' } }));
    expect(explanation.guard).toBe('approval_required');
    expect(explanation.facts).toEqual({ matchedRuleId: 'rule-9' });
  });

  it('names the two ceiling reasons a draft can come from', () => {
    expect(explainDraftHold(draft({ gate: { action: 'draft', reason: 'no_matching_rule' } })).guard).toBe('no_matching_rule');
    expect(explainDraftHold(draft({ gate: { action: 'draft', reason: 'model_requested_less_autonomy' } })).guard).toBe('model_requested_hold');
  });

  it('names human mode', () => {
    const explanation = explainDraftHold(draft({ gate: { action: 'draft', reason: 'human_mode_active' } }));
    expect(explanation.guard).toBe('human_mode');
  });

  it('names the deterministic draft creators', () => {
    const cases: Array<[string, DraftHoldGuard]> = [
      ['proactive_draft', 'proactive_draft'],
      ['predictive_score', 'predictive_score'],
      ['acknowledgement_rule', 'acknowledgement_rule'],
      ['sales_held', 'sales_held'],
      ['operator_claim_gate', 'operator_claim_gate'],
    ];
    for (const [reason, guard] of cases) {
      const explanation = explainDraftHold(draft({ gate: { action: 'draft', reason } }));
      expect({ reason, guard: explanation.guard }).toEqual({ reason, guard });
    }
  });

  it('answers unknown, and invents nothing, for a reason this build does not know', () => {
    const explanation = explainDraftHold(draft({ gate: { action: 'draft', reason: 'a_reason_from_a_newer_build' } }));
    expect(explanation.guard).toBe('unknown');
    expect(explanation.facts).toEqual({});
  });

  it('answers unknown for a draft with no gate and no hold', () => {
    expect(explainDraftHold(draft()).guard).toBe('unknown');
  });

  it('ignores claimGate and checksHeld features when the gate action is human or ignore', () => {
    const humanLow = explainDraftHold(draft({
      confidence: 0.4,
      gate: {
        action: 'human',
        reason: 'low_confidence',
        minConfidence: 0.7,
        features: { claimGateHeld: true, claimGateUnverified: 2, checksHeld: true },
      },
    }));
    expect(humanLow).toEqual({ guard: 'low_confidence', facts: { confidence: 0.4, minConfidence: 0.7 } });

    const ignoreDraft = explainDraftHold(draft({
      gate: {
        action: 'ignore',
        reason: 'rule_denied',
        matchedRuleId: 'r1',
        features: { claimGateHeld: true, claimGateUnverified: 1, checksHeld: true },
      },
    }));
    expect(ignoreDraft).toEqual({ guard: 'rule_denied', facts: { matchedRuleId: 'r1' } });

    const appliedClaim = explainDraftHold(draft({
      gate: {
        action: 'draft',
        reason: 'low_confidence',
        features: { claimGateHeld: true, claimGateUnverified: 2 },
      },
    }));
    expect(appliedClaim).toEqual({ guard: 'claim_gate', facts: { unverifiedCount: 2 } });

    const appliedChecks = explainDraftHold(draft({
      gate: {
        action: 'draft',
        reason: 'low_confidence',
        matchedRuleId: 'r2',
        features: { checksHeld: true },
      },
    }));
    expect(appliedChecks).toEqual({ guard: 'rule_checks', facts: { matchedRuleId: 'r2' } });
  });

  it('withDraftHold attaches heldBy without mutating the source draft', () => {
    const source = draft({
      confidence: 0.3,
      gate: { action: 'draft', reason: 'low_confidence', minConfidence: 0.75 },
    });
    const enriched = withDraftHold(source);
    expect(enriched.heldBy).toEqual({ guard: 'low_confidence', facts: { confidence: 0.3, minConfidence: 0.75 } });
    expect('heldBy' in source).toBe(false);
  });
});

describe('guard coverage', () => {
  // Drift guard: a new draft-creating gate reason must be given an owner-facing name here,
  // not silently read as unknown. Read from source so the test fails where the code is written.
  const files = [
    'src/domain/memory-store.ts',
    'src/agent/proactive-coordinator.ts',
    'src/agent/reply-cap.ts',
    'src/agent/automation-standdown.ts',
    'src/agent/turn-coordinator.ts',
    'src/agent/inbound-planner.ts',
    'src/ai/moderator-agent-lanes.ts',
    'src/ai/moderator-agent-decide.ts',
  ];

  it('names every literal gate reason the code can put on a draft', () => {
    const found = new Set<string>();
    for (const file of files) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      for (const block of source.matchAll(/gate:\s*\{[^}]*?reason:\s*([^,}]+)/gs)) {
        const expr = block[1] ?? '';
        for (const literal of expr.matchAll(/'([a-z_+]+)'/g)) {
          if (literal[1]) found.add(literal[1]);
        }
      }
    }
    expect(found.size).toBeGreaterThan(5);
    const unnamed = [...found].filter((reason) => explainDraftHold(draft({ gate: { action: 'draft', reason } })).guard === 'unknown');
    expect(unnamed).toEqual([]);
  });

  it('names every hold outcome the permission engine can hand to a draft, and leaves allowed reads alone', () => {
    const source = readFileSync(new URL('../src/domain/permission-engine.ts', import.meta.url), 'utf8');
    const reasons = new Set<string>();
    for (const block of source.matchAll(/reason:\s*([^,}]+)/g)) {
      const expr = block[1] ?? '';
      for (const literal of expr.matchAll(/'([a-z_+]+)'/g)) {
        if (literal[1]) reasons.add(literal[1]);
      }
    }
    expect(reasons.size).toBeGreaterThan(5);
    // Reasons that decide an allowed read or send never hold a draft.
    const notHolds = new Set([
      'readonly_tool_allowed',
      'autopilot_mutating_allowed',
      'customer_lane_read_allowed',
      'customer_lane_scoped_read_allowed',
      'rule_allowed',
      'customer_lane_read_excluded',
    ]);
    const unnamed = [...reasons]
      .filter((reason) => !notHolds.has(reason))
      .filter((reason) => explainDraftHold(draft({ gate: { action: 'draft', reason } })).guard === 'unknown');
    expect(unnamed).toEqual([]);
  });
});
