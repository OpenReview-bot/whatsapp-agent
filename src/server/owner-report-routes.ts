/**
 * #920: the owner-facing daily report route. Read-only: it counts what the stores already recorded
 * for one local day and returns it. No model, no send, no write, and no customer text.
 */
import type { Hono } from 'hono';
import { buildDailyOwnerReport, dayRange, medianDuration } from '../observability/daily-owner-report';
import type { DailyConversationActivity } from '../domain/types';

export interface OwnerReportOutbound {
  readonly paused: boolean;
  readonly pauseReason: string | null;
  readonly effectivePerMinute: number;
  readonly effectivePerHour: number;
  readonly effectivePerDay: number;
}

export interface OwnerReportRouteDeps {
  /** The one store method the report needs; a full MemoryStore satisfies it. */
  readonly memoryStore: { getDailyConversationActivity(range: { startMs: number; endMs: number }): DailyConversationActivity };
  /** The workspace time zone the day is measured in; UTC when absent. */
  readonly timezone?: () => string;
  /** Current outbound gate state, when the runtime exposes one. */
  readonly outbound?: () => OwnerReportOutbound | null;
}

/** `YYYY-MM-DD` for an instant in a zone, which is how the route names its default day. */
export function localDay(instantMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instantMs));
}

export function registerOwnerReportRoutes(app: Hono, deps: OwnerReportRouteDeps): void {
  app.get('/api/owner/daily-report', (c) => {
    c.header('Cache-Control', 'no-store');
    const now = Date.now();
    const timezone = deps.timezone?.() ?? 'UTC';
    const requested = c.req.query('date');
    const day = requested ?? localDay(now, timezone);
    let range: { startMs: number; endMs: number };
    try {
      range = dayRange(day, timezone);
    } catch {
      return c.json({ error: 'date must be YYYY-MM-DD', day: requested ?? null }, 400);
    }
    const activity = deps.memoryStore.getDailyConversationActivity(range);
    return c.json(buildDailyOwnerReport({
      day,
      timezone,
      generatedAt: now,
      conversations: {
        newConversations: activity.newConversations,
        answeredByAgent: activity.answeredByAgent,
        answeredByOwner: activity.answeredByOwner,
        awaitingFirstResponse: activity.awaitingFirstResponse,
        agentMedianFirstResponseMs: medianDuration(activity.agentDurations),
        ownerMedianFirstResponseMs: medianDuration(activity.ownerDurations),
      },
      outbound: deps.outbound?.() ?? null,
    }));
  });
}
