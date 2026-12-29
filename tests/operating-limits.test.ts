import { describe, expect, it } from 'bun:test';
import { buildOperatingLimits } from '../src/domain/operating-limits';

// #948: one read-only answer to "what limits are in force, and what is left of them".
// The arithmetic lives here so the panel never computes a remaining amount itself.

const SENDS = {
  effectivePerMinute: 20,
  effectivePerHour: 120,
  effectivePerDay: 400,
  usedMinute: 5,
  usedHour: 60,
  usedDay: 401,
  paused: false,
  heldCount: 3,
};

function budget(over: Record<string, unknown> = {}) {
  return {
    policy: { scopeType: 'workspace', scopeId: 'default', windowKind: 'daily', limitMicroUsd: 5_000_000, warnPercent: 80, hardStopEnabled: true, isActive: true },
    windowStart: 1,
    resetsAt: 2,
    spentMicroUsd: 1_000_000,
    reservedMicroUsd: 0,
    remainingMicroUsd: 4_000_000,
    status: 'ok' as const,
    openIncidents: [],
    ...over,
  };
}

describe('buildOperatingLimits', () => {
  it('reports what is left in each send window', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: SENDS, cap: 40, drafts: [], budgets: [] });
    expect(limits.sends).toEqual({
      perMinute: 20, usedMinute: 5, remainingMinute: 15,
      perHour: 120, usedHour: 60, remainingHour: 60,
      perDay: 400, usedDay: 401, remainingDay: 0,
      paused: false, pauseReason: undefined, heldCount: 3,
    });
  });

  it('never reports a negative remainder', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: { ...SENDS, usedDay: 900 }, cap: null, drafts: [], budgets: [] });
    expect(limits.sends?.remainingDay).toBe(0);
  });

  it('carries the pause reason when sends are stopped', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: { ...SENDS, paused: true, pauseReason: 'opt_out_spike' }, cap: null, drafts: [], budgets: [] });
    expect(limits.sends?.paused).toBe(true);
    expect(limits.sends?.pauseReason).toBe('opt_out_spike');
  });

  it('lists only the chats the autopilot cap is holding, with what they used', () => {
    const limits = buildOperatingLimits({
      asOf: 100,
      sends: null,
      cap: 40,
      drafts: [
        { chatId: 'c1', hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap', used: 40, cap: 40, heldAt: 1, handoffNote: 'n' }, expiresAt: 500 },
        { chatId: 'c2', hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap_unavailable', used: null, cap: 40, heldAt: 1, handoffNote: 'n' } },
        { chatId: 'c3', hold: { kind: 'automation_standdown', reason: 'automation_already_replied', disposition: 'dispatched', ruleIds: [], heldAt: 1, handoffNote: 'n' } },
        { chatId: 'c4' },
      ],
      budgets: [],
    });
    expect(limits.autopilotReplyCap.chatsAtCap).toEqual([
      { chatId: 'c1', used: 40, cap: 40, expiresAt: 500 },
      { chatId: 'c2', used: null, cap: 40, expiresAt: undefined },
    ]);
  });

  it('reads the cap from the drafts when the configured cap resolves to zero', () => {
    const limits = buildOperatingLimits({
      asOf: 100, sends: null, cap: 0,
      drafts: [{ chatId: 'c1', hold: { kind: 'reply_cap', reason: 'autopilot_reply_cap', used: 12, cap: 12, heldAt: 1, handoffNote: 'n' } }],
      budgets: [],
    });
    expect(limits.autopilotReplyCap.cap).toBe(12);
  });

  it('reports an unconfigured cap as null, not as zero', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: null, cap: 0, drafts: [], budgets: [] });
    expect(limits.autopilotReplyCap.cap).toBeNull();
    expect(limits.autopilotReplyCap.chatsAtCap).toEqual([]);
  });

  it('reports each budget policy with what is left and when it resets', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: null, cap: null, drafts: [], budgets: [budget()] });
    expect(limits.budgets).toEqual([{
      scopeType: 'workspace', scopeId: 'default', windowKind: 'daily',
      limitMicroUsd: 5_000_000, spentMicroUsd: 1_000_000, remainingMicroUsd: 4_000_000,
      status: 'ok', resetsAt: 2,
    }]);
  });

  it('keeps an exhausted budget and an over-limit warn-only budget distinguishable', () => {
    const limits = buildOperatingLimits({
      asOf: 100, sends: null, cap: null, drafts: [],
      budgets: [
        budget({ status: 'exhausted', spentMicroUsd: 5_000_000, remainingMicroUsd: 0 }),
        budget({ policy: { scopeType: 'agent', scopeId: 'moderator', windowKind: 'monthly', limitMicroUsd: 9_000_000, warnPercent: 80, hardStopEnabled: false, isActive: true }, status: 'over_limit_warn_only', spentMicroUsd: 9_500_000, remainingMicroUsd: null }),
      ],
    });
    expect(limits.budgets?.map((entry) => [entry.scopeType, entry.status, entry.remainingMicroUsd])).toEqual([
      ['workspace', 'exhausted', 0],
      ['agent', 'over_limit_warn_only', null],
    ]);
  });

  it('keeps "cannot read budget standing" apart from "no policies"', () => {
    const unknown = buildOperatingLimits({ asOf: 100, sends: null, cap: null, drafts: [], budgets: null });
    const none = buildOperatingLimits({ asOf: 100, sends: null, cap: null, drafts: [], budgets: [] });
    expect(unknown.budgets).toBeNull();
    expect(none.budgets).toEqual([]);
  });

  it('degrades honestly when a source is not wired', () => {
    const limits = buildOperatingLimits({ asOf: 100, sends: null, cap: null, drafts: [], budgets: [] });
    expect(limits.sends).toBeNull();
    expect(limits.budgets).toEqual([]);
    expect(limits.autopilotReplyCap.cap).toBeNull();
  });
});
