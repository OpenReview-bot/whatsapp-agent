import { describe, expect, it } from 'bun:test';
import { DEFAULT_PACING, pacingDelays, planPacing } from '../src/domain/pacing-plan';

// #331: one timeline per turn. The acceptance cases from the issue are the first two.

describe('reply pacing plan (#331)', () => {
  it('sends a short reply within about a second when the model already took three seconds', () => {
    const plan = planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }], elapsedSinceBurstMs: 3000 });
    expect(plan.thinkMs).toBe(0);
    expect(plan.totalMs).toBeLessThanOrEqual(1000);
    expect(plan.readAtMs).toBe(0);
  });

  it('finishes a three-bubble 300-character reply under the ceiling', () => {
    const plan = planPacing({ inboundChars: 40, bubbles: [{ chars: 100 }, { chars: 100 }, { chars: 100 }], elapsedSinceBurstMs: 500 });
    expect(plan.bubbles).toHaveLength(3);
    expect(plan.totalMs).toBeLessThanOrEqual(DEFAULT_PACING.maxReplyLatencyMs);
    expect(plan.totalMs).toBeGreaterThan(0);
  });

  it('sizes the think pause from the inbound length, bounded at both ends', () => {
    expect(planPacing({ inboundChars: 0, bubbles: [{ chars: 10 }], elapsedSinceBurstMs: 0 }).thinkMs).toBe(500);
    expect(planPacing({ inboundChars: 400, bubbles: [{ chars: 10 }], elapsedSinceBurstMs: 0 }).thinkMs).toBe(2000);
  });

  it('counts the model time against the think pause, never below zero', () => {
    expect(planPacing({ inboundChars: 100, bubbles: [{ chars: 10 }], elapsedSinceBurstMs: 400 }).thinkMs).toBe(600);
    expect(planPacing({ inboundChars: 100, bubbles: [{ chars: 10 }], elapsedSinceBurstMs: 9000 }).thinkMs).toBe(0);
  });

  it('types longer for a longer bubble, within the per-bubble bounds', () => {
    const short = planPacing({ inboundChars: 20, bubbles: [{ chars: 10 }], elapsedSinceBurstMs: 0 });
    const long = planPacing({ inboundChars: 20, bubbles: [{ chars: 120 }], elapsedSinceBurstMs: 0 });
    expect(short.bubbles[0]?.typingMs).toBe(800);
    expect(long.bubbles[0]?.typingMs).toBeGreaterThan(short.bubbles[0]?.typingMs ?? 0);
    const huge = planPacing({ inboundChars: 20, bubbles: [{ chars: 1000 }], elapsedSinceBurstMs: 0, settings: { maxReplyLatencyMs: 60_000 } });
    expect(huge.bubbles[0]?.typingMs).toBe(6000);
  });

  it('puts a gap between bubbles but not after the last one', () => {
    const plan = planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }, { chars: 20 }], elapsedSinceBurstMs: 0 });
    expect(plan.bubbles[0]?.gapMs).toBeGreaterThan(0);
    expect(plan.bubbles[1]?.gapMs).toBe(0);
  });

  it('shrinks typing rather than the think pause when the ceiling binds', () => {
    const plan = planPacing({
      inboundChars: 200,
      bubbles: [{ chars: 500 }, { chars: 500 }],
      elapsedSinceBurstMs: 0,
      settings: { maxReplyLatencyMs: 3000 }
    });
    expect(plan.thinkMs).toBe(2000);
    expect(plan.totalMs).toBeLessThanOrEqual(3000);
    expect((plan.bubbles[0]?.typingMs ?? 0) + (plan.bubbles[1]?.typingMs ?? 0)).toBeLessThan(3000);
  });

  it('skips every wait when typing simulation is off, and keeps the receipt when the owner wants it', () => {
    const off = planPacing({ inboundChars: 200, bubbles: [{ chars: 100 }], elapsedSinceBurstMs: 0, settings: { simulateTypingDelay: false } });
    expect(off).toMatchObject({ thinkMs: 0, totalMs: 0, readAtMs: 0 });
    expect(off.bubbles[0]).toEqual({ typingMs: 0, gapMs: 0 });
    const noReceipts = planPacing({ inboundChars: 200, bubbles: [{ chars: 100 }], elapsedSinceBurstMs: 0, settings: { simulateTypingDelay: false, readReceipts: false } });
    expect(noReceipts.readAtMs).toBe(-1);
  });

  it('marks read only when the owner wants receipts', () => {
    expect(planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }], elapsedSinceBurstMs: 0 }).readAtMs).toBe(0);
    expect(planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }], elapsedSinceBurstMs: 0, settings: { readReceipts: false } }).readAtMs).toBe(-1);
  });

  it('leaves settings the caller does not hold at their defaults', () => {
    const plan = planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }], elapsedSinceBurstMs: 0, settings: { charsPerSecond: undefined } });
    expect(plan.bubbles[0]?.typingMs).toBe(800);
    expect(plan.readAtMs).toBe(0);
  });

  it('gives the send path one typing wait per bubble', () => {
    const plan = planPacing({ inboundChars: 20, bubbles: [{ chars: 20 }, { chars: 40 }], elapsedSinceBurstMs: 0 });
    expect(pacingDelays([{ text: 'a' }, { text: 'b' }], plan)).toEqual([plan.bubbles[0]?.typingMs ?? -1, plan.bubbles[1]?.typingMs ?? -1]);
    expect(pacingDelays([{ text: 'a' }], plan)).toEqual([plan.bubbles[0]?.typingMs ?? -1]);
  });

  it('never exceeds a zero or exhausted latency ceiling, including think and gaps', () => {
    const bubbles = [{ chars: 400 }, { chars: 400 }, { chars: 400 }];
    const zero = planPacing({ inboundChars: 200, bubbles, elapsedSinceBurstMs: 0, settings: { maxReplyLatencyMs: 0 } });
    expect(zero.totalMs).toBe(0);
    const elapsed = planPacing({ inboundChars: 200, bubbles, elapsedSinceBurstMs: 4000, settings: { maxReplyLatencyMs: 4100 } });
    expect(elapsed.totalMs).toBeLessThanOrEqual(100);
  });

  it('is deterministic for the same inputs', () => {
    const input = { inboundChars: 80, bubbles: [{ chars: 60 }, { chars: 90 }], elapsedSinceBurstMs: 1200 } as const;
    expect(planPacing(input)).toEqual(planPacing(input));
  });
});
