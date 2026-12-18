import { describe, expect, it } from 'bun:test';
import { isRenderableHold } from '../src/api/draft-hold-guard';

describe('#416 a held draft renders from its own note', () => {
  it('accepts the stand-down hold the cockpit already knew', () => {
    expect(isRenderableHold({
      kind: 'automation_standdown', reason: 'automation_already_replied',
      disposition: 'dispatched', ruleIds: ['r1'], heldAt: 1, handoffNote: 'an automation already replied',
    })).toBe(true);
  });

  it('accepts the reply-cap hold', () => {
    expect(isRenderableHold({
      kind: 'reply_cap', reason: 'autopilot_reply_cap', used: 3, cap: 3, heldAt: 1,
      handoffNote: 'Autopilot sent 3 of 3 allowed replies in this conversation',
    })).toBe(true);
  });

  it('accepts a hold kind this build does not know, so the draft is never hidden', () => {
    expect(isRenderableHold({ kind: 'some_future_hold', heldAt: 1, handoffNote: 'held by a newer backend' })).toBe(true);
  });

  it('rejects anything without a note, a kind, or that is not an object', () => {
    expect(isRenderableHold({ kind: 'reply_cap' })).toBe(false);
    expect(isRenderableHold({ handoffNote: 'no kind' })).toBe(false);
    expect(isRenderableHold({ kind: '', handoffNote: 'empty kind' })).toBe(false);
    expect(isRenderableHold(null)).toBe(false);
    expect(isRenderableHold('reply_cap')).toBe(false);
    expect(isRenderableHold(['reply_cap'])).toBe(false);
  });
});
