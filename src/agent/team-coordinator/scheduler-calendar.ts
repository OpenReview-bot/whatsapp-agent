/**
 * @experimental Not reachable from any production entry (see
 * docs/architecture/team-follow-up-verifier-wiring-inventory.md). Kept for the #260
 * unification decision (docs/adr/0001-unify-team-follow-up-systems.md); do not wire into
 * production without updating that inventory and tests/team-coordinator/module-inventory.test.ts.
 */
import { isRecord } from '../../domain/sqlite-values';
import { isEpochMillis } from './contracts';

export interface LocalWindow { day: number; fromMinute: number; toMinute: number }
export interface CheckpointCalendar {
  timeZone: string;
  working: readonly LocalWindow[];
  quiet: readonly LocalWindow[];
  leave: readonly { from: number; to: number }[];
}

export type CalendarHold = 'calendar_unavailable' | 'outside_working_hours' | 'quiet_hours' | 'leave';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function validWindow(value: unknown): value is LocalWindow {
  if (!isRecord(value)) return false;
  const { day, fromMinute, toMinute } = value;
  return typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6
    && typeof fromMinute === 'number' && typeof toMinute === 'number'
    && Number.isInteger(fromMinute) && Number.isInteger(toMinute) && fromMinute >= 0 && toMinute <= 1440
    && fromMinute < toMinute;
}

function validLeave(value: unknown): value is { from: number; to: number } {
  return isRecord(value) && isEpochMillis(value.from) && isEpochMillis(value.to) && value.from < value.to;
}

function parseCalendar(value: unknown): CheckpointCalendar | undefined {
  if (!isRecord(value)) return undefined;
  const { timeZone, working, quiet, leave } = value;
  if (typeof timeZone !== 'string' || timeZone.length > 100
    || (timeZone !== 'UTC' && !/^[A-Za-z]+\/[A-Za-z0-9_+/-]+$/.test(timeZone))
    || !Array.isArray(working) || working.length > 64 || !working.every(validWindow)
    || !Array.isArray(quiet) || quiet.length > 64 || !quiet.every(validWindow)
    || !Array.isArray(leave) || leave.length > 64 || !leave.every(validLeave)) return undefined;
  return { timeZone, working, quiet, leave };
}

export function checkpointCalendarHold(value: unknown, at: number): CalendarHold | null {
  const calendar = parseCalendar(value);
  if (!calendar) return 'calendar_unavailable';
  let local: Intl.DateTimeFormatPart[];
  try {
    local = new Intl.DateTimeFormat('en-GB', {
      timeZone: calendar.timeZone, weekday: 'short', hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
    }).formatToParts(new Date(at));
  } catch { return 'calendar_unavailable'; }
  const day = DAYS.indexOf(local.find(part => part.type === 'weekday')?.value ?? '');
  const minute = Number(local.find(part => part.type === 'hour')?.value) * 60 + Number(local.find(part => part.type === 'minute')?.value);
  if (day === -1 || !Number.isInteger(minute) || minute < 0 || minute >= 1440) return 'calendar_unavailable';
  const contains = (window: LocalWindow) => window.day === day && window.fromMinute <= minute && minute < window.toMinute;
  if (calendar.leave.some(({ from, to }) => from <= at && at < to)) return 'leave';
  if (calendar.quiet.some(contains)) return 'quiet_hours';
  return calendar.working.some(contains) ? null : 'outside_working_hours';
}
