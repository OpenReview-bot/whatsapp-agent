import { describe, expect, it } from 'bun:test';
import { attachRuleTraces } from '../src/domain/rule-trace-pairing';
import type { ChatMessage, DecisionRuleTrace } from '../src/domain/types';

// #321 remainder: a stored trace renders beside the reply its turn produced, never beside another.

const trace = (id: string): DecisionRuleTrace => ({
  rulesConsidered: [id], rulesInjected: [id],
  matches: [{ ruleId: id, via: 'always', action: `rule ${id}` }], misses: []
});
const msg = (id: string, isFromMe: boolean, timestamp: number, replyToId?: string): ChatMessage => ({
  id, chatId: 'c@s.whatsapp.net', sender: isFromMe ? 'me' : 'c@s.whatsapp.net', text: id,
  timestamp, isFromMe, type: 'text', ...(replyToId ? { replyToId } : {})
});

describe('rule trace pairing (#321 remainder)', () => {
  it('pairs by replyToId first, then by order for the rest', () => {
    const messages = [msg('in1', false, 1), msg('out1', true, 2), msg('in2', false, 3), msg('out2', true, 4, 'in2')];
    const paired = attachRuleTraces(messages, new Map([['in1', trace('a')], ['in2', trace('b')]]));
    expect(paired.find((m) => m.id === 'out1')?.ruleTrace?.rulesInjected).toEqual(['a']);
    expect(paired.find((m) => m.id === 'out2')?.ruleTrace?.rulesInjected).toEqual(['b']);
    expect(paired.find((m) => m.id === 'in1')?.ruleTrace).toBeUndefined();
  });

  it('never pins a trace whose inbound is outside the window to a reply inside it', () => {
    const messages = [msg('out1', true, 2), msg('in2', false, 3), msg('out2', true, 4)];
    const paired = attachRuleTraces(messages, new Map([['in0', trace('a')], ['in2', trace('b')]]));
    expect(paired.find((m) => m.id === 'out1')?.ruleTrace).toBeUndefined();
    expect(paired.find((m) => m.id === 'out2')?.ruleTrace?.rulesInjected).toEqual(['b']);
  });

  it('claims each trace once when a turn produced several bubbles', () => {
    const messages = [msg('in1', false, 1), msg('out1', true, 2), msg('out2', true, 3)];
    const paired = attachRuleTraces(messages, new Map([['in1', trace('a')]]));
    expect(paired.find((m) => m.id === 'out1')?.ruleTrace).toBeDefined();
    expect(paired.find((m) => m.id === 'out2')?.ruleTrace).toBeUndefined();
  });
});
