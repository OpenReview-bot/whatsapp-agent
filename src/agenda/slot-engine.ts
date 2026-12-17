import { isValidTimeZone, zonedSlot } from '../domain/zoned-time';

/**
 * Pure free-slot engine (DeskcommCRM `lib/agenda/consulta.ts` pattern): working
 * hours x exceptions x busy x duration x buffers -> instants in the rule zone.
 * Shared by the UI, the HTTP routes and the MCP tools so every surface offers
 * exactly the same slots. Storage is instants-only; wall-clock text exists
 * only at generation time, which keeps DST transitions honest.
 */

export interface DayWindow { start: string; end: string } // HH:MM in the rule zone

export interface AvailabilityException {
  dateKey: string; // YYYY-MM-DD in the rule zone
  kind: 'block' | 'extra';
  start?: string; // omitted on a block = whole day blocked
  end?: string;
}

export interface AvailabilityRule {
  id: string;
  brandId: string;
  providerId: string;
  timeZone: string;
  /** weekday 0=Sunday .. 6=Saturday -> windows that day */
  weekly: Record<number, DayWindow[]>;
  exceptions: AvailabilityException[];
  slotStepMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minLeadMin: number;
  horizonDays: number;
}

export interface BusyInterval { startMs: number; endMs: number; providerId?: string }

export interface FreeSlot {
  startMs: number;
  endMs: number;
  providerId: string;
  timeZone: string;
}

export type SlotSearchStatus = 'ok' | 'no_hours_published' | 'no_slots' | 'sync_stale';

export interface SlotSearchResult {
  status: SlotSearchStatus;
  slots: FreeSlot[];
  timeZone: string | null;
}

const MIN = 60_000;
const DAY = 86_400_000;
const MAX_HORIZON_DAYS = 62;

function boundedInteger(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function validEpoch(value: number): boolean {
  return boundedInteger(value, 0, Date.UTC(9999, 0, 1));
}

function validRule(rule: AvailabilityRule): boolean {
  return isValidTimeZone(rule.timeZone) && boundedInteger(rule.slotStepMin, 5, 240) &&
    boundedInteger(rule.bufferBeforeMin, 0, 240) && boundedInteger(rule.bufferAfterMin, 0, 240) &&
    boundedInteger(rule.minLeadMin, 0, 10_080) && boundedInteger(rule.horizonDays, 0, MAX_HORIZON_DAYS);
}

/** Try both neighboring day offsets, and only accept an unambiguous, real wall minute. */
function localMinuteResolver(dateKey: string, timeZone: string): (minute: number) => number | null {
  const midnight = Date.parse(`${dateKey}T00:00:00Z`);
  const offsets = new Set([-DAY, 0, DAY, 2 * DAY].map((delta) => {
    const instant = midnight + delta;
    const wall = zonedSlot(instant, timeZone);
    return Date.parse(`${wall.dateKey}T${wall.hhmm}:00Z`) - instant;
  }));
  return (minute) => {
    const wallClock = hhmm(minute);
    let found: number | null = null;
    for (const offset of offsets) {
      const instant = midnight + minute * MIN - offset;
      const wall = zonedSlot(instant, timeZone);
      if (wall.dateKey !== dateKey || wall.hhmm !== wallClock) continue;
      if (found !== null) return null;
      found = instant;
    }
    return found;
  };
}


function parseHhmm(text: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  return h <= 23 && min <= 59 ? h * 60 + min : null;
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Date keys from `fromKey` to `toKey` inclusive, as UTC calendar arithmetic. */
function dateKeys(fromKey: string, toKey: string): string[] {
  const keys: string[] = [];
  let cursor = Date.parse(`${fromKey}T00:00:00Z`);
  const end = Date.parse(`${toKey}T00:00:00Z`);
  if (!Number.isFinite(cursor) || !Number.isFinite(end)) return keys;
  while (cursor <= end && keys.length <= MAX_HORIZON_DAYS + 1) {
    keys.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += DAY;
  }
  return keys;
}

function weekdayOf(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay();
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function windowsForDate(rule: AvailabilityRule, dateKey: string): Array<{ startMin: number; endMin: number }> {
  const dayExceptions = rule.exceptions.filter((e) => e.dateKey === dateKey);
  if (dayExceptions.some((e) => e.kind === 'block' && !e.start)) return [];
  const windows = (rule.weekly[weekdayOf(dateKey)] ?? [])
    .map((w) => ({ startMin: parseHhmm(w.start), endMin: parseHhmm(w.end) }))
    .filter((w): w is { startMin: number; endMin: number } => w.startMin !== null && w.endMin !== null && w.endMin > w.startMin);
  for (const ex of dayExceptions) {
    if (ex.kind !== 'extra' || !ex.start || !ex.end) continue;
    const s = parseHhmm(ex.start), e = parseHhmm(ex.end);
    if (s !== null && e !== null && e > s) windows.push({ startMin: s, endMin: e });
  }
  return windows;
}

function blockedRanges(
  rule: AvailabilityRule, dateKey: string, resolve: (minute: number) => number | null
): BusyInterval[] | null {
  const ranges: BusyInterval[] = [];
  for (const exception of rule.exceptions) {
    if (exception.dateKey !== dateKey || exception.kind !== 'block') continue;
    if (!exception.start || !exception.end) return null;
    const from = parseHhmm(exception.start);
    const to = parseHhmm(exception.end);
    if (from === null || to === null) return null;
    const startMs = resolve(from);
    const endMs = resolve(to);
    if (startMs === null || endMs === null || endMs <= startMs) return null;
    ranges.push({ startMs, endMs });
  }
  return ranges;
}

export function findFreeSlots(input: {
  rules: AvailabilityRule[];
  service: { durationMin: number };
  busy: BusyInterval[];
  fromMs: number;
  toMs: number;
  nowMs: number;
  providerId?: string;
}): SlotSearchResult {
  const empty: SlotSearchResult = { status: 'no_slots', slots: [], timeZone: null };
  const { fromMs, toMs, nowMs, service, busy } = input;
  if (!validEpoch(fromMs) || !validEpoch(toMs) || !validEpoch(nowMs) || toMs <= fromMs ||
      !boundedInteger(service.durationMin, 5, 480) ||
      busy.some((b) => !validEpoch(b.startMs) || !validEpoch(b.endMs) || b.endMs <= b.startMs) ||
      new Set(input.rules.map(r => r.brandId)).size > 1) return empty;
  const rules = input.rules.filter((r) => validRule(r) && (!input.providerId || r.providerId === input.providerId));
  const timeZone = rules[0]?.timeZone ?? null;
  if (rules.length === 0) return { status: 'no_hours_published', slots: [], timeZone };

  const durationMs = service.durationMin * MIN;
  const slots: FreeSlot[] = [];
  const seenByProvider = new Map<string, Set<number>>();
  let anyWindow = false;

  for (const rule of rules) {
    const horizonEnd = nowMs + (rule.horizonDays + 1) * DAY;
    const earliest = Math.max(fromMs, nowMs + rule.minLeadMin * MIN);
    const latest = Math.min(toMs, horizonEnd);
    if (latest - earliest < durationMs) continue;
    const fromKey = zonedSlot(earliest, rule.timeZone).dateKey;
    const toKey = zonedSlot(latest, rule.timeZone).dateKey;
    const scopedBusy = busy.filter(b => b.providerId === undefined || b.providerId === rule.providerId);
    let seen = seenByProvider.get(rule.providerId);
    if (!seen) {
      seen = new Set();
      seenByProvider.set(rule.providerId, seen);
    }

    for (const dateKey of dateKeys(fromKey, toKey)) {
      const windows = windowsForDate(rule, dateKey);
      if (windows.length === 0) continue;
      anyWindow = true;
      const resolve = localMinuteResolver(dateKey, rule.timeZone);
      const blocked = blockedRanges(rule, dateKey, resolve);
      if (!blocked) continue;
      for (const window of windows) {
        const windowStart = resolve(window.startMin);
        const windowEnd = resolve(window.endMin);
        if (windowStart === null || windowEnd === null || windowEnd <= windowStart) continue;
        for (let startMin = window.startMin; startMin + service.durationMin <= window.endMin; startMin += rule.slotStepMin) {
          const startMs = resolve(startMin);
          if (startMs === null || seen.has(startMs) || startMs < earliest) continue;
          const endMs = startMs + durationMs;
          if (endMs > latest || endMs > windowEnd) continue;
          const guardStart = startMs - rule.bufferBeforeMin * MIN;
          const guardEnd = endMs + rule.bufferAfterMin * MIN;
          if (blocked.some((b) => overlaps(guardStart, guardEnd, b.startMs, b.endMs))) continue;
          if (scopedBusy.some((b) => overlaps(guardStart, guardEnd, b.startMs, b.endMs))) continue;
          seen.add(startMs);
          slots.push({ startMs, endMs, providerId: rule.providerId, timeZone: rule.timeZone });
        }
      }
    }
  }

  const sorted = slots.toSorted((a, b) => a.startMs - b.startMs || a.providerId.localeCompare(b.providerId));
  if (!anyWindow) return { status: 'no_hours_published', slots: [], timeZone };
  return { status: sorted.length > 0 ? 'ok' : 'no_slots', slots: sorted, timeZone };
}
