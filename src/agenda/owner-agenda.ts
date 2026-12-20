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
import { isSyncStale } from './calendar-sync';
import { agendaEventInput } from './calendar-write';
import { AgendaReservations, type AgendaReservation } from './reservations';
import {
  findFreeSlots, type AvailabilityRule, type AvailabilityException, type BusyInterval,
  type DayWindow, type SlotSearchResult,
} from './slot-engine';
import {
  AgendaMessageStore, parseAgendaMessageSettings, planAgendaDelivery,
  validateAgendaMessageSettings,
  type AgendaDeliveryOutcome, type AgendaMessageSettings, type AgendaOutboundMessage,
  type AgendaOutboundRow, type AgendaTemplateRegistry, type AgendaTemplateValues,
  type AgendaTransport,
} from './message-delivery';
import { PublicBooking, type PublicOfferDelivery } from './public-booking';
import { AgendaWaitlist, type WaitlistEntry } from './waitlist';
import { AgendaBookingOffers, type BookingOffer } from './booking-offers';
import { buildSlotOfferPayload, MAX_OFFER_SLOTS, type BookingLocale } from './booking-intent';
import type {
  BookableService, BookingClaimResult, BookingConfirmResult, BookingOfferResult, BookingOfferView,
  NextAppointment,
} from '../domain/booking-lane';
import type { InteractivePayload } from '../domain/interactive-message';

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
type ScheduleInput = Omit<AvailabilityRule, 'id' | 'brandId'> & { serviceId: string; durationMin: number };

export interface AgendaEvent {
  type: 'confirmed' | 'cancelled' | 'rescheduled' | 'attended' | 'no_show' | 'promoted';
  appointment: AgendaReservation;
}

export interface OwnerAgendaDeps {
  calendarFactory?: CalendarFactory;
  onAgendaEvent?: (event: AgendaEvent) => void;
  /**
   * WhatsApp delivery for public waitlist offers (#461): the runtime wires
   * this through the SendLedger with a deterministic intent id; returns
   * false (or throws) to leave the delivery pending for the tick retry.
   * Superseded by deliverAgendaMessage when both are wired.
   */
  deliverPublicOffer?: (delivery: PublicOfferDelivery) => Promise<boolean>;
  /**
   * Planned agenda delivery (#461 template fallback): the agenda decides
   * text vs approved-template vs held from the Meta 24h window; the runtime
   * executes the plan through the SendLedger and reports the outcome. A
   * held outcome (unbound identity, template blocked at dispatch) keeps
   * the delivery live without burning an attempt.
   */
  deliverAgendaMessage?: (message: AgendaOutboundMessage) => Promise<AgendaDeliveryOutcome>;
  /** Transport + last-inbound facts for the window decision, per chat. */
  deliveryContext?: (chatId: string) => { transport: AgendaTransport; lastInboundAtMs: number };
  /** Synced Meta template registry for save-time validation (#417/#570). */
  templateRegistry?: AgendaTemplateRegistry;
  /**
   * Consent-based identity aliases (#461): the runtime wires the contact
   * identity directory so a public form's explicit consent binds the
   * entered phone as a delivery identity. Absent on transports without a
   * directory (Baileys binds by chat id directly).
   */
  consentAliases?: {
    bind: (input: { phone: string; consent: unknown; consentRef: string; consentAtMs: number }) => void;
    list: () => Array<{ jid: string; state: 'active' | 'revoked'; consentedAtMs: number; revokedAtMs: number | null }>;
    revoke: (jid: string) => boolean;
  };
  salesPipeline?: {
    getDeal: (brandId: string, chatId: string) => SalesDealState | null;
    upsertDeal: (deal: DealWriteInput, opts?: { actor?: string; reason?: string }) => SalesDealState;
  };
  /**
   * Owner-sent booking offers (#461): the runtime delivers the interactive
   * slot prompt through the send ledger (native Meta choices, numbered
   * text on Baileys). Absent delivery leaves the offer recorded but unsent.
   */
  deliverBookingOffer?: (chatId: string, payload: InteractivePayload, offerId: string) => Promise<boolean>;
}

export type VerifiedResult =
  | { appointment: AgendaReservation; error?: undefined }
  | { appointment?: undefined; error: 'unavailable' | 'calendar_unverified' };

export interface VerifiedSlots extends SlotSearchResult {
  calendar: 'none' | 'verified' | 'stale';
}

export interface AgendaTickSummary {
  holdsExpired: number;
  offersLapsed: number;
  bookingOffersLapsed: number;
  promoted: number;
  noShows: number;
  syncRetried: number;
  syncStillFailing: number;
  remindersSent: number;
  messagesHeld: number;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,80}$/.test(value);
}

/** Appointment start in the schedule zone, for message text and templates. */
function formatAgendaStart(startMs: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, weekday: 'long', day: 'numeric', month: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(startMs));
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
    'slotStepMin', 'bufferBeforeMin', 'bufferAfterMin', 'minLeadMin', 'horizonDays'])) return null;
  const { serviceId, providerId, durationMin, timeZone, slotStepMin, bufferBeforeMin,
    bufferAfterMin, minLeadMin, horizonDays, weekly: week, exceptions } = value;
  if (!id(serviceId) || !id(providerId) || !int(durationMin, 5, 480) ||
      typeof timeZone !== 'string' || timeZone.length > 64 || !isValidTimeZone(timeZone) || !weekly(week) ||
      !Array.isArray(exceptions) || exceptions.length > 100 || !exceptions.every(exception) ||
      !int(slotStepMin, 5, 240) || !int(bufferBeforeMin, 0, 240) || !int(bufferAfterMin, 0, 240) ||
      !int(minLeadMin, 0, 10_080) || !int(horizonDays, 0, 62)) return null;
  return { serviceId, providerId, durationMin, timeZone, weekly: week, exceptions, slotStepMin,
    bufferBeforeMin, bufferAfterMin, minLeadMin, horizonDays };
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
  private readonly messages: AgendaMessageStore;
  private readonly bookingOffers: AgendaBookingOffers;
  private bookingOfferDelivery: OwnerAgendaDeps['deliverBookingOffer'];
  private readonly calendarFactory: CalendarFactory;
  private readonly listingCaches = new Map<string, CalendarListingCache>();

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
    // A shorter lead re-times pending reminders; a longer one never delays
    // a reminder that is already due.
    for (const appointment of this.reservations.listRange(this.brandId, this.now(), this.now() + 62 * DAY, 500)) {
      if (appointment.status === 'confirmed') this.scheduleReminder(appointment);
    }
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

  /**
   * Schedules (or re-times) the booking reminder for a confirmed
   * appointment: due at start minus the owner's lead, expiring at start.
   * Public bookings deliver to the visitor's phone with their consent
   * moment; internal bookings to the known contact chat. No phone/chat,
   * no reminder row — nothing is owed to nobody.
   */
  private scheduleReminder(appointment: AgendaReservation): void {
    const settings = this.messages.settings();
    if (!settings.remindersEnabled || appointment.status !== 'confirmed') return;
    const now = this.now();
    if (appointment.startMs <= now) return;
    const target = this.reminderTarget(appointment);
    if (!target) return;
    const reminderId = `reminder:${appointment.id}:${appointment.startMs}`;
    this.messages.supersedeForAppointment(appointment.id, now, reminderId);
    const dueMs = Math.max(now, appointment.startMs - settings.reminderLeadMinutes * MIN);
    const existing = this.messages.get(reminderId);
    if (existing && (existing.state === 'pending' || existing.state === 'held')) {
      this.messages.retime(reminderId, dueMs, now);
      return;
    }
    if (existing) return; // sent/failed for this start: never remind twice
    this.messages.schedule({
      id: reminderId, kind: 'reminder', appointmentId: appointment.id, entryId: null,
      chatId: target.chatId, dueMs, expiresMs: appointment.startMs,
      consentRef: target.consentRef, optedInAtMs: target.optedInAtMs,
    }, now);
  }

  private reminderTarget(appointment: AgendaReservation): {
    chatId: string; consentRef: string; optedInAtMs: number;
  } | null {
    if (appointment.contactId.startsWith('pub:')) {
      const target = this.publicBooking().publicReminderTarget(appointment.id);
      return target
        ? { chatId: target.chatId, consentRef: `agenda-booking:${appointment.id}`, optedInAtMs: target.consentAtMs }
        : null;
    }
    if (!DIRECT_CHAT.test(appointment.contactId)) return null;
    // A known contact booked in conversation; the confirm moment is the
    // opt-in evidence the template verifier re-checks.
    return {
      chatId: appointment.contactId,
      consentRef: `agenda-booking:${appointment.id}`,
      optedInAtMs: this.now(),
    };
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

  /** Listing read: cached external busy merged in; any doubt reads sync_stale. */
  async slotsVerified(serviceId: string, providerId: string, fromMs: number, toMs: number): Promise<VerifiedSlots> {
    const config = this.readSchedule(serviceId, providerId);
    if (!config || toMs <= fromMs || toMs - fromMs > 7 * DAY) {
      return { status: 'no_hours_published', slots: [], timeZone: null, calendar: 'none' };
    }
    const binding = this.bindings.get(this.brandId, providerId);
    if (!binding) {
      return { ...this.slotsFor(config, fromMs, toMs, this.now()), calendar: 'none' };
    }
    try {
      const external = await this.listingCache(binding).read({ fromMs, toMs });
      return { ...this.slotsFor(config, fromMs, toMs, this.now(), undefined, external.busy), calendar: 'verified' };
    } catch {
      return { status: 'sync_stale', slots: [], timeZone: config.timeZone, calendar: 'stale' };
    }
  }

  /**
   * Fresh provider read for a booking decision. Returns the busy snapshot, or
   * 'unverified' on any failure/staleness, or 'none' without a binding.
   */
  private async freshExternalBusy(providerId: string, startMs: number, endMs: number):
    Promise<BusyInterval[] | 'unverified' | 'none'> {
    const binding = this.bindings.get(this.brandId, providerId);
    if (!binding) return 'none';
    const range = { fromMs: Math.max(1, startMs - 5 * 60 * MIN), toMs: endMs + 5 * 60 * MIN };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Calendar read timed out')), CALENDAR_DEADLINE_MS);
    try {
      const found = await this.calendarFactory(binding).reader.fetchBusy(range, controller.signal);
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
    externalBusy: BusyInterval[], publicHold = false) {
    // Public holds (#461) carry a synthetic pub: contact minted by the
    // public-booking surface after consent + abuse checks; every other
    // guard (fresh slot re-verification, race-safe reserve) is identical.
    if (!publicHold && (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId))) return undefined;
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
        holdExpiresAtMs: Math.min(input.startMs, now + (publicHold ? 10 : 15) * MIN),
      }, now);
    }).immediate();
    return accepted;
  }

  /** Public-page hold: same fresh-calendar fail-closed path, 10-minute hold. */
  async holdPublicVerified(input: { serviceId: string; providerId: string; publicContactId: string; startMs: number }):
    Promise<VerifiedResult> {
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs);
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(
      { serviceId: input.serviceId, providerId: input.providerId, contactId: input.publicContactId, startMs: input.startMs },
      external === 'none' ? [] : external, true);
    return appointment ? { appointment } : { error: 'unavailable' };
  }

  async holdVerified(input: { serviceId: string; providerId: string; contactId: string; startMs: number }):
    Promise<VerifiedResult> {
    if (!DIRECT_CHAT.test(input.contactId) || !this.isKnownContact(input.contactId)) return { error: 'unavailable' };
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs);
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(input, external === 'none' ? [] : external);
    return appointment ? { appointment } : { error: 'unavailable' };
  }

  confirm(appointmentId: string) {
    return this.confirmLocal(appointmentId, []);
  }

  private confirmLocal(appointmentId: string, externalBusy: BusyInterval[], publicBooking = false) {
    let accepted: ReturnType<AgendaReservations['confirm']>;
    this.db.transaction(() => {
      const now = this.now();
      const current = this.reservations.get(this.brandId, appointmentId);
      if (!current || current.status !== 'held' || current.holdExpiresAtMs <= now ||
          (!publicBooking && !this.isKnownContact(current.contactId))) return;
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
    return this.confirmVerifiedInner(appointmentId, false);
  }

  /**
   * Public-page confirm: identical fresh-calendar verification and write-back
   * (Meet link included), but no waitlist acceptance and no CRM stage move —
   * a public booker is not a WhatsApp contact or a deal.
   */
  async confirmPublicVerified(appointmentId: string): Promise<VerifiedResult> {
    return this.confirmVerifiedInner(appointmentId, true);
  }

  private async confirmVerifiedInner(appointmentId: string, publicBooking: boolean): Promise<VerifiedResult> {
    const current = this.reservations.get(this.brandId, appointmentId);
    if (!current || current.status !== 'held') return { error: 'unavailable' };
    const external = await this.freshExternalBusy(current.providerId, current.startMs, current.endMs);
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const confirmed = this.confirmLocal(appointmentId, external === 'none' ? [] : external, publicBooking);
    if (!confirmed) return { error: 'unavailable' };
    // Waitlist acceptance settles for public offers too (#461 public
    // waitlist); only the CRM stage move stays WhatsApp-contact-only.
    this.waitlist.markAccepted(this.brandId, confirmed.id, this.now());
    if (!publicBooking) this.moveDealToClosing(confirmed);
    const synced = await this.writeBackCreate(confirmed);
    this.emit('confirmed', synced);
    this.scheduleReminder(synced);
    return { appointment: synced };
  }

  /** Brand-pinned single read for the public manage surface. */
  getAppointment(appointmentId: string): AgendaReservation | undefined {
    return this.reservations.get(this.brandId, appointmentId);
  }

  /** Public-safe schedule facts (duration + zone only, never provider internals). */
  scheduleInfo(serviceId: string, providerId: string): { durationMin: number; timeZone: string } | null {
    const config = this.readSchedule(serviceId, providerId);
    return config ? { durationMin: config.durationMin, timeZone: config.timeZone } : null;
  }

  /** Live holds + future confirmations for one contact (public abuse cap). */
  activeCountForContact(contactId: string): number {
    return this.reservations.countActiveForContact(this.brandId, contactId, this.now());
  }

  private publicBookingInstance: PublicBooking | undefined;

  /** The public booking surface bound to this agenda (lazy, shared). */
  publicBooking(): PublicBooking {
    this.publicBookingInstance ??= new PublicBooking(this.db, this.brandId, this, this.now);
    return this.publicBookingInstance;
  }

  cancel(appointmentId: string) {
    const cancelled = this.reservations.cancel(this.brandId, appointmentId, this.now());
    if (cancelled) this.messages.supersedeForAppointment(appointmentId, this.now());
    return cancelled;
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
    const external = await this.freshExternalBusy(current.providerId, startMs, endMs);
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
    // The old start's reminder dies with the old start; a confirmed move
    // re-times the reminder to the new start.
    this.messages.supersedeForAppointment(settled.id, this.now());
    if (settled.status === 'confirmed') this.scheduleReminder(settled);
    await this.promote();
    return { appointment: settled };
  }

  outcome(appointmentId: string, outcome: 'attended' | 'no_show'): AgendaReservation | undefined {
    const resolved = this.reservations.recordOutcome(this.brandId, appointmentId, outcome, this.now());
    if (resolved) {
      this.emit(outcome, resolved);
      this.messages.supersedeForAppointment(appointmentId, this.now());
    }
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

  /**
   * Public-page waitlist join (#461): the synthetic pub: contact was minted
   * by the public surface after its consent-literal and abuse checks; the
   * store re-checks the consent literal, and every queue rule (dedup,
   * urgency order, lapse settlement) is shared with internal entries.
   * Public urgency is always 0 — waiters never self-declare priority.
   */
  joinPublicWaitlist(input: {
    serviceId: string; providerId: string; publicContactId: string;
    earliestMs: number; latestMs: number; consent: unknown;
  }): WaitlistEntry | undefined {
    if (!this.readSchedule(input.serviceId, input.providerId)) return undefined;
    return this.waitlist.join({
      id: randomUUID(), brandId: this.brandId, serviceId: input.serviceId, providerId: input.providerId,
      contactId: input.publicContactId, earliestMs: input.earliestMs, latestMs: input.latestMs,
      urgency: 0, consent: input.consent,
    }, this.now());
  }

  /** Services the moderator may offer in chat (#461): configured schedules only. */
  bookableServices(): BookableService[] {
    return this.listSchedules().map(s => ({
      serviceId: s.serviceId, providerId: s.providerId, durationMin: s.durationMin, timeZone: s.timeZone,
    }));
  }

  /**
   * Offers verified slots to a chat (#461 moderator booking lane). Only the
   * verified slot search feeds an offer: a stale calendar reads sync_stale
   * and no slot is ever invented. `persist: false` previews without
   * recording an offer (moderator dry runs).
   */
  async offerBookingSlots(input: {
    chatId: string; serviceId: string; providerId: string;
    mode?: 'book' | 'reschedule'; appointmentId?: string; persist?: boolean;
  }): Promise<BookingOfferResult> {
    if (!DIRECT_CHAT.test(input.chatId) || !this.isKnownContact(input.chatId)) return { status: 'unavailable' };
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { status: 'no_hours' };
    const mode = input.mode ?? 'book';
    if (mode === 'reschedule') {
      const current = input.appointmentId ? this.reservations.get(this.brandId, input.appointmentId) : undefined;
      if (!current || current.contactId !== input.chatId || current.status !== 'confirmed') return { status: 'unavailable' };
    }
    const now = this.now();
    const search = await this.slotsVerified(input.serviceId, input.providerId, now, now + 7 * DAY);
    if (search.status === 'sync_stale') return { status: 'sync_stale' };
    if (search.status === 'no_hours_published') return { status: 'no_hours' };
    const slots = search.slots.slice(0, MAX_OFFER_SLOTS).map(s => ({ startMs: s.startMs, endMs: s.endMs }));
    if (slots.length === 0) return { status: 'no_slots' };
    if (input.persist === false) {
      return { status: 'offered', offerId: 'preview', slots, timeZone: config.timeZone };
    }
    const offer = this.bookingOffers.create({
      id: randomUUID(), brandId: this.brandId, chatId: input.chatId,
      serviceId: input.serviceId, providerId: input.providerId, mode,
      appointmentId: mode === 'reschedule' ? input.appointmentId : undefined,
      slots, expiresMs: now + 2 * 60 * MIN,
    }, now);
    return { status: 'offered', offerId: offer.id, slots, timeZone: config.timeZone };
  }

  /** The chat's live booking offer in moderator-port shape. */
  liveBookingOffer(chatId: string): BookingOfferView | undefined {
    const offer = this.bookingOffers.live(this.brandId, chatId, this.now());
    if (!offer) return undefined;
    const config = this.readSchedule(offer.serviceId, offer.providerId);
    return {
      id: offer.id, chatId: offer.chatId, serviceId: offer.serviceId, providerId: offer.providerId,
      mode: offer.mode, state: offer.state === 'held' ? 'held' : 'offered',
      slots: offer.slots, timeZone: config?.timeZone ?? 'UTC', expiresMs: offer.expiresMs,
      ...(offer.appointmentId ? { appointmentId: offer.appointmentId } : {}),
      ...(offer.claimedStartMs !== null ? { claimedStartMs: offer.claimedStartMs } : {}),
    };
  }

  /**
   * Claims one offered slot (#461): the offer row transitions atomically,
   * then the verified hold (or verified reschedule) re-checks availability
   * against a fresh calendar read. A slot taken in between reads
   * slot_taken; an unverifiable calendar returns the offer to 'offered'.
   */
  async claimBookingSlot(input: { offerId: string; chatId: string; startMs: number }): Promise<BookingClaimResult> {
    const now = this.now();
    const claimed = this.bookingOffers.claim(this.brandId, input.offerId, input.chatId, input.startMs, now);
    if (!claimed) return { status: 'stale' };
    const config = this.readSchedule(claimed.serviceId, claimed.providerId);
    const timeZone = config?.timeZone ?? 'UTC';
    if (claimed.mode === 'reschedule') {
      if (!claimed.appointmentId) {
        this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
        return { status: 'stale' };
      }
      const moved = await this.rescheduleVerified(claimed.appointmentId, input.startMs);
      if (moved.error === 'calendar_unverified') {
        this.bookingOffers.revertToOffered(this.brandId, claimed.id, now + 2 * 60 * MIN, this.now());
        return { status: 'calendar_unverified' };
      }
      if (!moved.appointment) {
        this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
        return { status: 'slot_taken' };
      }
      this.bookingOffers.settle(this.brandId, claimed.id, 'confirmed', this.now());
      return { status: 'rescheduled', appointmentId: moved.appointment.id, startMs: moved.appointment.startMs, timeZone };
    }
    const held = await this.holdVerified({
      serviceId: claimed.serviceId, providerId: claimed.providerId, contactId: input.chatId, startMs: input.startMs,
    });
    if (held.error === 'calendar_unverified') {
      this.bookingOffers.revertToOffered(this.brandId, claimed.id, now + 2 * 60 * MIN, this.now());
      return { status: 'calendar_unverified' };
    }
    if (!held.appointment) {
      this.bookingOffers.settle(this.brandId, claimed.id, 'lapsed', this.now());
      return { status: 'slot_taken' };
    }
    this.bookingOffers.attachAppointment(
      this.brandId, claimed.id, held.appointment.id, held.appointment.holdExpiresAtMs, this.now());
    return {
      status: 'held', appointmentId: held.appointment.id,
      holdExpiresAtMs: held.appointment.holdExpiresAtMs, startMs: held.appointment.startMs, timeZone,
    };
  }

  /** Confirms a claimed hold through the verified confirm path. */
  async confirmBookingHold(input: { offerId: string; chatId: string }): Promise<BookingConfirmResult> {
    const offer = this.bookingOffers.get(this.brandId, input.offerId);
    if (!offer || offer.chatId !== input.chatId || offer.state !== 'held' || !offer.appointmentId) {
      return { status: 'stale' };
    }
    const config = this.readSchedule(offer.serviceId, offer.providerId);
    const result = await this.confirmVerified(offer.appointmentId);
    if (result.error === 'calendar_unverified') return { status: 'calendar_unverified' };
    if (!result.appointment) {
      this.bookingOffers.settle(this.brandId, offer.id, 'lapsed', this.now());
      return { status: 'stale' };
    }
    this.bookingOffers.settle(this.brandId, offer.id, 'confirmed', this.now());
    return {
      status: 'confirmed', startMs: result.appointment.startMs, timeZone: config?.timeZone ?? 'UTC',
      ...(result.appointment.meetingUrl ? { meetingUrl: result.appointment.meetingUrl } : {}),
    };
  }

  /** Releases a claimed hold, cancelling its reservation. */
  async releaseBookingHold(input: { offerId: string; chatId: string }): Promise<{ status: 'released' | 'stale' }> {
    const offer = this.bookingOffers.get(this.brandId, input.offerId);
    if (!offer || offer.chatId !== input.chatId || offer.state !== 'held') return { status: 'stale' };
    if (offer.appointmentId) await this.cancelVerified(offer.appointmentId);
    this.bookingOffers.settle(this.brandId, offer.id, 'cancelled', this.now());
    return { status: 'released' };
  }

  /** Waitlist join from a booking tap: the tap itself is the consent literal. */
  joinBookingWaitlist(input: { chatId: string; serviceId: string; providerId: string }): { status: 'joined' | 'stale' } {
    const now = this.now();
    const entry = this.joinWaitlist({
      serviceId: input.serviceId, providerId: input.providerId, contactId: input.chatId,
      earliestMs: now, latestMs: now + 7 * DAY, consent: true,
    });
    return entry ? { status: 'joined' } : { status: 'stale' };
  }

  /** The chat's next confirmed appointment, for manage/cancel/reschedule. */
  nextAppointmentForChat(chatId: string): NextAppointment | undefined {
    const now = this.now();
    const next = this.reservations.listRange(this.brandId, now, now + 62 * DAY, 500)
      .filter(a => a.contactId === chatId && a.status === 'confirmed' && a.startMs > now)
      .toSorted((a, b) => a.startMs - b.startMs)[0];
    if (!next) return undefined;
    const config = this.readSchedule(next.serviceId, next.providerId);
    return {
      appointmentId: next.id, startMs: next.startMs, timeZone: config?.timeZone ?? 'UTC',
      serviceId: next.serviceId, providerId: next.providerId,
    };
  }

  /** Cancels the chat's own appointment through the verified cancel path. */
  async cancelBookingAppointment(input: { chatId: string; appointmentId: string }):
    Promise<{ status: 'cancelled' | 'calendar_unverified' | 'stale' }> {
    const current = this.reservations.get(this.brandId, input.appointmentId);
    if (!current || current.contactId !== input.chatId || current.status !== 'confirmed') return { status: 'stale' };
    const result = await this.cancelVerified(input.appointmentId);
    if (result.error === 'calendar_unverified') return { status: 'calendar_unverified' };
    return result.appointment ? { status: 'cancelled' } : { status: 'stale' };
  }

  /** Booking offers for the owner audit surfaces. */
  listBookingOffers(limit = 100): BookingOffer[] {
    return this.bookingOffers.list(this.brandId, limit);
  }

  /** Wires owner-sent offer delivery after the send service exists. */
  setBookingOfferDelivery(delivery: OwnerAgendaDeps['deliverBookingOffer']): void {
    this.bookingOfferDelivery = delivery;
  }

  /**
   * Owner-sent offer: records the offer and delivers the interactive slot
   * prompt through the runtime's ledger path.
   */
  async sendBookingOffer(input: { chatId: string; serviceId: string; providerId: string; locale?: BookingLocale }):
    Promise<{ offer: BookingOffer; delivered: boolean } | { error: string }> {
    const offered = await this.offerBookingSlots(input);
    if (offered.status !== 'offered') return { error: offered.status };
    const offer = this.bookingOffers.get(this.brandId, offered.offerId);
    if (!offer) return { error: 'unavailable' };
    const payload = buildSlotOfferPayload({
      offerId: offer.id, slots: offered.slots, timeZone: offered.timeZone, locale: input.locale ?? 'ar',
    });
    let delivered = false;
    try {
      delivered = await (this.bookingOfferDelivery?.(input.chatId, payload, offer.id) ?? Promise.resolve(false));
    } catch {
      delivered = false;
    }
    return { offer, delivered };
  }

  setWaitlistUrgency(entryId: string, urgency: number): boolean {
    return this.waitlist.setUrgency(this.brandId, entryId, urgency, this.now());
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
      // Public entries (#461) hold through the public verified path (same
      // fresh-calendar fail-closed read, 10-minute hold); internal entries
      // keep the known-contact path. The queue rules above are shared.
      const held = entry.contactId.startsWith('pub:')
        ? await this.holdPublicVerified({
          serviceId: entry.serviceId, providerId: entry.providerId,
          publicContactId: entry.contactId, startMs: slot.startMs,
        })
        : await this.holdVerified({
          serviceId: entry.serviceId, providerId: entry.providerId,
          contactId: entry.contactId, startMs: slot.startMs,
        });
      if (held.error === 'calendar_unverified') break;
      if (!held.appointment) continue;
      if (this.waitlist.markOffered(this.brandId, entry.id, held.appointment.id,
        held.appointment.holdExpiresAtMs, this.now())) {
        promoted++;
        this.emit('promoted', held.appointment);
        if (entry.contactId.startsWith('pub:')) {
          const delivery = this.publicBooking().recordOffer(entry, held.appointment);
          if (delivery) await this.deliverOffer(delivery);
        } else if (DIRECT_CHAT.test(entry.contactId)) {
          // Internal offers notify the contact over WhatsApp too (#461):
          // the offer row is due now and dies with the hold.
          const row = this.messages.schedule({
            id: `offer:${entry.id}:${held.appointment.id}`,
            kind: 'offer', appointmentId: held.appointment.id, entryId: entry.id,
            chatId: entry.contactId, dueMs: this.now(),
            expiresMs: held.appointment.holdExpiresAtMs,
            consentRef: `agenda-waitlist:${entry.id}`, optedInAtMs: entry.createdAtMs,
          }, this.now());
          await this.deliverOutbound(row);
        }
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
  /**
   * One public-offer delivery attempt (#461 template fallback): the window
   * plan decides text vs approved template vs held before any send, so an
   * out-of-window offer never burns retries on a text Meta must refuse.
   * The legacy boolean dep keeps working when no planned dep is wired.
   */
  private async deliverOffer(delivery: PublicOfferDelivery): Promise<void> {
    const booking = this.publicBooking();
    if (!this.deps.deliverAgendaMessage) {
      let sent = false;
      try {
        sent = await (this.deps.deliverPublicOffer?.(delivery) ?? Promise.resolve(false));
      } catch {
        sent = false;
      }
      booking.markOfferDelivery(delivery.entryId, delivery.appointmentId, sent);
      return;
    }
    const context = this.deps.deliveryContext?.(delivery.chatId) ??
      { transport: 'baileys' as AgendaTransport, lastInboundAtMs: 0 };
    const plan = planAgendaDelivery({
      transport: context.transport, lastInboundAtMs: context.lastInboundAtMs,
      nowMs: this.now(), kind: 'offer', settings: this.messages.settings(),
      values: this.offerTemplateValues(delivery),
    });
    if (plan.route === 'held') {
      booking.markOfferDeliveryOutcome(delivery.entryId, delivery.appointmentId,
        { state: 'held', holdReason: plan.holdReason }, 'template');
      return;
    }
    const outcome = await this.executeDelivery({
      kind: 'offer', chatId: delivery.chatId, text: delivery.text,
      route: plan.route, sourceId: `agenda-offer:${delivery.entryId}:${delivery.appointmentId}`,
      expiresAtMs: delivery.expiresAtMs,
      ...(plan.route === 'template'
        ? { template: { name: plan.config.name, languageCode: plan.config.language, parameters: plan.parameters } }
        : {}),
      consentRef: `agenda-waitlist:${delivery.entryId}`, optedInAtMs: delivery.consentAtMs,
      linkPath: delivery.claimPath,
    });
    booking.markOfferDeliveryOutcome(delivery.entryId, delivery.appointmentId, outcome, plan.route);
  }

  private offerTemplateValues(delivery: PublicOfferDelivery): AgendaTemplateValues {
    return {
      name: delivery.name,
      service: delivery.serviceTitle,
      provider: delivery.providerId,
      start: formatAgendaStart(delivery.startMs, delivery.timeZone, delivery.locale),
      link: delivery.claimPath,
      minutes_left: String(Math.max(1, Math.round((delivery.expiresAtMs - this.now()) / MIN))),
    };
  }

  private async executeDelivery(message: AgendaOutboundMessage): Promise<AgendaDeliveryOutcome> {
    try {
      return await (this.deps.deliverAgendaMessage?.(message) ?? Promise.resolve({ state: 'failed' as const }));
    } catch {
      return { state: 'failed' };
    }
  }

  /**
   * One outbound-row attempt (reminders + internal offers): re-plan from
   * live state every time, so a reopened window or a newly approved
   * template unblocks a held row on the next tick.
   */
  private async deliverOutbound(row: AgendaOutboundRow): Promise<'sent' | 'held' | 'failed' | 'lapsed'> {
    const now = this.now();
    const appointment = this.reservations.get(this.brandId, row.appointmentId);
    if (!appointment) {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    if (row.kind === 'reminder' && (appointment.status !== 'confirmed' || appointment.startMs <= now)) {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    if (row.kind === 'offer') {
      const entry = row.entryId ? this.waitlist.get(this.brandId, row.entryId) : undefined;
      if (!entry || entry.status !== 'offered' || entry.offerAppointmentId !== row.appointmentId ||
          appointment.status !== 'held') {
        this.messages.supersedeForAppointment(row.appointmentId, now);
        return 'lapsed';
      }
    }
    const built = this.buildOutboundMessage(row, appointment);
    if (!built) {
      this.messages.markHeld(row.id, 'recipient_unavailable: no deliverable WhatsApp identity for this booking', now);
      return 'held';
    }
    const context = this.deps.deliveryContext?.(row.chatId) ??
      { transport: 'baileys' as AgendaTransport, lastInboundAtMs: 0 };
    const plan = planAgendaDelivery({
      transport: context.transport, lastInboundAtMs: context.lastInboundAtMs,
      nowMs: now, kind: row.kind, settings: this.messages.settings(), values: built.values,
    });
    if (plan.route === 'held') {
      this.messages.markHeld(row.id, plan.holdReason, now);
      return 'held';
    }
    const outcome = await this.executeDelivery({
      kind: row.kind, chatId: row.chatId, text: built.text, route: plan.route,
      sourceId: row.kind === 'offer'
        ? `agenda-offer:${row.entryId}:${row.appointmentId}`
        : `agenda-reminder:${row.appointmentId}:${appointment.startMs}`,
      expiresAtMs: row.expiresMs,
      ...(plan.route === 'template'
        ? { template: { name: plan.config.name, languageCode: plan.config.language, parameters: plan.parameters } }
        : {}),
      consentRef: row.consentRef, optedInAtMs: row.optedInAtMs,
      ...(built.linkPath ? { linkPath: built.linkPath } : {}),
    });
    if (outcome.state === 'sent') {
      this.messages.markSent(row.id, plan.route, now);
      return 'sent';
    }
    if (outcome.state === 'held') {
      this.messages.markHeld(row.id, outcome.holdReason, now);
      return 'held';
    }
    this.messages.markFailed(row.id, plan.route, now);
    return 'failed';
  }

  /** Text + template values for one outbound row, from live records. */
  private buildOutboundMessage(row: AgendaOutboundRow, appointment: AgendaReservation): {
    text: string; values: AgendaTemplateValues; linkPath?: string;
  } | null {
    const config = this.readSchedule(appointment.serviceId, appointment.providerId);
    const timeZone = config?.timeZone ?? 'UTC';
    const minutesLeft = String(Math.max(1, Math.round(
      ((row.kind === 'offer' ? row.expiresMs : appointment.startMs) - this.now()) / MIN)));
    if (appointment.contactId.startsWith('pub:')) {
      const target = this.publicBooking().publicReminderTarget(appointment.id);
      if (!target) return null;
      const start = formatAgendaStart(appointment.startMs, target.timeZone, target.locale);
      const text = target.locale === 'ar'
        ? `تذكير: موعدك لـ ${target.serviceTitle} يوم ${start} (${target.timeZone}). لإدارة الحجز: ${target.managePath}`
        : `Reminder: your ${target.serviceTitle} appointment is on ${start} (${target.timeZone}). Manage it here: ${target.managePath}`;
      return {
        text, linkPath: target.managePath,
        values: {
          name: target.name, service: target.serviceTitle, provider: target.providerId,
          start, link: target.managePath, minutes_left: minutesLeft,
        },
      };
    }
    const start = formatAgendaStart(appointment.startMs, timeZone, 'en');
    const text = row.kind === 'offer'
      ? `Good news — a spot opened for ${appointment.serviceId} on ${start} (${timeZone}). ` +
        `It is held for you for ${minutesLeft} minutes; reply here to confirm or contact us to claim it.`
      : `Reminder: your ${appointment.serviceId} appointment is on ${start} (${timeZone}).`;
    return {
      text,
      values: {
        service: appointment.serviceId, provider: appointment.providerId,
        start, minutes_left: minutesLeft,
      },
    };
  }

  /**
   * Fresh consent + relevance evidence for the template verifier (#461):
   * re-derived from live agenda records at dispatch, never from the
   * intent's own claims. Null when the intent names nothing live.
   */
  templateEvidence(sourceId: string, nowMs: number): {
    consentRef: string; optedInAtMs: number; relevant: boolean; timeZone: string;
  } | null {
    const offer = /^agenda-offer:([^:]+):([^:]+)$/.exec(sourceId);
    if (offer) {
      const [, entryId, appointmentId] = offer;
      if (!entryId || !appointmentId) return null;
      const entry = this.waitlist.get(this.brandId, entryId);
      const appointment = this.reservations.get(this.brandId, appointmentId);
      if (!entry || !appointment) return null;
      const consentAtMs = entry.contactId.startsWith('pub:')
        ? this.publicBooking().offerConsentAtMs(entryId)
        : entry.createdAtMs;
      if (consentAtMs === null) return null;
      const config = this.readSchedule(appointment.serviceId, appointment.providerId);
      return {
        consentRef: `agenda-waitlist:${entryId}`, optedInAtMs: consentAtMs,
        relevant: entry.status === 'offered' && entry.offerAppointmentId === appointmentId &&
          appointment.status === 'held' && appointment.holdExpiresAtMs > nowMs,
        timeZone: config?.timeZone ?? 'UTC',
      };
    }
    const reminder = /^agenda-reminder:([^:]+):(\d+)$/.exec(sourceId);
    if (reminder) {
      const [, appointmentId, startRaw] = reminder;
      if (!appointmentId || !startRaw) return null;
      const appointment = this.reservations.get(this.brandId, appointmentId);
      if (!appointment) return null;
      const row = this.messages.get(`reminder:${appointmentId}:${startRaw}`);
      if (!row) return null;
      const config = this.readSchedule(appointment.serviceId, appointment.providerId);
      return {
        consentRef: row.consentRef, optedInAtMs: row.optedInAtMs,
        relevant: appointment.status === 'confirmed' &&
          appointment.startMs === Number(startRaw) && appointment.startMs > nowMs &&
          (row.state === 'pending' || row.state === 'held'),
        timeZone: config?.timeZone ?? 'UTC',
      };
    }
    return null;
  }

  async tick(nowMs: number = this.now()): Promise<AgendaTickSummary> {
    const expired = this.reservations.expireAll(this.brandId, nowMs);
    const lapsed = this.waitlist.settleLapsedOffers(this.brandId, nowMs);
    this.waitlist.expireStaleWaiting(this.brandId, nowMs);
    // Public offer deliveries (#461): lapsed offers stop retrying, live
    // ones retry until the bounded attempt cap inside the store.
    this.publicBooking().settleOfferDeliveries(lapsed.map(entry => entry.id));
    for (const entry of lapsed) this.messages.supersedeForEntry(entry.id, nowMs);
    for (const delivery of this.publicBooking().pendingOfferDeliveries(nowMs)) {
      await this.deliverOffer(delivery);
    }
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
    // Booking reminders + internal offers (#461): expire what time overtook,
    // then attempt everything due. Held rows re-plan here every tick.
    this.messages.expireDue(nowMs);
    let remindersSent = 0;
    let messagesHeld = 0;
    for (const row of this.messages.due(nowMs)) {
      const result = await this.deliverOutbound(row);
      if (result === 'sent' && row.kind === 'reminder') remindersSent++;
      if (result === 'held') messagesHeld++;
    }
    const bookingOffersLapsed = this.bookingOffers.lapseExpired(this.brandId, nowMs);
    return {
      holdsExpired: expired.length, offersLapsed: lapsed.length, bookingOffersLapsed, promoted,
      noShows, syncRetried, syncStillFailing, remindersSent, messagesHeld,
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
      })),
      counts: {
        held: upcoming.filter(a => a.status === 'held').length,
        confirmed: upcoming.filter(a => a.status === 'confirmed').length,
        attended: upcoming.filter(a => a.status === 'attended').length,
        noShows: upcoming.filter(a => a.status === 'no_show').length,
        waitlistWaiting: queue.filter(e => e.status === 'waiting').length,
        waitlistOffered: queue.filter(e => e.status === 'offered').length,
        syncPending: this.reservations.listSyncPending(this.brandId, MAX_SYNC_ATTEMPTS, 50).length,
        consentAliasesActive: this.consentAliases().filter(a => a.state === 'active').length,
        consentAliasesRevoked: this.consentAliases().filter(a => a.state === 'revoked').length,
        bookingOffersLive: this.bookingOffers.counts(this.brandId, now).live,
        bookingOffersHeld: this.bookingOffers.counts(this.brandId, now).held,
        ...this.messages.counts(),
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

export function registerOwnerAgendaRoutes(app: Hono, agenda: OwnerAgenda, isOwner: (c: Context) => boolean,
  publicBooking?: PublicBooking): void {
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
  app.get('/api/agenda/message-settings', (c) => c.json({ settings: agenda.messageSettings() }));
  app.put('/api/agenda/message-settings', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.setMessageSettings(body);
    return result.saved
      ? c.json({ saved: true, settings: agenda.messageSettings() })
      : c.json({ error: 'Agenda message settings refused', errors: result.errors }, 400);
  });
  app.get('/api/agenda/consent-aliases', (c) => c.json({ aliases: agenda.consentAliases() }));
  app.post('/api/agenda/consent-aliases/revoke', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['jid']) || typeof body.jid !== 'string' ||
        !/^[0-9]{5,20}@s\.whatsapp\.net$/.test(body.jid)) {
      return c.json({ error: 'A direct phone chat id is required' }, 400);
    }
    return c.json({ revoked: agenda.revokeConsentAlias(body.jid) });
  });
  app.get('/api/agenda/calendar/health', async (c) => c.json({ health: await agenda.bindingHealthAll() }));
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
    return c.json({
      appointments: agenda.listAppointments(fromMs, toMs).map(appointment => {
        const reminder = agenda.outboundForAppointment(appointment.id)
          .find(row => row.kind === 'reminder');
        return Object.assign({}, appointment, {
          reminderState: reminder?.state ?? null,
          reminderRoute: reminder?.route ?? null,
          reminderHoldReason: reminder?.holdReason ?? null,
          reminderDueMs: reminder?.dueMs ?? null,
        });
      }),
    });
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
  app.get('/api/agenda/waitlist', (c) => c.json({
    entries: agenda.listWaitlist().map(entry => {
      const delivery = agenda.outboundForEntry(entry.id);
      return Object.assign({}, entry, {
        deliveryState: delivery?.state ?? null,
        deliveryRoute: delivery?.route ?? null,
        holdReason: delivery?.holdReason ?? null,
      });
    }),
  }));
  app.post('/api/agenda/waitlist/:id/leave', (c) =>
    agenda.leaveWaitlist(c.req.param('id')) ? c.json({ left: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409));
  app.get('/api/agenda/booking-offers', (c) => c.json({ offers: agenda.listBookingOffers() }));
  app.post('/api/agenda/booking-offers', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['chatId', 'serviceId', 'providerId', 'locale']) ||
        typeof body.chatId !== 'string' || !/^\d{5,20}@s\.whatsapp\.net$/.test(body.chatId) ||
        !id(body.serviceId) || !id(body.providerId) ||
        (body.locale !== undefined && body.locale !== 'ar' && body.locale !== 'en')) {
      return c.json({ error: 'Invalid booking offer request' }, 400);
    }
    const result = await agenda.sendBookingOffer({
      chatId: body.chatId, serviceId: body.serviceId, providerId: body.providerId,
      locale: body.locale === 'en' ? 'en' : 'ar',
    });
    return 'offer' in result
      ? c.json({ offer: result.offer, delivered: result.delivered }, 201)
      : c.json({ error: `Booking offer refused: ${result.error}` }, 409);
  });
  if (publicBooking) registerPublicBookingOwnerRoutes(app, publicBooking);
}

/** Owner configuration for public booking pages (#461); same owner gate. */
function registerPublicBookingOwnerRoutes(app: Hono, booking: PublicBooking): void {
  app.put('/api/agenda/public-pages', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return booking.configurePage(body) ? c.json({ saved: true }) : c.json({ error: 'Invalid public booking page' }, 400);
  });
  app.get('/api/agenda/public-pages', (c) => c.json({ pages: booking.listPages() }));
  app.delete('/api/agenda/public-pages/:slug', (c) =>
    booking.removePage(c.req.param('slug')) ? c.json({ removed: true }) : c.json({ error: 'No public booking page' }, 404));
  app.get('/api/agenda/public-bookings', (c) => c.json({ bookings: booking.ownerBookings() }));
  app.post('/api/agenda/public-bookings/:id/revoke-token', (c) =>
    booking.revokeToken(c.req.param('id')) ? c.json({ revoked: true }) : c.json({ error: 'Public booking unavailable' }, 404));
  app.get('/api/agenda/public-waitlist', (c) => c.json({ entries: booking.ownerWaitlist() }));
  app.post('/api/agenda/public-waitlist/:id/leave', async (c) =>
    await booking.ownerRemoveWaitlist(c.req.param('id')) ? c.json({ left: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409));
  app.post('/api/agenda/public-waitlist/:id/urgency', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['urgency']) || !int(body.urgency, 0, 3)) {
      return c.json({ error: 'Invalid urgency request' }, 400);
    }
    return booking.ownerSetWaitlistUrgency(c.req.param('id'), body.urgency)
      ? c.json({ saved: true }) : c.json({ error: 'Waitlist entry unavailable' }, 409);
  });
  app.post('/api/agenda/public-waitlist/:id/revoke-token', (c) =>
    booking.revokeWaitlistToken(c.req.param('id')) ? c.json({ revoked: true }) : c.json({ error: 'Waitlist entry unavailable' }, 404));
}
