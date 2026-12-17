import { describe, expect, it } from 'bun:test';
import { countAutopilotSinceReset, decideReplyCap, quoteForHandoff } from '../src/agent/reply-cap';
import type { SendIntent } from '../src/domain/send-ledger';

type LedgerRow = Pick<SendIntent, 'sourceKind' | 'createdAt'>;
const intent = (sourceKind: SendIntent['sourceKind'], createdAt: number): LedgerRow => ({ sourceKind, createdAt });

describe('#416 the autopilot reply cap', () => {
  it('never holds anything when the cap is off, which is the default', () => {
    expect(decideReplyCap({ cap: 0, used: 99 }, 'hello')).toEqual({ kind: 'pass' });
  });

  it('passes below the cap and holds at it', () => {
    expect(decideReplyCap({ cap: 3, used: 2 }, 'hello')).toEqual({ kind: 'pass' });
    const held = decideReplyCap({ cap: 3, used: 3 }, 'are you open tomorrow?');
    expect(held.kind).toBe('hold');
    if (held.kind !== 'hold') throw new Error('expected a hold');
    expect(held.handoffNote).toContain('3 of 3');
    expect(held.handoffNote).toContain('are you open tomorrow?');
  });

  it('keeps the handoff quote bounded so a long message cannot flood the owner', () => {
    const held = decideReplyCap({ cap: 1, used: 1 }, 'x'.repeat(500));
    if (held.kind !== 'hold') throw new Error('expected a hold');
    expect(held.handoffNote.length).toBeLessThan(400);
    expect(quoteForHandoff('a\n\n  b   c')).toBe('a b c');
  });

  it('counts autopilot sends only until the owner writes, then starts again', () => {
    // Newest first: two autopilot replies, then the owner's own send, then older autopilot replies.
    const intents = [
      intent('autopilot', 500),
      intent('autopilot', 400),
      intent('ui', 300),
      intent('autopilot', 200),
      intent('autopilot', 100),
    ];
    expect(countAutopilotSinceReset(intents)).toBe(2);
    expect(countAutopilotSinceReset([intent('ui', 900), intent('autopilot', 100)])).toBe(0);
    expect(countAutopilotSinceReset([])).toBe(0);
  });

  it('ignores other source kinds in the count', () => {
    const intents = [intent('team', 500), intent('mcp', 400), intent('autopilot', 300), intent('draft', 200)];
    expect(countAutopilotSinceReset(intents)).toBe(1);
  });
});
