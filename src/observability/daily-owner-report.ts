/**
 * #920: the read-only daily owner report. One local day, counts and durations only.
 *
 * The builder is pure: it takes what the stores already recorded for a day and returns a fixed
 * shape, so the same inputs always produce the same report and a test can pin it without a clock,
 * a model or a network. Nothing here sends, schedules or writes.
 */
export interface DailyConversationActivity {
  /** Conversations whose first inbound message landed in the day. */
  readonly newConversations: number;
  /** Conversations whose first reply in the day came from the agent. */
  readonly answeredByAgent: number;
  /** Conversations whose first human reply landed in the day. */
  readonly answeredByOwner: number;
  /** Conversations that were waiting for a first reply when the day ended. */
  readonly awaitingFirstResponse: number;
  /** Median agent first-response time in the day, or null when the day had none. */
  readonly agentMedianFirstResponseMs: number | null;
  /** Median owner first-response time in the day, or null when the day had none. */
  readonly ownerMedianFirstResponseMs: number | null;
}

export interface DailyOutboundState {
  readonly paused: boolean;
  readonly pauseReason: string | null;
  readonly effectivePerMinute: number;
  readonly effectivePerHour: number;
  readonly effectivePerDay: number;
}

export interface DailyOwnerReportInputs {
  /** `YYYY-MM-DD` in the report's timezone. */
  readonly day: string;
  readonly timezone: string;
  readonly conversations: DailyConversationActivity;
  readonly outbound: DailyOutboundState | null;
  /** Generated at, so a reader can tell how fresh the numbers are. */
  readonly generatedAt: number;
}

export interface DailyOwnerReport {
  readonly day: string;
  readonly timezone: string;
  readonly generatedAt: number;
  readonly handled: {
    readonly newConversations: number;
    readonly answeredByAgent: number;
    readonly answeredByOwner: number;
    readonly awaitingFirstResponse: number;
    readonly responseTimes: {
      readonly agentMedianMs: number | null;
      readonly ownerMedianMs: number | null;
    };
  };
  readonly outbound: DailyOutboundState | null;
  /** Fields this build cannot read yet, named so the report never implies a zero it did not measure. */
  readonly unavailable: readonly string[];
}

export const DAILY_REPORT_UNAVAILABLE = [
  'waiting_on_owner',
  'not_sent_by_reason',
  'top_questions',
  'commitments',
  'escalations',
] as const;

/** The half-open [start, end) range of one calendar day in an IANA zone. */
export function dayRange(day: string, timeZone: string): { startMs: number; endMs: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('day must be YYYY-MM-DD');
  const startMs = zonedMidnightMs(day, timeZone);
  const next = new Date(Date.UTC(dayPart(day, 0), dayPart(day, 1) - 1, dayPart(day, 2) + 1));
  const nextDay = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
  return { startMs, endMs: zonedMidnightMs(nextDay, timeZone) };
}

/** Midnight of a local calendar day, resolved through the zone's offset at that instant. */
function zonedMidnightMs(day: string, timeZone: string): number {
  const utcGuess = Date.UTC(dayPart(day, 0), dayPart(day, 1) - 1, dayPart(day, 2));
  const offsetMs = zoneOffsetMs(utcGuess, timeZone);
  const first = utcGuess - offsetMs;
  // A zone whose offset changed at midnight needs a second look at the corrected instant.
  const corrected = zoneOffsetMs(first, timeZone);
  return corrected === offsetMs ? first : utcGuess - corrected;
}

/** One numeric field of a validated `YYYY-MM-DD` string. */
function dayPart(day: string, index: number): number {
  return Number(day.split('-')[index] ?? '0');
}

function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const part = (type: string): number => Number(formatted.find((entry) => entry.type === type)?.value ?? '0');
  const asUtc = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour') % 24, part('minute'), part('second'));
  return asUtc - instantMs;
}

export function buildDailyOwnerReport(inputs: DailyOwnerReportInputs): DailyOwnerReport {
  const activity = inputs.conversations;
  return {
    day: inputs.day,
    timezone: inputs.timezone,
    generatedAt: inputs.generatedAt,
    handled: {
      newConversations: Math.max(0, activity.newConversations),
      answeredByAgent: Math.max(0, activity.answeredByAgent),
      answeredByOwner: Math.max(0, activity.answeredByOwner),
      awaitingFirstResponse: Math.max(0, activity.awaitingFirstResponse),
      responseTimes: {
        agentMedianMs: nonNegativeOrNull(activity.agentMedianFirstResponseMs),
        ownerMedianMs: nonNegativeOrNull(activity.ownerMedianFirstResponseMs),
      },
    },
    outbound: inputs.outbound,
    unavailable: DAILY_REPORT_UNAVAILABLE,
  };
}

function nonNegativeOrNull(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

/** Median of a list of durations, or null for an empty list. */
export function medianDuration(durations: readonly number[]): number | null {
  if (durations.length === 0) return null;
  const sorted = durations.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1] ?? 0;
  const right = sorted[middle] ?? 0;
  return Math.round((left + right) / 2);
}
