import { agendaEventInput } from './calendar-write';
import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  CalendarBindings,
  defaultCalendarFactory,
  parseCalendarBinding,
  type CalendarBinding,
  type CalendarBindingHealth,
  type CalendarFactory,
} from './calendar-binding';
import { CalendarListingCache } from './calendar-listing-cache';
import {
  OAuthAcquisition,
  OAuthAcquisitionError,
  validRedirectUri,
  type AcquisitionResult,
  type AcquisitionStart,
} from './oauth-acquisition';
import { isSyncStale } from './calendar-sync';
import { PERSON_FILTER_OFF, type PersonFilter } from './person-filter';
import { AgendaReservations, type AgendaReservation } from './reservations';
import { findFreeSlots, type BusyInterval } from './slot-engine';
import {
  AgendaMessageStore,
  parseAgendaMessageSettings,
  validateAgendaMessageSettings,
  type AgendaMessageSettings,
  type AgendaOutboundRow,
} from './message-delivery';
import type { PublicBooking } from './public-booking';
import { AgendaWaitlist } from './waitlist';
import type { ReminderChannel } from './reminder-channels';
import { ReminderStore } from './reminder-deliveries';
import { BookingPaymentStore } from './booking-payments';
import { AgendaBookingPayments } from './agenda-booking-payments';
import { DAY, MIN, id } from './agenda-guards';
import { AgendaReminderDispatch } from './agenda-reminder-dispatch';
import {
  type AgendaEvent,
  CALENDAR_DEADLINE_MS,
  CALENDAR_FRESH_MS,
  EMPTY,
  MAX_EXTERNAL_BUSY,
  type OwnerAgendaDeps,
  type ScheduleInput,
  type VerifiedResult,
  type VerifiedSlots,
  schedule,
} from './owner-agenda-types';

import { FixedWindowLimiter } from './reminder-optouts';
import { AgendaBookingOffers } from './booking-offers';

/** Owner agenda state, configuration, consent aliases, schedules, slots, calendar write-back and events. */
export abstract class OwnerAgendaCore {
  protected readonly reservations: AgendaReservations;
  protected readonly bindings: CalendarBindings;
  protected readonly waitlist: AgendaWaitlist;
  protected readonly reminders: ReminderStore;
  protected readonly payments: BookingPaymentStore;
  protected readonly bookingPayments: AgendaBookingPayments;
  protected readonly reminderDispatch: AgendaReminderDispatch;
  protected readonly messages: AgendaMessageStore;
  protected readonly bookingOffers: AgendaBookingOffers;
  protected publicBookingInstance: PublicBooking | undefined;
  protected bookingOfferDelivery: OwnerAgendaDeps['deliverBookingOffer'];
  protected readonly calendarFactory: CalendarFactory;
  protected readonly listingCaches = new Map<string, CalendarListingCache>();
  protected acquisition: OAuthAcquisition | null = null;
  /** WhatsApp test-sends: at most 5 fresh sends per hour per brand. */
  protected readonly testSendLimiter = new FixedWindowLimiter(5, 60 * MIN);

  constructor(
    protected readonly db: Database, protected readonly brandId: string,
    protected readonly isKnownContact: (chatId: string) => boolean,
    protected readonly now: () => number = Date.now,
    protected readonly deps: OwnerAgendaDeps = {}
  ) {
    if (!id(brandId)) throw new Error('Agenda requires a configured brand');
    this.reservations = new AgendaReservations(db);
    this.bindings = new CalendarBindings(db);
    this.waitlist = new AgendaWaitlist(db);
    this.reminders = new ReminderStore(db);
    this.payments = new BookingPaymentStore(db);
    const host = {
      brandId, payments: this.payments, reservations: this.reservations, deps, now: () => this.now(),
      readSchedule: (serviceId: string, providerId: string) => this.readSchedule(serviceId, providerId),
      listSchedules: () => this.listSchedules(),
      confirmVerified: (appointmentId: string) => this.confirmVerified(appointmentId),
      emit: (type: 'payment_paid', appointment: AgendaReservation) => this.emit(type, appointment),
    };
    this.bookingPayments = new AgendaBookingPayments(host);
    this.reminderDispatch = new AgendaReminderDispatch({
      brandId, reminders: this.reminders, reservations: this.reservations, deps,
      listSchedules: () => this.listSchedules(),
      readSchedule: (serviceId: string, providerId: string) => this.readSchedule(serviceId, providerId),
      unsubscribeUrlFor: (channel: ReminderChannel, address: string) => this.unsubscribeUrlFor(channel, address),
      smsInboundConfigured: () => this.smsInboundConfigured(),
      balanceDueFor: (appointment: AgendaReservation) => this.bookingPayments.balanceDueFor(appointment),
      publicReminderTarget: (reservationId: string) => this.publicBooking().publicReminderTarget(reservationId),
    });
    this.messages = new AgendaMessageStore(db, brandId);
    this.bookingOffers = new AgendaBookingOffers(db);
    this.bookingOfferDelivery = deps.deliverBookingOffer;
    this.calendarFactory = deps.calendarFactory ?? defaultCalendarFactory();
    // Public-booking tables exist from the agenda's first run so the
    // PostgreSQL importer never meets a half-created agenda schema.
    this.publicBooking();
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

  protected oauthAcquisition(): OAuthAcquisition {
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

  /** Owner message settings (#461): templates, reminder lead, enable flag. */
  messageSettings(): AgendaMessageSettings {
    return this.messages.settings();
  }

  /**
   * Saves message settings after registry validation: an unapproved,
   * missing, or mis-bound template is refused with the registry's reason
   * instead of failing later at send time.
   */
  setMessageSettings(value: unknown): { saved: true } | { saved: false; errors: string[] } {
    const settings = parseAgendaMessageSettings(value);
    if (!settings) return { saved: false, errors: ['Invalid agenda message settings'] };
    const errors = validateAgendaMessageSettings(settings, this.deps.templateRegistry);
    if (errors.length) return { saved: false, errors };
    this.messages.saveSettings(settings);
    return { saved: true };
  }

  /**
   * Bind a public visitor's consented phone as their delivery identity
   * (#461). Best-effort by design: a binding failure (stale consent after
   * an opt-out, unparseable phone) never fails the booking — the delivery
   * simply holds unbound, owner-visible, until a valid consent binds.
   */
  bindConsentAlias(phone: string, consentRef: string, consentAtMs: number): void {
    try {
      this.deps.consentAliases?.bind({ phone, consent: true, consentRef, consentAtMs });
    } catch {
      // Held-unbound is the honest fallback; the directory audit records why.
    }
  }

  /** Consent aliases for the owner panel (empty without a directory). */
  consentAliases(): Array<{ jid: string; state: 'active' | 'revoked'; consentedAtMs: number; revokedAtMs: number | null }> {
    return this.deps.consentAliases?.list() ?? [];
  }

  /**
   * Owner revoke: the alias stops binding and every pending agenda
   * delivery to that chat supersedes, so nothing sends on stale consent.
   * Public-booking reminders resolve their chat per attempt and skip a
   * revoked alias and hold until fresh consent binds it again.
   */
  revokeConsentAlias(jid: string): boolean {
    const revoked = this.deps.consentAliases?.revoke(jid) ?? false;
    if (revoked) {
      this.messages.supersedeForChat(jid, this.now());
      this.publicBooking().supersedeOffersForChat(jid);
    }
    return revoked;
  }

  /** Outbound delivery rows for one appointment (owner/verifier surfaces). */
  outboundForAppointment(appointmentId: string): AgendaOutboundRow[] {
    return this.messages.forAppointment(appointmentId);
  }

  outboundForEntry(entryId: string): AgendaOutboundRow | undefined {
    return this.messages.forEntry(entryId);
  }

  protected readSchedule(serviceId: string, providerId: string): ScheduleInput | null {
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

  protected slotsFor(config: ScheduleInput, fromMs: number, toMs: number, nowMs: number,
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

  protected listingCache(binding: CalendarBinding): CalendarListingCache {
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
  protected effectivePersonFilter(config: ScheduleInput, binding: CalendarBinding | null): PersonFilter {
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
  protected async freshExternalBusy(providerId: string, startMs: number, endMs: number,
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

  protected emit(type: AgendaEvent['type'], appointment: AgendaReservation): void {
    try {
      this.deps.onAgendaEvent?.({ type, appointment });
    } catch {
      // Event consumers (SSE, metrics) must never break a booking outcome.
    }
  }

  /** A confirmed booking advances an open deal to closing; best-effort. */
  protected moveDealToClosing(appointment: AgendaReservation): void {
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

  protected async writeBackCreate(appointment: AgendaReservation): Promise<AgendaReservation> {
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

  protected async writeBackMove(appointment: AgendaReservation): Promise<AgendaReservation> {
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

  protected async writeBackDelete(appointment: AgendaReservation): Promise<AgendaReservation> {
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

  // Implemented by the layers above; constructor callbacks and the booking
  // layer reach them through the prototype chain.
  abstract confirmVerified(appointmentId: string): Promise<VerifiedResult>;
  abstract unsubscribeUrlFor(channel: ReminderChannel, address: string): string | null;
  abstract smsInboundConfigured(): boolean;
  abstract promote(excludeEntryIds?: ReadonlySet<string>): Promise<number>;
  abstract publicBooking(): PublicBooking;
}
