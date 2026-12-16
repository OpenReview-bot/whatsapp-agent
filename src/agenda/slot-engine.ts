import { isValidTimeZone, zonedLocalToEpoch, zonedSlot } from '../domain/zoned-time';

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

export interface BusyInterval { startMs: number; endMs: number }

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
  while (cursor <= end && keys.length <= 62) {
    keys.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += 86_400_000;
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

function blockedRanges(rule: AvailabilityRule, dateKey: string): Array<{ startMs: number; endMs: number }> {
  const ranges: Array<{ startMs: number; endMs: number }> = [];
  for (const ex of rule.exceptions) {
    if (ex.dateKey !== dateKey || ex.kind !== 'block' || !ex.start || !ex.end) continue;
    const s = zonedLocalToEpoch(`${dateKey}T${ex.start}`, rule.timeZone);
    const e = zonedLocalToEpoch(`${dateKey}T${ex.end}`, rule.timeZone);
    if (s !== null && e !== null && e > s) ranges.push({ startMs: s, endMs: e });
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
  const rules = input.rules.filter(
    (r) => isValidTimeZone(r.timeZone) && (!input.providerId || r.providerId === input.providerId),
  );
  const timeZone = rules[0]?.timeZone ?? null;
  if (rules.length === 0) return { status: 'no_hours_published', slots: [], timeZone };

  const durationMs = Math.max(1, Math.floor(input.service.durationMin)) * MIN;
  const slots: FreeSlot[] = [];
  let anyWindow = false;

  for (const rule of rules) {
    const stepMin = Math.max(5, Math.floor(rule.slotStepMin) || 30);
    const horizonEnd = input.nowMs + Math.max(0, rule.horizonDays) * 86_400_000 + 86_400_000;
    const earliest = Math.max(input.fromMs, input.nowMs + Math.max(0, rule.minLeadMin) * MIN);
    const latest = Math.min(input.toMs, horizonEnd);
    if (latest <= earliest && latest <= input.fromMs) continue;
    const fromKey = zonedSlot(Math.min(input.fromMs, input.nowMs), rule.timeZone).dateKey;
    const toKey = zonedSlot(Math.max(latest, input.fromMs), rule.timeZone).dateKey;

    for (const dateKey of dateKeys(fromKey, toKey)) {
      const windows = windowsForDate(rule, dateKey);
      if (windows.length > 0) anyWindow = true;
      const blocked = blockedRanges(rule, dateKey);
      const seenInstants = new Set<number>();
      for (const win of windows) {
        const winEndMs = zonedLocalToEpoch(`${dateKey}T${hhmm(win.endMin)}`, rule.timeZone);
        if (winEndMs === null) continue;
        for (let startMin = win.startMin; startMin + input.service.durationMin <= win.endMin; startMin += stepMin) {
          const local = `${dateKey}T${hhmm(startMin)}`;
          const startMs = zonedLocalToEpoch(local, rule.timeZone);
          if (startMs === null || seenInstants.has(startMs)) continue;
          // DST skipped hour: the instant lands after the gap and its wall
          // clock no longer reads the requested local time -> never offer it.
          if (zonedSlot(startMs, rule.timeZone).hhmm !== hhmm(startMin)) continue;
          seenInstants.add(startMs);
          const endMs = startMs + durationMs;
          if (startMs < earliest || startMs > latest || endMs > winEndMs) continue;
          const guardStart = startMs - Math.max(0, rule.bufferBeforeMin) * MIN;
          const guardEnd = endMs + Math.max(0, rule.bufferAfterMin) * MIN;
          if (blocked.some((b) => overlaps(guardStart, guardEnd, b.startMs, b.endMs))) continue;
          if (input.busy.some((b) => overlaps(guardStart, guardEnd, b.startMs, b.endMs))) continue;
          slots.push({ startMs, endMs, providerId: rule.providerId, timeZone: rule.timeZone });
        }
      }
    }
  }

  const sorted = slots.toSorted((a, b) => a.startMs - b.startMs || a.providerId.localeCompare(b.providerId));
  if (!anyWindow) return { status: 'no_hours_published', slots: [], timeZone };
  return { status: sorted.length > 0 ? 'ok' : 'no_slots', slots: sorted, timeZone };
}
