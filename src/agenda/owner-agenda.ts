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
import {
  AgendaMessageStore, parseAgendaMessageSettings, planAgendaDelivery,
  validateAgendaMessageSettings,
  type AgendaDeliveryOutcome, type AgendaMessageSettings, type AgendaOutboundMessage,
  type AgendaOutboundRow, type AgendaTemplateRegistry, type AgendaTemplateValues,
  type AgendaTransport,
} from './message-delivery';
import { PublicBooking, type PublicOfferDelivery } from './public-booking';
import { AgendaWaitlist, type WaitlistEntry } from './waitlist';
import {
  parseReminderChannels, parseReminderTransports, renderReminderText, renderTestText,
  resolveSmtp, resolveSmsWebhook, sendSmtpMail, sendSmsWebhook, normalizePhone,
  DEFAULT_WHATSAPP_LEAD_MINUTES,
  type ReminderChannel, type ReminderChannels, type ReminderLocale, type ReminderTransports,
  type SmtpSocketFactory,
} from './reminder-channels';
import {
  ReminderStore, REMINDER_MAX_ATTEMPTS, REMINDER_RETRY_LADDER_MS, TERMINAL_DELIVERY_STATES,
  type ReminderContact, type ReminderDelivery, type ReminderDeliveryState,
  type ReminderOptoutEvent, type ReminderSuppression,
} from './reminder-deliveries';
import {
  planWhatsAppReminderRoute, reminderTemplateSendable, renderReminderTemplateParameters,
  validateReminderTemplateConfig,
  type ReminderTemplateRegistryEntry, type ReminderTemplateState,
} from './reminder-template';
import {
  BALANCE_OUTSTANDING_STATES, BookingPaymentStore, CONFIRM_ELIGIBLE_PAYMENT_STATES,
  PAID_PAYMENT_STATES, PAYMENT_MAX_CHECKOUT_ATTEMPTS,
  createCheckoutLink, expectedLegFor, paidMinorFor, parseBookingPaymentConfig,
  parsePaymentWebhook, parseServicePaymentTerms, refundDueMinorFor, resolvePaymentSlot,
  resolveWebhookSecret,
  type BookingPayment, type PaymentWebhookOutcome, type ServicePaymentTerms,
} from './booking-payments';

/** SendLedger intent states, mirrored so the agenda never imports the ledger. */
export type WhatsAppSendState =
  | 'queued' | 'attempting' | 'accepted' | 'delivered' | 'read' | 'uncertain' | 'failed' | 'superseded';

export interface WhatsAppSendSnapshot {
  intentId: string;
  state: WhatsAppSendState;
  nativeMessageId: string | null;
  /** Template dispatch refused by policy before any send (#461 remainder). */
  policyDenied?: boolean;
  /** Which route this intent carries, when the port knows it. */
  route?: 'text' | 'template';
}

/**
 * #461 ledger unification port: the agenda schedules WhatsApp reminders
 * and the SendLedger sends them. Submission is keyed by the delivery id
 * plus revision (the ledger's deterministic source identity), so a
 * duplicate tick replays the same intent and a crash between intent
 * creation and link persistence is recovered by lookupBySource.
 */
export interface WhatsAppReminderPort {
  submit(input: {
    deliveryId: string; chatId: string; text: string;
    revision: number; expiresAtMs: number; nowMs: number;
  }): Promise<WhatsAppSendSnapshot>;
  /**
   * Template route (#461 remainder): same deterministic source identity as
   * submit (delivery id + revision), actionKind 'template'. Absent on
   * runtimes without a template transport — out-of-window rows then hold.
   */
  submitTemplate?(input: {
    deliveryId: string; chatId: string; text: string;
    revision: number; expiresAtMs: number; nowMs: number;
    template: {
      name: string; languageCode: string;
      components?: Array<{ type: 'body'; parameters: Array<{ type: 'text'; text: string }> }>;
    };
  }): Promise<WhatsAppSendSnapshot>;
  /** Covers both actionKinds: a revision submits exactly one route. */
  lookupBySource(input: { deliveryId: string; revision: number }): WhatsAppSendSnapshot | undefined;
  lookupById(intentId: string): WhatsAppSendSnapshot | undefined;
  /** 'baileys' has no service window; absent means text-only legacy wiring. */
  transportKind?: 'baileys' | 'meta-cloud';
  /** Last inbound timestamp for the 24h window plan; absent proves nothing. */
  lastInboundAtMs?(chatId: string): number;
  /** Synced Meta template registry entry for save/dispatch validation. */
  templateRegistry?(name: string, languageCode: string): ReminderTemplateRegistryEntry | undefined;
}

/** What the pre-unification proactive path already did with this reservation's reminder. */
export type LegacyWhatsAppReminder =
  | { state: 'sent'; intentId: string | null }
  | { state: 'draft_pending' }
  | { state: 'none' };

/** A delivery row joined with its SendLedger truth for owner surfaces. */
export interface ReminderDeliveryView extends ReminderDelivery {
  sendState: WhatsAppSendState | null;
  nativeMessageId: string | null;
  /** One honest state across both ledgers: sending/sent/uncertain/… */
  unifiedState: string;
}
import {
  buildUnsubscribeUrl, FixedWindowLimiter, mintUnsubscribeToken, parseOptoutKeyword,
  resolveOptoutConfig, verifyInboundSmsSignature, verifyUnsubscribeToken,
} from './reminder-optouts';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { getConnInfo } from 'hono/bun';
import type { DnsLookup, GuardedSender } from '../security/ssrf-guard';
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
/** Template hold reasons (#461 remainder): held rows carrying one re-plan per tick. */
/** A public booker whose consent alias the owner revoked: re-checked every tick (#461). */
const IDENTITY_UNBOUND = 'identity_unbound';
const TEMPLATE_HOLD_REASONS: ReadonlySet<string> = new Set([
  'template_not_configured', 'template_unapproved', 'template_variable_missing', 'dispatch_blocked',
  IDENTITY_UNBOUND,
]);
/** A held template reminder re-plans at most this often. */
const TEMPLATE_HOLD_REPLAN_MS = 15 * MIN;

/** Zoned "YYYY-MM-DD" + "HH:MM" for template start bindings. */
function zonedStartParts(startMs: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(startMs));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}
type ScheduleInput = Omit<AvailabilityRule, 'id' | 'brandId'> & {
  serviceId: string; durationMin: number;
  /** Person-filter override for this service; null inherits the binding filter. */
  personFilter: PersonFilter | null;
  /** Optional email/SMS reminder channels (#461); null = WhatsApp reminder only. */
  reminderChannels: ReminderChannels | null;
  /** Optional booking payment terms (#461 remainder); null = no charge. */
  payment: ServicePaymentTerms | null;
};

export interface AgendaEvent {
  type: 'confirmed' | 'cancelled' | 'rescheduled' | 'attended' | 'no_show' | 'promoted' | 'payment_paid';
  appointment: AgendaReservation;
}

/** Owner/customer payment view of one appointment (#461 remainder). */
export interface AppointmentPaymentView {
  /** 'payment_pending' while the hold waits on a verified payment. */
  state: string;
  /** Hosted link for the outstanding leg (deposit first, then balance). */
  checkoutUrl: string | null;
  amountMinor: number;
  currency: string;
  /** Hold expiry the payment must beat; null once paid. */
  expiresAtMs: number | null;
  lastError: string | null;
  /** Deposit split (#461 remainder); nulls/0 on full-amount bookings. */
  depositMinor: number | null;
  balanceMinor: number;
  balanceCheckoutUrl: string | null;
  balanceDueAtMs: number | null;
  /** Minor units verified as received so far. */
  paidMinor: number;
  refundedMinor: number;
  /** Minor units still owed back after completed refunds. */
  refundDueMinor: number;
}

export interface OwnerAgendaDeps {
  calendarFactory?: CalendarFactory;
  /** Injectable OAuth acquisition transport/env for tests; production defaults resolve env names at call time. */
  oauth?: Pick<OAuthAcquisitionDeps, 'env' | 'fetchFn' | 'random'>;
  /** Env map for reminder transport env-name resolution (tests inject fixtures). */
  env?: Record<string, string | undefined>;
  /** Injectable SMTP socket factory for tests; production uses node:net/tls. */
  smtpSocketFactory?: SmtpSocketFactory;
  /** Injectable SMS webhook sender/DNS for tests; production uses the SSRF-guarded pinned sender. */
  smsSender?: GuardedSender;
  smsLookup?: DnsLookup;
  /** Injectable checkout-create sender/DNS for tests; production uses the SSRF-guarded pinned sender. */
  paymentSender?: GuardedSender;
  paymentLookup?: DnsLookup;
  /** Global engagement opt-out: suppresses email/SMS reminders too (parity). */
  isContactOptedOut?: (chatId: string) => boolean;
  /** SendLedger-backed WhatsApp reminder sender (#461 unification); absent settles rows unconfigured. */
  whatsappReminder?: WhatsAppReminderPort;
  /** Pre-unification proactive reminder state for backfill (sent/draft/none). */
  legacyWhatsAppReminder?: (reservationId: string, contactId: string) => LegacyWhatsAppReminder;
  /** Contact language for reminder copy when no per-contact locale is set. */
  contactLocale?: (chatId: string) => ReminderLocale;
  /** Contact display name for the template 'name' binding; null holds the send. */
  contactName?: (chatId: string) => string | null;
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
  | { appointment?: undefined; error: 'unavailable' | 'calendar_unverified' | 'payment_pending' };

export interface VerifiedSlots extends SlotSearchResult {
  calendar: 'none' | 'verified' | 'stale';
  /** Effective person filter the external busy data was read under. */
  personFilter: PersonFilter;
}

export interface AgendaTickSummary {
  holdsExpired: number;
  offersLapsed: number;
  bookingOffersLapsed: number;
  promoted: number;
  noShows: number;
  syncRetried: number;
  syncStillFailing: number;
  /** Email/SMS reminder deliveries sent this tick (#461). */
  remindersSent: number;
  /** Reminder deliveries that failed this tick (retryable or dead). */
  remindersFailed: number;
  /** Reminder deliveries settled without sending (suppressed/unconfigured/no_address/missed/skipped). */
  remindersSettled: number;
  /** Booking payments expired with their lapsed holds (#461 remainder). */
  paymentsExpired: number;
  /** Paid bookings confirmed by this tick's retry. */
  paymentsConfirmed: number;
  /** Checkout links minted by this tick's retry. */
  checkoutsMinted: number;
  /** Balances marked overdue this tick (#461 remainder); bookings stay confirmed. */
  balancesOverdue: number;
  /** Balance links minted by this tick's retry. */
  balanceCheckoutsMinted: number;
  /** Internal waitlist offers held this tick for a template or a deliverable identity. */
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
    'slotStepMin', 'bufferBeforeMin', 'bufferAfterMin', 'minLeadMin', 'horizonDays', 'personFilter',
    'reminderChannels', 'payment'])) return null;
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
  // Reminder channels: absent/null keeps the WhatsApp-only default; a
  // present config must parse whole or the schedule is refused.
  const reminderChannels = parseReminderChannels(value.reminderChannels);
  if (!reminderChannels.ok) return null;
  // Payment terms: absent/null keeps the no-charge default; a present
  // price must validate whole (amount + exact-minor currency) or the
  // schedule is refused, so a typo can never misprice a service.
  const payment = parseServicePaymentTerms(value.payment);
  if (!payment.ok) return null;
  return { serviceId, providerId, durationMin, timeZone, weekly: week, exceptions, slotStepMin,
    bufferBeforeMin, bufferAfterMin, minLeadMin, horizonDays, personFilter,
    reminderChannels: reminderChannels.value, payment: payment.value };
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
  private readonly reminders: ReminderStore;
  private readonly payments: BookingPaymentStore;
  private readonly messages: AgendaMessageStore;
  private readonly bookingOffers: AgendaBookingOffers;
  private bookingOfferDelivery: OwnerAgendaDeps['deliverBookingOffer'];
  private readonly calendarFactory: CalendarFactory;
  private readonly listingCaches = new Map<string, CalendarListingCache>();
  private acquisition: OAuthAcquisition | null = null;
  /** WhatsApp test-sends: at most 5 fresh sends per hour per brand. */
  private readonly testSendLimiter = new FixedWindowLimiter(5, 60 * MIN);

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
    this.reminders = new ReminderStore(db);
    this.payments = new BookingPaymentStore(db);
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
      // A priced service opens its payment row in the same transaction:
      // the hold and its payment_pending state are born together, so a
      // crash can never leave an unpaid booking that looks free.
      if (accepted && config.payment) {
        this.payments.create(this.brandId, {
          id: randomUUID(), reservationId: accepted.id, contactId: accepted.contactId,
          serviceId: accepted.serviceId, providerId: accepted.providerId, terms: config.payment,
          startMs: accepted.startMs,
        }, now);
      }
    }).immediate();
    return accepted;
  }

  /** Public-page hold: same fresh-calendar fail-closed path, 10-minute hold. */
  async holdPublicVerified(input: { serviceId: string; providerId: string; publicContactId: string; startMs: number }):
    Promise<VerifiedResult> {
    const config = this.readSchedule(input.serviceId, input.providerId);
    if (!config) return { error: 'unavailable' };
    const endMs = input.startMs + config.durationMin * MIN;
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, input.providerId)));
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
    const external = await this.freshExternalBusy(input.providerId, input.startMs, endMs,
      this.effectivePersonFilter(config, this.bindings.get(this.brandId, input.providerId)));
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const appointment = this.holdLocal(input, external === 'none' ? [] : external);
    if (!appointment) return { error: 'unavailable' };
    // Priced holds mint their hosted checkout link before returning, so
    // every booking surface can hand the customer the link immediately.
    await this.mintCheckoutIfNeeded(appointment);
    return { appointment };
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
      // A priced booking confirms only on a verified payment (webhook or
      // owner-marked manual); the payment row is the gate, re-read inside
      // the transaction so no surface can confirm around it. A verified
      // deposit confirms too, with the balance collected afterwards.
      const payment = this.payments.get(this.brandId, current.id);
      if (payment && !CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) return;
      if (!payment && config.payment) return;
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
    if (this.paymentGatesConfirm(current)) return { error: 'payment_pending' };
    const config = this.readSchedule(current.serviceId, current.providerId);
    const external = await this.freshExternalBusy(current.providerId, current.startMs, current.endMs,
      config ? this.effectivePersonFilter(config, this.bindings.get(this.brandId, current.providerId))
        : { ...PERSON_FILTER_OFF, persons: [] });
    if (external === 'unverified') return { error: 'calendar_unverified' };
    const confirmed = this.confirmLocal(appointmentId, external === 'none' ? [] : external, publicBooking);
    if (!confirmed) return { error: 'unavailable' };
    // Waitlist acceptance settles for public offers too (#461 public
    // waitlist); only the CRM stage move stays WhatsApp-contact-only.
    this.waitlist.markAccepted(this.brandId, confirmed.id, this.now());
    if (!publicBooking) this.moveDealToClosing(confirmed);
    const synced = await this.writeBackCreate(confirmed);
    this.emit('confirmed', synced);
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
    if (cancelled) {
      // Payment follows the booking: unpaid rows void, paid rows owe an
      // honest-manual refund (the owner refunds at the provider, then
      // marks it complete — this slot never claims a refund it made).
      const payment = this.payments.get(this.brandId, appointmentId);
      if (payment && CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) {
        this.payments.markRefundPending(this.brandId, appointmentId, this.now());
      } else if (payment) {
        this.payments.markVoided(this.brandId, appointmentId, this.now());
      }
    }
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
    // An offer for the old start dies with the old start; reminders
    // re-plan from the reservation in the reminder delivery ledger.
    this.messages.supersedeForAppointment(settled.id, this.now());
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

  // --- booking payments (#461 remainder) -----------------------------------
  // Off by default: a service charges only with schedule payment terms,
  // and checkout links mint only when the brand slot resolves. Holds on
  // priced services are payment_pending until a verified webhook (or an
  // owner manual mark) pays them; expiry releases the slot.

  /** True when the slot is configured but its endpoint fails the SSRF literal check. */
  private paymentSlotBlocked(): boolean {
    const config = this.payments.getConfig(this.brandId);
    if (!config) return false;
    const endpoint = (this.deps.env ?? process.env)[config.checkoutEndpointEnv]?.trim();
    return !!endpoint && resolvePaymentSlot(config, {
      ...(this.deps.env ?? process.env),
      [config.apiSecretEnv]: 'x', [config.webhookSecretEnv]: 'x',
    }) === null;
  }

  /** True when this held booking still owes a verified payment. */
  private paymentGatesConfirm(appointment: AgendaReservation): boolean {
    const payment = this.payments.get(this.brandId, appointment.id);
    if (payment) return !CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state);
    const terms = this.readSchedule(appointment.serviceId, appointment.providerId)?.payment;
    return terms !== null && terms !== undefined;
  }

  paymentFor(reservationId: string): BookingPayment | undefined {
    return this.payments.get(this.brandId, reservationId);
  }

  /** Customer/owner payment view for one appointment; null when unpriced. */
  paymentView(appointment: AgendaReservation): AppointmentPaymentView | null {
    const payment = this.payments.get(this.brandId, appointment.id);
    if (!payment) return null;
    const balanceOutstanding = BALANCE_OUTSTANDING_STATES.has(payment.state);
    return {
      state: payment.state === 'pending' ? 'payment_pending' : payment.state,
      // The surfaced link always collects the outstanding leg.
      checkoutUrl: balanceOutstanding ? payment.balanceCheckoutUrl : payment.checkoutUrl,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      expiresAtMs: CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state) ? null : appointment.holdExpiresAtMs,
      lastError: balanceOutstanding ? payment.balanceLastError : payment.lastError,
      depositMinor: payment.depositMinor,
      balanceMinor: payment.balanceMinor,
      balanceCheckoutUrl: payment.balanceCheckoutUrl,
      balanceDueAtMs: payment.balanceDueAtMs,
      paidMinor: paidMinorFor(payment),
      refundedMinor: payment.refundedMinor,
      refundDueMinor: refundDueMinorFor(payment),
    };
  }

  /**
   * Outstanding deposit balance for reminder copy (#461 remainder); the
   * reminder channels carry the hosted balance link, never card data.
   */
  private balanceDueFor(appointment: AgendaReservation):
    { amountMinor: number; currency: string; checkoutUrl: string | null } | null {
    const payment = this.payments.get(this.brandId, appointment.id);
    if (!payment || !BALANCE_OUTSTANDING_STATES.has(payment.state)) return null;
    return {
      amountMinor: payment.balanceMinor, currency: payment.currency,
      checkoutUrl: payment.balanceCheckoutUrl,
    };
  }

  configureBookingPayments(value: unknown): { ok: boolean; reason?: string } {
    const parsed = parseBookingPaymentConfig(value);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (parsed.value) {
      // When the endpoint env already resolves, refuse a non-public or
      // non-HTTPS value at save; an unset env may be filled in later.
      const env = this.deps.env ?? process.env;
      const endpoint = env[parsed.value.checkoutEndpointEnv]?.trim();
      if (endpoint && !resolvePaymentSlot(parsed.value, {
        ...env, [parsed.value.apiSecretEnv]: 'x', [parsed.value.webhookSecretEnv]: 'x',
      })) {
        return { ok: false, reason: 'checkout_endpoint_invalid' };
      }
    }
    this.payments.setConfig(this.brandId, parsed.value, this.now());
    return { ok: true };
  }

  bookingPaymentConfig() {
    return this.payments.getConfig(this.brandId);
  }

  paymentStatus() {
    const config = this.payments.getConfig(this.brandId);
    const env = this.deps.env ?? process.env;
    return {
      config,
      configured: config !== null,
      checkoutResolvable: resolvePaymentSlot(config, env) !== null,
      webhookConfigured: resolveWebhookSecret(config, env) !== null,
      servicesWithTerms: this.listSchedules().filter(s => s.payment !== null).length,
      counts: this.payments.counts(this.brandId),
    };
  }

  listPayments(limit = 100): BookingPayment[] {
    return this.payments.list(this.brandId, limit);
  }

  /**
   * Mint (or re-mint) the hosted checkout link for a live unpaid hold.
   * Fails closed with a typed code on the payment row; never fabricates
   * a link, and an unconfigured slot records payment_unconfigured.
   */
  private async mintCheckoutIfNeeded(appointment: AgendaReservation): Promise<BookingPayment | undefined> {
    const payment = this.payments.get(this.brandId, appointment.id);
    if (!payment || CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) return payment;
    if (appointment.status !== 'held' || appointment.holdExpiresAtMs <= this.now()) return payment;
    if (payment.checkoutUrl && payment.state === 'pending') return payment;
    const slot = resolvePaymentSlot(this.payments.getConfig(this.brandId), this.deps.env ?? process.env);
    if (!slot) {
      return this.payments.recordUnconfigured(this.brandId, appointment.id, this.now(),
        this.paymentSlotBlocked() ? 'ssrf_blocked' : 'payment_unconfigured');
    }
    const leg = expectedLegFor(payment);
    const result = await createCheckoutLink(slot, {
      reservationId: appointment.id, serviceId: appointment.serviceId,
      amountMinor: leg?.amountMinor ?? payment.amountMinor, currency: payment.currency,
      leg: leg?.leg ?? 'full',
      startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
    }, {
      senderImpl: this.deps.paymentSender, lookupImpl: this.deps.paymentLookup, nowMs: this.now(),
    });
    return this.payments.recordCheckout(this.brandId, appointment.id, result, this.now());
  }

  /**
   * Mint the hosted balance link once the deposit verified and the
   * booking confirmed. The link expires at the balance due time; mint
   * failures record a typed code and the tick retries, throttled.
   */
  private async mintBalanceIfNeeded(appointment: AgendaReservation): Promise<BookingPayment | undefined> {
    const payment = this.payments.get(this.brandId, appointment.id);
    if (!payment || !BALANCE_OUTSTANDING_STATES.has(payment.state)) return payment;
    if (appointment.status !== 'confirmed') return payment;
    if (payment.balanceCheckoutUrl && payment.state !== 'deposit_paid') return payment;
    if (payment.balanceAttempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return payment;
    const slot = resolvePaymentSlot(this.payments.getConfig(this.brandId), this.deps.env ?? process.env);
    if (!slot) {
      return this.payments.recordBalanceUnconfigured(this.brandId, appointment.id, this.now(),
        this.paymentSlotBlocked() ? 'ssrf_blocked' : 'payment_unconfigured');
    }
    const result = await createCheckoutLink(slot, {
      reservationId: appointment.id, serviceId: appointment.serviceId,
      amountMinor: payment.balanceMinor, currency: payment.currency, leg: 'balance',
      startMs: appointment.startMs,
      expiresAtMs: Math.max(payment.balanceDueAtMs ?? appointment.startMs, this.now() + MIN),
    }, {
      senderImpl: this.deps.paymentSender, lookupImpl: this.deps.paymentLookup, nowMs: this.now(),
    });
    return this.payments.recordBalanceCheckout(this.brandId, appointment.id, result, this.now());
  }

  /**
   * Owner retry: mint a fresh hosted link for the outstanding leg — the
   * deposit/full leg on a live unpaid hold, or the balance leg on a
   * confirmed deposit booking.
   */
  async retryBookingPayment(reservationId: string): Promise<BookingPayment | undefined> {
    const appointment = this.reservations.get(this.brandId, reservationId);
    const payment = this.payments.get(this.brandId, reservationId);
    if (!appointment || !payment) return undefined;
    if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
      if (appointment.status !== 'confirmed') return undefined;
      if (payment.balanceAttempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return undefined;
      const slot = resolvePaymentSlot(this.payments.getConfig(this.brandId), this.deps.env ?? process.env);
      if (!slot) return this.payments.recordBalanceUnconfigured(this.brandId, reservationId, this.now());
      const result = await createCheckoutLink(slot, {
        reservationId, serviceId: appointment.serviceId,
        amountMinor: payment.balanceMinor, currency: payment.currency, leg: 'balance',
        startMs: appointment.startMs,
        expiresAtMs: Math.max(payment.balanceDueAtMs ?? appointment.startMs, this.now() + MIN),
      }, {
        senderImpl: this.deps.paymentSender, lookupImpl: this.deps.paymentLookup, nowMs: this.now(),
      });
      return this.payments.recordBalanceCheckout(this.brandId, reservationId, result, this.now());
    }
    if (appointment.status !== 'held' || appointment.holdExpiresAtMs <= this.now()) return undefined;
    if (payment.attempts >= PAYMENT_MAX_CHECKOUT_ATTEMPTS) return undefined;
    // A retry always asks for a fresh link, even over a stale one.
    const slot = resolvePaymentSlot(this.payments.getConfig(this.brandId), this.deps.env ?? process.env);
    if (!slot) return this.payments.recordUnconfigured(this.brandId, reservationId, this.now());
    const leg = expectedLegFor(payment);
    const result = await createCheckoutLink(slot, {
      reservationId, serviceId: appointment.serviceId,
      amountMinor: leg?.amountMinor ?? payment.amountMinor, currency: payment.currency,
      leg: leg?.leg ?? 'full',
      startMs: appointment.startMs, expiresAtMs: appointment.holdExpiresAtMs,
    }, {
      senderImpl: this.deps.paymentSender, lookupImpl: this.deps.paymentLookup, nowMs: this.now(),
    });
    return this.payments.recordCheckout(this.brandId, reservationId, result, this.now());
  }

  /**
   * Owner mark: payment received outside the provider (cash/transfer).
   * Leg-aware: on a deposit booking the first mark settles the deposit
   * (confirming the booking and minting the balance link), the next
   * settles the balance as paid_manual.
   */
  async markBookingPaidManual(reservationId: string): Promise<BookingPayment | undefined> {
    const payment = this.payments.get(this.brandId, reservationId);
    if (!payment) return undefined;
    if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
      return this.payments.markBalancePaidManual(this.brandId, reservationId, this.now());
    }
    if (payment.depositMinor !== null) {
      const marked = this.payments.markDepositPaidManual(this.brandId, reservationId, this.now());
      if (!marked) return undefined;
      const confirmed = await this.confirmVerified(reservationId);
      if (confirmed.appointment) await this.mintBalanceIfNeeded(confirmed.appointment);
      return this.payments.get(this.brandId, reservationId);
    }
    const marked = this.payments.markPaidManual(this.brandId, reservationId, this.now());
    if (!marked) return undefined;
    await this.confirmVerified(reservationId);
    return this.payments.get(this.brandId, reservationId);
  }

  /** Owner refund request on a paid booking (honest-manual completion). */
  requestBookingRefund(reservationId: string): BookingPayment | undefined {
    return this.payments.markRefundPending(this.brandId, reservationId, this.now());
  }

  /**
   * Owner confirms the provider refund actually happened, optionally for
   * part of the amount due (a partial completion leaves the remainder).
   */
  completeBookingRefund(reservationId: string, amountMinor?: number): BookingPayment | undefined {
    return this.payments.markRefunded(this.brandId, reservationId, this.now(), amountMinor);
  }

  paymentWebhookConfigured(): boolean {
    return resolveWebhookSecret(this.payments.getConfig(this.brandId), this.deps.env ?? process.env) !== null;
  }

  /**
   * Ingest one signed payment webhook. Every refusal fails closed with
   * no state change; every accepted event id is recorded exactly once,
   * so a replay can never double-confirm. A verified success confirms
   * through the same verified path as every other surface.
   */
  async ingestPaymentWebhook(
    timestampHeader: string | null | undefined,
    signatureHeader: string | null | undefined,
    rawBody: string,
  ): Promise<PaymentWebhookOutcome> {
    const secret = resolveWebhookSecret(this.payments.getConfig(this.brandId), this.deps.env ?? process.env);
    if (!secret) return 'unconfigured';
    if (!verifyInboundSmsSignature(secret, timestampHeader, signatureHeader, rawBody, this.now())) {
      return 'invalid_signature';
    }
    const event = parsePaymentWebhook(rawBody);
    if (!event) return 'malformed_payload';
    if (this.payments.eventSeen(this.brandId, event.eventId)) return 'replayed';
    const now = this.now();
    const payment = this.payments.get(this.brandId, event.bookingRef);
    if (!payment) {
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'unknown_booking', now);
      return 'unknown_booking';
    }
    const appointment = this.reservations.get(this.brandId, event.bookingRef);
    if (!appointment || appointment.status === 'expired' || appointment.status === 'cancelled' ||
        (appointment.status === 'held' && appointment.holdExpiresAtMs <= now)) {
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'booking_expired', now);
      return 'booking_expired';
    }
    if (event.type === 'booking.payment_failed') {
      if (PAID_PAYMENT_STATES.has(payment.state)) {
        this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'already_paid', now);
        return 'already_paid';
      }
      // A failed balance attempt clears the balance link for a fresh
      // mint; the confirmed booking itself is never touched.
      if (BALANCE_OUTSTANDING_STATES.has(payment.state)) {
        this.payments.markBalanceFailed(this.brandId, event.bookingRef, now);
      } else {
        this.payments.markFailed(this.brandId, event.bookingRef, now);
      }
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'payment_failed', now);
      return 'payment_failed';
    }
    // Success: the paid amount must match the outstanding leg exactly —
    // the deposit first, then the balance; a deposit-amount success
    // after the deposit settled no longer matches anything.
    const leg = expectedLegFor(payment);
    if (!leg) {
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'already_paid', now);
      return 'already_paid';
    }
    if (event.amountMinor !== leg.amountMinor || event.currency !== payment.currency) {
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'amount_mismatch', now);
      return 'amount_mismatch';
    }
    if (leg.leg === 'deposit') {
      this.payments.markDepositPaid(this.brandId, event.bookingRef, now);
      this.emit('payment_paid', appointment);
      const confirmed = await this.confirmVerified(event.bookingRef);
      if (confirmed.appointment) {
        await this.mintBalanceIfNeeded(confirmed.appointment);
        this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'deposit_confirmed', now);
        return 'deposit_confirmed';
      }
      // Deposit paid but unconfirmed (calendar unverifiable): the tick
      // retries confirmation and then mints the balance link; the hold
      // stretches so the deposit-paid booking cannot lapse.
      this.reservations.extendHold(this.brandId, event.bookingRef, appointment.startMs, now);
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'deposit_unconfirmed', now);
      return 'deposit_unconfirmed';
    }
    if (leg.leg === 'balance') {
      this.payments.markBalancePaid(this.brandId, event.bookingRef, now);
      this.emit('payment_paid', appointment);
      if (appointment.status === 'held') {
        const confirmed = await this.confirmVerified(event.bookingRef);
        if (!confirmed.appointment) {
          this.reservations.extendHold(this.brandId, event.bookingRef, appointment.startMs, now);
          this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'paid_unconfirmed', now);
          return 'paid_unconfirmed';
        }
      }
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'balance_paid', now);
      return 'balance_paid';
    }
    this.payments.markPaid(this.brandId, event.bookingRef, now);
    this.emit('payment_paid', appointment);
    const confirmed = await this.confirmVerified(event.bookingRef);
    if (confirmed.appointment) {
      this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'confirmed', now);
      return 'confirmed';
    }
    // Paid but unconfirmed (calendar unverifiable): the tick retries;
    // the hold is stretched so the paid booking cannot lapse.
    this.reservations.extendHold(this.brandId, event.bookingRef, appointment.startMs, now);
    this.payments.recordEvent(this.brandId, event.eventId, event.bookingRef, 'paid_unconfirmed', now);
    return 'paid_unconfirmed';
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
   * One outbound-row attempt (internal waitlist offers): re-plan from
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
    // Booking reminders send through the reminder delivery ledger; a
    // legacy reminder row on this queue is retired, never sent twice.
    if (row.kind !== 'offer') {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
    }
    const entry = row.entryId ? this.waitlist.get(this.brandId, row.entryId) : undefined;
    if (!entry || entry.status !== 'offered' || entry.offerAppointmentId !== row.appointmentId ||
        appointment.status !== 'held') {
      this.messages.supersedeForAppointment(row.appointmentId, now);
      return 'lapsed';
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
      sourceId: `agenda-offer:${row.entryId}:${row.appointmentId}`,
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
    const start = formatAgendaStart(appointment.startMs, timeZone, 'en');
    const text = `Good news — a spot opened for ${appointment.serviceId} on ${start} (${timeZone}). ` +
      `It is held for you for ${minutesLeft} minutes; reply here to confirm or contact us to claim it.`;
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
    return null;
  }

  async tick(nowMs: number = this.now()): Promise<AgendaTickSummary> {
    // A paid booking must never lapse while its confirmation retries:
    // stretch its hold to the appointment start before expiry runs.
    // Deposit-paid bookings get the same protection.
    for (const payment of this.payments.list(this.brandId, 500)) {
      if (!CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) continue;
      const held = this.reservations.get(this.brandId, payment.reservationId);
      if (held?.status === 'held') {
        this.reservations.extendHold(this.brandId, held.id, held.startMs, nowMs);
      }
    }
    const expired = this.reservations.expireAll(this.brandId, nowMs);
    let paymentsExpired = 0;
    for (const lapsed of expired) {
      if (this.payments.markExpired(this.brandId, lapsed.id, nowMs)) paymentsExpired++;
    }
    // Paid-but-unconfirmed bookings (calendar was unverifiable at
    // webhook time) retry confirmation; unpaid holds without a link
    // retry minting, throttled so a down provider is not hammered.
    let paymentsConfirmed = 0;
    let checkoutsMinted = 0;
    let balancesOverdue = 0;
    let balanceCheckoutsMinted = 0;
    for (const payment of this.payments.list(this.brandId, 500)) {
      const held = this.reservations.get(this.brandId, payment.reservationId);
      if (held?.status === 'held') {
        if (CONFIRM_ELIGIBLE_PAYMENT_STATES.has(payment.state)) {
          const confirmed = await this.confirmVerified(held.id);
          if (confirmed.appointment) {
            paymentsConfirmed++;
            const minted = await this.mintBalanceIfNeeded(confirmed.appointment);
            if (minted?.balanceCheckoutUrl) balanceCheckoutsMinted++;
          }
        } else if (payment.state === 'pending' && !payment.checkoutUrl &&
            payment.attempts < PAYMENT_MAX_CHECKOUT_ATTEMPTS &&
            nowMs - payment.updatedAtMs >= 5 * MIN) {
          const minted = await this.mintCheckoutIfNeeded(held);
          if (minted?.checkoutUrl) checkoutsMinted++;
        }
        continue;
      }
      if (held?.status !== 'confirmed' || !BALANCE_OUTSTANDING_STATES.has(payment.state)) continue;
      // Balance due time passed: mark overdue and surface it; the
      // booking stays confirmed — this slot has no owner auto-cancel
      // policy, so it never cancels a paid booking on its own.
      if (payment.balanceDueAtMs !== null && nowMs > payment.balanceDueAtMs &&
          payment.state !== 'balance_overdue') {
        if (this.payments.markBalanceOverdue(this.brandId, payment.reservationId, nowMs)) {
          balancesOverdue++;
        }
      }
      const current = this.payments.get(this.brandId, payment.reservationId);
      if (current && !current.balanceCheckoutUrl &&
          current.balanceAttempts < PAYMENT_MAX_CHECKOUT_ATTEMPTS &&
          nowMs - current.updatedAtMs >= 5 * MIN) {
        const minted = await this.mintBalanceIfNeeded(held);
        if (minted?.balanceCheckoutUrl) balanceCheckoutsMinted++;
      }
    }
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
    const reminderCounts = await this.dispatchReminders(nowMs);
    // Internal waitlist offers (#461): expire what time overtook, then
    // attempt everything due. Held rows re-plan here every tick. Booking
    // reminders are not on this queue: dispatchReminders owns them.
    this.messages.expireDue(nowMs);
    let messagesHeld = 0;
    for (const row of this.messages.due(nowMs)) {
      if (await this.deliverOutbound(row) === 'held') messagesHeld++;
    }
    const bookingOffersLapsed = this.bookingOffers.lapseExpired(this.brandId, nowMs);
    return {
      holdsExpired: expired.length, offersLapsed: lapsed.length, bookingOffersLapsed, promoted,
      paymentsExpired, paymentsConfirmed, checkoutsMinted,
      balancesOverdue, balanceCheckoutsMinted,
      noShows, syncRetried, syncStillFailing, ...reminderCounts, messagesHeld,
    };
  }

  /**
   * Reminder dispatch (#461, unified): create due delivery rows for
   * confirmed reservations on every enabled channel — WhatsApp included,
   * at the service's leads (default 1440m when unconfigured, the shipped
   * proactive lead) — reconcile in-flight WhatsApp sends against the
   * SendLedger, then attempt due rows with suppression, transport, and
   * retry semantics.
   */
  private async dispatchReminders(nowMs: number): Promise<{
    remindersSent: number; remindersFailed: number; remindersSettled: number;
  }> {
    const counts = { remindersSent: 0, remindersFailed: 0, remindersSettled: 0 };
    const tally = (outcome: ReminderDeliveryState) => {
      if (outcome === 'sent') counts.remindersSent++;
      else if (outcome === 'failed' || outcome === 'dead') counts.remindersFailed++;
      else if (outcome !== 'pending') counts.remindersSettled++;
    };
    const schedules = this.listSchedules();
    if (schedules.length > 0) {
      const maxLeadMs = Math.max(DEFAULT_WHATSAPP_LEAD_MINUTES,
        ...schedules.flatMap(s => s.reminderChannels?.leadMinutes ?? [])) * MIN;
      const upcoming = this.reservations.listUpcoming(this.brandId, nowMs, nowMs + maxLeadMs, 200);
      for (const reservation of upcoming) {
        const config = schedules.find(s =>
          s.serviceId === reservation.serviceId && s.providerId === reservation.providerId);
        if (!config) continue;
        const channels = config.reminderChannels;
        const leads = channels?.leadMinutes ?? [DEFAULT_WHATSAPP_LEAD_MINUTES];
        for (const lead of leads) {
          if (reservation.startMs - lead * MIN > nowMs) continue;
          if (channels?.email) {
            this.reminders.ensureDelivery(this.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'email', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
          if (channels?.sms) {
            this.reminders.ensureDelivery(this.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'sms', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
          if (channels?.whatsapp ?? true) {
            this.reminders.ensureDelivery(this.brandId, {
              reservationId: reservation.id, contactId: reservation.contactId,
              channel: 'whatsapp', leadMinutes: lead, startMs: reservation.startMs,
            }, nowMs);
          }
        }
      }
    }
    for (const delivery of this.reminders.listReconcilable(this.brandId, 50)) {
      tally(this.reconcileWhatsAppDelivery(delivery, nowMs));
    }
    for (const delivery of this.reminders.listDue(this.brandId, nowMs, 20)) {
      tally(await this.attemptReminder(delivery, nowMs));
    }
    return counts;
  }

  /**
   * Plan one WhatsApp reminder attempt (#461 remainder): Baileys and
   * in-window Meta keep the text path; out-of-window Meta rides the
   * owner-configured approved template; anything else holds with a named
   * reason. Template state is re-read from the synced registry on every
   * plan — approval at save time never substitutes for approval now.
   */
  private planWhatsAppRoute(
    delivery: ReminderDelivery, reservation: AgendaReservation, nowMs: number,
  ): { route: 'text' } | { route: 'template'; parameters: string[] } | { route: 'hold'; reason: string } {
    const port = this.deps.whatsappReminder;
    const transportKind = port?.transportKind ?? 'baileys';
    const lastInboundAtMs = port?.lastInboundAtMs?.(this.reminderChatId(delivery) ?? delivery.contactId) ?? 0;
    const template = this.reminders.getTransports(this.brandId).whatsappTemplate;
    let state: ReminderTemplateState = 'unconfigured';
    let parameters: string[] | null = null;
    if (template) {
      const entry = port?.templateRegistry?.(template.name, template.languageCode);
      if (!reminderTemplateSendable(entry) || !port?.submitTemplate) {
        state = 'unapproved';
      } else {
        const serviceSchedule = this.readSchedule(reservation.serviceId, reservation.providerId);
        const { date, time } = zonedStartParts(reservation.startMs, serviceSchedule?.timeZone ?? 'UTC');
        parameters = renderReminderTemplateParameters(template.bindings, {
          name: this.deps.contactName?.(delivery.contactId) ?? null,
          service: reservation.serviceId,
          provider: reservation.providerId,
          start: `${date} ${time}`,
          link: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
          minutesLeft: (reservation.startMs - nowMs) / MIN,
        });
        state = parameters === null ? 'variable_missing' : 'sendable';
      }
    }
    const plan = planWhatsAppReminderRoute({ transportKind, lastInboundAtMs, nowMs, template: state });
    if (plan.route === 'template') return { route: 'template', parameters: parameters ?? [] };
    return plan;
  }

  /**
   * Map SendLedger (or legacy proactive) truth onto a WhatsApp row.
   * Send state is never invented here: accepted/delivered/read settle
   * sent, uncertain stays uncertain and is never resent, failed joins
   * the retry ladder under a fresh revision.
   */
  private reconcileWhatsAppDelivery(delivery: ReminderDelivery, nowMs: number): ReminderDeliveryState {
    if (TERMINAL_DELIVERY_STATES.has(delivery.state)) return delivery.state;
    const settle = (state: ReminderDeliveryState, countAttempt: boolean,
      nextAttemptMs: number | null, lastError: string | null) => {
      this.reminders.reconcileOutcome(this.brandId, delivery.id,
        { state, countAttempt, nextAttemptMs, lastError }, nowMs);
      return state;
    };
    if (delivery.state === 'held') {
      // Template holds (#461 remainder) re-plan every tick: the window may
      // reopen or the template may be approved. A hold never burns an
      // attempt; it releases to pending only when a route can send, and
      // updates its named reason when the blocker changed.
      if (delivery.lastError !== null && TEMPLATE_HOLD_REASONS.has(delivery.lastError)) {
        if (delivery.nextAttemptMs !== null && delivery.nextAttemptMs > nowMs) return 'held';
        const reservation = this.reservations.get(this.brandId, delivery.reservationId);
        if (!reservation || reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs) {
          return settle('skipped_cancelled', false, null, 'reservation_changed');
        }
        if (nowMs >= reservation.startMs) return settle('missed', false, null, 'window_passed');
        // A revoked public-booker identity releases only once fresh consent
        // binds it again; the check is local, so it runs every tick.
        if (this.consentAliasRevoked(delivery)) {
          return delivery.lastError === IDENTITY_UNBOUND ? 'held' : settle('held', false, nowMs, IDENTITY_UNBOUND);
        }
        const plan = this.planWhatsAppRoute(delivery, reservation, nowMs);
        if (plan.route === 'hold') {
          return plan.reason === delivery.lastError
            ? 'held'
            : settle('held', false, nowMs + TEMPLATE_HOLD_REPLAN_MS, plan.reason);
        }
        return settle('pending', false, nowMs, null);
      }
      const legacy = this.deps.legacyWhatsAppReminder?.(delivery.reservationId, delivery.contactId);
      if (legacy?.state === 'sent') {
        if (legacy.intentId) {
          this.reminders.linkSendIntent(this.brandId, delivery.id, legacy.intentId, 1, nowMs);
        }
        return settle('sent', true, null, 'legacy_proactive');
      }
      if (legacy?.state === 'draft_pending') return 'held';
      return settle('pending', false, nowMs, null); // draft dropped: the ledger sends it
    }
    const port = this.deps.whatsappReminder;
    if (!port || !delivery.sendIntentId) return delivery.state;
    const snapshot = port.lookupById(delivery.sendIntentId);
    if (!snapshot) return delivery.state;
    switch (snapshot.state) {
      case 'accepted': case 'delivered': case 'read':
        return settle('sent', false, null, null);
      case 'uncertain':
        return settle('uncertain', false, null, 'send_uncertain');
      case 'failed': case 'superseded': {
        // A dispatch-time template policy refusal (#461 remainder) holds
        // instead of joining the retry ladder: nothing was sent, the
        // blocker is configuration/approval, and the appointment start —
        // not an attempt cap — bounds the wait. The attempt was counted at
        // submission, so the next submit takes a fresh revision.
        if (snapshot.policyDenied && delivery.sendRoute === 'template') {
          return settle('held', false, nowMs + TEMPLATE_HOLD_REPLAN_MS, 'dispatch_blocked');
        }
        // Already mapped onto the ladder: never push the retry clock again.
        if (delivery.state === 'failed') return 'failed';
        const attempts = Math.max(delivery.attempts, delivery.sendRevision ?? 1);
        if (attempts >= REMINDER_MAX_ATTEMPTS) {
          return settle('dead', false, null, `send_${snapshot.state}`);
        }
        const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ??
          REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
        return settle('failed', false, nowMs + delay, `send_${snapshot.state}`);
      }
      default: // queued | attempting: still in flight, claim nothing
        return delivery.state;
    }
  }

  private async attemptReminder(
    delivery: ReminderDelivery, nowMs: number,
  ): Promise<ReminderDelivery['state']> {
    const settle = (state: ReminderDelivery['state'], address: string | null, lastError: string | null) => {
      this.reminders.recordOutcome(this.brandId, delivery.id,
        { state, address, countAttempt: false, nextAttemptMs: null, lastError }, nowMs);
      return state;
    };
    const reservation = this.reservations.get(this.brandId, delivery.reservationId);
    if (!reservation || reservation.status !== 'confirmed' || reservation.startMs !== delivery.startMs) {
      return settle('skipped_cancelled', delivery.address, 'reservation_changed');
    }
    if (nowMs >= reservation.startMs) return settle('missed', delivery.address, 'window_passed');
    // Suppression parity: a global engagement opt-out blocks every
    // channel before any transport runs.
    if (this.deps.isContactOptedOut?.(delivery.contactId)) {
      return settle('suppressed', delivery.address, 'contact_opted_out');
    }
    if (delivery.channel === 'whatsapp') {
      return this.attemptWhatsAppReminder(delivery, reservation, nowMs);
    }
    const contact = this.reminders.getContact(this.brandId, delivery.contactId);
    const address = delivery.channel === 'email'
      ? contact?.email ?? null
      : contact?.smsPhone ?? normalizePhone(delivery.contactId);
    if (!address) return settle('no_address', null, 'no_address_on_file');
    if (this.reminders.isSuppressed(this.brandId, delivery.channel, address)) {
      return settle('suppressed', address, 'address_suppressed');
    }
    const env = this.deps.env ?? process.env;
    const transports = this.reminders.getTransports(this.brandId);
    const serviceSchedule = this.readSchedule(reservation.serviceId, reservation.providerId);
    const locale: ReminderLocale = contact?.locale ?? this.deps.contactLocale?.(delivery.contactId) ?? 'en';
    // Opt-out copy rides only when its surface resolves: the email gets
    // a signed unsubscribe link (footer + List-Unsubscribe headers), the
    // SMS names STOP only while the inbound webhook can hear it.
    const unsubscribeUrl = delivery.channel === 'email' ? this.unsubscribeUrlFor('email', address) : null;
    const { subject, text } = renderReminderText({
      serviceId: reservation.serviceId, startMs: reservation.startMs,
      timeZone: serviceSchedule?.timeZone ?? 'UTC',
      meetingUrl: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
      nowMs, locale,
      unsubscribeUrl,
      smsStopHint: delivery.channel === 'sms' && this.smsInboundConfigured(),
      balanceDue: this.balanceDueFor(reservation),
    });
    let result: { ok: true; code: 'sent' } | { ok: false; permanent: boolean; code: string };
    if (delivery.channel === 'email') {
      const smtp = transports.smtp ? resolveSmtp(transports.smtp, env) : null;
      if (!smtp) return settle('unconfigured', address, 'smtp_unconfigured');
      result = await sendSmtpMail(smtp,
        { to: address, subject, text, listUnsubscribeUrl: unsubscribeUrl }, this.deps.smtpSocketFactory);
    } else {
      const webhook = transports.smsWebhook ? resolveSmsWebhook(transports.smsWebhook, env) : null;
      if (!webhook) return settle('unconfigured', address, 'sms_unconfigured');
      result = await sendSmsWebhook(webhook, {
        to: address, text, reservationId: reservation.id, locale, leadMinutes: delivery.leadMinutes,
      }, { senderImpl: this.deps.smsSender, lookupImpl: this.deps.smsLookup, nowMs });
    }
    if (result.ok) {
      this.reminders.recordOutcome(this.brandId, delivery.id,
        { state: 'sent', address, countAttempt: true, nextAttemptMs: null, lastError: null }, nowMs);
      return 'sent';
    }
    const attempts = delivery.attempts + 1;
    if (result.permanent || attempts >= REMINDER_MAX_ATTEMPTS) {
      this.reminders.recordOutcome(this.brandId, delivery.id,
        { state: 'dead', address, countAttempt: true, nextAttemptMs: null, lastError: result.code }, nowMs);
      return 'dead';
    }
    const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ?? REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
    this.reminders.recordOutcome(this.brandId, delivery.id,
      { state: 'failed', address, countAttempt: true, nextAttemptMs: nowMs + delay, lastError: result.code }, nowMs);
    return 'failed';
  }

  /**
   * The WhatsApp chat a reminder goes to: the contact's own chat, or for a
   * public booking (#461) the phone the visitor consented with. Null when
   * no deliverable identity exists; the row then settles as no_address.
   */
  private reminderChatId(delivery: ReminderDelivery): string | null {
    if (delivery.contactId.startsWith('pub:')) {
      return this.publicBooking().publicReminderTarget(delivery.reservationId)?.chatId ?? null;
    }
    return DIRECT_CHAT.test(delivery.contactId) ? delivery.contactId : null;
  }

  /** An owner-revoked consent alias holds a public booker's WhatsApp reminder until consent binds again. */
  private consentAliasRevoked(delivery: ReminderDelivery): boolean {
    if (delivery.channel !== 'whatsapp' || !delivery.contactId.startsWith('pub:')) return false;
    const chatId = this.reminderChatId(delivery);
    return chatId !== null &&
      (this.deps.consentAliases?.list().some(alias => alias.jid === chatId && alias.state === 'revoked') ?? false);
  }

  private publicReminderLocale(delivery: ReminderDelivery): ReminderLocale | null {
    if (!delivery.contactId.startsWith('pub:')) return null;
    const locale = this.publicBooking().publicReminderTarget(delivery.reservationId)?.locale;
    return locale === 'ar' || locale === 'en' ? locale : null;
  }

  /**
   * WhatsApp attempt (#461 unification): the SendLedger sends, this
   * ledger schedules. Lookup precedes submit at every revision, so a
   * crash between intent creation and link persistence replays the
   * same intent instead of sending a second copy.
   */
  private async attemptWhatsAppReminder(
    delivery: ReminderDelivery, reservation: AgendaReservation, nowMs: number,
  ): Promise<ReminderDeliveryState> {
    const settle = (state: ReminderDeliveryState, lastError: string | null, countAttempt = false) => {
      this.reminders.reconcileOutcome(this.brandId, delivery.id,
        { state, countAttempt, nextAttemptMs: null, lastError }, nowMs);
      return state;
    };
    // Backfill: a reminder the pre-unification proactive path already
    // sent (or still holds as an owner draft) is never sent again.
    if (delivery.attempts === 0 && !delivery.sendIntentId) {
      const legacy = this.deps.legacyWhatsAppReminder?.(delivery.reservationId, delivery.contactId);
      if (legacy?.state === 'sent') {
        if (legacy.intentId) {
          this.reminders.linkSendIntent(this.brandId, delivery.id, legacy.intentId, 1, nowMs);
        }
        return settle('sent', 'legacy_proactive', true);
      }
      if (legacy?.state === 'draft_pending') return settle('held', 'legacy_draft_pending');
    }
    const port = this.deps.whatsappReminder;
    if (!port) return settle('unconfigured', 'whatsapp_unconfigured');
    if (this.consentAliasRevoked(delivery)) {
      this.reminders.reconcileOutcome(this.brandId, delivery.id,
        { state: 'held', countAttempt: false, nextAttemptMs: nowMs, lastError: IDENTITY_UNBOUND }, nowMs);
      return 'held';
    }
    const chatId = this.reminderChatId(delivery);
    if (!chatId) return settle('no_address', 'no_whatsapp_identity');
    const revision = delivery.attempts + 1;
    const existing = port.lookupBySource({ deliveryId: delivery.id, revision });
    if (existing) {
      if (existing.route) this.reminders.setSendRoute(this.brandId, delivery.id, existing.route, nowMs);
      this.reminders.linkSendIntent(this.brandId, delivery.id, existing.intentId, revision, nowMs);
      const linked = this.reminders.getDelivery(this.brandId, delivery.id) ?? delivery;
      return this.reconcileWhatsAppDelivery(linked, nowMs);
    }
    const contact = this.reminders.getContact(this.brandId, delivery.contactId);
    const serviceSchedule = this.readSchedule(reservation.serviceId, reservation.providerId);
    const locale: ReminderLocale = contact?.locale ?? this.publicReminderLocale(delivery) ??
      this.deps.contactLocale?.(delivery.contactId) ?? 'en';
    const { text } = renderReminderText({
      serviceId: reservation.serviceId, startMs: reservation.startMs,
      timeZone: serviceSchedule?.timeZone ?? 'UTC',
      meetingUrl: reservation.meetingState === 'created' ? reservation.meetingUrl : null,
      nowMs, locale,
      balanceDue: this.balanceDueFor(reservation),
    });
    // Route plan (#461 remainder): an existing intent at this revision
    // already won above; a fresh attempt plans text vs template vs hold.
    // A hold burns no attempt and re-plans on later ticks.
    const plan = this.planWhatsAppRoute(delivery, reservation, nowMs);
    if (plan.route === 'hold') {
      this.reminders.reconcileOutcome(this.brandId, delivery.id, {
        state: 'held', countAttempt: false,
        nextAttemptMs: nowMs + TEMPLATE_HOLD_REPLAN_MS, lastError: plan.reason,
      }, nowMs);
      return 'held';
    }
    let snapshot: WhatsAppSendSnapshot;
    try {
      if (plan.route === 'template' && port.submitTemplate) {
        const template = this.reminders.getTransports(this.brandId).whatsappTemplate;
        if (!template) throw new Error('template vanished between plan and submit');
        this.reminders.setSendRoute(this.brandId, delivery.id, 'template', nowMs);
        snapshot = await port.submitTemplate({
          deliveryId: delivery.id, chatId, text,
          revision, expiresAtMs: reservation.startMs, nowMs,
          template: {
            name: template.name, languageCode: template.languageCode,
            components: plan.parameters.length > 0
              ? [{ type: 'body', parameters: plan.parameters.map(p => ({ type: 'text' as const, text: p })) }]
              : undefined,
          },
        });
      } else {
        this.reminders.setSendRoute(this.brandId, delivery.id, 'text', nowMs);
        snapshot = await port.submit({
          deliveryId: delivery.id, chatId, text,
          revision, expiresAtMs: reservation.startMs, nowMs,
        });
      }
    } catch {
      // A submit that throws may still have persisted the intent; the
      // next tick's lookup recovers the link. Never claim an outcome.
      const recovered = port.lookupBySource({ deliveryId: delivery.id, revision });
      if (!recovered) {
        const attempts = delivery.attempts + 1;
        if (attempts >= REMINDER_MAX_ATTEMPTS) return settle('dead', 'send_submit_failed', true);
        const delay = REMINDER_RETRY_LADDER_MS[attempts - 1] ??
          REMINDER_RETRY_LADDER_MS[REMINDER_RETRY_LADDER_MS.length - 1] ?? 0;
        this.reminders.reconcileOutcome(this.brandId, delivery.id,
          { state: 'failed', countAttempt: true, nextAttemptMs: nowMs + delay, lastError: 'send_submit_failed' }, nowMs);
        return 'failed';
      }
      snapshot = recovered;
    }
    this.reminders.linkSendIntent(this.brandId, delivery.id, snapshot.intentId, revision, nowMs);
    const linked = this.reminders.getDelivery(this.brandId, delivery.id) ?? delivery;
    // Count the attempt once, at submission; reconciliation only maps state.
    this.reminders.reconcileOutcome(this.brandId, delivery.id,
      { state: linked.state, countAttempt: true, nextAttemptMs: linked.nextAttemptMs, lastError: linked.lastError }, nowMs);
    const counted = this.reminders.getDelivery(this.brandId, delivery.id) ?? linked;
    return this.reconcileWhatsAppDelivery(counted, nowMs);
  }

  // --- reminder channel surfaces (REST/MCP/UI share these) -------------------

  configureReminderTransports(value: unknown): boolean {
    return this.configureReminderTransportsDetailed(value).ok;
  }

  /**
   * Save transports with the template's registry verdict (#461 remainder):
   * a configured WhatsApp template must be vouched for by the synced Meta
   * registry (approved, body-only, binding count matches) or the whole
   * save is refused with the registry's reason — nothing is stored.
   */
  configureReminderTransportsDetailed(value: unknown): { ok: boolean; reason?: string } {
    const parsed = parseReminderTransports(value);
    if (!parsed.ok) return { ok: false, reason: 'invalid_transports' };
    const template = parsed.value.whatsappTemplate;
    if (template) {
      const entry = this.deps.whatsappReminder?.templateRegistry?.(template.name, template.languageCode);
      const verdict = validateReminderTemplateConfig(template, entry);
      if (!verdict.ok) return { ok: false, reason: verdict.reason };
    }
    this.reminders.setTransports(this.brandId, parsed.value, this.now());
    return { ok: true };
  }

  reminderTransports(): ReminderTransports {
    return this.reminders.getTransports(this.brandId);
  }

  /** Transport readiness without secret material: env names + resolved presence. */
  reminderStatus() {
    const env = this.deps.env ?? process.env;
    const transports = this.reminders.getTransports(this.brandId);
    const optout = resolveOptoutConfig(transports, env);
    const template = transports.whatsappTemplate;
    const templateEntry = template
      ? this.deps.whatsappReminder?.templateRegistry?.(template.name, template.languageCode)
      : undefined;
    return {
      transports,
      whatsappConfigured: this.deps.whatsappReminder !== undefined,
      whatsappTransportKind: this.deps.whatsappReminder?.transportKind ?? null,
      whatsappTemplateConfigured: template !== null,
      whatsappTemplateSendable: template !== null && reminderTemplateSendable(templateEntry),
      whatsappTestNumberConfigured: transports.whatsappTestNumber !== null,
      emailConfigured: transports.smtp !== null && resolveSmtp(transports.smtp, env) !== null,
      smsConfigured: transports.smsWebhook !== null && resolveSmsWebhook(transports.smsWebhook, env) !== null,
      deliveryCounts: this.reminders.countsByState(this.brandId),
      suppressions: this.reminders.listSuppressions(this.brandId).length,
      optout: {
        smsInboundConfigured: optout.smsSecret !== null,
        emailUnsubscribeConfigured: optout.emailSecret !== null,
        events: this.reminders.listOptoutEvents(this.brandId, 500).length,
      },
    };
  }

  private resolvedOptout() {
    return resolveOptoutConfig(this.reminders.getTransports(this.brandId), this.deps.env ?? process.env);
  }

  /** Signed unsubscribe link for one address, or null when the surface is unconfigured. */
  unsubscribeUrlFor(channel: ReminderChannel, address: string): string | null {
    const optout = this.resolvedOptout();
    if (!optout.emailSecret || !optout.publicBaseUrl) return null;
    return buildUnsubscribeUrl(optout.publicBaseUrl,
      mintUnsubscribeToken(optout.emailSecret, this.brandId, channel, address, this.now()));
  }

  /** Verify an inbound SMS webhook signature against the resolved secret. */
  verifySmsInbound(timestamp: string | undefined, signature: string | undefined, rawBody: string): boolean {
    const secret = this.resolvedOptout().smsSecret;
    if (!secret) return false;
    return verifyInboundSmsSignature(secret, timestamp, signature, rawBody, this.now());
  }

  smsInboundConfigured(): boolean {
    return this.resolvedOptout().smsSecret !== null;
  }

  /**
   * Ingest one verified inbound SMS: STOP suppresses, START reverses,
   * ordinary chatter is audited as ignored. A repeated provider message
   * id is a duplicate, never a second event. The suppression lands in
   * the same store the dispatcher checks before transport, so it is
   * effective on the very next attempt.
   */
  ingestSmsOptout(input: { from: unknown; text: unknown; providerMessageId?: string | null }):
    { outcome: 'suppressed' | 'unsuppressed' | 'ignored' | 'duplicate' | 'invalid_address'; keyword: string | null } {
    const providerMessageId = typeof input.providerMessageId === 'string' && input.providerMessageId
      ? input.providerMessageId.slice(0, 128) : null;
    if (providerMessageId && this.reminders.optoutEventByProviderId(this.brandId, providerMessageId)) {
      return { outcome: 'duplicate', keyword: null };
    }
    const address = this.reminders.normalizeAddress('sms', input.from);
    if (!address) return { outcome: 'invalid_address', keyword: null };
    const match = parseOptoutKeyword(input.text);
    const now = this.now();
    if (!match) {
      this.reminders.recordIgnoredOptout(this.brandId, 'sms', address, 'sms_webhook', providerMessageId, now);
      return { outcome: 'ignored', keyword: null };
    }
    if (match.action === 'stop') {
      this.reminders.suppress(this.brandId, 'sms', address, `inbound ${match.keyword}`, now,
        'sms_webhook', match.keyword, providerMessageId);
      return { outcome: 'suppressed', keyword: match.keyword };
    }
    this.reminders.unsuppress(this.brandId, 'sms', address, 'sms_webhook', match.keyword, providerMessageId, now);
    return { outcome: 'unsuppressed', keyword: match.keyword };
  }

  /**
   * Apply a signed unsubscribe token: unsubscribe suppresses the bound
   * address, resubscribe reverses it. A token that fails verification,
   * or names another brand, changes nothing.
   */
  applyUnsubscribeToken(token: unknown, action: 'unsubscribe' | 'resubscribe'):
    { ok: true; channel: ReminderChannel; address: string; suppressed: boolean } | { ok: false } {
    const secret = this.resolvedOptout().emailSecret;
    if (!secret) return { ok: false };
    const payload = verifyUnsubscribeToken(secret, token);
    if (!payload || payload.brandId !== this.brandId) return { ok: false };
    const address = this.reminders.normalizeAddress(payload.channel, payload.address);
    if (!address || address !== payload.address) return { ok: false };
    const now = this.now();
    if (action === 'unsubscribe') {
      this.reminders.suppress(this.brandId, payload.channel, address, 'email unsubscribe', now, 'email_unsubscribe');
      return { ok: true, channel: payload.channel, address, suppressed: true };
    }
    this.reminders.unsuppress(this.brandId, payload.channel, address, 'email_unsubscribe', null, null, now);
    return { ok: true, channel: payload.channel, address, suppressed: false };
  }

  /** Read-only token check for the confirm page (GET never mutates). */
  peekUnsubscribeToken(token: unknown): { channel: ReminderChannel; address: string; suppressed: boolean } | null {
    const secret = this.resolvedOptout().emailSecret;
    if (!secret) return null;
    const payload = verifyUnsubscribeToken(secret, token);
    if (!payload || payload.brandId !== this.brandId) return null;
    const address = this.reminders.normalizeAddress(payload.channel, payload.address);
    if (!address || address !== payload.address) return null;
    return {
      channel: payload.channel, address,
      suppressed: this.reminders.isSuppressed(this.brandId, payload.channel, address),
    };
  }

  listOptoutEvents(limit = 100): ReminderOptoutEvent[] {
    return this.reminders.listOptoutEvents(this.brandId, limit);
  }

  setReminderContact(contactId: string, input: {
    email: string | null; smsPhone: string | null; locale: ReminderLocale | null;
  }): boolean {
    if (!DIRECT_CHAT.test(contactId) || !this.isKnownContact(contactId)) return false;
    return this.reminders.setContact(this.brandId, { contactId, ...input }, this.now());
  }

  reminderContact(contactId: string): ReminderContact | null {
    return this.reminders.getContact(this.brandId, contactId);
  }

  suppressReminderAddress(channel: ReminderChannel, address: unknown, reason?: string): boolean {
    return this.reminders.suppress(this.brandId, channel, address, reason ?? null, this.now());
  }

  unsuppressReminderAddress(channel: ReminderChannel, address: unknown): boolean {
    return this.reminders.unsuppress(this.brandId, channel, address);
  }

  listReminderSuppressions(): ReminderSuppression[] {
    return this.reminders.listSuppressions(this.brandId);
  }

  /**
   * Dispatch context for the runtime template verifier (#461 remainder):
   * the delivery row and its reservation, re-read live so a cancelled or
   * rescheduled booking can never authorize a template send.
   */
  reminderDispatchContext(deliveryId: string):
    { delivery: ReminderDelivery; reservation: AgendaReservation; chatId: string | null } | undefined {
    const delivery = this.reminders.getDelivery(this.brandId, deliveryId);
    if (!delivery) return undefined;
    const reservation = this.reservations.get(this.brandId, delivery.reservationId);
    if (!reservation) return undefined;
    return { delivery, reservation, chatId: delivery.channel === 'whatsapp' ? this.reminderChatId(delivery) : null };
  }

  /**
   * Owner deliveries view: every channel's rows with WhatsApp rows
   * joined to live SendLedger truth — one honest unified state, never
   * a stale agenda-side claim about a send.
   */
  listReminderDeliveries(limit = 100): ReminderDeliveryView[] {
    const views: ReminderDeliveryView[] = [];
    for (const delivery of this.reminders.listDeliveries(this.brandId, limit)) {
      const snapshot = delivery.channel === 'whatsapp' && delivery.sendIntentId
        ? this.deps.whatsappReminder?.lookupById(delivery.sendIntentId)
        : undefined;
      if (!snapshot) {
        views.push(Object.assign({}, delivery, {
          sendState: null, nativeMessageId: null, unifiedState: delivery.state,
        }));
        continue;
      }
      const unifiedState = snapshot.state === 'accepted' || snapshot.state === 'delivered' || snapshot.state === 'read'
        ? 'sent'
        : snapshot.state === 'queued' || snapshot.state === 'attempting'
          ? 'sending'
          : snapshot.state === 'uncertain'
            ? 'uncertain'
            : delivery.state;
      views.push(Object.assign({}, delivery, {
        sendState: snapshot.state, nativeMessageId: snapshot.nativeMessageId, unifiedState,
      }));
    }
    return views;
  }

  /**
   * WhatsApp test-send (#461 remainder): proves the WhatsApp reminder
   * channel end-to-end to the owner's OWN configured number only — never
   * to a customer. The send rides the unified ledger as a 'test' delivery
   * row linked to a transactional SendLedger intent (deterministic per
   * 5-minute bucket, so a double-click replays instead of double-sending),
   * and is rate-limited. The returned state is the ledger's honest state.
   */
  private async testWhatsAppReminder(address: unknown): Promise<{ sent: boolean; code: string; state?: string; deliveryId?: string }> {
    const transports = this.reminders.getTransports(this.brandId);
    const ownerNumber = transports.whatsappTestNumber;
    if (!ownerNumber) return { sent: false, code: 'test_number_unconfigured' };
    const normalized = normalizePhone(address);
    if (!normalized) return { sent: false, code: 'invalid_address' };
    if (normalized !== ownerNumber) return { sent: false, code: 'test_send_owner_only' };
    const ownerChatId = `${ownerNumber}@s.whatsapp.net`;
    if (this.deps.isContactOptedOut?.(ownerChatId)) return { sent: false, code: 'contact_opted_out' };
    const port = this.deps.whatsappReminder;
    if (!port) return { sent: false, code: 'whatsapp_unconfigured' };
    const nowMs = this.now();
    const row = this.reminders.ensureTestDelivery(this.brandId, { ownerChatId, nowMs });
    if (row.sendIntentId) {
      const linked = this.reconcileWhatsAppDelivery(row, nowMs);
      return { sent: linked === 'sent', code: linked === 'sent' ? 'sent' : linked, state: linked, deliveryId: row.id };
    }
    const verdict = this.testSendLimiter.allow(this.brandId, nowMs);
    if (!verdict.ok) return { sent: false, code: 'rate_limited' };
    const { text } = renderTestText('en');
    const revision = row.attempts + 1;
    const existing = port.lookupBySource({ deliveryId: row.id, revision });
    let snapshot: WhatsAppSendSnapshot;
    if (existing) {
      snapshot = existing;
    } else {
      this.reminders.setSendRoute(this.brandId, row.id, 'text', nowMs);
      try {
        snapshot = await port.submit({
          deliveryId: row.id, chatId: ownerChatId, text,
          revision, expiresAtMs: nowMs + 15 * MIN, nowMs,
        });
      } catch {
        const recovered = port.lookupBySource({ deliveryId: row.id, revision });
        if (!recovered) return { sent: false, code: 'send_submit_failed', deliveryId: row.id };
        snapshot = recovered;
      }
    }
    this.reminders.linkSendIntent(this.brandId, row.id, snapshot.intentId, revision, nowMs);
    this.reminders.reconcileOutcome(this.brandId, row.id,
      { state: row.state, countAttempt: true, nextAttemptMs: null, lastError: null }, nowMs);
    const linked = this.reminders.getDelivery(this.brandId, row.id) ?? row;
    const state = this.reconcileWhatsAppDelivery(linked, nowMs);
    return { sent: state === 'sent', code: state === 'sent' ? 'sent' : state, state, deliveryId: row.id };
  }

  /** Owner test send: proves a transport end-to-end; suppression still applies. */
  async testReminder(
    channel: ReminderChannel | 'whatsapp', address: unknown,
  ): Promise<{ sent: boolean; code: string; state?: string; deliveryId?: string }> {
    if (channel === 'whatsapp') return this.testWhatsAppReminder(address);
    const normalized = this.reminders.normalizeAddress(channel, address);
    if (!normalized) return { sent: false, code: 'invalid_address' };
    if (this.reminders.isSuppressed(this.brandId, channel, normalized)) {
      return { sent: false, code: 'address_suppressed' };
    }
    const env = this.deps.env ?? process.env;
    const transports = this.reminders.getTransports(this.brandId);
    const { subject, text } = renderTestText('en');
    if (channel === 'email') {
      const smtp = transports.smtp ? resolveSmtp(transports.smtp, env) : null;
      if (!smtp) return { sent: false, code: 'smtp_unconfigured' };
      const result = await sendSmtpMail(smtp, {
        to: normalized, subject, text, listUnsubscribeUrl: this.unsubscribeUrlFor('email', normalized),
      }, this.deps.smtpSocketFactory);
      return { sent: result.ok, code: result.code };
    }
    const webhook = transports.smsWebhook ? resolveSmsWebhook(transports.smsWebhook, env) : null;
    if (!webhook) return { sent: false, code: 'sms_unconfigured' };
    const result = await sendSmsWebhook(webhook, {
      to: normalized, text, reservationId: 'test', locale: 'en', leadMinutes: 0,
    }, { senderImpl: this.deps.smsSender, lookupImpl: this.deps.smsLookup, nowMs: this.now() });
    return { sent: result.ok, code: result.code };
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
        personFilter: s.personFilter, reminderChannels: s.reminderChannels, payment: s.payment,
      })),
      reminders: this.reminderStatus(),
      payments: this.paymentStatus(),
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
  if (result.error === 'calendar_unverified') return { body: { error: 'calendar_unverified' }, status: 503 };
  if (result.error === 'payment_pending') return { body: { error: 'payment_pending' }, status: 409 };
  return { body: { error: 'Appointment unavailable' }, status: 409 };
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
    const held = await agenda.holdVerified({
      serviceId: body.serviceId, providerId: body.providerId, contactId: body.contactId, startMs: body.startMs
    });
    const result = verifiedResponse(held, 201);
    if (!held.appointment) return c.json(result.body, result.status);
    // A priced hold carries its payment view (state + hosted checkout
    // link) so the booking surface can hand the link to the customer.
    const payment = agenda.paymentView(held.appointment);
    return c.json(payment ? { appointment: held.appointment, payment } : result.body, result.status);
  });
  app.get('/api/agenda/appointments', (c) => {
    const fromMs = Number(c.req.query('fromMs'));
    const toMs = Number(c.req.query('toMs'));
    if (!int(fromMs, 0, Date.UTC(9998, 0, 1)) || !int(toMs, 0, Date.UTC(9998, 0, 1)) || toMs < fromMs) {
      return c.json({ error: 'Invalid appointment range' }, 400);
    }
    return c.json({
      appointments: agenda.listAppointments(fromMs, toMs).map(appointment =>
        Object.assign({}, appointment, { payment: agenda.paymentView(appointment) })),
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
  // Email/SMS reminder channels (#461): owner-only via the gate above.
  // Transport config carries env-var names only; delivery rows are the audit.
  app.put('/api/agenda/reminders/transports', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.configureReminderTransportsDetailed(body);
    return result.ok
      ? c.json({ saved: true })
      : c.json({ error: 'Invalid reminder transports', reason: result.reason ?? 'invalid_transports' }, 400);
  });
  app.get('/api/agenda/reminders/status', (c) => c.json(agenda.reminderStatus()));
  app.get('/api/agenda/reminders/deliveries', (c) => c.json({ deliveries: agenda.listReminderDeliveries() }));
  app.put('/api/agenda/reminders/contacts', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['contactId', 'email', 'smsPhone', 'locale']) ||
        typeof body.contactId !== 'string' ||
        (body.email !== null && typeof body.email !== 'string') ||
        (body.smsPhone !== null && typeof body.smsPhone !== 'string') ||
        (body.locale !== null && body.locale !== 'ar' && body.locale !== 'en')) {
      return c.json({ error: 'Invalid reminder contact' }, 400);
    }
    const saved = agenda.setReminderContact(body.contactId, {
      email: body.email, smsPhone: body.smsPhone, locale: body.locale,
    });
    return saved ? c.json({ saved: true }) : c.json({ error: 'Reminder contact refused' }, 409);
  });
  app.get('/api/agenda/reminders/contacts', (c) => {
    const contactId = c.req.query('contactId') ?? '';
    if (!DIRECT_CHAT.test(contactId)) return c.json({ error: 'Invalid contact' }, 400);
    return c.json({ contact: agenda.reminderContact(contactId) });
  });
  app.post('/api/agenda/reminders/suppressions', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address', 'reason']) ||
        (body.channel !== 'email' && body.channel !== 'sms') ||
        typeof body.address !== 'string' ||
        (body.reason !== undefined && typeof body.reason !== 'string')) {
      return c.json({ error: 'Invalid suppression' }, 400);
    }
    const saved = agenda.suppressReminderAddress(body.channel, body.address, body.reason);
    return saved ? c.json({ suppressed: true }, 201) : c.json({ error: 'Suppression refused' }, 409);
  });
  app.get('/api/agenda/reminders/suppressions', (c) =>
    c.json({ suppressions: agenda.listReminderSuppressions() }));
  app.get('/api/agenda/reminders/optout-events', (c) =>
    c.json({ events: agenda.listOptoutEvents() }));
  app.delete('/api/agenda/reminders/suppressions', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address']) ||
        (body.channel !== 'email' && body.channel !== 'sms') || typeof body.address !== 'string') {
      return c.json({ error: 'Invalid suppression' }, 400);
    }
    return agenda.unsuppressReminderAddress(body.channel, body.address)
      ? c.json({ removed: true }) : c.json({ error: 'No suppression' }, 404);
  });
  app.post('/api/agenda/reminders/test', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !keys(body, ['channel', 'address']) ||
        (body.channel !== 'email' && body.channel !== 'sms' && body.channel !== 'whatsapp') ||
        typeof body.address !== 'string') {
      return c.json({ error: 'Invalid test request' }, 400);
    }
    // WhatsApp test-sends go to the owner's configured number only; the
    // agenda refuses any other address (test_send_owner_only).
    return c.json(await agenda.testReminder(body.channel, body.address));
  });
  // Booking payments (#461 remainder): owner-only via the gate above.
  // Config carries env-var names only; payment rows are the audit.
  app.put('/api/agenda/payments/config', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const result = agenda.configureBookingPayments(body);
    return result.ok
      ? c.json({ saved: true })
      : c.json({ error: 'Invalid payment config', reason: result.reason ?? 'invalid_payment_config' }, 400);
  });
  app.get('/api/agenda/payments/status', (c) => c.json(agenda.paymentStatus()));
  app.get('/api/agenda/payments', (c) => c.json({ payments: agenda.listPayments() }));
  app.post('/api/agenda/appointments/:id/payment/retry', async (c) => {
    const payment = await agenda.retryBookingPayment(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Payment retry refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/mark-paid', async (c) => {
    const payment = await agenda.markBookingPaidManual(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Payment mark refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/refund', (c) => {
    const payment = agenda.requestBookingRefund(c.req.param('id'));
    return payment ? c.json({ payment }) : c.json({ error: 'Refund request refused' }, 409);
  });
  app.post('/api/agenda/appointments/:id/payment/refund/complete', async (c) => {
    // Optional partial amount (#461 remainder): absent completes
    // everything still due; a malformed body refuses whole.
    const body: unknown = await c.req.json().catch(() => ({}));
    if (!isRecord(body) || !keys(body, ['amountMinor']) ||
        (body.amountMinor !== undefined &&
          (typeof body.amountMinor !== 'number' || !Number.isSafeInteger(body.amountMinor)))) {
      return c.json({ error: 'Invalid refund amount' }, 400);
    }
    const payment = agenda.completeBookingRefund(c.req.param('id'), body.amountMinor);
    return payment ? c.json({ payment }) : c.json({ error: 'Refund completion refused' }, 409);
  });
  registerReminderOptoutRoutes(app, agenda);
  registerBookingPaymentRoutes(app, agenda);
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

// --- booking payment webhook (#461 remainder) -------------------------------
// Public by design and outside the /api/agenda owner gate: the provider
// proves itself with the shared X-WA HMAC scheme. Body-bounded before
// parsing (FL-072), rate-limited per peer, replay-protected by event
// id; every refusal fails closed with no state change.

const PAYMENT_WEBHOOK_BODY_CAP = 16_384;

export function registerBookingPaymentRoutes(app: Hono, agenda: OwnerAgenda): void {
  const peerLimiter = new FixedWindowLimiter(120, 60_000);
  const globalLimiter = new FixedWindowLimiter(600, 60_000);

  app.post('/api/webhooks/booking-payment', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!agenda.paymentWebhookConfigured()) {
      return c.json({ error: 'payment_webhook_unconfigured' }, 503);
    }
    const peer = optoutPeer(c);
    const now = Date.now();
    for (const limiter of [peerLimiter, globalLimiter]) {
      const verdict = limiter.allow(limiter === peerLimiter ? peer : 'global', now);
      if (!verdict.ok) {
        c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
        return c.json({ error: 'rate_limited' }, 429);
      }
    }
    let rawBody: string;
    try {
      rawBody = await readRequestBodyTextWithCap(c.req.raw, PAYMENT_WEBHOOK_BODY_CAP);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'payload_too_large' }, 413);
      throw err;
    }
    const outcome = await agenda.ingestPaymentWebhook(
      c.req.header('x-wa-timestamp'), c.req.header('x-wa-signature-256'), rawBody);
    if (outcome === 'invalid_signature') return c.json({ error: 'invalid_signature' }, 401);
    if (outcome === 'malformed_payload') return c.json({ error: 'malformed_payload' }, 400);
    if (outcome === 'unconfigured') return c.json({ error: 'payment_webhook_unconfigured' }, 503);
    // Domain outcomes (confirmed, replayed, amount_mismatch, …) are
    // acknowledged: the provider has nothing to fix by resending, and
    // the event id is already recorded against replay.
    return c.json({ ok: true, outcome });
  });
}

// --- inbound opt-out surfaces (#461 remainder) --------------------------------
// Public by design and outside the /api/agenda owner gate: the SMS
// webhook proves itself with the shared X-WA HMAC scheme, the
// unsubscribe link with its signed token. Both are body-bounded before
// parsing (FL-072) and rate-limited per peer; every refusal fails closed
// with no state change and no oracle detail.

const SMS_INBOUND_BODY_CAP = 16_384;

function optoutPeer(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

function unsubscribePage(c: Context, body: { title: string; lines: string[]; form?: string }): Response {
  const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
  const html = `<!doctype html><html lang="${ar ? 'ar' : 'en'}" dir="${ar ? 'rtl' : 'ltr'}">` +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(body.title)}</title></head><body>` +
    `<h1>${escapeHtml(body.title)}</h1>` +
    body.lines.map(line => `<p>${escapeHtml(line)}</p>`).join('') +
    (body.form ?? '') +
    `</body></html>`;
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  return c.html(html);
}

export function registerReminderOptoutRoutes(app: Hono, agenda: OwnerAgenda): void {
  const smsLimiter = new FixedWindowLimiter(120, 60_000);
  const smsGlobalLimiter = new FixedWindowLimiter(600, 60_000);
  const unsubscribeLimiter = new FixedWindowLimiter(30, 60_000);

  app.post('/api/webhooks/sms-inbound', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!agenda.smsInboundConfigured()) {
      return c.json({ error: 'sms_inbound_unconfigured' }, 503);
    }
    const peer = optoutPeer(c);
    const now = Date.now();
    for (const limiter of [smsLimiter, smsGlobalLimiter]) {
      const verdict = limiter.allow(limiter === smsLimiter ? peer : 'global', now);
      if (!verdict.ok) {
        c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
        return c.json({ error: 'rate_limited' }, 429);
      }
    }
    let rawBody: string;
    try {
      rawBody = await readRequestBodyTextWithCap(c.req.raw, SMS_INBOUND_BODY_CAP);
    } catch (err) {
      if (err instanceof MediaTooLargeError) return c.json({ error: 'payload_too_large' }, 413);
      throw err;
    }
    if (!agenda.verifySmsInbound(c.req.header('x-wa-timestamp'), c.req.header('x-wa-signature-256'), rawBody)) {
      return c.json({ error: 'invalid_signature' }, 401);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'malformed_payload' }, 400);
    }
    const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed;
    if (!isRecord(data) || typeof data.from !== 'string' || data.from.length > 64 ||
        typeof data.text !== 'string' || data.text.length > 1024 ||
        (data.id !== undefined && (typeof data.id !== 'string' || data.id.length > 128))) {
      return c.json({ error: 'malformed_payload' }, 400);
    }
    const result = agenda.ingestSmsOptout({
      from: data.from, text: data.text,
      providerMessageId: typeof data.id === 'string' ? data.id : null,
    });
    // An unparseable sender is acknowledged, not retried forever: no
    // state changed, and the provider has nothing to fix by resending.
    return c.json({ ok: true, outcome: result.outcome === 'invalid_address' ? 'ignored' : result.outcome });
  });

  app.get('/unsubscribe/:token', (c) => {
    const peek = agenda.peekUnsubscribeToken(c.req.param('token'));
    const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
    if (!peek) {
      return unsubscribePage(c, {
        title: ar ? 'رابط غير صالح' : 'Invalid link',
        lines: [ar ? 'الرابط ده مش صالح أو منتهي.' : 'This link is not valid.'],
      });
    }
    // GET never mutates: mail scanners prefetch links, so the state
    // change waits for the explicit POST below.
    if (peek.suppressed) {
      return unsubscribePage(c, {
        title: ar ? 'تم إيقاف التذكيرات' : 'Reminders are off',
        lines: [ar
          ? `تذكيرات ${peek.address} متوقفة بالفعل.`
          : `Reminders for ${peek.address} are already off.`],
        form: `<form method="post" action="/unsubscribe/${escapeHtml(c.req.param('token'))}/resubscribe">` +
          `<button type="submit">${ar ? 'إعادة التفعيل' : 'Turn reminders back on'}</button></form>`,
      });
    }
    return unsubscribePage(c, {
      title: ar ? 'إيقاف تذكيرات المواعيد' : 'Stop appointment reminders',
      lines: [ar
        ? `هنوقف تذكيرات المواعيد عن ${peek.address}.`
        : `We will stop appointment reminders to ${peek.address}.`],
      form: `<form method="post" action="/unsubscribe/${escapeHtml(c.req.param('token'))}">` +
        `<button type="submit">${ar ? 'إيقاف التذكيرات' : 'Stop reminders'}</button></form>`,
    });
  });

  const applyToken = (action: 'unsubscribe' | 'resubscribe') => (c: Context) => {
    const verdict = unsubscribeLimiter.allow(optoutPeer(c), Date.now());
    if (!verdict.ok) {
      c.header('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
      return c.json({ error: 'rate_limited' }, 429);
    }
    const token = c.req.param('token') ?? '';
    const result = agenda.applyUnsubscribeToken(token, action);
    const ar = (c.req.header('accept-language') ?? '').toLowerCase().includes('ar');
    if (!result.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'invalid_token' }, 400);
    }
    if (action === 'unsubscribe') {
      return unsubscribePage(c, {
        title: ar ? 'تم إيقاف التذكيرات' : 'Reminders stopped',
        lines: [ar
          ? `مش هنبعت تذكيرات مواعيد تاني إلى ${result.address}.`
          : `We will not send appointment reminders to ${result.address} again.`],
        form: `<form method="post" action="/unsubscribe/${escapeHtml(token)}/resubscribe">` +
          `<button type="submit">${ar ? 'تراجع — إعادة التفعيل' : 'Undo — turn reminders back on'}</button></form>`,
      });
    }
    return unsubscribePage(c, {
      title: ar ? 'تمت إعادة التفعيل' : 'Reminders are back on',
      lines: [ar
        ? `تذكيرات المواعيد إلى ${result.address} شغالة تاني.`
        : `Appointment reminders to ${result.address} are on again.`],
    });
  };
  app.post('/unsubscribe/:token', applyToken('unsubscribe'));
  app.post('/unsubscribe/:token/resubscribe', applyToken('resubscribe'));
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
