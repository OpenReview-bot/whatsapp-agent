import { describe, expect, it } from 'bun:test';
import {
  LIVE_SHARE_DURATION_OPTIONS,
  canShareLiveLocation,
  draftLiveShareStart,
  draftLiveShareUpdate,
  liveShareOutcomeLabel,
  liveShareStatus,
  shouldSendLiveTick,
  type LiveShareSessionView,
} from '../src/lib/live-share';

const tr = (_ar: string, en: string) => en;
const T0 = 1_700_000_000_000;

const session = (overrides: Partial<LiveShareSessionView> = {}): LiveShareSessionView => ({
  id: 'sess-1', chatId: '201001234567@s.whatsapp.net', state: 'active',
  durationSeconds: 3600, startedAt: T0, expiresAt: T0 + 3_600_000,
  lastSequence: 1, lastClientSequence: 2, latitude: 30.0444, longitude: 31.2357,
  lastSentAt: T0, lastUpdateAt: T0, ...overrides,
});

describe('#504 live-share control helpers', () => {
  it('gates on the owner capability row only', () => {
    expect(canShareLiveLocation(true)).toBe(true);
    expect(canShareLiveLocation(false)).toBe(false);
    expect(canShareLiveLocation(undefined)).toBe(false);
  });

  it('offers WhatsApp sharing windows and validates drafts through the shared validators', () => {
    expect(LIVE_SHARE_DURATION_OPTIONS.map((o) => o.seconds)).toEqual([900, 3600, 28800]);
    expect(draftLiveShareStart(30.0444, 31.2357, 3600, '').ok).toBe(true);
    expect(draftLiveShareStart(91, 31.2357, 3600, '').ok).toBe(false);
    expect(draftLiveShareStart(30.0444, 31.2357, 30, '').ok).toBe(false);
    expect(draftLiveShareUpdate(30.0444, 31.2357, 3).ok).toBe(true);
    expect(draftLiveShareUpdate(30.0444, 31.2357, -1).ok).toBe(false);
  });

  it('throttles GPS ticks client-side', () => {
    expect(shouldSendLiveTick(undefined, T0)).toBe(true);
    expect(shouldSendLiveTick(T0, T0 + 1000)).toBe(false);
    expect(shouldSendLiveTick(T0, T0 + 5000)).toBe(true);
  });

  it('renders honest status and outcome labels', () => {
    expect(liveShareStatus(undefined, T0, tr)).toContain('No active');
    expect(liveShareStatus(session(), T0 + 60_000, tr)).toContain('active');
    expect(liveShareStatus(session(), T0 + 3_600_000, tr)).toContain('ended');
    expect(liveShareStatus(session({ state: 'ended' }), T0, tr)).toContain('ended');
    expect(liveShareOutcomeLabel('coalesced', tr)).toContain('not moved enough');
    expect(liveShareOutcomeLabel('stale', tr)).toContain('Out-of-order');
    expect(liveShareOutcomeLabel('uncertain', tr)).toContain('uncertain');
  });
});
