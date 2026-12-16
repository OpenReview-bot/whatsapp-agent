import { describe, expect, it } from 'bun:test';
import { evaluatePermission, applyModelCeiling } from '../src/domain/permission-engine';
import type { PolicyConfig } from '../src/domain/types';

describe('Permission Engine', () => {
  const samplePolicy: PolicyConfig = {
    version: 1,
    defaultAction: 'human',
    minConfidence: 0.8,
    rules: [
      { id: 'faq_rule', intent: 'faq_inquiry', effect: 'allow', action: 'reply' },
      { id: 'refund_rule', intent: 'refund_request', effect: 'require_approval', action: 'draft' },
      { id: 'spam_rule', intent: 'spam', effect: 'deny', action: 'ignore' }
    ]
  };

  /** An intent no rule covers, under the given default and model request. */
  const evaluate = (defaultAction: PolicyConfig['defaultAction'], requestedAction: PolicyConfig['defaultAction']) =>
    evaluatePermission({ ...samplePolicy, defaultAction }, { intent: 'complaint', confidence: 0.95, requestedAction });

  it('allows reply for high-confidence faq intent', () => {
    const result = evaluatePermission(samplePolicy, {
      intent: 'faq_inquiry',
      confidence: 0.95
    });
    expect(result.allowed).toBe(true);
    expect(result.action).toBe('reply');
    expect(result.matchedRuleId).toBe('faq_rule');
  });

  it('downgrades to human when confidence is below minimum threshold', () => {
    const result = evaluatePermission(samplePolicy, {
      intent: 'faq_inquiry',
      confidence: 0.65
    });
    expect(result.allowed).toBe(false);
    expect(result.action).toBe('human');
    expect(result.reason).toBe('low_confidence');
    expect(result.downgraded).toBe(true);
  });

  it('forces draft when rule requires approval', () => {
    const result = evaluatePermission(samplePolicy, {
      intent: 'refund_request',
      confidence: 0.9
    });
    expect(result.allowed).toBe(true);
    expect(result.action).toBe('draft');
    expect(result.reason).toBe('approval_required');
  });

  it('denies spam intents', () => {
    const result = evaluatePermission(samplePolicy, {
      intent: 'spam',
      confidence: 0.99
    });
    expect(result.allowed).toBe(false);
    expect(result.action).toBe('ignore');
  });

  it('never lets the default action for an unmatched intent go above what was asked for', () => {
    expect(evaluate('reply', 'draft')).toMatchObject({ action: 'draft', allowed: true, reason: 'model_requested_less_autonomy', matchedRuleId: null, downgraded: true });
    expect(evaluate('reply', 'reply')).toMatchObject({ action: 'reply', allowed: true, reason: 'no_matching_rule', downgraded: false });
    expect(evaluate('draft', 'reply').action).toBe('draft');
    expect(evaluate('human', 'reply')).toMatchObject({ action: 'human', allowed: false });
  });

  it('keeps an unmatched turn the model hands off as a draft for the owner, and lets an ignore stand', () => {
    for (const defaultAction of ['reply', 'draft'] as const) {
      expect(evaluate(defaultAction, 'human').action).toBe('draft');
      expect(evaluate(defaultAction, 'ignore')).toMatchObject({ action: 'ignore', allowed: false });
    }
  });

  it('applies model ceiling when model requested lower autonomy', () => {
    const ceiling = applyModelCeiling('reply', 'draft');
    expect(ceiling.action).toBe('draft');
    expect(ceiling.downgraded).toBe(true);
  });
});

const customerState = (affect: 'positive' | 'neutral' | 'negative', intensity: 0 | 1 | 2, pragmaticIntent: 'price_objection' | 'complaint' | 'purchase_intent') =>
  ({ at: 1, pragmaticIntent, affect, intensity, beliefs: [], desire: null, nextStep: null, evidence: [] });

describe('the customer-state floor in the permission path (#294)', () => {
  const policy: PolicyConfig = {
    version: 1,
    defaultAction: 'reply',
    minConfidence: 0.5,
    rules: [{ id: 'faq_rule', intent: 'general_faq', effect: 'allow', action: 'reply' }]
  };

  it('holds a price objection while the customer is cooling off', () => {
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.9, requestedAction: 'reply',
      customerStates: [customerState('negative', 0, 'price_objection'), customerState('negative', 0, 'price_objection')]
    });
    expect(result.action).toBe('draft');
    expect(result.downgraded).toBe(true);
    expect(result.reason).toContain('customer_state_floor');
  });

  it('hands an escalating complaint to a human', () => {
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.9, requestedAction: 'reply',
      customerStates: [customerState('negative', 1, 'complaint'), customerState('negative', 2, 'complaint')]
    });
    expect(result.action).toBe('human');
    expect(result.allowed).toBe(false);
  });

  it('leaves a warming purchase intent alone', () => {
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.9, requestedAction: 'reply',
      customerStates: [customerState('positive', 0, 'purchase_intent'), customerState('positive', 1, 'purchase_intent')]
    });
    expect(result.action).toBe('reply');
    expect(result.downgraded).toBe(false);
  });

  it('changes nothing when the turn stated no state', () => {
    const result = evaluatePermission(policy, { intent: 'general_faq', confidence: 0.9, requestedAction: 'reply' });
    expect(result.action).toBe('reply');
  });

  it('never turns a silent or held turn into a send', () => {
    const denied = evaluatePermission(
      { ...policy, rules: [{ id: 'spam_rule', intent: 'general_faq', effect: 'deny', action: 'ignore' }] },
      { intent: 'general_faq', confidence: 0.9, customerStates: [customerState('positive', 2, 'purchase_intent'), customerState('positive', 2, 'purchase_intent')] }
    );
    expect(denied.action).toBe('ignore');
  });
});
