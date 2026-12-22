import { isSyncStale, validateCalendarRange, type CalendarBusyResult, type CalendarProvider } from './calendar-sync';
import { personFilterFingerprint, PERSON_FILTER_OFF, type PersonFilter } from './person-filter';

interface Range {
  fromMs: number;
  toMs: number;
}

interface PendingRead {
  result: Promise<CalendarBusyResult>;
  cancel: (reason: Error) => void;
}

const MAX_ACTIVE = 2;
const MAX_CACHED = 12;
const MAX_INTERVALS = 250;

function copy(result: CalendarBusyResult): CalendarBusyResult {
  return { syncedAtMs: result.syncedAtMs, busy: result.busy.map(({ startMs, endMs }) => ({ startMs, endMs })) };
}

/** One cache per verified owner/provider binding, for listings only. Holds and confirmations must recheck. */
export class CalendarListingCache {
  private readonly saved = new Map<string, CalendarBusyResult>();
  private readonly active = new Map<string, PendingRead>();
  private readonly now: () => number;
  private readonly freshForMs: number;
  private readonly deadlineMs: number;

  constructor(
    private readonly provider: CalendarProvider,
    options: { now?: () => number; freshForMs?: number; deadlineMs?: number } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.freshForMs = options.freshForMs ?? 30_000;
    this.deadlineMs = options.deadlineMs ?? 3_000;
    if (!Number.isSafeInteger(this.freshForMs) || this.freshForMs < 1 || this.freshForMs > 60_000 ||
        !Number.isSafeInteger(this.deadlineMs) || this.deadlineMs < 1 || this.deadlineMs > 10_000) {
      throw new RangeError('Invalid calendar listing limits');
    }
  }

  invalidate(): void {
    this.saved.clear();
    for (const pending of this.active.values()) pending.cancel(new Error('Calendar availability invalidated'));
  }

  async read(input: Range, personFilter: PersonFilter = PERSON_FILTER_OFF): Promise<CalendarBusyResult> {
    const range = Object.freeze({ fromMs: input.fromMs, toMs: input.toMs });
    validateCalendarRange(range);
    // The effective person filter is part of the key: two schedules sharing
    // one provider under different filters never share a cached listing.
    const key = `${range.fromMs}:${range.toMs}:${personFilterFingerprint(personFilter)}`;
    const prior = this.saved.get(key);
    if (prior && !isSyncStale(prior.syncedAtMs, this.now(), this.freshForMs)) return copy(prior);
    this.saved.delete(key);
    const existing = this.active.get(key);
    if (existing) return copy(await existing.result);
    if (this.active.size >= MAX_ACTIVE) throw new Error('Calendar availability busy');

    const controller = new AbortController();
    const response = Promise.withResolvers<CalendarBusyResult>();
    const cancel = (reason: Error) => {
      response.reject(reason);
      controller.abort(reason);
    };
    const timer = setTimeout(() => cancel(new Error('Calendar availability timed out')), this.deadlineMs);
    this.active.set(key, { result: response.promise, cancel });
    const readProvider = async () => {
      try {
        const found = await this.provider.fetchBusy(range, controller.signal, { personFilter });
        if (controller.signal.aborted) return;
        if (isSyncStale(found.syncedAtMs, this.now(), this.freshForMs) || found.busy.length > MAX_INTERVALS ||
            found.busy.some(({ startMs, endMs }) =>
              !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
              startMs < range.fromMs || endMs > range.toMs || endMs <= startMs)) {
          throw new Error('Unverified calendar availability');
        }
        const stored = copy(found);
        if (this.saved.size >= MAX_CACHED) {
          const first = this.saved.keys().next().value;
          if (first !== undefined) this.saved.delete(first);
        }
        this.saved.set(key, stored);
        response.resolve(stored);
      } catch {
        response.reject(new Error('Unverified calendar availability'));
      } finally {
        clearTimeout(timer);
        this.active.delete(key);
      }
    };
    void readProvider();
    return copy(await response.promise);
  }
}
