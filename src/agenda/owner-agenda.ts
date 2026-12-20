import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isRecord } from '../domain/sqlite-values';
import { isValidTimeZone } from '../domain/zoned-time';
import { runMigrations } from '../persistence/sqlite/migrations';
import type { DealWriteInput } from '../sales/pipeline-store';
import type { SalesDealState } from '../sales/types';
import {
  CalendarBindings, defaultCalendarFactory, parseCalendarBinding,
  type CalendarBinding, type CalendarBindingHealth, type CalendarFactory,
} from './calendar-binding';
import { CalendarListingCache } from './calendar-listing-cache';
import {
  OAuthAcquisition, OAuthAcquisitionError, validRedirectUri,
  type AcquisitionResult, type AcquisitionStart, type OAuthAcquisitionDeps,
} from './oauth-acquisition';
import { isSyncStale } from './calendar-sync';
import { parsePersonFilter, PERSON_FILTER_OFF, type PersonFilter } from './person-filter';
import { agendaEventInput } from './calendar-write';
import { AgendaReservations, type AgendaReservation } from './reservations';
import {
  findFreeSlots, type AvailabilityRule, type AvailabilityException, type BusyInterval,
  type DayWindow, type SlotSearchResult,
} from './slot-engine';
import { AgendaWaitlist, type WaitlistEntry } from './waitlist';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DIRECT_CHAT = /^\d{5,20}@s\.whatsapp\.net$/;
const EMPTY = { status: 'no_hours_published', slots: [] };
/** Fresh provider reads for hold/confirm must complete inside this budget. */
const CALENDAR_DEADLINE_MS = 3_000;
/** A provider snapshot older than this at transaction time is unverified. */
const CALENDAR_FRESH_MS = 30_000;
const MAX_SYNC_ATTEMPTS = 5;
const MAX_EXTERNAL_BUSY = 250;
type ScheduleInput = Omit<AvailabilityRule, 'id' | 'brandId'> & {
  serviceId: string; durationMin: number;
  /** Person-filter override for this service; null inherits the binding filter. */
  personFilter: PersonFilter | null;
};

export interface AgendaEvent {
  type: 'confirmed' | 'cancelled' | 'rescheduled' | 'attended' | 'no_show' | 'promoted';
  appointment: AgendaReservation;
}

export interface OwnerAgendaDeps {
  calendarFactory?: CalendarFactory;
  /** Injectable OAuth acquisition transport/env for tests; production defaults resolve env names at call time. */
  oauth?: Pick<OAuthAcquisitionDeps, 'env' | 'fetchFn' | 'random'>;
  onAgendaEvent?: (event: AgendaEvent) => void;
  salesPipeline?: {
    getDeal: (brandId: string, chatId: string) => SalesDealState | null;
    upsertDeal: (deal: DealWriteInput, opts?: { actor?: string; reason?: string }) => SalesDealState;
  };
}

export type VerifiedResult =
  | { appointment: AgendaReservation; error?: undefined }
  | { appointment?: undefined; error: 'unavailable' | 'calendar_unverified' };

export interface VerifiedSlots extends SlotSearchResult {
  calendar: 'none' | 'verified' | 'stale';
  /** Effective person filter the external busy data was read under. */
  personFilter: PersonFilter;
}

export interface AgendaTickSummary {
  holdsExpired: number;
  offersLapsed: number;
  promoted: number;
  noShows: number;
  syncRetried: number;
  syncStillFailing: number;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,80}$/.test(value);
}

function int(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function window(value: unknown): value is DayWindow {
  return isRecord(value) && keys(value, ['start', 'end']) && typeof value.start === 'string' &&
    typeof value.end === 'string' && CLOCK.test(value.start) && CLOCK.test(value.end) && value.start < value.end;
}

function exception(value: unknown): value is AvailabilityException {
  if (!isRecord(value) || !keys(value, ['dateKey', 'kind', 'start', 'end']) ||
      typeof value.dateKey !== 'string' || !DATE_KEY.test(value.dateKey)) return false;
  if (value.kind === 'block' && value.start === undefined && value.end === undefined) return true;
  return (value.kind === 'block' || value.kind === 'extra') &&
    window({ start: value.start, end: value.end });
}

function weekly(value: unknown): value is Record<number, DayWindow[]> {
  return isRecord(value) && Object.entries(value).every(([d, windows]) =>
    /^[0-6]$/.test(d) && Array.isArray(windows) && windows.length <= 10 && windows.every(window));
}

function schedule(value: unknown): ScheduleInput | null {
  if (!isRecord(value) || !keys(value, ['serviceId', 'providerId', 'durationMin', 'timeZone', 'weekly', 'exceptions',
    'slotStepMin', 'bufferBeforeMin', 'bufferAfterMin', 'minLeadMin', 'horizonDays', 'personFilter'])) return null;
  const { serviceId, providerId, durationMin, timeZone, slotStepMin, bufferBeforeMin,
    bufferAfterMin, minLeadMin, horizonDays, weekly: week, exceptions } = value;
  if (!id(serviceId) || !id(providerId) || !int(durationMin, 5, 480) ||
      typeof timeZone !== 'string' || timeZone.length > 64 || !isValidTimeZone(timeZone) || !weekly(week) ||
      !Array.isArray(exceptions) || exceptions.length > 100 || !exceptions.every(exception) ||
      !int(slotStepMin, 5, 240) || !int(bufferBeforeMin, 0, 240) || !int(bufferAfterMin, 0, 240) ||
      !int(minLeadMin, 0, 10_080) || !int(horizonDays, 0, 62)) return null;
  // Absent/null inherits the binding filter; a present override must parse
  // whole (an enabled override with nobody to match is refused, not stored).
  const personFilter = value.personFilter === undefined || value.personFilter === null
    ? null : parsePersonFilter(value.personFilter);
  if (value.personFilter !== undefined && value.personFilter !== null && personFilter === null) return null;
  return { serviceId, providerId, durationMin, timeZone, weekly: week, exceptions, slotStepMin,
    bufferBeforeMin, bufferAfterMin, minLeadMin, horizonDays, personFilter };
}

/**
 * Owner-facing agenda with production calendar wiring (#461).
 *
 * Availability contract: listings may use the bounded listing cache, but
 * hold/confirm/reschedule always take a fresh provider read immediately
 * before the local immediate transaction, and the transaction re-verifies the
 * slot against local reservations plus that fresh snapshot. The residual
 * race is the fetch-to-transaction gap (bounded by the 3s deadline and the
 * 30s freshness check); confirm re-reads, and write-back makes our bookings
 * visible to every other calendar consumer. Any provider failure, stale
 * snapshot, or malformed interval fails closed as calendar_unverified —
 * "the owner will confirm" — never as a free slot.
 */
export class OwnerAgenda {
  private readonly reservations: AgendaReservations;
  private readonly bindings: CalendarBindings;
  private readonly waitlist: AgendaWaitlist;
  private readonly calendarFactory: CalendarFactory;
  private readonly listingCaches = new Map<string, CalendarListingCache>();
  private acquisition: OAuthAcquisition | null = null;

  constructor(
    private readonly db: Database, private readonly brandId: string,
    private readonly isKnownContact: (chatId: string) => boolean,
    private readonly now: () => number = Date.now,
    private readonly deps: OwnerAgendaDeps = {}
  ) {
    if (!id(brandId)) throw new Error('Agenda requires a configured brand');
    this.reservations = new AgendaReservations(db);
    this.bindings = new CalendarBindings(db);
    this.waitlist = new AgendaWaitlist(db);
    this.calendarFactory = deps.calendarFactory ?? defaultCalendarFactory();
    runMigrations(db, 'agenda.owner_schedules', [{
      version: 1, name: 'owner_schedules', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_owner_schedules (
          brand_id TEXT NOT NULL, service_id TEXT NOT NULL, provider_id TEXT NOT NULL, config TEXT NOT NULL,
          PRIMARY KEY (brand_id,service_id,provider_id)
        ) STRICT;
      `),
    }]);
  }

  configure(value: unknown): boolean {
    const config = schedule(value);
    if (!config) return false;
    this.db.run(`
      INSERT INTO agenda_owner_schedules (brand_id,service_id,provider_id,config) VALUES (?,?,?,?)
      ON CONFLICT(brand_id,service_id,provider_id) DO UPDATE SET config=excluded.config
    `, [this.brandId, config.serviceId, config.providerId, JSON.stringify(config)]);
    return true;
  }

  configureCalendar(value: unknown): boolean {
    const binding = parseCalendarBinding(value);
    if (!binding) return false;
    this.bindings.save(this.brandId, binding, this.now());
    this.listingCaches.delete(binding.providerId);
    return true;
  }

  calendarBinding(providerId: string): CalendarBinding | null {
    return this.bindings.get(this.brandId, providerId);
  }

  removeCalendar(providerId: string): boolean {
    this.listingCaches.delete(providerId);
    return this.bindings.remove(this.brandId, providerId);
  }

  private oauthAcquisition(): OAuthAcquisition {
    this.acquisition ??= new OAuthAcquisition({
      env: this.deps.oauth?.env ?? process.env,
      fetchFn: this.deps.oauth?.fetchFn ?? (async (url, init) => {
        const response = await fetch(url, init);
        return { ok: response.ok, status: response.status, json: () => response.json() as Promise<unknown> };
      }),
      random: this.deps.oauth?.random,
      now: this.now,
    });
    return this.acquisition;
  }

  /**
   * Begin owner-only OAuth acquisition for a bound provider (#461 remainder).
   * Returns the provider authorize URL; the binding must carry a refresh
   * trio and the redirect URI must pass validRedirectUri.
   */
  startOAuthAcquisition(providerId: string, redirectUri: unknown): AcquisitionStart {
    const binding = this.bindings.get(this.brandId, providerId);
    if (!binding) {
      throw new OAuthAcquisitionError('missing_credentials', 'No calendar binding for provider');
    }
    const redirect = validRedirectUri(redirectUri);
    if (!redirect) {
      throw new OAuthAcquisitionError('invalid_code', 'OAuth redirect URI is not acceptable');
    }
    return this.oauthAcquisition().start(binding, redirect);
  }

  /** Complete acquisition from the provider callback; refresh token returned once, never persisted. */
  completeOAuthAcquisition(input: { state: string; code?: string; error?: string }): Promise<AcquisitionResult> {
    return this.oauthAcquisition().complete(input);
  }

  private readSchedule(serviceId: string, providerId: string): ScheduleInput | null {
    const row = this.db.query<{ config: string }, [string, string, string]>(
      'SELECT config FROM agenda_owner_schedules WHERE brand_id=? AND service_id=? AND provider_id=?'
    ).get(this.brandId, serviceId, providerId);
    if (!row) return null;
    try {
      const parsed = schedule(JSON.parse(row.config));
      return parsed?.serviceId === serviceId && parsed.providerId === providerId ? parsed : null;
    } catch {
      return null;
    }
  }

  listSchedules(): ScheduleInput[] {
    return this.db.query<{ config: string }, [string]>(
      'SELECT config FROM agenda_owner_schedules WHERE brand_id=? ORDER BY service_id, provider_id'
    ).all(this.brandId).flatMap(row => {
      try {
        const parsed = schedule(JSON.parse(row.config));
        return parsed ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  private slotsFor(config: ScheduleInput, fromMs: number, toMs: number, nowMs: number,
    excludeId?: string, externalBusy: BusyInterval[] = []) {
    return findFreeSlots({
      rules: [{ ...config, brandId: this.brandId, id: config.providerId }], service: config,
      busy: [
        ...this.reservations.busy(this.brandId, config.providerId, nowMs, fromMs - DAY, toMs + DAY, excludeId),
        ...externalBusy.map(b => ({ ...b, providerId: config.providerId })),
      ],
      fromMs, toMs, nowMs,
    });
  }

  slots(serviceId: string, providerId: string, fromMs: number, toMs: number) {
    const config = this.readSchedule(serviceId, providerId);
    if (!config || toMs <= fromMs || toMs - fromMs > 7 * DAY) return EMPTY;
    return this.slotsFor(config, fromMs, toMs, this.now());
  }

  private listingCache(binding: CalendarBinding): CalendarListingCache {
    let cache = this.listingCaches.get(binding.providerId);
    if (!cache) {
      cache = new CalendarListingCache(this.calendarFactory(binding).reader, {
        now: this.now, freshForMs: CALENDAR_FRESH_MS, deadlineMs: CALENDAR_DEADLINE_MS,
      });
      this.listingCaches.set(binding.providerId, cache);
    }
    return cache;
  }

  /** Effective person filter: the schedule override wins over the binding default. */
  private effectivePersonFilter(config: ScheduleInput, binding: CalendarBinding | null): PersonFilter {
    return config.personFilter ?? binding?.personFilter ?? { ...PERSON_FILTER_OFF, persons: [] };
  }

  /** Listing read: cached external busy merged in; any doubt reads sync_stale. */
  async slotsVerified(serviceId: string, providerId: string, fromMs: number, toMs: number): Promise<VerifiedSlots> {
    const config = this.readSchedule(serviceId, providerId);
    if (!config || toMs <= fromMs || toMs - fromMs > 7 * DAY) {
      return { status: 'no_hours_published', slots: [], timeZone: null, calendar: 'none', personFilter: { ...PERSON_FILTER_OFF, persons: [] } };
    }
    const binding = this.bindings.get(this.brandId, providerId);
    const personFilter = this.effectivePersonFilter(config, binding);
    if (!binding) {
      return { ...this.slotsFor(config, fromMs, toMs, this.now()), calendar: 'none', personFilter };
    }
    try {
      const external = await this.listingCache(binding).read({ fromMs, toMs }, personFilter);
      return { ...this.slotsFor(config, fromMs, toMs, this.now(), undefined, external.busy), calendar: 'verified', personFilter };
    } catch {
      return { status: 'sync_stale', slots: [], timeZone: config.timeZone, calendar: 'stale', personFilter };
    }
  }

  /**
   * Fresh provider read for a booking decision. Returns the busy snapshot, or
   * 'unverified' on any failure/staleness, or 'none' without a binding. The
   * read runs under the same effective person filter as the listing, so a
   * hold can never confirm a slot the listing filtered differently.
   */
  private async freshExternalBusy(providerId: string, startMs: number, endMs: number,
    personFilter: PersonFilter):
    Promise<BusyInterval[] | 'unverified' | 'none'> {
    const binding = this.bindings.get(this.brandId, providerId);
    if (!binding) return 'none';
    const range = { fromMs: Math.max(1, startMs - 5 * 60 * MIN), toMs: endMs + 5 * 60 * MIN };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Calendar read timed out')), CALENDAR_DEADLINE_MS);
    try {
      const found = await this.calendarFactory(binding).reader.fetchBusy(range, controller.signal, { personFilter });
      if (isSyncStale(found.syncedAtMs, this.now(), CALENDAR_FRESH_MS) ||
          found.busy.length > MAX_EXTERNAL_BUSY ||
          found.busy.some(({ startMs: s, endMs: e }) =>
            !Number.isSafeInteger(s) || !Number.isSafeInteger(e) || e <= s || s < range.fromMs || e > range.toMs)) {
        return 'unverified';
      }
      return found.busy;
    } catch {
      return 'unverified';
    } finally {
      clearTimeout(timer);
    }
  }

  hold(input: { serviceId: string; providerId: string; contactId: string; startMs: number }) {
    return this.holdLocal(input, []);
  }

  private holdLocal(input: { serviceId: string; providerId: string; contactId: string; startMs: number },
    externalBusy: BusyInterval[]) {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return undefined;
    let accepted: ReturnType<AgendaReservations['reserve']>;
    this.db.transaction(() => {
      const now = this.now();
      const config = this.readSchedule(input.serviceId, input.providerId);
      if (!config) return;
      const endMs = input.startMs + config.durationMin * MIN;
      const { slots } = this.slotsFor(config, input.startMs, endMs, now, undefined, externalBusy);
      if (!slots.some(s => s.startMs === input.startMs)) return;
      accepted = this.reservations.reserve({
        ...input, id: randomUUID(), brandId: this.brandId, endMs,
        bufferBeforeMin: config.bufferBeforeMin, bufferAfterMin: config.bufferAfterMin,
        holdExpiresAtMs: Math.min(input.startMs, now + 15 * MIN),
      }, now);
    }).immediate();
    return accepted;
  }

  async holdVerified(input: { serviceId: string; providerId: string; contactId: string; startMs: number }):
    Promise<VerifiedResult> {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return { error: 'unavailable' };
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, input.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(input, external === 'none' ? [] : external);
    return appointment ? { appointment } : { error: 'unavailable' };
  }

  confirm(appointmentId: string) {
    return this.confirmLocal(appointmentId, []);
  }

  private confirmLocal(appointmentId: string, externalBusy: BusyInterval[]) {
    let accepted: ReturnType<AgendaReservations['confirm']>;
    this.db.transaction(() => {
      const now = this.now();
      const current = this.reservations.get(this.brandId, appointmentId);
      if (!current || current.status !== 'held' || current.holdExpiresAtMs <= now ||
          !this.isKnownContact(current.contactId)) return;
      const config = this.readSchedule(current.serviceId, current.providerId);
      if (!config || current.endMs - current.startMs !== config.durationMin * MIN ||
          current.bufferBeforeMin !== config.bufferBeforeMin || current.bufferAfterMin !== config.bufferAfterMin) return;
      const { slots } = this.slotsFor(config, current.startMs, current.endMs, now, current.id, externalBusy);
      if (!slots.some(slot => slot.startMs === current.startMs)) return;
      accepted = this.reservations.confirm(this.brandId, current.id, now);
    }).immediate();
    return accepted;
  }

  async confirmVerified(appointmentId: string): Promise<VerifiedResult> {
    const current = this.reservations.get(this.brandId, appointmentId);
    if (!current || current.status !== 'held') return { error: 'unavailable' };
    const config = this.readSchedule(current.serviceId, current.providerId);
    const external = await this.freshExternalBusy(current.providerId, current.startMs, current.endMs,
      config ? this.effectivePersonFilter(config, this.bindings.get(this.brandId, current.providerId))
        : { ...PERSON_FILTER_OFF, persons: [] });
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const confirmed = this.confirmLocal(appointmentId, external === 'none' ? [] : external);
    if (!confirmed) return { error: 'unavailable' };
    this.waitlist.markAccepted(this.brandId, confirmed.id, this.now());
    this.moveDealToClosing(confirmed);
    const synced = await this.writeBackCreate(confirmed);
    this.emit('confirmed', synced);
    return { appointment: synced };
  }

  cancel(appointmentId: string) {
    return this.reservations.cancel(this.brandId, appointmentId, this.now());
  }

  async cancelVerified(appointmentId: string): Promise<VerifiedResult> {
    const cancelled = this.cancel(appointmentId);
    if (!cancelled) return { error: 'unavailable' };
    const settled = await this.writeBackDelete(cancelled);
    this.emit('cancelled', settled);
    await this.promote();
    return { appointment: settled };
  }

  async rescheduleVerified(appointmentId: string, startMs: number): Promise<VerifiedResult> {
    const current = this.reservations.get(this.brandId, appointmentId);
    if (!current || (current.status !== 'held' && current.status !== 'confirmed') || startMs <= this.now()) {
      return { error: 'unavailable' };
    }
    const config = this.readSchedule(current.serviceId, current.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = startMs + (current.endMs - current.startMs);
    const external = await this.freshExternalBusy(current.providerId, startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, current.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    let moved: AgendaReservation | undefined;
    this.db.transaction(() => {
      const now = this.now();
      const { slots } = this.slotsFor(config, startMs, endMs, now, current.id, external === 'none' ? [] : external);
      if (!slots.some(slot => slot.startMs === startMs)) return;
      moved = this.reservations.move(this.brandId, current.id, startMs, now);
    }).immediate();
    if (!moved) return { error: 'unavailable' };
    const settled = moved.status === 'confirmed' ? await this.writeBackMove(moved) : moved;
    this.emit('rescheduled', settled);
    await this.promote();
    return { appointment: settled };
  }

  outcome(appointmentId: string, outcome: 'attended' | 'no_show'): AgendaReservation | undefined {
    const resolved = this.reservations.recordOutcome(this.brandId, appointmentId, outcome, this.now());
    if (resolved) this.emit(outcome, resolved);
    return resolved;
  }

  listAppointments(fromMs: number, toMs: number): AgendaReservation[] {
    return this.reservations.listRange(this.brandId, fromMs, toMs);
  }

  /** Proactive-coordinator reads; brand-pinned like every other surface. */
  listUpcoming(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    return brand === this.brandId ? this.reservations.listUpcoming(brand, fromMs, toMs, limit) : [];
  }

  listNoShows(brand: string, fromMs: number, toMs: number, limit = 50): AgendaReservation[] {
    return brand === this.brandId ? this.reservations.listNoShows(brand, fromMs, toMs, limit) : [];
  }

  joinWaitlist(input: {
    serviceId: string; providerId: string; contactId: string;
    earliestMs: number; latestMs: number; urgency?: number; consent: unknown;
  }): WaitlistEntry | undefined {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return undefined;
    if (!this.readSchedule(input.serviceId, input.providerId)) return undefined;
    return this.waitlist.join({
      id: randomUUID(), brandId: this.brandId, serviceId: input.serviceId, providerId: input.providerId,
      contactId: input.contactId, earliestMs: input.earliestMs, latestMs: input.latestMs,
      urgency: input.urgency ?? 0, consent: input.consent,
    }, this.now());
  }

  leaveWaitlist(entryId: string): boolean {
    return this.waitlist.leave(this.brandId, entryId, this.now());
  }

  listWaitlist(filter: { serviceId?: string; providerId?: string } = {}): WaitlistEntry[] {
    return this.waitlist.list(this.brandId, filter);
  }

  waitlistEntry(entryId: string): WaitlistEntry | undefined {
    return this.waitlist.get(this.brandId, entryId);
  }

  /**
   * Offer newly free slots to the queue: urgency first, FIFO within a tier.
   * A calendar_unverified round stops promotion (fail-closed) and retries on
   * the next tick; entries that lapsed this round sit out one round.
   */
  async promote(excludeEntryIds: ReadonlySet<string> = new Set()): Promise<number> {
    let promoted = 0;
    for (const entry of this.waitlist.list(this.brandId)) {
      if (entry.status !== 'waiting' || excludeEntryIds.has(entry.id)) continue;
      const fromMs = Math.max(this.now(), entry.earliestMs);
      if (entry.latestMs <= fromMs) continue;
      const search = await this.slotsVerified(entry.serviceId, entry.providerId, fromMs, entry.latestMs);
      if (search.status === 'sync_stale') break;
      const slot = search.slots[0];
      if (!slot) continue;
      const held = await this.holdVerified({
        serviceId: entry.serviceId, providerId: entry.providerId,
        contactId: entry.contactId, startMs: slot.startMs,
      });
      if (held.error === 'calendar_unverified') break;
      if (!held.appointment) continue;
      if (this.waitlist.markOffered(this.brandId, entry.id, held.appointment.id,
        held.appointment.holdExpiresAtMs, this.now())) {
        promoted++;
        this.emit('promoted', held.appointment);
      } else {
        this.reservations.cancel(this.brandId, held.appointment.id, this.now());
      }
    }
    return promoted;
  }

  /**
   * One maintenance pass: expire holds, settle lapsed offers, auto-mark
   * no-shows, retry failed calendar writes, then promote the waitlist.
   * Runs on the runtime's 60s agenda timer; safe to call any time.
   */
  async tick(nowMs: number = this.now()): Promise<AgendaTickSummary> {
    const expired = this.reservations.expireAll(this.brandId, nowMs);
    const lapsed = this.waitlist.settleLapsedOffers(this.brandId, nowMs);
    let noShows = 0;
    for (const past of this.reservations.listUnresolvedPast(this.brandId, nowMs)) {
      const resolved = this.reservations.recordOutcome(this.brandId, past.id, 'no_show', nowMs);
      if (resolved) {
        noShows++;
        this.emit('no_show', resolved);
      }
    }
    let syncRetried = 0;
    let syncStillFailing = 0;
    for (const pending of this.reservations.listSyncPending(this.brandId, MAX_SYNC_ATTEMPTS)) {
      syncRetried++;
      const settled = pending.syncState === 'write_failed' ? await this.writeBackCreate(pending)
        : pending.syncState === 'move_failed' ? await this.writeBackMove(pending)
          : await this.writeBackDelete(pending);
      if (settled.syncState !== 'synced') syncStillFailing++;
    }
    const promoted = await this.promote(new Set(lapsed.map(entry => entry.id)));
    return {
      holdsExpired: expired.length, offersLapsed: lapsed.length, promoted,
      noShows, syncRetried, syncStillFailing,
    };
  }

  status() {
    const now = this.now();
    const upcoming = this.reservations.listRange(this.brandId, now - 30 * DAY, now + 62 * DAY, 500);
    const queue = this.waitlist.list(this.brandId);
    return {
      brandId: this.brandId,
      bindings: this.bindings.list(this.brandId),
      schedules: this.listSchedules().map(s => ({
        serviceId: s.serviceId, providerId: s.providerId, durationMin: s.durationMin, timeZone: s.timeZone,
        personFilter: s.personFilter,
      })),
      counts: {
        held: upcoming.filter(a => a.status === 'held').length,
        confirmed: upcoming.filter(a => a.status === 'confirmed').length,
        attended: upcoming.filter(a => a.status === 'attended').length,
        noShows: upcoming.filter(a => a.status === 'no_show').length,
        waitlistWaiting: queue.filter(e => e.status === 'waiting').length,
        waitlistOffered: queue.filter(e => e.status === 'offered').length,
        syncPending: this.reservations.listSyncPending(this.brandId, MAX_SYNC_ATTEMPTS, 50).length,
      },
    };
  }

  private emit(type: AgendaEvent['type'], appointment: AgendaReservation): void {
    try {
      this.deps.onAgendaEvent?.({ type, appointment });
    } catch {
      // Event consumers (SSE, metrics) must never break a booking outcome.
    }
  }

  /** A confirmed booking advances an open deal to closing; best-effort. */
  private moveDealToClosing(appointment: AgendaReservation): void {
    const pipeline = this.deps.salesPipeline;
    if (!pipeline) return;
    try {
      const deal = pipeline.getDeal(this.brandId, appointment.contactId);
      if (!deal || !['discovery', 'value_framing', 'objection_handling'].includes(deal.stage)) return;
      const { lastUpdatedAt: _u, stageEnteredAt: _s, createdAt: _c, nextActionState: _n,
        qualification: _q, qualified: _ql, ...rest } = deal;
      pipeline.upsertDeal({ ...rest, stage: 'closing' }, { actor: 'agenda', reason: 'appointment_confirmed' });
    } catch {
      // Stage-machine refusals leave the deal untouched; the booking stands.
    }
  }

  /** Per-binding credential health for the doctor and the Agenda UI; never carries token material. */
  async bindingHealthAll(): Promise<CalendarBindingHealth[]> {
    const results: CalendarBindingHealth[] = [];
    for (const binding of this.bindings.list(this.brandId)) {
      const client = this.calendarFactory(binding);
      results.push(client.health
        ? await client.health()
        : {
          providerId: binding.providerId, kind: binding.kind, mode: 'static',
          state: 'transient_error', expiresAtMs: null, refreshRotated: false,
          tenant: binding.microsoftTenant,
          detail: 'Calendar client exposes no health probe',
        });
    }
    return results;
  }

  private async writeBackCreate(appointment: AgendaReservation): Promise<AgendaReservation> {
    const binding = this.bindings.get(this.brandId, appointment.providerId);
    if (!binding?.writeEnabled || appointment.status !== 'confirmed') return appointment;
    try {
      const result = await this.calendarFactory(binding).writer.createEvent(
        { ...agendaEventInput(appointment), requestMeeting: binding.meetingEnabled },
        AbortSignal.timeout(CALENDAR_DEADLINE_MS));
      this.listingCaches.get(appointment.providerId)?.invalidate();
      const synced = this.reservations.setSync(this.brandId, appointment.id, 'synced', result.externalId, false)
        ?? appointment;
      if (result.meetingState === 'none') return synced;
      return this.reservations.setMeeting(this.brandId, appointment.id,
        result.meetingState, result.meetingUrl) ?? synced;
    } catch {
      const failed = this.reservations.setSync(this.brandId, appointment.id, 'write_failed',
        appointment.externalEventId, true) ?? appointment;
      // The tick retry re-attempts the meeting with the write; mark it owed.
      return binding.meetingEnabled
        ? this.reservations.setMeeting(this.brandId, appointment.id, 'failed', null) ?? failed
        : failed;
    }
  }

  private async writeBackMove(appointment: AgendaReservation): Promise<AgendaReservation> {
    const binding = this.bindings.get(this.brandId, appointment.providerId);
    if (!binding?.writeEnabled || appointment.status !== 'confirmed') return appointment;
    if (!appointment.externalEventId) return this.writeBackCreate(appointment);
    try {
      const result = await this.calendarFactory(binding).writer.moveEvent(
        appointment.externalEventId,
        { ...agendaEventInput(appointment), requestMeeting: binding.meetingEnabled },
        AbortSignal.timeout(CALENDAR_DEADLINE_MS));
      this.listingCaches.get(appointment.providerId)?.invalidate();
      const synced = this.reservations.setSync(this.brandId, appointment.id, 'synced', result.externalId, false)
        ?? appointment;
      // 'none' from a move means the existing conference survived the patch.
      if (result.meetingState === 'none') return synced;
      return this.reservations.setMeeting(this.brandId, appointment.id,
        result.meetingState, result.meetingUrl) ?? synced;
    } catch {
      return this.reservations.setSync(this.brandId, appointment.id, 'move_failed',
        appointment.externalEventId, true) ?? appointment;
    }
  }

  private async writeBackDelete(appointment: AgendaReservation): Promise<AgendaReservation> {
    const binding = this.bindings.get(this.brandId, appointment.providerId);
    if (!binding?.writeEnabled || !appointment.externalEventId) return appointment;
    try {
      await this.calendarFactory(binding).writer
        .deleteEvent(appointment.externalEventId, AbortSignal.timeout(CALENDAR_DEADLINE_MS));
      this.listingCaches.get(appointment.providerId)?.invalidate();
      return this.reservations.setSync(this.brandId, appointment.id, 'synced', null, false) ?? appointment;
    } catch {
      return this.reservations.setSync(this.brandId, appointment.id, 'delete_failed',
        appointment.externalEventId, true) ?? appointment;
    }
  }
}

function verifiedResponse(result: VerifiedResult, okStatus: 200 | 201):
  { body: { appointment: AgendaReservation } | { error: string }; status: 200 | 201 | 409 | 503 } {
  if (result.appointment) return { body: { appointment: result.appointment }, status: okStatus };
  return result.error === 'calendar_unverified'
    ? { body: { error: 'calendar_unverified' }, status: 503 }
    : { body: { error: 'Appointment unavailable' }, status: 409 };
}

export function registerOwnerAgendaRoutes(app: Hono, agenda: OwnerAgenda, isOwner: (c: Context) => boolean): void {
  app.use('/api/agenda/*', async (c, next) => {
    if (!isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    c.header('Cache-Control', 'no-store');
    await next();
    return undefined;
  });
  app.use('/api/agenda/*', bodyLimit({ maxSize: 24_000 }));
  app.put('/api/agenda/schedule', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return agenda.configure(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid agenda schedule' }, 400);
  });
  app.get('/api/agenda/schedules', (c) => c.json({ schedules: agenda.listSchedules() }));
  app.put('/api/agenda/calendar', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return agenda.configureCalendar(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid calendar binding' }, 400);
  });
  app.get('/api/agenda/calendar', (c) => {
    const providerId = c.req.query('providerId') ?? '';
    if (!id(providerId)) return c.json({ error: 'Invalid provider' }, 400);
    return c.json({ binding: agenda.calendarBinding(providerId) });
  });
  app.delete('/api/agenda/calendar', (c) => {
    const providerId = c.req.query('providerId') ?? '';
    if (!id(providerId)) return c.json({ error: 'Invalid provider' }, 400);
    return agenda.removeCalendar(providerId) ? c.json({ removed: true }) : c.json({ error: 'No calendar binding' }, 404);
  });
  app.get('/api/agenda/status', (c) => c.json(agenda.status()));
  app.get('/api/agenda/calendar/health', async (c) => c.json({ health: await agenda.bindingHealthAll() }));
  // OAuth acquisition (#461 remainder): owner-only via the /api/agenda/*
  // gate above. Responses carry no-store; the refresh token is returned
  // exactly once by /complete and is never persisted or logged.
  app.post('/api/agenda/calendar/oauth/start', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['providerId', 'redirectUri']) || !id(body.providerId) ||
        typeof body.redirectUri !== 'string') {
      return c.json({ error: 'Invalid OAuth acquisition request' }, 400);
    }
    try {
      return c.json(agenda.startOAuthAcquisition(body.providerId, body.redirectUri));
    } catch (err) {
      if (err instanceof OAuthAcquisitionError && err.code === 'missing_credentials') {
        return c.json({ error: 'oauth_not_configured' }, 409);
      }
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
  });
  app.post('/api/agenda/calendar/oauth/complete', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['state', 'code', 'error']) || typeof body.state !== 'string' ||
        (body.code !== undefined && typeof body.code !== 'string') ||
        (body.error !== undefined && typeof body.error !== 'string')) {
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
    try {
      const result = await agenda.completeOAuthAcquisition({
        state: body.state,
        ...(body.code === undefined ? {} : { code: body.code }),
        ...(body.error === undefined ? {} : { error: body.error }),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof OAuthAcquisitionError &&
          (err.code === 'exchange_failed' || err.code === 'no_refresh_token' || err.code === 'missing_credentials')) {
        return c.json({ error: 'oauth_exchange_failed' }, 503);
      }
      return c.json({ error: 'oauth_acquisition_refused' }, 400);
    }
  });
  app.post('/api/agenda/slots', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'fromMs', 'toMs']) ||
        !id(body.serviceId) || !id(body.providerId) || !int(body.fromMs, DAY, Date.UTC(9998, 0, 1)) ||
        !int(body.toMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid slot search' }, 400);
    return c.json(await agenda.slotsVerified(body.serviceId, body.providerId, body.fromMs, body.toMs));
  });
  app.post('/api/agenda/hold', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'contactId', 'startMs']) ||
        !id(body.serviceId) || !id(body.providerId) || typeof body.contactId !== 'string' ||
        !int(body.startMs, DAY, Date.UTC(9998, 0, 1))) return c.json({ error: 'Invalid reservation request' }, 400);
    const result = verifiedResponse(await agenda.holdVerified({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId, startMs: body.startMs
    }), 201);
    return c.json(result.body, result.status);
  });
  app.get('/api/agenda/appointments', (c) => {
    const fromMs = Number(c.req.query('fromMs'));
    const toMs = Number(c.req.query('toMs'));
    if (!int(fromMs, 0, Date.UTC(9998, 0, 1)) || !int(toMs, 0, Date.UTC(9998, 0, 1)) || toMs < fromMs) {
      return c.json({ error: 'Invalid appointment range' }, 400);
    }
    return c.json({ appointments: agenda.listAppointments(fromMs, toMs) });
  });
  app.post('/api/agenda/appointments/:id/confirm', async (c) => {
    const result = verifiedResponse(await agenda.confirmVerified(c.req.param('id')), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/cancel', async (c) => {
    const result = verifiedResponse(await agenda.cancelVerified(c.req.param('id')), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/reschedule', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['startMs']) || !int(body.startMs, DAY, Date.UTC(9998, 0, 1))) {
      return c.json({ error: 'Invalid reschedule request' }, 400);
    }
    const result = verifiedResponse(await agenda.rescheduleVerified(c.req.param('id'), body.startMs), 200);
    return c.json(result.body, result.status);
  });
  app.post('/api/agenda/appointments/:id/outcome', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['outcome']) ||
        (body.outcome !== 'attended' && body.outcome !== 'no_show')) {
      return c.json({ error: 'Invalid outcome request' }, 400);
    }
    const appointment = agenda.outcome(c.req.param('id'), body.outcome);
    return appointment ? c.json({ appointment }) : c.json({ error: 'Appointment unavailable' }, 409);
  });
  app.post('/api/agenda/waitlist', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['serviceId', 'providerId', 'contactId', 'earliestMs', 'latestMs', 'urgency', 'consent']) ||
        !id(body.serviceId) || !id(body.providerId) || typeof body.contactId !== 'string' ||
        !int(body.earliestMs, 0, Date.UTC(9998, 0, 1)) || !int(body.latestMs, 0, Date.UTC(9998, 0, 1)) ||
        (body.urgency !== undefined && !int(body.urgency, 0, 3))) {
      return c.json({ error: 'Invalid waitlist request' }, 400);
    }
    const entry = agenda.joinWaitlist({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId,
      earliestMs: body.earliestMs, latestMs: body.latestMs, urgency: body.urgency, consent: body.consent,
    });
    if (!entry) return c.json({ error: 'Waitlist join refused' }, 409);
    await agenda.promote();
    return c.json({ entry: agenda.listWaitlist().find(e => e.id === entry.id) ?? entry }, 201);
  });
  app.get('/api/agenda/waitlist', (c) => c.json({ entries: agenda.listWaitlist() }));
  app.post('/api/agenda/waitlist/:id/leave', (c) =>
    agenda.leaveWaitlist(c.req.param('id')) ? c.json({ left: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409));
}
