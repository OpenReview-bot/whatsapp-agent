import { isRecord } from '../domain/sqlite-values';
import { isValidTimeZone } from '../domain/zoned-time';
import type { DealWriteInput } from '../sales/pipeline-store';
import type { SalesDealState } from '../sales/types';
import type { CalendarFactory } from './calendar-binding';
import type { OAuthAcquisitionDeps } from './oauth-acquisition';
import { parsePersonFilter, type PersonFilter } from './person-filter';
import type { AgendaReservation } from './reservations';
import type {
  AvailabilityRule,
  AvailabilityException,
  DayWindow,
  SlotSearchResult,
} from './slot-engine';
import type {
  AgendaDeliveryOutcome,
  AgendaOutboundMessage,
  AgendaTemplateRegistry,
  AgendaTransport,
} from './message-delivery';
import type { PublicOfferDelivery } from './public-booking';
import {
  parseReminderChannels,
  type ReminderChannels,
  type ReminderLocale,
  type SmtpSocketFactory,
} from './reminder-channels';
import type { ReminderDelivery } from './reminder-deliveries';
import type { ReminderTemplateRegistryEntry } from './reminder-template';
import { parseServicePaymentTerms, type ServicePaymentTerms } from './booking-payments';
import { id, int, keys } from './agenda-guards';
import type { DnsLookup, GuardedSender } from '../security/ssrf-guard';
import type { InteractivePayload } from '../domain/interactive-message';

/** Ports, inputs, results and schedule validators of the owner agenda. */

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

export const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
export const EMPTY = { status: 'no_hours_published', slots: [] };
/** Fresh provider reads for hold/confirm must complete inside this budget. */
export const CALENDAR_DEADLINE_MS = 3_000;
/** A provider snapshot older than this at transaction time is unverified. */
export const CALENDAR_FRESH_MS = 30_000;
export const MAX_SYNC_ATTEMPTS = 5;
export const MAX_EXTERNAL_BUSY = 250;
/** Template hold reasons (#461 remainder): held rows carrying one re-plan per tick. */

export type ScheduleInput = Omit<AvailabilityRule, 'id' | 'brandId'> & {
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


/** Appointment start in the schedule zone, for message text and templates. */
export function formatAgendaStart(startMs: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, weekday: 'long', day: 'numeric', month: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(startMs));
}



export function window(value: unknown): value is DayWindow {
  return isRecord(value) && keys(value, ['start', 'end']) && typeof value.start === 'string' &&
    typeof value.end === 'string' && CLOCK.test(value.start) && CLOCK.test(value.end) && value.start < value.end;
}

export function exception(value: unknown): value is AvailabilityException {
  if (!isRecord(value) || !keys(value, ['dateKey', 'kind', 'start', 'end']) ||
      typeof value.dateKey !== 'string' || !DATE_KEY.test(value.dateKey)) return false;
  if (value.kind === 'block' && value.start === undefined && value.end === undefined) return true;
  return (value.kind === 'block' || value.kind === 'extra') &&
    window({ start: value.start, end: value.end });
}

export function weekly(value: unknown): value is Record<number, DayWindow[]> {
  return isRecord(value) && Object.entries(value).every(([d, windows]) =>
    /^[0-6]$/.test(d) && Array.isArray(windows) && windows.length <= 10 && windows.every(window));
}

export function schedule(value: unknown): ScheduleInput | null {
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
