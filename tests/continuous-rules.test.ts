import { describe, expect, it } from 'bun:test';
import {
  MAX_CONDITIONAL_RULES_PER_TURN,
  decisionRuleTrace,
  parseConditionalRule,
  parseRuleText,
  parsedRulePreview,
  resolveContinuousWindows,
  ruleTextContinuousIssue,
  selectRules,
  type ConditionalRule,
  type ContinuousWindow
} from '../src/domain/conditional-rules';

// #321 remainder: a rule marked continuous that matched stays injected for the next N turns of
// the chat, then expires. These tests pin the window arithmetic before the moderator wires it.

const refundRule: ConditionalRule = {
  id: 'wb-1',
  action: 'لا تذكر مدة الاسترجاع قبل مراجعة السياسة',
  condition: { keywords: ['refund', 'استرجاع'] },
  continuousTurns: 3
};

function windows(entries: Array<[string, number]>): Map<string, ContinuousWindow> {
  return new Map(entries.map(([ruleId, turnsRemaining]) => [ruleId, { turnsRemaining }]));
}

describe('continuous rule parsing (#321)', () => {
  it('reads a [continuous: N] marker beside the condition', () => {
    const rule = parseRuleText('[when: refund] [continuous: 3] لا تذكر مدة الاسترجاع', 'wb-1');
    expect(rule.continuousTurns).toBe(3);
    expect(rule.condition.keywords).toEqual(['refund']);
    expect(rule.action).toBe('لا تذكر مدة الاسترجاع');
  });

  it('reads continuous=N inside the when marker and a bare continuous as the default window', () => {
    expect(parseRuleText('[when: refund, continuous=4] نص', 'wb-1').continuousTurns).toBe(4);
    expect(parseRuleText('[when: refund, continuous] نص', 'wb-1').continuousTurns).toBe(3);
  });

  it('leaves existing rules at one turn: no marker means no continuity', () => {
    expect(parseRuleText('[when: refund] نص', 'wb-1').continuousTurns).toBeUndefined();
    expect(parseRuleText('قاعدة عادية', 'wb-1').continuousTurns).toBeUndefined();
  });

  it('rejects an unreadable continuous marker at write time instead of guessing', () => {
    expect(ruleTextContinuousIssue('[when: refund] [continuous: soon] نص')).toBeTruthy();
    expect(ruleTextContinuousIssue('[when: refund] [continuous: 0] نص')).toBeTruthy();
    expect(ruleTextContinuousIssue('[when: refund] [continuous: 999] نص')).toBeTruthy();
    expect(ruleTextContinuousIssue('[when: refund, continuous=2.5] نص')).toBeTruthy();
    expect(ruleTextContinuousIssue('[when: refund] [continuous: 3] نص')).toBeUndefined();
    expect(ruleTextContinuousIssue('[when: refund] نص')).toBeUndefined();
  });

  it('shows the window in the parsed preview the owner surface returns', () => {
    expect(parsedRulePreview('[when: refund] [continuous: 5] نص').continuousTurns).toBe(5);
    expect(parsedRulePreview('[when: refund] نص').continuousTurns).toBeUndefined();
  });

  it('keeps a stored continuousTurns only when it is a bounded whole number', () => {
    const base = { id: 'r1', action: 'نص', condition: { keywords: ['refund'] } };
    expect(parseConditionalRule({ ...base, continuousTurns: 3 })?.continuousTurns).toBe(3);
    expect(parseConditionalRule({ ...base, continuousTurns: 0 })?.continuousTurns).toBeUndefined();
    expect(parseConditionalRule({ ...base, continuousTurns: 2.5 })?.continuousTurns).toBeUndefined();
    expect(parseConditionalRule({ ...base, continuousTurns: 500 })?.continuousTurns).toBeUndefined();
  });
});

describe('continuous window matching (#321)', () => {
  it('opens a window when a continuous rule fires and counts it down over the next turns', () => {
    const fired = selectRules([refundRule], { text: 'I want a refund' });
    expect(fired.injected).toEqual(['wb-1']);
    expect(fired.matches[0]?.via).toBe('keyword');
    // N=3: the firing turn plus two carried turns.
    expect(fired.windowsAfter).toEqual([{ ruleId: 'wb-1', turnsRemaining: 2, continuousTurns: 3 }]);

    const carried = selectRules([refundRule], { text: 'and the delivery?', continuousWindows: windows([['wb-1', 2]]) });
    expect(carried.injected).toEqual(['wb-1']);
    expect(carried.matches[0]).toMatchObject({ via: 'continuous', carried: true, turnsRemaining: 2, continuousTurns: 3 });
    expect(carried.windowsAfter).toEqual([{ ruleId: 'wb-1', turnsRemaining: 1, continuousTurns: 3 }]);

    const last = selectRules([refundRule], { text: 'thanks', continuousWindows: windows([['wb-1', 1]]) });
    expect(last.injected).toEqual(['wb-1']);
    expect(last.windowsAfter).toEqual([]);

    const expired = selectRules([refundRule], { text: 'hello again', continuousWindows: windows([]) });
    expect(expired.injected).toEqual([]);
    expect(expired.misses).toEqual([{ ruleId: 'wb-1', reason: 'keyword_miss' }]);
  });

  it('refreshes the window when the rule matches again inside it', () => {
    const again = selectRules([refundRule], { text: 'refund please', continuousWindows: windows([['wb-1', 1]]) });
    expect(again.matches[0]?.via).toBe('keyword');
    expect(again.windowsAfter).toEqual([{ ruleId: 'wb-1', turnsRemaining: 2, continuousTurns: 3 }]);
  });

  it('never carries a rule that is not marked continuous, and never windows an always rule', () => {
    const plain: ConditionalRule = { id: 'wb-2', action: 'نص', condition: { keywords: ['refund'] } };
    const selection = selectRules([plain], { text: 'hello', continuousWindows: windows([['wb-2', 2]]) });
    expect(selection.injected).toEqual([]);
    expect(selection.windowsAfter).toEqual([]);

    const always: ConditionalRule = { id: 'wb-3', action: 'نص', condition: { always: true }, continuousTurns: 5 };
    const alwaysSelection = selectRules([always], { text: 'hello' });
    expect(alwaysSelection.matches[0]?.via).toBe('always');
    expect(alwaysSelection.windowsAfter).toEqual([]);
  });

  it('drops windows for rules that were deleted or unmarked, so an edit ends the window', () => {
    const unmarked: ConditionalRule = { ...refundRule, continuousTurns: undefined };
    expect(selectRules([unmarked], { text: 'hi', continuousWindows: windows([['wb-1', 2]]) }).windowsAfter).toEqual([]);
    expect(selectRules([], { text: 'hi', continuousWindows: windows([['wb-1', 2]]) }).windowsAfter).toEqual([]);
  });

  it('opens the window from a late match so the next turn carries the rule into the prompt', () => {
    const prompt = selectRules([refundRule], { text: 'how much?', intent: 'greeting', intentSource: 'previous_turn' });
    const late = selectRules([refundRule], { text: 'refund', intent: 'refund_request', intentSource: 'classified' });
    expect(prompt.injected).toEqual([]);
    expect(resolveContinuousWindows([refundRule], prompt, late)).toEqual([
      { ruleId: 'wb-1', turnsRemaining: 2, continuousTurns: 3 }
    ]);
  });
});

function manyRules(count: number, continuous = false): ConditionalRule[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `wb-${index + 1}`,
    action: `قاعدة ${index + 1}`,
    condition: { keywords: ['refund'] },
    ...(continuous ? { continuousTurns: 3 } : {})
  }));
}

describe('conditional injection cap (#321)', () => {

  it('caps conditional injections and records the overflow instead of dropping it silently', () => {
    const rules = manyRules(MAX_CONDITIONAL_RULES_PER_TURN + 3);
    const selection = selectRules(rules, { text: 'refund' });
    expect(selection.injected).toHaveLength(MAX_CONDITIONAL_RULES_PER_TURN);
    expect(selection.overflow).toEqual(['wb-9', 'wb-10', 'wb-11']);
    expect(selection.misses.filter((miss) => miss.reason === 'cap_overflow')).toHaveLength(3);
  });

  it('counts carried rules against the cap and lets a fresh match win the slot', () => {
    const rules = manyRules(MAX_CONDITIONAL_RULES_PER_TURN + 1, true);
    // The last rule only matches through its window; every other rule matches the text.
    const carriedOnly = rules.slice();
    carriedOnly[carriedOnly.length - 1] = {
      id: 'wb-9', action: 'قاعدة 9', condition: { keywords: ['warranty'] }, continuousTurns: 3
    };
    const selection = selectRules(carriedOnly, { text: 'refund', continuousWindows: windows([['wb-9', 2]]) });
    expect(selection.injected).toHaveLength(MAX_CONDITIONAL_RULES_PER_TURN);
    expect(selection.injected).not.toContain('wb-9');
    expect(selection.misses).toContainEqual(expect.objectContaining({ ruleId: 'wb-9', reason: 'cap_overflow' }));
    // The carried turn was spent even though the cap kept the rule out of the prompt.
    expect(selection.windowsAfter.find((window) => window.ruleId === 'wb-9')).toMatchObject({ turnsRemaining: 1 });
  });

  it('never caps always-on rules: the constitution cap governs those, not the matcher', () => {
    const rules: ConditionalRule[] = Array.from({ length: 12 }, (_, index) => ({
      id: `wb-${index + 1}`, action: `قاعدة ${index + 1}`, condition: { always: true }
    }));
    expect(selectRules(rules, { text: 'hi' }).injected).toHaveLength(12);
  });
});

describe('continuous trace fidelity (#321)', () => {
  it('records fired vs carried with turns remaining and the windows left after the turn', () => {
    const selection = selectRules([refundRule], { text: 'and then?', continuousWindows: windows([['wb-1', 2]]) });
    const trace = decisionRuleTrace([refundRule], selection);
    expect(trace.matches[0]).toMatchObject({ ruleId: 'wb-1', via: 'continuous', carried: true, turnsRemaining: 2, continuousTurns: 3 });
    expect(trace.continuousWindows).toEqual([{ ruleId: 'wb-1', turnsRemaining: 1, continuousTurns: 3 }]);
  });

  it('keeps a non-continuous trace free of continuity fields', () => {
    const plain: ConditionalRule = { id: 'wb-2', action: 'نص', condition: { keywords: ['refund'] } };
    const trace = decisionRuleTrace([plain], selectRules([plain], { text: 'refund' }));
    expect(trace.continuousWindows).toBeUndefined();
    expect(trace.matches[0]?.carried).toBeUndefined();
  });
});
