import { ApiError } from './client';
import { record, type ResponseContract } from './response-contracts';

// #461: agenda API client. All mutations go through the verified server
// paths; a 503 calendar_unverified surfaces as ApiError with that code so
// the UI can say "owner confirms" instead of pretending the slot is free.

export interface AgendaPersonFilterDto {
  enabled: boolean;
  persons: string[];
}

export interface AgendaReminderChannelsDto {
  leadMinutes: number[];
  email: boolean;
  sms: boolean;
  /** WhatsApp reminder via the unified ledger; absent in pre-unification payloads means on. */
  whatsapp?: boolean;
}

/** Parse the lead-minutes text field ("1440, 60") into the wire list (server re-validates). */
export function reminderLeadsFromText(text: string): number[] {
  return text.split(/[\s,;]+/u).map(entry => entry.trim()).filter(entry => entry.length > 0)
    .map(entry => Number(entry)).filter(entry => Number.isSafeInteger(entry));
}

export interface AgendaReminderTransportsDto {
  smtp: {
    hostEnv: string; portEnv: string | null; secure: 'tls' | 'starttls' | 'plain';
    userEnv: string | null; passEnv: string | null; fromEnv: string;
  } | null;
  smsWebhook: { urlEnv: string; secretEnv: string } | null;
  optout: {
    smsSecretEnv: string | null; emailSecretEnv: string | null; publicBaseUrlEnv: string | null;
  } | null;
  /** Approved Meta template for out-of-window WhatsApp reminders (#461 remainder). */
  whatsappTemplate?: {
    name: string; languageCode: string;
    bindings: Array<'name' | 'service' | 'provider' | 'start' | 'link' | 'minutes_left'>;
  } | null;
  /** The owner's own WhatsApp number: the only WhatsApp test-send target. */
  whatsappTestNumber?: string | null;
}

export interface AgendaReminderStatusDto {
  transports: AgendaReminderTransportsDto;
  whatsappConfigured?: boolean;
  whatsappTransportKind?: 'baileys' | 'meta-cloud' | null;
  whatsappTemplateConfigured?: boolean;
  whatsappTemplateSendable?: boolean;
  whatsappTestNumberConfigured?: boolean;
  emailConfigured: boolean;
  smsConfigured: boolean;
  deliveryCounts: Record<string, number>;
  suppressions: number;
  optout: {
    smsInboundConfigured: boolean;
    emailUnsubscribeConfigured: boolean;
    events: number;
  };
}

export type AgendaReminderDeliveryState =
  | 'pending' | 'sent' | 'failed' | 'dead' | 'suppressed'
  | 'unconfigured' | 'no_address' | 'skipped_cancelled' | 'missed'
  | 'uncertain' | 'held';

export interface AgendaReminderDeliveryDto {
  id: string;
  reservationId: string;
  contactId: string;
  channel: 'email' | 'sms' | 'whatsapp';
  leadMinutes: number;
  startMs: number;
  address: string | null;
  state: AgendaReminderDeliveryState;
  attempts: number;
  nextAttemptMs: number | null;
  lastError: string | null;
  /** SendLedger link for WhatsApp rows (#461 unification). */
  sendIntentId?: string | null;
  sendRevision?: number | null;
  sendState?: string | null;
  nativeMessageId?: string | null;
  /** One honest state across both ledgers (sending/sent/uncertain/…). */
  unifiedState?: string;
  /** 'test' rows are owner test-sends, never customer reminders. */
  kind?: 'reminder' | 'test';
  /** WhatsApp route the last attempt took (text vs template). */
  sendRoute?: 'text' | 'template' | null;
}

export type AgendaSuppressionSource = 'owner' | 'sms_webhook' | 'email_unsubscribe';

export interface AgendaReminderSuppressionDto {
  channel: 'email' | 'sms';
  address: string;
  reason: string | null;
  source: AgendaSuppressionSource;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AgendaReminderOptoutEventDto {
  id: string;
  channel: 'email' | 'sms';
  address: string;
  action: 'suppressed' | 'unsuppressed' | 'ignored';
  source: AgendaSuppressionSource;
  keyword: string | null;
  providerMessageId: string | null;
  createdAtMs: number;
}

/** Parse the persons textarea into the wire list (server re-validates). */
export function personFilterPersonsFromText(text: string): string[] {
  return text.split(/[\n,;]+/u).map(entry => entry.trim()).filter(entry => entry.length > 0);
}

export interface AgendaScheduleDto {
  serviceId: string;
  providerId: string;
  durationMin: number;
  timeZone: string;
  weekly: Record<string, Array<{ start: string; end: string }>>;
  exceptions: Array<{ dateKey: string; kind: 'block' | 'extra'; start?: string; end?: string }>;
  slotStepMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minLeadMin: number;
  horizonDays: number;
  /** Person-filter override for this service; null inherits the binding filter. */
  personFilter: AgendaPersonFilterDto | null;
  /** Optional email/SMS reminder channels; null = WhatsApp reminder only. */
  reminderChannels: AgendaReminderChannelsDto | null;
  /** Optional booking payment terms; null = no charge. */
  payment: AgendaServicePaymentDto | null;
}

export type AgendaDepositPolicyDto =
  | { kind: 'amount'; amountMinor: number; balanceDueHoursBefore?: number }
  | { kind: 'percent'; percent: number; balanceDueHoursBefore?: number };

export interface AgendaServicePaymentDto {
  amountMinor: number;
  currency: string;
  /** Deposit split (#461 remainder); null = full-amount payment. */
  deposit: AgendaDepositPolicyDto | null;
}

/** Payment slot config by env-var name only (values never returned). */
export interface AgendaPaymentConfigDto {
  checkoutEndpointEnv: string;
  apiSecretEnv: string;
  webhookSecretEnv: string;
}

export type AgendaPaymentState =
  | 'pending' | 'paid' | 'paid_manual' | 'failed'
  | 'expired' | 'voided' | 'refund_pending' | 'refunded'
  | 'deposit_paid' | 'balance_pending' | 'balance_overdue' | 'partially_refunded';

export interface AgendaPaymentDto {
  id: string;
  reservationId: string;
  contactId: string;
  serviceId: string;
  providerId: string;
  amountMinor: number;
  currency: string;
  state: AgendaPaymentState;
  checkoutUrl: string | null;
  providerRef: string | null;
  attempts: number;
  lastError: string | null;
  paidAtMs: number | null;
  depositMinor: number | null;
  balanceMinor: number;
  depositPaidAtMs: number | null;
  balanceCheckoutUrl: string | null;
  balanceProviderRef: string | null;
  balanceAttempts: number;
  balanceLastError: string | null;
  balanceDueAtMs: number | null;
  refundedMinor: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AgendaPaymentStatusDto {
  config: AgendaPaymentConfigDto | null;
  configured: boolean;
  checkoutResolvable: boolean;
  webhookConfigured: boolean;
  servicesWithTerms: number;
  counts: Record<AgendaPaymentState, number>;
}

/** Payment view riding an appointment; state 'payment_pending' while unpaid. */
export interface AgendaAppointmentPaymentDto {
  state: string;
  checkoutUrl: string | null;
  amountMinor: number;
  currency: string;
  expiresAtMs: number | null;
  lastError: string | null;
  depositMinor: number | null;
  balanceMinor: number;
  balanceCheckoutUrl: string | null;
  balanceDueAtMs: number | null;
  paidMinor: number;
  refundedMinor: number;
  refundDueMinor: number;
}

export interface AgendaSlotDto {
  startMs: number;
  endMs: number;
  providerId: string;
  timeZone: string;
}

export interface AgendaSlotsDto {
  status: 'ok' | 'no_hours_published' | 'no_slots' | 'sync_stale';
  slots: AgendaSlotDto[];
  timeZone: string | null;
  calendar: 'none' | 'verified' | 'stale';
  /** Effective person filter the external busy data was read under. */
  personFilter: AgendaPersonFilterDto;
}

export type AgendaAppointmentStatus = 'held' | 'confirmed' | 'cancelled' | 'expired' | 'attended' | 'no_show';

export interface AgendaAppointmentDto {
  id: string;
  brandId: string;
  providerId: string;
  serviceId: string;
  contactId: string;
  startMs: number;
  endMs: number;
  status: AgendaAppointmentStatus;
  syncState: 'none' | 'synced' | 'write_failed' | 'move_failed' | 'delete_failed';
  externalEventId: string | null;
  syncAttempts: number;
  outcomeAtMs: number | null;
  meetingState: 'none' | 'created' | 'unavailable' | 'failed';
  meetingUrl: string | null;
  /** Payment view for priced services; null/absent when unpriced. */
  payment?: AgendaAppointmentPaymentDto | null;
}

export interface AgendaWaitlistEntryDto {
  id: string;
  serviceId: string;
  providerId: string;
  contactId: string;
  earliestMs: number;
  latestMs: number;
  urgency: number;
  status: 'waiting' | 'offered' | 'accepted' | 'expired' | 'left';
  offerAppointmentId: string | null;
  offerExpiresAtMs: number | null;
  offersMissed: number;
  createdAtMs: number;
  deliveryState: string | null;
  deliveryRoute: string | null;
  holdReason: string | null;
}

export interface AgendaBindingDto {
  providerId: string;
  kind: 'google' | 'microsoft';
  calendarId: string;
  tokenEnv: string;
  writeEnabled: boolean;
  meetingEnabled: boolean;
  refreshTokenEnv: string | null;
  clientIdEnv: string | null;
  clientSecretEnv: string | null;
  microsoftTenant: string | null;
  personFilter: AgendaPersonFilterDto;
  updatedAtMs: number;
}

export interface AgendaBindingHealthDto {
  providerId: string;
  kind: 'google' | 'microsoft';
  mode: 'static' | 'oauth_refresh';
  state: 'ok' | 'missing' | 'revoked' | 'transient_error';
  expiresAtMs: number | null;
  refreshRotated: boolean;
  tenant: string | null;
  detail: string;
}

export interface AgendaOAuthStartDto {
  authorizeUrl: string;
  expiresAtMs: number;
  tenant: string | null;
}

export interface AgendaOAuthResultDto {
  providerId: string;
  kind: 'google' | 'microsoft';
  tenant: string | null;
  refreshTokenEnv: string;
  /** Shown exactly once; the server never persists it. */
  refreshToken: string;
  health: AgendaBindingHealthDto;
}

export interface AgendaPublicPageDto {
  slug: string;
  serviceId: string;
  providerId: string;
  title: string;
  description: string;
  enabled: boolean;
  path: string;
}

export interface AgendaPublicBookingDto {
  appointmentId: string;
  slug: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: string;
  startMs: number;
  endMs: number;
  meetingUrl: string | null;
  createdAtMs: number;
}

export interface AgendaPublicWaitlistDto {
  entryId: string;
  slug: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: string;
  urgency: number;
  earliestMs: number;
  latestMs: number;
  offerStartMs: number | null;
  offerExpiresAtMs: number | null;
  offersMissed: number;
  createdAtMs: number;
  deliveryState: string | null;
  deliveryRoute: string | null;
  holdReason: string | null;
}

export interface AgendaStatusDto {
  brandId: string;
  bindings: AgendaBindingDto[];
  schedules: Array<{
    serviceId: string; providerId: string; durationMin: number; timeZone: string;
    personFilter: AgendaPersonFilterDto | null;
    reminderChannels: AgendaReminderChannelsDto | null;
    payment: AgendaServicePaymentDto | null;
  }>;
  reminders: AgendaReminderStatusDto;
  payments: AgendaPaymentStatusDto;
  counts: {
    held: number; confirmed: number; attended: number; noShows: number;
    waitlistWaiting: number; waitlistOffered: number; syncPending: number;
    remindersPending: number; remindersHeld: number; offersHeld: number; failed: number;
  };
}

export interface AgendaTemplateDto {
  name: string;
  language: string;
  variables: string[];
}

export interface AgendaConsentAliasDto {
  jid: string;
  state: 'active' | 'revoked';
  consentedAtMs: number;
  revokedAtMs: number | null;
}

export interface AgendaBookingOfferDto {
  id: string;
  chatId: string;
  serviceId: string;
  providerId: string;
  mode: 'book' | 'reschedule';
  appointmentId: string | null;
  claimedStartMs: number | null;
  slots: Array<{ startMs: number; endMs: number }>;
  state: 'offered' | 'held' | 'confirmed' | 'lapsed' | 'superseded' | 'cancelled';
  expiresMs: number;
  createdAtMs: number;
}

export interface AgendaMessageSettingsDto {
  offerTemplate: AgendaTemplateDto | null;
}

const isRecordOf = (value: unknown): value is Record<string, unknown> => record(value);

async function agendaJson<T>(path: string, matches: ResponseContract<T>, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { credentials: 'include', cache: 'no-store', ...init, headers });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const base = isRecordOf(body) && typeof body.error === 'string' ? body.error : `Agenda request failed (${res.status})`;
    const detail = isRecordOf(body) && Array.isArray(body.errors)
      ? body.errors.filter((e): e is string => typeof e === 'string').join('; ')
      : '';
    throw new ApiError(detail ? `${base}: ${detail}` : base, res.status);
  }
  if (!matches(body)) throw new ApiError('Invalid agenda JSON response', res.status);
  return body;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export const agendaApi = {
  status: () => agendaJson<AgendaStatusDto>('/api/agenda/status',
    (v): v is AgendaStatusDto => isRecordOf(v) && Array.isArray(v.bindings) && isRecordOf(v.counts)),
  schedules: () => agendaJson<{ schedules: AgendaScheduleDto[] }>('/api/agenda/schedules',
    (v): v is { schedules: AgendaScheduleDto[] } => isRecordOf(v) && Array.isArray(v.schedules)),
  slots: (serviceId: string, providerId: string, fromMs: number, toMs: number) =>
    agendaJson<AgendaSlotsDto>('/api/agenda/slots',
      (v): v is AgendaSlotsDto => isRecordOf(v) && Array.isArray(v.slots) && typeof v.status === 'string',
      post({ serviceId, providerId, fromMs, toMs })),
  appointments: (fromMs: number, toMs: number) =>
    agendaJson<{ appointments: AgendaAppointmentDto[] }>(
      `/api/agenda/appointments?fromMs=${fromMs}&toMs=${toMs}`,
      (v): v is { appointments: AgendaAppointmentDto[] } => isRecordOf(v) && Array.isArray(v.appointments)),
  hold: (serviceId: string, providerId: string, contactId: string, startMs: number) =>
    agendaJson<{ appointment: AgendaAppointmentDto; payment?: AgendaAppointmentPaymentDto }>('/api/agenda/hold',
      (v): v is { appointment: AgendaAppointmentDto; payment?: AgendaAppointmentPaymentDto } =>
        isRecordOf(v) && isRecordOf(v.appointment),
      post({ serviceId, providerId, contactId, startMs })),
  confirm: (id: string) =>
    agendaJson<{ appointment: AgendaAppointmentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/confirm`,
      (v): v is { appointment: AgendaAppointmentDto } => isRecordOf(v) && isRecordOf(v.appointment), post({})),
  cancel: (id: string) =>
    agendaJson<{ appointment: AgendaAppointmentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/cancel`,
      (v): v is { appointment: AgendaAppointmentDto } => isRecordOf(v) && isRecordOf(v.appointment), post({})),
  reschedule: (id: string, startMs: number) =>
    agendaJson<{ appointment: AgendaAppointmentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/reschedule`,
      (v): v is { appointment: AgendaAppointmentDto } => isRecordOf(v) && isRecordOf(v.appointment), post({ startMs })),
  outcome: (id: string, outcome: 'attended' | 'no_show') =>
    agendaJson<{ appointment: AgendaAppointmentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/outcome`,
      (v): v is { appointment: AgendaAppointmentDto } => isRecordOf(v) && isRecordOf(v.appointment), post({ outcome })),
  waitlist: () =>
    agendaJson<{ entries: AgendaWaitlistEntryDto[] }>('/api/agenda/waitlist',
      (v): v is { entries: AgendaWaitlistEntryDto[] } => isRecordOf(v) && Array.isArray(v.entries)),
  joinWaitlist: (input: {
    serviceId: string; providerId: string; contactId: string;
    earliestMs: number; latestMs: number; urgency: number; consent: boolean;
  }) =>
    agendaJson<{ entry: AgendaWaitlistEntryDto }>('/api/agenda/waitlist',
      (v): v is { entry: AgendaWaitlistEntryDto } => isRecordOf(v) && isRecordOf(v.entry), post(input)),
  leaveWaitlist: (id: string) =>
    agendaJson<{ left: boolean }>(`/api/agenda/waitlist/${encodeURIComponent(id)}/leave`,
      (v): v is { left: boolean } => isRecordOf(v) && v.left === true, post({})),
  calendarHealth: () =>
    agendaJson<{ health: AgendaBindingHealthDto[] }>('/api/agenda/calendar/health',
      (v): v is { health: AgendaBindingHealthDto[] } => isRecordOf(v) && Array.isArray(v.health)),
  messageSettings: () =>
    agendaJson<{ settings: AgendaMessageSettingsDto }>('/api/agenda/message-settings',
      (v): v is { settings: AgendaMessageSettingsDto } => isRecordOf(v) && isRecordOf(v.settings)),
  saveMessageSettings: (settings: AgendaMessageSettingsDto) =>
    agendaJson<{ saved: boolean; settings: AgendaMessageSettingsDto }>('/api/agenda/message-settings',
      (v): v is { saved: boolean; settings: AgendaMessageSettingsDto } =>
        isRecordOf(v) && v.saved === true && isRecordOf(v.settings),
      { method: 'PUT', body: JSON.stringify(settings) }),
  consentAliases: () =>
    agendaJson<{ aliases: AgendaConsentAliasDto[] }>('/api/agenda/consent-aliases',
      (v): v is { aliases: AgendaConsentAliasDto[] } => isRecordOf(v) && Array.isArray(v.aliases)),
  revokeConsentAlias: (jid: string) =>
    agendaJson<{ revoked: boolean }>('/api/agenda/consent-aliases/revoke',
      (v): v is { revoked: boolean } => isRecordOf(v) && typeof v.revoked === 'boolean',
      post({ jid })),
  bookingOffers: () =>
    agendaJson<{ offers: AgendaBookingOfferDto[] }>('/api/agenda/booking-offers',
      (v): v is { offers: AgendaBookingOfferDto[] } => isRecordOf(v) && Array.isArray(v.offers)),
  sendBookingOffer: (input: { chatId: string; serviceId: string; providerId: string; locale: 'ar' | 'en' }) =>
    agendaJson<{ offer: AgendaBookingOfferDto; delivered: boolean }>('/api/agenda/booking-offers',
      (v): v is { offer: AgendaBookingOfferDto; delivered: boolean } =>
        isRecordOf(v) && isRecordOf(v.offer) && typeof v.delivered === 'boolean',
      post(input)),
  saveBinding: (binding: {
    providerId: string; kind: 'google' | 'microsoft'; calendarId: string; tokenEnv: string;
    writeEnabled: boolean; meetingEnabled: boolean;
    refreshTokenEnv: string | null; clientIdEnv: string | null; clientSecretEnv: string | null;
    microsoftTenant: string | null;
    personFilter: AgendaPersonFilterDto;
  }) =>
    agendaJson<{ saved: boolean }>('/api/agenda/calendar',
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true,
      { method: 'PUT', body: JSON.stringify(binding) }),
  removeBinding: (providerId: string) =>
    agendaJson<{ removed: boolean }>(`/api/agenda/calendar?providerId=${encodeURIComponent(providerId)}`,
      (v): v is { removed: boolean } => isRecordOf(v) && v.removed === true, { method: 'DELETE' }),
  oauthStart: (providerId: string, redirectUri: string) =>
    agendaJson<AgendaOAuthStartDto>('/api/agenda/calendar/oauth/start',
      (v): v is AgendaOAuthStartDto => isRecordOf(v) && typeof v.authorizeUrl === 'string',
      post({ providerId, redirectUri })),
  oauthComplete: (input: { state: string; code?: string; error?: string }) =>
    agendaJson<AgendaOAuthResultDto>('/api/agenda/calendar/oauth/complete',
      (v): v is AgendaOAuthResultDto => isRecordOf(v) && typeof v.refreshToken === 'string' && isRecordOf(v.health),
      post(input)),
  saveSchedule: (schedule: AgendaScheduleDto) =>
    agendaJson<{ saved: boolean }>('/api/agenda/schedule',
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true,
      { method: 'PUT', body: JSON.stringify(schedule) }),
  reminderStatus: () =>
    agendaJson<AgendaReminderStatusDto>('/api/agenda/reminders/status',
      (v): v is AgendaReminderStatusDto => isRecordOf(v) && isRecordOf(v.transports) && isRecordOf(v.deliveryCounts)),
  saveReminderTransports: (transports: AgendaReminderTransportsDto) =>
    agendaJson<{ saved: boolean }>('/api/agenda/reminders/transports',
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true,
      { method: 'PUT', body: JSON.stringify(transports) }),
  reminderDeliveries: () =>
    agendaJson<{ deliveries: AgendaReminderDeliveryDto[] }>('/api/agenda/reminders/deliveries',
      (v): v is { deliveries: AgendaReminderDeliveryDto[] } => isRecordOf(v) && Array.isArray(v.deliveries)),
  reminderSuppressions: () =>
    agendaJson<{ suppressions: AgendaReminderSuppressionDto[] }>('/api/agenda/reminders/suppressions',
      (v): v is { suppressions: AgendaReminderSuppressionDto[] } => isRecordOf(v) && Array.isArray(v.suppressions)),
  reminderOptoutEvents: () =>
    agendaJson<{ events: AgendaReminderOptoutEventDto[] }>('/api/agenda/reminders/optout-events',
      (v): v is { events: AgendaReminderOptoutEventDto[] } => isRecordOf(v) && Array.isArray(v.events)),
  suppressReminder: (channel: 'email' | 'sms', address: string, reason?: string) =>
    agendaJson<{ suppressed: boolean }>('/api/agenda/reminders/suppressions',
      (v): v is { suppressed: boolean } => isRecordOf(v) && v.suppressed === true,
      post({ channel, address, ...(reason ? { reason } : {}) })),
  unsuppressReminder: (channel: 'email' | 'sms', address: string) =>
    agendaJson<{ removed: boolean }>('/api/agenda/reminders/suppressions',
      (v): v is { removed: boolean } => isRecordOf(v) && v.removed === true,
      { method: 'DELETE', body: JSON.stringify({ channel, address }) }),
  testReminder: (channel: 'email' | 'sms' | 'whatsapp', address: string) =>
    agendaJson<{ sent: boolean; code: string }>('/api/agenda/reminders/test',
      (v): v is { sent: boolean; code: string } => isRecordOf(v) && typeof v.sent === 'boolean',
      post({ channel, address })),
  paymentStatus: () =>
    agendaJson<AgendaPaymentStatusDto>('/api/agenda/payments/status',
      (v): v is AgendaPaymentStatusDto => isRecordOf(v) && isRecordOf(v.counts) && typeof v.configured === 'boolean'),
  savePaymentConfig: (config: AgendaPaymentConfigDto | null) =>
    agendaJson<{ saved: boolean }>('/api/agenda/payments/config',
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true,
      { method: 'PUT', body: JSON.stringify(config) }),
  payments: () =>
    agendaJson<{ payments: AgendaPaymentDto[] }>('/api/agenda/payments',
      (v): v is { payments: AgendaPaymentDto[] } => isRecordOf(v) && Array.isArray(v.payments)),
  retryPayment: (id: string) =>
    agendaJson<{ payment: AgendaPaymentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/payment/retry`,
      (v): v is { payment: AgendaPaymentDto } => isRecordOf(v) && isRecordOf(v.payment), post({})),
  markPaymentPaid: (id: string) =>
    agendaJson<{ payment: AgendaPaymentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/payment/mark-paid`,
      (v): v is { payment: AgendaPaymentDto } => isRecordOf(v) && isRecordOf(v.payment), post({})),
  requestRefund: (id: string) =>
    agendaJson<{ payment: AgendaPaymentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/payment/refund`,
      (v): v is { payment: AgendaPaymentDto } => isRecordOf(v) && isRecordOf(v.payment), post({})),
  completeRefund: (id: string, amountMinor?: number) =>
    agendaJson<{ payment: AgendaPaymentDto }>(`/api/agenda/appointments/${encodeURIComponent(id)}/payment/refund/complete`,
      (v): v is { payment: AgendaPaymentDto } => isRecordOf(v) && isRecordOf(v.payment),
      post(amountMinor === undefined ? {} : { amountMinor })),
  publicPages: () => agendaJson<{ pages: AgendaPublicPageDto[] }>('/api/agenda/public-pages',
    (v): v is { pages: AgendaPublicPageDto[] } => isRecordOf(v) && Array.isArray(v.pages)),
  savePublicPage: (page: Omit<AgendaPublicPageDto, 'path'>) =>
    agendaJson<{ saved: boolean }>('/api/agenda/public-pages',
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true,
      { method: 'PUT', body: JSON.stringify(page) }),
  removePublicPage: (slug: string) =>
    agendaJson<{ removed: boolean }>(`/api/agenda/public-pages/${encodeURIComponent(slug)}`,
      (v): v is { removed: boolean } => isRecordOf(v) && v.removed === true, { method: 'DELETE' }),
  publicBookings: () => agendaJson<{ bookings: AgendaPublicBookingDto[] }>('/api/agenda/public-bookings',
    (v): v is { bookings: AgendaPublicBookingDto[] } => isRecordOf(v) && Array.isArray(v.bookings)),
  revokePublicToken: (appointmentId: string) =>
    agendaJson<{ revoked: boolean }>(`/api/agenda/public-bookings/${encodeURIComponent(appointmentId)}/revoke-token`,
      (v): v is { revoked: boolean } => isRecordOf(v) && v.revoked === true, post({})),
  publicWaitlist: () => agendaJson<{ entries: AgendaPublicWaitlistDto[] }>('/api/agenda/public-waitlist',
    (v): v is { entries: AgendaPublicWaitlistDto[] } => isRecordOf(v) && Array.isArray(v.entries)),
  removePublicWaitlist: (entryId: string) =>
    agendaJson<{ left: boolean }>(`/api/agenda/public-waitlist/${encodeURIComponent(entryId)}/leave`,
      (v): v is { left: boolean } => isRecordOf(v) && v.left === true, post({})),
  setPublicWaitlistUrgency: (entryId: string, urgency: number) =>
    agendaJson<{ saved: boolean }>(`/api/agenda/public-waitlist/${encodeURIComponent(entryId)}/urgency`,
      (v): v is { saved: boolean } => isRecordOf(v) && v.saved === true, post({ urgency })),
  revokePublicWaitlistToken: (entryId: string) =>
    agendaJson<{ revoked: boolean }>(`/api/agenda/public-waitlist/${encodeURIComponent(entryId)}/revoke-token`,
      (v): v is { revoked: boolean } => isRecordOf(v) && v.revoked === true, post({})),
};
