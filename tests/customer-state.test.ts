import { describe, expect, it } from 'bun:test';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import {
  MAX_STATE_TURNS,
  appendCustomerState,
  formatCustomerState,
  parseCustomerTurnState,
  reconcileAffect,
  routingFloor,
  trajectory,
  withFloor,
  type CustomerTurnState
} from '../src/domain/customer-state';

// #294: a customer's direction, and a floor that can only ever make the agent more careful.

const state = (affect: 'positive' | 'neutral' | 'negative', intensity: 0 | 1 | 2, extra: Partial<CustomerTurnState> = {}): CustomerTurnState => ({
  at: 1,
  pragmaticIntent: 'price_objection',
  affect,
  intensity,
  beliefs: [],
  desire: null,
  nextStep: null,
  evidence: [],
  ...extra
});

describe('one turn of customer state (#294)', () => {
  it('reads a well-formed state and keeps the evidence that justifies it', () => {
    const parsed = parseCustomerTurnState({
      pragmaticIntent: 'price_objection',
      affect: 'negative',
      intensity: 2,
      beliefs: ['السعر شامل الشحن'],
      desire: 'خصم',
      nextStep: 'هيسأل تاني',
      evidence: ['غالي اوي']
    }, 1234);
    expect(parsed).toEqual({
      at: 1234,
      pragmaticIntent: 'price_objection',
      affect: 'negative',
      intensity: 2,
      beliefs: ['السعر شامل الشحن'],
      desire: 'خصم',
      nextStep: 'هيسأل تاني',
      evidence: ['غالي اوي']
    });
  });

  it('drops a state whose labels it cannot read, rather than guessing one', () => {
    expect(parseCustomerTurnState({ pragmaticIntent: 'price_objection', affect: 'furious' }, 1)).toBeUndefined();
    expect(parseCustomerTurnState({ pragmaticIntent: 'wanting_stuff', affect: 'negative' }, 1)).toBeUndefined();
    expect(parseCustomerTurnState({ affect: 'negative' }, 1)).toBeUndefined();
    expect(parseCustomerTurnState('nope', 1)).toBeUndefined();
  });

  it('treats a missing intensity as calm and caps the lists', () => {
    const parsed = parseCustomerTurnState({
      pragmaticIntent: 'question', affect: 'neutral',
      beliefs: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], evidence: Array.from({ length: 9 }, (_, index) => `e${index}`)
    }, 5);
    expect(parsed?.intensity).toBe(0);
    expect(parsed?.beliefs).toHaveLength(5);
    expect(parsed?.evidence).toHaveLength(5);
  });

  it('keeps only the last ten turns', () => {
    let history: CustomerTurnState[] = [];
    for (let index = 0; index < MAX_STATE_TURNS + 4; index += 1) {
      history = appendCustomerState(history, { ...state('neutral', 0), at: index });
    }
    expect(history).toHaveLength(MAX_STATE_TURNS);
    expect(history[0]?.at).toBe(4);
    expect(history[history.length - 1]?.at).toBe(MAX_STATE_TURNS + 3);
  });
});

describe('the direction of the last turns (#294)', () => {
  it('is stable with one turn or none', () => {
    expect(trajectory([])).toBe('stable');
    expect(trajectory([state('negative', 2)])).toBe('stable');
  });

  it('escalates while an angry customer stays angry at high intensity', () => {
    expect(trajectory([state('negative', 1), state('negative', 2)])).toBe('escalating');
  });

  it('cools when the complaint is firm but not heated', () => {
    expect(trajectory([state('negative', 0), state('negative', 0)])).toBe('cooling');
  });

  it('recovers when the customer comes back up from a bad turn', () => {
    expect(trajectory([state('negative', 2), state('neutral', 0)])).toBe('recovering');
    expect(trajectory([state('negative', 1), state('positive', 1)])).toBe('recovering');
  });

  it('warms while a happy customer gets happier', () => {
    expect(trajectory([state('positive', 0), state('positive', 2)])).toBe('warming');
  });

  it('reads only the last three turns, so an old bad turn cannot dominate', () => {
    const series = [state('negative', 2), state('positive', 1), state('positive', 1)];
    expect(trajectory(series)).toBe('stable');
  });
});

describe('the action floor (#294)', () => {
  it('holds a price objection for the owner while the customer cools off or escalates', () => {
    expect(routingFloor('price_objection', 'cooling')).toBe('draft');
    expect(routingFloor('price_objection', 'escalating')).toBe('draft');
    expect(routingFloor('price_objection', 'warming')).toBe('reply');
  });

  it('hands an escalating complaint to a human and holds a calmer one', () => {
    expect(routingFloor('complaint', 'escalating')).toBe('human');
    expect(routingFloor('complaint', 'cooling')).toBe('draft');
    expect(routingFloor('complaint', 'stable')).toBe('draft');
    expect(routingFloor('complaint', 'recovering')).toBe('reply');
  });

  it('lets a warming purchase intent reply', () => {
    expect(routingFloor('purchase_intent', 'warming')).toBe('reply');
  });

  it('never relaxes what the policy already decided', () => {
    for (const action of ['reply', 'draft', 'human', 'ignore', 'act'] as const) {
      for (const intent of ['complaint', 'price_objection', 'purchase_intent'] as const) {
        for (const direction of ['warming', 'stable', 'cooling', 'escalating', 'recovering'] as const) {
          const floored = withFloor(action, routingFloor(intent, direction));
          const rank = { reply: 0, act: 1, ignore: 2, draft: 2, human: 3 };
          expect(rank[floored]).toBeGreaterThanOrEqual(rank[action]);
        }
      }
    }
  });
});

describe('the prompt summary (#294)', () => {
  it('renders nothing before the first turn', () => {
    expect(formatCustomerState([])).toBe('');
  });

  it('carries the last state and the direction in one line', () => {
    const line = formatCustomerState([
      state('negative', 2),
      state('negative', 1, { desire: 'خصم 20%', nextStep: 'هيسأل المدير', beliefs: ['السعر شامل الشحن'] })
    ]);
    expect(line).toContain('price_objection');
    expect(line).toContain('negative(1)');
    expect(line).toContain('recovering');
    expect(line).not.toContain('خصم 20%');
    expect(line).not.toContain('السعر شامل الشحن');
    expect(line).not.toContain('\n');
  });
});

describe('the state the model states, through the decision parser (#294)', () => {
  it('keeps a stated customer state on the parsed decision', () => {
    const parsed = parseModeratorDecision(JSON.stringify({
      action: 'reply', intent: 'general_faq', replyText: 'تمام', confidence: 0.9,
      customerState: { pragmaticIntent: 'price_objection', affect: 'negative', intensity: 2, desire: 'خصم', evidence: ['غالي'] }
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.customerState?.pragmaticIntent).toBe('price_objection');
    expect(parsed.value.customerState?.intensity).toBe(2);
    expect(parsed.value.customerState?.evidence).toEqual(['غالي']);
  });

  it('drops an unreadable state and still parses the turn', () => {
    const parsed = parseModeratorDecision(JSON.stringify({
      action: 'reply', intent: 'general_faq', replyText: 'تمام', confidence: 0.9,
      customerState: { pragmaticIntent: 'price_objection', affect: 'furious' }
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.customerState).toBeUndefined();
  });
});

const cue = (c: string, sign: 1 | -1, weight: number, label = 'churn') => ({ cue: c, label, sign, weight, phrase: c });

describe('the model’s reading corrected by the lexical evidence (#294)', () => {
  const positive = { at: 1, pragmaticIntent: 'price_objection' as const, affect: 'positive' as const, intensity: 0 as const, beliefs: [], desire: null, nextStep: null, evidence: [] };

  it('believes the evidence when the model calls a soft exit positive', () => {
    const reconciled = reconcileAffect(positive, [cue('soft_exit', 1, 2), cue('deferral', 1, 1)]);
    expect(reconciled.affect).toBe('negative');
    expect(reconciled.intensity).toBe(1);
    expect(reconciled.evidence).toContain('soft_exit');
  });

  it('leaves the reading alone when nothing supports churn', () => {
    expect(reconcileAffect(positive, [cue('purchase_intent', 1, 0.3, 'buy')]).affect).toBe('positive');
    expect(reconcileAffect(positive, []).affect).toBe('positive');
  });

  it('counts negated evidence against the negative reading', () => {
    expect(reconcileAffect(positive, [cue('complaint', 1, 1), cue('complaint', -1, 2)]).affect).toBe('positive');
  });

  it('never makes a negative reading more positive', () => {
    const negative = { ...positive, affect: 'negative' as const, intensity: 2 as const };
    const reconciled = reconcileAffect(negative, [cue('purchase_intent', 1, 5), cue('urgency', 1, 3)]);
    expect(reconciled.affect).toBe('negative');
    expect(reconciled.intensity).toBe(2);
  });
});
