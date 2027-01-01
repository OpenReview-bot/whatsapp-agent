import { describe, expect, it } from 'bun:test';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import {
  isHourInWindow,
  isValidReplyDelayShaping,
  localHourInZone,
  resolveShapedReplyDelayRange,
} from '../src/domain/reply-delay-shaping';

describe('replyDelayShaping (#1040 item 7)', () => {
  it('returns base range unchanged when shaping is disabled', () => {
    expect(
      resolveShapedReplyDelayRange({
        minSeconds: 30,
        maxSeconds: 120,
        inboundChars: 10,
        nowMs: Date.UTC(2026, 11, 31, 23, 0, 0),
        defaultTimeZone: 'Africa/Cairo',
      }),
    ).toEqual({ minSeconds: 30, maxSeconds: 120 });

    expect(
      resolveShapedReplyDelayRange({
        minSeconds: 30,
        maxSeconds: 120,
        shaping: { enabled: false, lengthScaling: true, nightStartHour: 22, nightEndHour: 7, nightMaxSeconds: 300 },
        inboundChars: 10,
        nowMs: Date.UTC(2026, 11, 31, 23, 0, 0),
        defaultTimeZone: 'Africa/Cairo',
      }),
    ).toEqual({ minSeconds: 30, maxSeconds: 120 });
  });

  it('scales short acknowledgements sooner and long questions later when lengthScaling is enabled', () => {
    const short = resolveShapedReplyDelayRange({
      minSeconds: 20,
      maxSeconds: 120,
      shaping: { enabled: true, lengthScaling: true },
      inboundChars: 8,
      nowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
    });
    expect(short).toEqual({ minSeconds: 20, maxSeconds: 60 });

    const medium = resolveShapedReplyDelayRange({
      minSeconds: 20,
      maxSeconds: 120,
      shaping: { enabled: true, lengthScaling: true },
      inboundChars: 60,
      nowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
    });
    expect(medium).toEqual({ minSeconds: 20, maxSeconds: 120 });

    const long = resolveShapedReplyDelayRange({
      minSeconds: 20,
      maxSeconds: 120,
      shaping: { enabled: true, lengthScaling: true },
      inboundChars: 180,
      nowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
    });
    expect(long).toEqual({ minSeconds: 80, maxSeconds: 120 });
  });

  it('resolves night window in stored IANA time zone wrapping past midnight', () => {
    // 2026-12-31 22:30 UTC == 2027-01-01 00:30 Africa/Cairo (UTC+2 in winter).
    const nightMs = Date.UTC(2026, 11, 31, 22, 30, 0);
    expect(localHourInZone(nightMs, 'Africa/Cairo')).toBe(0);
    expect(isHourInWindow(0, 22, 7)).toBe(true);
    expect(isHourInWindow(12, 22, 7)).toBe(false);

    const shapedNight = resolveShapedReplyDelayRange({
      minSeconds: 15,
      maxSeconds: 60,
      shaping: {
        enabled: true,
        nightStartHour: 22,
        nightEndHour: 7,
        nightMinSeconds: 90,
        nightMaxSeconds: 240,
        timeZone: 'Africa/Cairo',
      },
      inboundChars: 50,
      nowMs: nightMs,
    });
    expect(shapedNight).toEqual({ minSeconds: 90, maxSeconds: 240 });

    // Daytime in Cairo (10:00 UTC == 12:00 Cairo) keeps the base range.
    const dayMs = Date.UTC(2026, 11, 31, 10, 0, 0);
    const shapedDay = resolveShapedReplyDelayRange({
      minSeconds: 15,
      maxSeconds: 60,
      shaping: {
        enabled: true,
        nightStartHour: 22,
        nightEndHour: 7,
        nightMinSeconds: 90,
        nightMaxSeconds: 240,
        timeZone: 'Africa/Cairo',
      },
      inboundChars: 50,
      nowMs: dayMs,
    });
    expect(shapedDay).toEqual({ minSeconds: 15, maxSeconds: 60 });
  });

  it('falls back safely on invalid IANA time zone and clamps bounds to 0..600', () => {
    expect(localHourInZone(Date.now(), 'Not/A_Zone')).toBeUndefined();
    const clamped = resolveShapedReplyDelayRange({
      minSeconds: -5,
      maxSeconds: 999,
      inboundChars: 50,
      nowMs: Date.now(),
    });
    expect(clamped).toEqual({ minSeconds: 0, maxSeconds: 600 });
  });

  it('validates replyDelayShaping schema bounds via decodeAssistantSettings', () => {
    expect(
      isValidReplyDelayShaping({ enabled: true, lengthScaling: true, nightStartHour: 22, nightEndHour: 7, nightMinSeconds: 60, nightMaxSeconds: 180 }),
    ).toBe(true);
    expect(isValidReplyDelayShaping({ enabled: true, nightStartHour: 25 })).toBe(false);
    expect(isValidReplyDelayShaping({ enabled: true, nightMinSeconds: 200, nightMaxSeconds: 100 })).toBe(false);
    expect(decodeAssistantSettings({ persona: { replyDelayShaping: { enabled: true, lengthScaling: true } } })).toEqual({
      persona: { replyDelayShaping: { enabled: true, lengthScaling: true } },
    });
    expect(decodeAssistantSettings({ persona: { replyDelayShaping: { enabled: 'yes' } } })).toBeNull();
  });
});
