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

describe('the calibrated autopilot threshold (#297)', () => {
  const policy: PolicyConfig = {
    version: 1,
    defaultAction: 'reply',
    minConfidence: 0.75,
    rules: [{ id: 'faq_rule', intent: 'general_faq', effect: 'allow', action: 'reply' }]
  };
  const calibrated = new Map([['general_faq', { intent: 'general_faq', threshold: 0.9, samples: 200, measuredErrorRate: 0.01 }]]);

  it('holds a reply that clears the configured minimum but not the learned one', () => {
    const without = evaluatePermission(policy, { intent: 'general_faq', confidence: 0.8, requestedAction: 'reply' });
    expect(without.action).toBe('reply');
    const withCalibration = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.8, requestedAction: 'reply', calibratedThresholds: calibrated
    });
    expect(withCalibration.action).toBe('human');
    expect(withCalibration.reason).toBe('low_confidence');
  });

  it('sends when the reply clears the learned threshold', () => {
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.95, requestedAction: 'reply', calibratedThresholds: calibrated
    });
    expect(result.action).toBe('reply');
  });

  it('leaves an intent with no calibration on the configured minimum', () => {
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.8, requestedAction: 'reply', calibratedThresholds: new Map()
    });
    expect(result.action).toBe('reply');
  });

  it('cannot lower the bar below the configured minimum', () => {
    const low = new Map([['general_faq', { intent: 'general_faq', threshold: 0.2, samples: 200, measuredErrorRate: 0 }]]);
    const result = evaluatePermission(policy, {
      intent: 'general_faq', confidence: 0.5, requestedAction: 'reply', calibratedThresholds: low
    });
    expect(result.action).toBe('human');
  });
});
