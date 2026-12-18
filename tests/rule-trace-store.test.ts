import { describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { decodeRuleTrace } from '../src/domain/db';
import type { DecisionRuleTrace } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #321 remainder: the per-turn rule trace survives storage and reads back strictly.

const TRACE: DecisionRuleTrace = {
  rulesConsidered: ['wb-1', 'wb-2'],
  rulesInjected: ['wb-1'],
  matches: [{ ruleId: 'wb-1', via: 'keyword', detail: 'استرجاع', action: 'الاسترجاع خلال 14 يوم', allowedValues: [{ kind: 'amount', value: 500, currency: 'EGP' }] }],
  misses: [{ ruleId: 'wb-2', reason: 'intent_unknown' }],
  intent: 'general_faq',
  intentSource: 'classified'
};

describe('rule trace store (#321 remainder)', () => {
  it('round-trips a trace by inbound message id and overwrites on re-save', () => {
    const memory = new MemoryStore({ dataDir: testDataDir('rule-trace-store') });
    try {
      memory.saveRuleTrace({ chatId: 'c1@s.whatsapp.net', inboundMessageId: 'm1', trace: TRACE, createdAt: 1000 });
      memory.saveRuleTrace({ chatId: 'c1@s.whatsapp.net', inboundMessageId: 'm2', trace: { ...TRACE, rulesInjected: [] }, createdAt: 2000 });
      const traces = memory.getRuleTraces('c1@s.whatsapp.net');
      expect(traces.get('m1')).toEqual(TRACE);
      expect(traces.get('m2')?.rulesInjected).toEqual([]);
      expect(memory.getRuleTraces('other@s.whatsapp.net').size).toBe(0);
    } finally {
      memory.close();
    }
  });

  it('reads a malformed stored trace as no trace instead of trusting it', () => {
    expect(decodeRuleTrace(null)).toBeUndefined();
    expect(decodeRuleTrace({ rulesConsidered: 'wb-1' })).toBeUndefined();
    expect(decodeRuleTrace({ ...TRACE, matches: [{ ruleId: 'wb-1', via: 'bogus', action: 'x' }] })).toBeUndefined();
    expect(decodeRuleTrace({ ...TRACE, misses: [{ ruleId: 'wb-2', reason: 'bogus' }] })).toBeUndefined();
    expect(decodeRuleTrace(TRACE)).toEqual(TRACE);
  });
});
