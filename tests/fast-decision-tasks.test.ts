import { describe, expect, it } from 'bun:test';
function mustTask(id: string): FastDecisionTask {
  const task = getFastDecisionTask(id);
  if (!task) throw new Error(`missing task ${id}`);
  return task;
}

import {
  FAST_DECISION_TASKS,
  FastDecisionCircuitBreaker,
  combineFastDecisionOutcome,
  computeConcordance,
  getFastDecisionTask,
  incumbentSentimentHandoff,
  promotionChecklist,
  resolveEffectiveState,
  type FastDecisionTask,
} from '../src/ai/fast-decision/tasks';

describe('fast-decision task registry (#456)', () => {
  it('seeds model_route, sentiment_handoff and manipulation_signal', () => {
    expect(FAST_DECISION_TASKS.map((t) => t.id)).toEqual([
      'model_route',
      'sentiment_handoff',
      'manipulation_signal',
    ]);
    const route = getFastDecisionTask('model_route');
    expect(route?.family).toBe('replace');
    expect(route?.incumbent).toBe('local_orchestrator');
    expect(route?.outcomes).toEqual(['trivial', 'standard', 'complex']);
    expect(getFastDecisionTask('sentiment_handoff')?.family).toBe('add');
    expect(getFastDecisionTask('manipulation_signal')?.family).toBe('add');
    expect(getFastDecisionTask('manipulation_signal')?.incumbent).toBe('prompt_injection_guard');
    for (const task of FAST_DECISION_TASKS) {
      expect(task.dataScope).toBe('last_message_scrubbed');
      expect(task.primitive).toBe('choice');
    }
    expect(getFastDecisionTask('nope')).toBeUndefined();
  });

  it('sentiment incumbent flags distress but not ordinary questions', () => {
    expect(incumbentSentimentHandoff('I am furious, this is the worst service, I will report you')).toBe(true);
    expect(incumbentSentimentHandoff('أنا غاضب جداً وهشتكي لحماية المستهلك')).toBe(true);
    expect(incumbentSentimentHandoff('What are your opening hours?')).toBe(false);
    expect(incumbentSentimentHandoff('شكراً جزيلاً، تمام')).toBe(false);
    expect(incumbentSentimentHandoff('')).toBe(false);
  });
});

describe('lifecycle effective-state resolver (#456)', () => {
  const route = mustTask('model_route');
  const base = { jevConfigured: true, routerEnabled: true };

  it('defaults to observing when nothing was stored', () => {
    expect(resolveEffectiveState(route, { ...base }).state).toBe('observing');
  });

  it('honours an explicit stored deciding state', () => {
    expect(resolveEffectiveState(route, { ...base, stored: 'deciding' }).state).toBe('deciding');
  });

  it('env override wins over stored state', () => {
    expect(resolveEffectiveState(route, { ...base, stored: 'deciding', envOverride: 'off' }).state).toBe('off');
    expect(resolveEffectiveState(route, { ...base, stored: 'off', envOverride: 'deciding' }).state).toBe('deciding');
  });

  it('fails closed: invalid stored state never resolves to deciding', () => {
    const resolved = resolveEffectiveState(route, { ...base, stored: 'banana' });
    expect(resolved.state).toBe('observing');
    expect(resolved.blockers).toContain('invalid_stored_state');
  });

  it('fails closed: unconfigured Jev resolves to off with a blocker', () => {
    const resolved = resolveEffectiveState(route, { jevConfigured: false, routerEnabled: true, stored: 'deciding' });
    expect(resolved.state).toBe('off');
    expect(resolved.blockers).toContain('jev_not_configured');
  });

  it('router disabled forces off regardless of stored state', () => {
    const resolved = resolveEffectiveState(route, { jevConfigured: true, routerEnabled: false, stored: 'deciding' });
    expect(resolved.state).toBe('off');
    expect(resolved.blockers).toContain('router_disabled');
  });

  it('observe-only tasks never resolve to deciding', () => {
    const observeOnly: FastDecisionTask = { ...route, observeOnly: true };
    const resolved = resolveEffectiveState(observeOnly, { ...base, stored: 'deciding' });
    expect(resolved.state).toBe('observing');
    expect(resolved.blockers).toContain('observe_only');
  });
});

describe('family outcome combiners (#456)', () => {
  const route = mustTask('model_route');
  const sentiment = mustTask('sentiment_handoff');
  const cascade: FastDecisionTask = { ...sentiment, id: 'cascade_probe', family: 'cascade' };

  it('replace: Jev outcome replaces the incumbent, incumbent is the fallback', () => {
    expect(combineFastDecisionOutcome(route, 'standard', 'complex')).toBe('complex');
    expect(combineFastDecisionOutcome(route, 'standard', null)).toBe('standard');
  });

  it('add: Jev can raise an alert but can never erase an incumbent alert', () => {
    expect(combineFastDecisionOutcome(sentiment, 'handoff', 'continue')).toBe('handoff');
    expect(combineFastDecisionOutcome(sentiment, 'continue', 'handoff')).toBe('handoff');
    expect(combineFastDecisionOutcome(sentiment, 'continue', 'continue')).toBe('continue');
    expect(combineFastDecisionOutcome(sentiment, 'handoff', null)).toBe('handoff');
    expect(combineFastDecisionOutcome(sentiment, 'continue', null)).toBe('continue');
  });

  it('cascade: incumbent alert stands; otherwise Jev decides', () => {
    expect(combineFastDecisionOutcome(cascade, 'handoff', 'continue')).toBe('handoff');
    expect(combineFastDecisionOutcome(cascade, 'continue', 'handoff')).toBe('handoff');
    expect(combineFastDecisionOutcome(cascade, 'continue', null)).toBe('continue');
  });
});

describe('outcome-level concordance math (#456)', () => {
  it('counts only compared observations and reports a null rate when empty', () => {
    expect(computeConcordance([])).toEqual({ compared: 0, agreed: 0, rate: null });
    expect(computeConcordance([{ agreed: true }, { agreed: false }, { agreed: null }, { agreed: true }]))
      .toEqual({ compared: 3, agreed: 2, rate: 2 / 3 });
  });
});

describe('per-task circuit breaker (#456)', () => {
  it('opens after the failure threshold, half-opens after cooldown, closes on success', () => {
    let now = 1_000_000;
    const breaker = new FastDecisionCircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000, now: () => now });
    expect(breaker.allow()).toBe(true);
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.snapshot().state).toBe('closed');
    breaker.recordFailure();
    expect(breaker.snapshot().state).toBe('open');
    expect(breaker.allow()).toBe(false);
    now += 59_999;
    expect(breaker.allow()).toBe(false);
    now += 1;
    expect(breaker.snapshot().state).toBe('half_open');
    expect(breaker.allow()).toBe(true);
    breaker.recordSuccess();
    expect(breaker.snapshot()).toEqual({ state: 'closed', consecutiveFailures: 0 });
  });

  it('a half-open failure re-opens the breaker', () => {
    let now = 0;
    const breaker = new FastDecisionCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: () => now });
    breaker.recordFailure();
    now += 1000;
    expect(breaker.allow()).toBe(true);
    breaker.recordFailure();
    expect(breaker.snapshot().state).toBe('open');
    expect(breaker.allow()).toBe(false);
  });
});

describe('promotion checklist (#456)', () => {
  const route = mustTask('model_route');

  it('shows unmet evidence as blockers without auto-enforcing them', () => {
    const { items, blockers } = promotionChecklist(route, {
      jevConfigured: true,
      compared30d: 4,
      concordanceRate30d: 0.5,
      coverageRate30d: 0.4,
      breakerState: 'open',
    });
    expect(blockers).toContain('insufficient_observations');
    expect(blockers).toContain('low_concordance');
    expect(blockers).toContain('high_coverage_loss');
    expect(blockers).toContain('circuit_open');
    expect(items.every((item) => typeof item.met === 'boolean' && item.label.length > 0)).toBe(true);
  });

  it('reports no blockers when the evidence is healthy', () => {
    const { blockers } = promotionChecklist(route, {
      jevConfigured: true,
      compared30d: 120,
      concordanceRate30d: 0.93,
      coverageRate30d: 0.02,
      breakerState: 'closed',
    });
    expect(blockers).toEqual([]);
  });
});
