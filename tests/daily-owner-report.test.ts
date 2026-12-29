import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import {
  buildDailyOwnerReport,
  dayRange,
  DAILY_REPORT_UNAVAILABLE,
  medianDuration,
} from '../src/observability/daily-owner-report';
import { localDay, registerOwnerReportRoutes } from '../src/server/owner-report-routes';

/**
 * #920: the daily owner report is a pure count of what the stores recorded for one local day.
 * These tests pin the day boundary, the medians, the empty day and the route's read-only shape.
 */

const CAIRO = 'Africa/Cairo';
const DAY = '2026-12-26';

function activity(overrides: Partial<Parameters<typeof buildDailyOwnerReport>[0]['conversations']> = {}) {
  return {
    newConversations: 0,
    answeredByAgent: 0,
    answeredByOwner: 0,
    awaitingFirstResponse: 0,
    agentMedianFirstResponseMs: null,
    ownerMedianFirstResponseMs: null,
    ...overrides,
  };
}

describe('day boundaries (#920)', () => {
  it('measures a Cairo day as 24 hours offset from UTC', () => {
    const { startMs, endMs } = dayRange(DAY, CAIRO);
    expect(endMs - startMs).toBe(24 * 60 * 60 * 1000);
    expect(new Date(startMs).toISOString()).toBe('2026-12-25T22:00:00.000Z');
    expect(new Date(endMs).toISOString()).toBe('2026-12-26T22:00:00.000Z');
  });

  it('treats a UTC day as midnight to midnight', () => {
    const { startMs, endMs } = dayRange(DAY, 'UTC');
    expect(new Date(startMs).toISOString()).toBe('2026-12-26T00:00:00.000Z');
    expect(new Date(endMs).toISOString()).toBe('2026-12-27T00:00:00.000Z');
  });

  it('refuses a date that is not YYYY-MM-DD', () => {
    expect(() => dayRange('26-12-2026', CAIRO)).toThrow();
    expect(() => dayRange('2026-12-26T00:00:00Z', CAIRO)).toThrow();
  });

  it('names the local day of an instant', () => {
    expect(localDay(Date.parse('2026-12-26T21:30:00Z'), CAIRO)).toBe('2026-12-26');
    expect(localDay(Date.parse('2026-12-26T22:30:00Z'), CAIRO)).toBe('2026-12-27');
  });
});

describe('medians (#920)', () => {
  it('takes the middle value, the mean of the middle pair, or null', () => {
    expect(medianDuration([])).toBeNull();
    expect(medianDuration([500])).toBe(500);
    expect(medianDuration([300, 100, 200])).toBe(200);
    expect(medianDuration([100, 200, 300, 400])).toBe(250);
  });
});

describe('report shape (#920)', () => {
  it('reports an empty day as zeros, not as an error or an empty object', () => {
    const report = buildDailyOwnerReport({ day: DAY, timezone: CAIRO, generatedAt: 1, conversations: activity(), outbound: null });
    expect(report.handled).toEqual({
      newConversations: 0,
      answeredByAgent: 0,
      answeredByOwner: 0,
      awaitingFirstResponse: 0,
      responseTimes: { agentMedianMs: null, ownerMedianMs: null },
    });
    expect(report.outbound).toBeNull();
    expect(report.day).toBe(DAY);
    expect(report.timezone).toBe(CAIRO);
  });

  it('carries the counts, the outbound gate and the named unavailable sections', () => {
    const report = buildDailyOwnerReport({
      day: DAY,
      timezone: CAIRO,
      generatedAt: 1_000,
      conversations: activity({ newConversations: 12, answeredByAgent: 9, answeredByOwner: 2, awaitingFirstResponse: 1, agentMedianFirstResponseMs: 4_000, ownerMedianFirstResponseMs: 90_000 }),
      outbound: { paused: true, pauseReason: 'restriction', effectivePerMinute: 12, effectivePerHour: 120, effectivePerDay: 400 },
    });
    expect(report.handled.newConversations).toBe(12);
    expect(report.handled.responseTimes).toEqual({ agentMedianMs: 4_000, ownerMedianMs: 90_000 });
    expect(report.outbound?.paused).toBe(true);
    expect(report.unavailable).toEqual([...DAILY_REPORT_UNAVAILABLE]);
  });

  it('is deterministic for the same inputs', () => {
    const inputs = { day: DAY, timezone: CAIRO, generatedAt: 7, conversations: activity({ newConversations: 3 }), outbound: null };
    expect(JSON.stringify(buildDailyOwnerReport(inputs))).toBe(JSON.stringify(buildDailyOwnerReport(inputs)));
  });

  it('never carries customer text', () => {
    const report = buildDailyOwnerReport({ day: DAY, timezone: CAIRO, generatedAt: 1, conversations: activity({ newConversations: 1 }), outbound: null });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('@s.whatsapp.net');
    expect(serialized).not.toMatch(/\+?\d{10,}/);
  });
});

describe('route (#920)', () => {
  const activityValue = {
    newConversations: 4, answeredByAgent: 3, answeredByOwner: 1, awaitingFirstResponse: 0,
    agentDurations: [2_000, 6_000], ownerDurations: [30_000],
  };

  function appWith(value: typeof activityValue) {
    const app = new Hono();
    const deps = {
      memoryStore: { getDailyConversationActivity: () => value },
      timezone: () => CAIRO,
      outbound: () => ({ paused: false, pauseReason: null, effectivePerMinute: 20, effectivePerHour: 200, effectivePerDay: 800 }),
    };
    registerOwnerReportRoutes(app, deps);
    return app;
  }

  it('returns the report for a requested day', async () => {
    const response = await appWith(activityValue).request(`/api/owner/daily-report?date=${DAY}`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(`"day":"${DAY}"`);
    expect(body).toContain('"answeredByAgent":3');
    expect(body).toContain('"agentMedianMs":4000');
  });

  it('refuses a malformed date instead of guessing one', async () => {
    const response = await appWith(activityValue).request('/api/owner/daily-report?date=26/12/2026');
    expect(response.status).toBe(400);
  });
});
