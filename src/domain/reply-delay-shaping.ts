import { isRecord } from './sqlite-values';

/**
 * #1040 item 7: optional length-based and IANA-timezone night-hour shaping
 * for the owner's randomized reply delay range. Off by default.
 * Always resolves local hours in the workspace IANA zone (FL-083).
 */
export interface ReplyDelayShapingConfig {
  enabled: boolean;
  /** Scale short acknowledgements sooner and long questions later within the active range. */
  lengthScaling?: boolean;
  /** Optional slower range applied during night hours in the business IANA time zone. */
  nightStartHour?: number;
  nightEndHour?: number;
  nightMinSeconds?: number;
  nightMaxSeconds?: number;
  timeZone?: string;
}

export interface ReplyDelayRange {
  minSeconds: number;
  maxSeconds: number;
}

export interface DelayShapingInput {
  minSeconds: number;
  maxSeconds: number;
  shaping?: ReplyDelayShapingConfig;
  inboundChars: number;
  nowMs: number;
  defaultTimeZone?: string;
}

const MAX_DELAY_SECONDS = 600;
const SHORT_MESSAGE_CHARS = 20;
const LONG_MESSAGE_CHARS = 120;

const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

export function localHourInZone(nowMs: number, timeZone: string | undefined): number | undefined {
  if (!timeZone) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      hour12: false,
      timeZone,
    }).formatToParts(new Date(nowMs));
    const hourText = parts.find((part) => part.type === 'hour')?.value;
    if (!hourText) return undefined;
    const parsed = Number.parseInt(hourText, 10);
    if (!Number.isFinite(parsed)) return undefined;
    return parsed === 24 ? 0 : parsed;
  } catch {
    return undefined;
  }
}

export function isHourInWindow(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

export function isValidReplyDelayShaping(value: unknown): value is ReplyDelayShapingConfig {
  if (!isRecord(value)) return false;
  if (typeof value['enabled'] !== 'boolean') return false;
  if (value['lengthScaling'] !== undefined && typeof value['lengthScaling'] !== 'boolean') return false;
  if (value['timeZone'] !== undefined && (typeof value['timeZone'] !== 'string' || value['timeZone'].length > 80)) {
    return false;
  }
  const hourKeys = ['nightStartHour', 'nightEndHour'] as const;
  for (const key of hourKeys) {
    const raw = value[key];
    if (raw !== undefined && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 23)) return false;
  }
  const secKeys = ['nightMinSeconds', 'nightMaxSeconds'] as const;
  for (const key of secKeys) {
    const raw = value[key];
    if (raw !== undefined && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_DELAY_SECONDS)) {
      return false;
    }
  }
  if (
    typeof value['nightMinSeconds'] === 'number' &&
    typeof value['nightMaxSeconds'] === 'number' &&
    value['nightMinSeconds'] > value['nightMaxSeconds']
  ) {
    return false;
  }
  return true;
}

export function resolveShapedReplyDelayRange(input: DelayShapingInput): ReplyDelayRange {
  const baseMax = clamp(Math.floor(input.maxSeconds), 0, MAX_DELAY_SECONDS);
  const baseMin = clamp(Math.floor(input.minSeconds), 0, baseMax);
  const shaping = input.shaping;
  if (!shaping?.enabled) {
    return { minSeconds: baseMin, maxSeconds: baseMax };
  }

  let minSeconds = baseMin;
  let maxSeconds = baseMax;

  const { nightStartHour, nightEndHour, nightMaxSeconds } = shaping;
  if (nightStartHour !== undefined && nightEndHour !== undefined && nightMaxSeconds !== undefined && nightMaxSeconds > 0) {
    const hour = localHourInZone(input.nowMs, shaping.timeZone ?? input.defaultTimeZone);
    if (hour !== undefined && isHourInWindow(hour, nightStartHour, nightEndHour)) {
      maxSeconds = clamp(Math.floor(nightMaxSeconds), 0, MAX_DELAY_SECONDS);
      minSeconds = clamp(Math.floor(shaping.nightMinSeconds ?? 0), 0, maxSeconds);
    }
  }

  if (maxSeconds <= 0 || !shaping.lengthScaling || maxSeconds === minSeconds) {
    return { minSeconds, maxSeconds };
  }

  const chars = Math.max(0, Math.floor(input.inboundChars));
  const span = maxSeconds - minSeconds;
  if (chars <= SHORT_MESSAGE_CHARS) {
    return { minSeconds, maxSeconds: Math.round(minSeconds + span * 0.4) };
  }
  if (chars >= LONG_MESSAGE_CHARS) {
    return { minSeconds: Math.round(minSeconds + span * 0.6), maxSeconds };
  }
  return { minSeconds, maxSeconds };
}
