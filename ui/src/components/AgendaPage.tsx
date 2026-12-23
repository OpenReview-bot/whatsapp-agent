import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock, CalendarDays, ChevronLeft, ChevronRight, KeyRound, RefreshCw,
} from 'lucide-react';
import {
  agendaApi,
  personFilterPersonsFromText,
  type AgendaAppointmentDto,
  type AgendaBindingDto,
  type AgendaBindingHealthDto,
  type AgendaOAuthResultDto,
  type AgendaPersonFilterDto,
  type AgendaReminderDeliveryDto,
  type AgendaReminderOptoutEventDto,
  type AgendaReminderStatusDto,
  type AgendaReminderSuppressionDto,
  type AgendaPaymentDto,
  type AgendaPaymentStatusDto,
  type AgendaScheduleDto,
  type AgendaSlotDto,
  type AgendaStatusDto,
  type AgendaPublicBookingDto,
  type AgendaPublicPageDto,
  type AgendaPublicWaitlistDto,
  type AgendaWaitlistEntryDto,
  type AgendaMessageSettingsDto,
  type AgendaConsentAliasDto,
  type AgendaBookingOfferDto,
} from '../api/agenda';
import { ApiError } from '../api/client';
import { useLocale } from '../locale-context';
import { DAY_MS, dateKeyInZone, mondayOf, shiftDateKey } from './agenda-dates';
import { AgendaWeekGrid } from './AgendaWeekGrid';
import { BookingPaymentsPanel } from './BookingPaymentsPanel';
import { ReminderChannelsPanel } from './ReminderChannelsPanel';
import {
  AgendaBookingOffersPanel,
  AgendaConsentAliasesPanel,
  AgendaMessageSettingsPanel,
} from './AgendaMessagePanels';
import {
  AgendaDeliveryBadge,
  type MicrosoftTenantChoice,
  MicrosoftTenantPicker,
  OAuthTokenOncePanel,
  PersonFilterFields,
} from './AgendaIntegrationPanels';
export {
  AgendaDeliveryBadge,
  MicrosoftTenantPicker,
  OAuthTokenOncePanel,
  PersonFilterFields,
} from './AgendaIntegrationPanels';
export type { MicrosoftTenantChoice } from './AgendaIntegrationPanels';
export {
  AgendaBookingOffersPanel,
  AgendaConsentAliasesPanel,
  AgendaMessageSettingsPanel,
} from './AgendaMessagePanels';
export { AgendaWeekGrid, type AgendaWeekGridProps } from './AgendaWeekGrid';
export { BookingPaymentsPanel } from './BookingPaymentsPanel';
export { ReminderChannelsPanel } from './ReminderChannelsPanel';

export function AgendaPage({ onClose, initialContactId = '' }: { onClose: () => void; initialContactId?: string }) {
  const { tr, language } = useLocale();
  const [status, setStatus] = useState<AgendaStatusDto | null>(null);
  const [schedules, setSchedules] = useState<AgendaScheduleDto[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [weekStartKey, setWeekStartKey] = useState<string>('');
  const [slots, setSlots] = useState<AgendaSlotDto[]>([]);
  const [slotsStatus, setSlotsStatus] = useState('ok');
  const [calendarState, setCalendarState] = useState<'none' | 'verified' | 'stale'>('none');
  const [appointments, setAppointments] = useState<AgendaAppointmentDto[]>([]);
  const [waitlist, setWaitlist] = useState<AgendaWaitlistEntryDto[]>([]);
  const [contactId, setContactId] = useState(initialContactId);
  const [consent, setConsent] = useState(false);
  const [urgency, setUrgency] = useState(0);
  const [bindingForm, setBindingForm] = useState({
    kind: 'google' as 'google' | 'microsoft', calendarId: '', tokenEnv: '', writeEnabled: true,
    meetingEnabled: false, refreshTokenEnv: '', clientIdEnv: '', clientSecretEnv: '',
    tenantChoice: 'common' as MicrosoftTenantChoice, tenantGuid: '',
    personFilterEnabled: false, personFilterPersons: '',
  });
  const [slotsPersonFilter, setSlotsPersonFilter] = useState<AgendaPersonFilterDto>({ enabled: false, persons: [] });
  const [bindingHealth, setBindingHealth] = useState<AgendaBindingHealthDto[]>([]);
  const [reminderStatus, setReminderStatus] = useState<AgendaReminderStatusDto | null>(null);
  const [reminderDeliveries, setReminderDeliveries] = useState<AgendaReminderDeliveryDto[]>([]);
  const [reminderSuppressions, setReminderSuppressions] = useState<AgendaReminderSuppressionDto[]>([]);
  const [reminderOptoutEvents, setReminderOptoutEvents] = useState<AgendaReminderOptoutEventDto[]>([]);
  const [paymentStatus, setPaymentStatus] = useState<AgendaPaymentStatusDto | null>(null);
  const [payments, setPayments] = useState<AgendaPaymentDto[]>([]);
  const [oauthResult, setOauthResult] = useState<AgendaOAuthResultDto | null>(null);
  const [publicPages, setPublicPages] = useState<AgendaPublicPageDto[]>([]);
  const [publicBookings, setPublicBookings] = useState<AgendaPublicBookingDto[]>([]);
  const [publicWaitlist, setPublicWaitlist] = useState<AgendaPublicWaitlistDto[]>([]);
  const [messageSettings, setMessageSettings] = useState<AgendaMessageSettingsDto | null>(null);
  const [consentAliases, setConsentAliases] = useState<AgendaConsentAliasDto[]>([]);
  const [bookingOffers, setBookingOffers] = useState<AgendaBookingOfferDto[]>([]);
  const [pageForm, setPageForm] = useState({ slug: '', title: '', description: '', enabled: false });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);

  const schedule = useMemo(
    () => schedules.find(s => `${s.serviceId}:${s.providerId}` === selected) ?? schedules[0],
    [schedules, selected]);

  const describeError = useCallback((err: unknown): string => {
    if (err instanceof ApiError && err.message === 'calendar_unverified') {
      return tr('تعذّر التحقق من التقويم الخارجي — يحتاج الحجز تأكيد المالك يدويًا.',
        'Calendar availability could not be verified — this booking needs manual owner confirmation.');
    }
    if (err instanceof ApiError && err.message === 'payment_pending') {
      return tr('الحجز بانتظار الدفع — لن يتأكد حتى يصل تأكيد الدفع أو تعلّمه كمدفوع.',
        'This booking is payment_pending — it confirms when the payment verifies or you mark it paid.');
    }
    return err instanceof Error ? err.message : tr('حدث خطأ غير متوقع', 'Unexpected error');
  }, [tr]);

  const loadWeek = useCallback(async (active: AgendaScheduleDto, weekKey: string) => {
    const fromMs = Date.parse(`${weekKey}T00:00:00Z`) - 2 * DAY_MS;
    const toMs = fromMs + 11 * DAY_MS;
    const [slotsResult, appointmentsResult, waitlistResult, pagesResult, bookingsResult, publicWaitlistResult] = await Promise.all([
      agendaApi.slots(active.serviceId, active.providerId, fromMs, Math.min(toMs, fromMs + 7 * DAY_MS)),
      agendaApi.appointments(fromMs, toMs),
      agendaApi.waitlist(),
      agendaApi.publicPages(),
      agendaApi.publicBookings(),
      agendaApi.publicWaitlist(),
    ]);
    setPublicPages(pagesResult.pages);
    setPublicBookings(bookingsResult.bookings);
    setPublicWaitlist(publicWaitlistResult.entries);
    setSlots(slotsResult.slots);
    setSlotsStatus(slotsResult.status);
    setCalendarState(slotsResult.calendar);
    setSlotsPersonFilter(slotsResult.personFilter ?? { enabled: false, persons: [] });
    setAppointments(appointmentsResult.appointments.filter(a => a.providerId === active.providerId));
    setWaitlist(waitlistResult.entries);
  }, []);

  const loadReminders = useCallback(async () => {
    const [statusResult, deliveriesResult, suppressionsResult, eventsResult] = await Promise.all([
      agendaApi.reminderStatus(), agendaApi.reminderDeliveries(), agendaApi.reminderSuppressions(),
      agendaApi.reminderOptoutEvents(),
    ]);
    setReminderStatus(statusResult);
    setReminderDeliveries(deliveriesResult.deliveries);
    setReminderSuppressions(suppressionsResult.suppressions);
    setReminderOptoutEvents(eventsResult.events);
  }, []);

  const loadPayments = useCallback(async () => {
    const [statusResult, paymentsResult] = await Promise.all([
      agendaApi.paymentStatus(), agendaApi.payments(),
    ]);
    setPaymentStatus(statusResult);
    setPayments(paymentsResult.payments);
  }, []);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [statusResult, schedulesResult, settingsResult, aliasesResult, offersResult] = await Promise.all([
          agendaApi.status(), agendaApi.schedules(), agendaApi.messageSettings(), agendaApi.consentAliases(),
          agendaApi.bookingOffers(),
        ]);
        if (!active) return;
        setStatus(statusResult);
        setMessageSettings(settingsResult.settings);
        setConsentAliases(aliasesResult.aliases);
        setBookingOffers(offersResult.offers);
        setSchedules(schedulesResult.schedules);
        const first = schedulesResult.schedules[0];
        if (first) {
          setSelected(`${first.serviceId}:${first.providerId}`);
          const weekKey = mondayOf(dateKeyInZone(Date.now(), first.timeZone));
          setWeekStartKey(weekKey);
          await loadWeek(first, weekKey);
          await loadReminders();
          await loadPayments();
        }
      } catch (err) {
        if (active) setError(describeError(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [describeError, loadPayments, loadReminders, loadWeek]);

  // OAuth callback (#461 remainder): the provider redirects back to /agenda
  // with ?code&state (or ?error&state). Strip the params from the URL first
  // so the code never lingers in history, then complete server-side.
  useEffect(() => {
    let active = true;
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const state = params.get('state');
      const code = params.get('code');
      const providerError = params.get('error');
      if (state && (code || providerError)) {
        window.history.replaceState(null, '', window.location.pathname);
        void (async () => {
          try {
            const result = await agendaApi.oauthComplete({
              state,
              ...(code ? { code } : {}),
              ...(providerError ? { error: providerError } : {}),
            });
            if (!active) return;
            setOauthResult(result);
            setBindingHealth((await agendaApi.calendarHealth()).health);
          } catch {
            if (active) {
              setError(tr('فشل إكمال تفويض OAuth — حاول الاتصال مرة أخرى.',
                'OAuth authorization could not be completed — try connecting again.'));
            }
          }
        })();
      }
    }
    return () => {
      active = false;
    };
  }, [tr]);

  const connectOAuth = async (providerId: string) => {
    setError('');
    try {
      const redirectUri = `${window.location.origin}/agenda`;
      const start = await agendaApi.oauthStart(providerId, redirectUri);
      window.location.assign(start.authorizeUrl);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const recheckHealth = async () => {
    setError('');
    try {
      setBindingHealth((await agendaApi.calendarHealth()).health);
      setNotice(tr('تم إعادة فحص بيانات الاعتماد.', 'Credentials re-checked.'));
    } catch (err) {
      setError(describeError(err));
    }
  };

  const refresh = useCallback(async () => {
    if (!schedule || !weekStartKey) return;
    setError('');
    try {
      await loadWeek(schedule, weekStartKey);
      setStatus(await agendaApi.status());
      setBindingHealth((await agendaApi.calendarHealth()).health);
      await loadReminders();
      await loadPayments();
    } catch (err) {
      setError(describeError(err));
    }
  }, [describeError, loadPayments, loadReminders, loadWeek, schedule, weekStartKey]);

  const moveWeek = (days: number) => {
    if (!schedule) return;
    const next = shiftDateKey(weekStartKey, days);
    setWeekStartKey(next);
    void loadWeek(schedule, next).catch(err => setError(describeError(err)));
  };

  const bookSlot = async (slot: AgendaSlotDto) => {
    if (!schedule) return;
    const contact = contactId.trim();
    if (!contact) {
      setError(tr('أدخل رقم جهة الاتصال (بصيغة واتساب) قبل الحجز.', 'Enter the contact WhatsApp id before booking.'));
      return;
    }
    setError('');
    setNotice('');
    try {
      const held = await agendaApi.hold(schedule.serviceId, schedule.providerId, contact, slot.startMs);
      await agendaApi.confirm(held.appointment.id);
      setNotice(tr('تم تأكيد الحجز.', 'Booking confirmed.'));
      await refresh();
    } catch (err) {
      setError(describeError(err));
    }
  };

  const binding: AgendaBindingDto | undefined = status?.bindings.find(b => b.providerId === schedule?.providerId);

  return (
    <section className="wa-agenda-page" aria-label={tr('الأجندة والحجوزات', 'Agenda and bookings')}>
      <header className="wa-agenda-header">
        <h2><CalendarDays size={18} /> {tr('الأجندة والحجوزات', 'Agenda & bookings')}</h2>
        <span className="wa-agenda-header-actions">
          <button type="button" className="wa-secondary-button" onClick={() => void refresh()}>
            <RefreshCw size={14} /> {tr('تحديث', 'Refresh')}
          </button>
          <button type="button" className="wa-secondary-button" onClick={onClose}>{tr('إغلاق', 'Close')}</button>
        </span>
      </header>

      {loading && <p className="wa-agent-hint">{tr('جارٍ تحميل الأجندة...', 'Loading agenda...')}</p>}
      {error && <p className="wa-inline-error" role="alert">{error}</p>}
      {notice && <output className="wa-agenda-notice">{notice}</output>}
      {oauthResult && <OAuthTokenOncePanel result={oauthResult} onDismiss={() => setOauthResult(null)} />}

      {!loading && schedules.length === 0 && (
        <p className="wa-agent-hint">
          {tr('لا توجد خدمات مجدولة بعد. انشر ساعات العمل عبر واجهة الأجندة لتبدأ الحجوزات.',
            'No services are scheduled yet. Publish working hours through the agenda API to start booking.')}
        </p>
      )}

      {schedule && (
        <>
          <div className="wa-agenda-controls">
            <label>
              {tr('الخدمة', 'Service')}
              <select
                value={`${schedule.serviceId}:${schedule.providerId}`}
                onChange={event => {
                  setSelected(event.target.value);
                  const next = schedules.find(s => `${s.serviceId}:${s.providerId}` === event.target.value);
                  if (next) {
                    const weekKey = mondayOf(dateKeyInZone(Date.now(), next.timeZone));
                    setWeekStartKey(weekKey);
                    void loadWeek(next, weekKey).catch(err => setError(describeError(err)));
                  }
                }}
              >
                {schedules.map(s => (
                  <option key={`${s.serviceId}:${s.providerId}`} value={`${s.serviceId}:${s.providerId}`}>
                    {s.serviceId} · {s.providerId} · {s.timeZone}
                  </option>
                ))}
              </select>
            </label>
            <span className="wa-agenda-week-nav">
              <button type="button" className="wa-secondary-button" onClick={() => moveWeek(-7)}>
                <ChevronLeft size={14} /> {tr('الأسبوع السابق', 'Previous week')}
              </button>
              <button type="button" className="wa-secondary-button" onClick={() => moveWeek(7)}>
                {tr('الأسبوع التالي', 'Next week')} <ChevronRight size={14} />
              </button>
            </span>
            <label>
              {tr('جهة الاتصال للحجز', 'Booking contact')}
              <input
                value={contactId}
                onChange={event => setContactId(event.target.value)}
                placeholder="201234567890@s.whatsapp.net"
                dir="ltr"
              />
            </label>
            <button
              type="button"
              className="wa-secondary-button"
              disabled={!contactId.trim()}
              onClick={() => void agendaApi.sendBookingOffer({
                chatId: contactId.trim(), serviceId: schedule.serviceId, providerId: schedule.providerId,
                locale: language === 'en' ? 'en' : 'ar',
              }).then(result => {
                setNotice(result.delivered
                  ? tr('أُرسل عرض الحجز بمواعيد متحقق منها.', 'Booking offer sent with verified times.')
                  : tr('سُجّل العرض لكن تعذّر إرساله الآن.', 'Offer recorded but could not be sent yet.'));
                return agendaApi.bookingOffers().then(offers => setBookingOffers(offers.offers));
              }).catch(err => setError(describeError(err)))}
            >
              {tr('إرسال عرض حجز', 'Send booking offer')}
            </button>
          </div>

          <AgendaWeekGrid
            weekStartKey={weekStartKey}
            timeZone={schedule.timeZone}
            slots={slots}
            appointments={appointments}
            slotsStatus={slotsStatus}
            calendarState={calendarState}
            personFilter={slotsPersonFilter}
            onBookSlot={slot => void bookSlot(slot)}
            onReschedule={(id, startMs) => void agendaApi.reschedule(id, startMs)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
            onCancel={id => void agendaApi.cancel(id)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
            onOutcome={(id, outcome) => void agendaApi.outcome(id, outcome)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
          />

          <div className="wa-agenda-columns">
            <section className="wa-agenda-panel" aria-label={tr('قائمة الانتظار', 'Waitlist')}>
              <h3><CalendarClock size={15} /> {tr('قائمة الانتظار', 'Waitlist')}</h3>
              {waitlist.length === 0 && <p className="wa-agent-hint">{tr('لا أحد في الانتظار.', 'Nobody is waiting.')}</p>}
              {waitlist.map(entry => (
                <div key={entry.id} className="wa-agenda-row">
                  <span>
                    {entry.contactId.replace('@s.whatsapp.net', '')} · {entry.status === 'offered'
                      ? tr('عُرض عليه موعد', 'Offered a slot') : tr('في الانتظار', 'Waiting')}
                    {entry.urgency > 0 && ` · ${tr('أولوية', 'urgency')} ${entry.urgency}`}
                    {' '}<AgendaDeliveryBadge state={entry.deliveryState} route={entry.deliveryRoute} holdReason={entry.holdReason} />
                  </span>
                  <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.leaveWaitlist(entry.id)
                    .then(() => refresh()).catch(err => setError(describeError(err)))}>
                    {tr('إزالة', 'Remove')}
                  </button>
                </div>
              ))}
              <form
                className="wa-agenda-form"
                onSubmit={event => {
                  event.preventDefault();
                  void agendaApi.joinWaitlist({
                    serviceId: schedule.serviceId, providerId: schedule.providerId,
                    contactId: contactId.trim(), earliestMs: Date.now(),
                    latestMs: Date.now() + 14 * DAY_MS, urgency, consent,
                  }).then(() => refresh()).catch(err => setError(describeError(err)));
                }}
              >
                <label>
                  {tr('الأولوية', 'Urgency')}
                  <select value={urgency} onChange={event => setUrgency(Number(event.target.value))}>
                    {[0, 1, 2, 3].map(tier => <option key={tier} value={tier}>{tier}</option>)}
                  </select>
                </label>
                <label className="wa-agenda-check">
                  <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
                  {tr('وافقت جهة الاتصال على تلقي عروض المواعيد المتحررة', 'The contact consented to freed-slot offers')}
                </label>
                <button type="submit" className="wa-primary-button" disabled={!consent}>
                  {tr('إضافة للانتظار', 'Join waitlist')}
                </button>
              </form>
            </section>

            <section className="wa-agenda-panel" aria-label={tr('ربط التقويم الخارجي', 'External calendar binding')}>
              <h3>{tr('التقويم الخارجي', 'External calendar')}</h3>
              {binding ? (
                <p className="wa-agent-hint">
                  {binding.kind} · {binding.calendarId || tr('التقويم الافتراضي', 'default calendar')} ·{' '}
                  {tr('متغير الرمز', 'token variable')} <code dir="ltr">{binding.tokenEnv}</code>
                  {binding.meetingEnabled && ` · ${tr('روابط اجتماع مفعّلة', 'meeting links on')}`}
                  {binding.refreshTokenEnv && ` · ${tr('تجديد OAuth مفعّل', 'OAuth refresh on')}`}
                  {binding.kind === 'microsoft' && binding.microsoftTenant &&
                    ` · ${tr('المستأجر', 'tenant')} ${binding.microsoftTenant}`}
                  {binding.personFilter?.enabled &&
                    ` · ${tr('تصفية حسب الشخص', 'person filter')} (${binding.personFilter.persons.join(', ')})`}
                  {schedule.personFilter &&
                    ` · ${tr('تجاوز الخدمة', 'service override')}: ${schedule.personFilter.enabled
                      ? schedule.personFilter.persons.join(', ') : tr('مغلقة', 'off')}`}
                  {status && status.counts.syncPending > 0 &&
                    ` · ${status.counts.syncPending} ${tr('مزامنة معلّقة', 'sync writes pending')}`}
                  {(() => {
                    const health = bindingHealth.find(h => h.providerId === binding.providerId);
                    if (!health) return null;
                    return health.state === 'ok'
                      ? ` · ${tr('بيانات الاعتماد سليمة', 'credentials healthy')}`
                      : ` · ${tr('مشكلة في بيانات الاعتماد', 'credential problem')}: ${health.detail}`;
                  })()}
                </p>
              ) : (
                <p className="wa-agent-hint">
                  {tr('غير مرتبط — الحجوزات محلية فقط ولا تتحقق من تقويم خارجي.',
                    'Not bound — bookings are local-only and never check an external calendar.')}
                </p>
              )}
              <form
                className="wa-agenda-form"
                onSubmit={event => {
                  event.preventDefault();
                  const oauth = bindingForm.refreshTokenEnv.trim() || bindingForm.clientIdEnv.trim() ||
                    bindingForm.clientSecretEnv.trim()
                    ? {
                      refreshTokenEnv: bindingForm.refreshTokenEnv.trim() || null,
                      clientIdEnv: bindingForm.clientIdEnv.trim() || null,
                      clientSecretEnv: bindingForm.clientSecretEnv.trim() || null,
                    }
                    : { refreshTokenEnv: null, clientIdEnv: null, clientSecretEnv: null };
                  void agendaApi.saveBinding({
                    providerId: schedule.providerId,
                    kind: bindingForm.kind, calendarId: bindingForm.calendarId,
                    tokenEnv: bindingForm.tokenEnv, writeEnabled: bindingForm.writeEnabled,
                    meetingEnabled: bindingForm.meetingEnabled, ...oauth,
                    microsoftTenant: bindingForm.kind === 'microsoft'
                      ? (bindingForm.tenantChoice === 'custom'
                        ? bindingForm.tenantGuid.trim() : bindingForm.tenantChoice)
                      : null,
                    personFilter: {
                      enabled: bindingForm.personFilterEnabled,
                      persons: personFilterPersonsFromText(bindingForm.personFilterPersons),
                    },
                  }).then(() => refresh()).catch(err => setError(describeError(err)));
                }}
              >
                <label>
                  {tr('المزود', 'Provider')}
                  <select value={bindingForm.kind} onChange={event =>
                    setBindingForm({ ...bindingForm, kind: event.target.value === 'microsoft' ? 'microsoft' : 'google' })}>
                    <option value="google">Google</option>
                    <option value="microsoft">Microsoft</option>
                  </select>
                </label>
                <label>
                  {tr('معرّف التقويم (Google)', 'Calendar id (Google)')}
                  <input value={bindingForm.calendarId} dir="ltr"
                    onChange={event => setBindingForm({ ...bindingForm, calendarId: event.target.value })} />
                </label>
                {bindingForm.kind === 'microsoft' && (
                  <MicrosoftTenantPicker
                    choice={bindingForm.tenantChoice}
                    customGuid={bindingForm.tenantGuid}
                    onChoice={choice => setBindingForm({ ...bindingForm, tenantChoice: choice })}
                    onCustomGuid={guid => setBindingForm({ ...bindingForm, tenantGuid: guid })}
                  />
                )}
                <label>
                  {tr('اسم متغير البيئة للرمز', 'Token env-var name')}
                  <input value={bindingForm.tokenEnv} dir="ltr" placeholder="WA_CALENDAR_TOKEN"
                    onChange={event => setBindingForm({ ...bindingForm, tokenEnv: event.target.value })} />
                </label>
                <label className="wa-agenda-check">
                  <input type="checkbox" checked={bindingForm.writeEnabled}
                    onChange={event => setBindingForm({ ...bindingForm, writeEnabled: event.target.checked })} />
                  {tr('كتابة الحجوزات المؤكدة في التقويم', 'Write confirmed bookings to the calendar')}
                </label>
                <label className="wa-agenda-check">
                  <input type="checkbox" checked={bindingForm.meetingEnabled}
                    onChange={event => setBindingForm({ ...bindingForm, meetingEnabled: event.target.checked })} />
                  {tr('إنشاء رابط Meet/Teams للحجوزات المؤكدة', 'Create a Meet/Teams link for confirmed bookings')}
                </label>
                <PersonFilterFields
                  enabled={bindingForm.personFilterEnabled}
                  personsText={bindingForm.personFilterPersons}
                  onEnabled={enabled => setBindingForm({ ...bindingForm, personFilterEnabled: enabled })}
                  onPersonsText={text => setBindingForm({ ...bindingForm, personFilterPersons: text })}
                />
                <label>
                  {tr('اسم متغير رمز التجديد (OAuth، اختياري)', 'Refresh-token env-var name (OAuth, optional)')}
                  <input value={bindingForm.refreshTokenEnv} dir="ltr" placeholder="WA_CALENDAR_REFRESH"
                    onChange={event => setBindingForm({ ...bindingForm, refreshTokenEnv: event.target.value })} />
                </label>
                <label>
                  {tr('اسم متغير معرّف العميل (OAuth)', 'Client-id env-var name (OAuth)')}
                  <input value={bindingForm.clientIdEnv} dir="ltr" placeholder="WA_CALENDAR_CLIENT_ID"
                    onChange={event => setBindingForm({ ...bindingForm, clientIdEnv: event.target.value })} />
                </label>
                <label>
                  {tr('اسم متغير سر العميل (OAuth)', 'Client-secret env-var name (OAuth)')}
                  <input value={bindingForm.clientSecretEnv} dir="ltr" placeholder="WA_CALENDAR_CLIENT_SECRET"
                    onChange={event => setBindingForm({ ...bindingForm, clientSecretEnv: event.target.value })} />
                </label>
                <span className="wa-agenda-form-actions">
                  <button type="submit" className="wa-primary-button">{tr('حفظ الربط', 'Save binding')}</button>
                  {binding && (
                    <button type="button" className="wa-secondary-button" onClick={() =>
                      void agendaApi.removeBinding(schedule.providerId)
                        .then(() => refresh()).catch(err => setError(describeError(err)))}>
                      {tr('فصل التقويم', 'Unbind')}
                    </button>
                  )}
                </span>
                {binding?.refreshTokenEnv && (
                  <span className="wa-agenda-form-actions">
                    <button type="button" className="wa-secondary-button"
                      onClick={() => void connectOAuth(schedule.providerId)}>
                      <KeyRound size={14} />{' '}
                      {tr('الاتصال عبر OAuth للحصول على رمز التجديد', 'Connect via OAuth to get a refresh token')}
                    </button>
                    <button type="button" className="wa-secondary-button" onClick={() => void recheckHealth()}>
                      <RefreshCw size={14} /> {tr('إعادة فحص بيانات الاعتماد', 'Re-check credentials')}
                    </button>
                  </span>
                )}
              </form>
            </section>

            <AgendaBookingOffersPanel offers={bookingOffers} />

            <AgendaConsentAliasesPanel
              aliases={consentAliases}
              onRevoke={jid => void agendaApi.revokeConsentAlias(jid)
                .then(() => agendaApi.consentAliases())
                .then(result => {
                  setConsentAliases(result.aliases);
                  setNotice(tr('أُلغيت هوية الموافقة وتوقفت الرسائل المعلّقة إليها.', 'Consent identity revoked; pending messages to it stopped.'));
                  return refresh();
                }).catch(err => setError(describeError(err)))}
            />

            {messageSettings && (
              <AgendaMessageSettingsPanel
                key={JSON.stringify(messageSettings)}
                settings={messageSettings}
                onSave={settings => void agendaApi.saveMessageSettings(settings)
                  .then(result => {
                    setMessageSettings(result.settings);
                    setNotice(tr('حُفظت إعدادات الرسائل.', 'Message settings saved.'));
                    return refresh();
                  }).catch(err => setError(describeError(err)))}
              />
            )}

            <section className="wa-agenda-panel" aria-label={tr('صفحة الحجز العامة', 'Public booking page')}>
              <h3>{tr('صفحة الحجز العامة', 'Public booking page')}</h3>
              <p className="wa-agent-hint">
                {tr('رابط عام يحجز منه الزوار بأنفسهم من نفس المواعيد المتحقق منها. الصفحة متوقفة حتى تفعّلها.',
                  'A public link where visitors book themselves from the same verified slots. The page stays off until you enable it.')}
              </p>
              {publicPages.length === 0 && <p className="wa-agent-hint">{tr('لا توجد صفحات عامة بعد.', 'No public pages yet.')}</p>}
              {publicPages.map(page => (
                <div key={page.slug} className="wa-agenda-row">
                  <span>
                    <a href={page.path} target="_blank" rel="noreferrer" dir="ltr">{page.path}</a>
                    {' · '}{page.title} · {page.serviceId} · {page.providerId} ·{' '}
                    {page.enabled ? tr('مفعّلة', 'Live') : tr('متوقفة', 'Off')}
                  </span>
                  <span className="wa-agenda-row-actions">
                    <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.savePublicPage({
                      slug: page.slug, serviceId: page.serviceId, providerId: page.providerId,
                      title: page.title, description: page.description, enabled: !page.enabled,
                    }).then(() => refresh()).catch(err => setError(describeError(err)))}>
                      {page.enabled ? tr('إيقاف', 'Turn off') : tr('تفعيل', 'Turn on')}
                    </button>
                    <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.removePublicPage(page.slug)
                      .then(() => refresh()).catch(err => setError(describeError(err)))}>
                      {tr('حذف', 'Remove')}
                    </button>
                  </span>
                </div>
              ))}
              <form
                className="wa-agenda-form"
                onSubmit={event => {
                  event.preventDefault();
                  void agendaApi.savePublicPage({
                    slug: pageForm.slug.trim().toLowerCase(), serviceId: schedule.serviceId,
                    providerId: schedule.providerId, title: pageForm.title.trim(),
                    description: pageForm.description.trim(), enabled: pageForm.enabled,
                  }).then(() => {
                    setPageForm({ slug: '', title: '', description: '', enabled: false });
                    return refresh();
                  }).catch(err => setError(describeError(err)));
                }}
              >
                <label>
                  {tr('الرابط (slug)', 'Slug')}
                  <input value={pageForm.slug} dir="ltr" placeholder="consult" required
                    onChange={event => setPageForm({ ...pageForm, slug: event.target.value })} />
                </label>
                <label>
                  {tr('عنوان الصفحة', 'Page title')}
                  <input value={pageForm.title} required maxLength={120}
                    onChange={event => setPageForm({ ...pageForm, title: event.target.value })} />
                </label>
                <label>
                  {tr('وصف (اختياري)', 'Description (optional)')}
                  <input value={pageForm.description} maxLength={500}
                    onChange={event => setPageForm({ ...pageForm, description: event.target.value })} />
                </label>
                <label className="wa-agenda-check">
                  <input type="checkbox" checked={pageForm.enabled}
                    onChange={event => setPageForm({ ...pageForm, enabled: event.target.checked })} />
                  {tr('تفعيل الصفحة فورًا للخدمة المحددة', 'Publish immediately for the selected service')}
                </label>
                <button type="submit" className="wa-primary-button">{tr('حفظ الصفحة', 'Save page')}</button>
              </form>
              <h3>{tr('حجوزات الزوار', 'Visitor bookings')}</h3>
              {publicBookings.length === 0 && <p className="wa-agent-hint">{tr('لا حجوزات من الصفحة العامة بعد.', 'No public bookings yet.')}</p>}
              <h3>{tr('قائمة انتظار الزوار', 'Visitor waitlist')}</h3>
              <p className="wa-agent-hint">
                {tr('زوار انضموا من الصفحة العامة عند عدم توفّر مواعيد؛ تصلهم العروض عبر واتساب برابط تأكيد موقّع.',
                  'Visitors who joined from the public page when no slot was free; offers reach them over WhatsApp with a signed claim link.')}
              </p>
              {publicWaitlist.filter(entry => entry.status === 'waiting' || entry.status === 'offered').length === 0 &&
                <p className="wa-agent-hint">{tr('لا زوار في الانتظار.', 'No visitors waiting.')}</p>}
              {publicWaitlist.filter(entry => entry.status === 'waiting' || entry.status === 'offered').map(entry => (
                <div key={entry.entryId} className="wa-agenda-row">
                  <span>
                    {entry.name} · <span dir="ltr">{entry.phone ?? entry.email ?? ''}</span> · {entry.status}
                    {entry.offerStartMs !== null && <> · {new Date(entry.offerStartMs).toLocaleString()}</>}
                    {entry.offersMissed > 0 && <> · {tr(`عروض فائتة: ${entry.offersMissed}`, `missed offers: ${entry.offersMissed}`)}</>}
                    {' '}<AgendaDeliveryBadge state={entry.deliveryState} route={entry.deliveryRoute} holdReason={entry.holdReason} />
                  </span>
                  <label>
                    {tr('الأولوية', 'Urgency')}
                    <select value={entry.urgency} disabled={entry.status !== 'waiting'}
                      onChange={event => void agendaApi.setPublicWaitlistUrgency(entry.entryId, Number(event.target.value))
                        .then(() => refresh()).catch(err => setError(describeError(err)))}>
                      {[0, 1, 2, 3].map(tier => <option key={tier} value={tier}>{tier}</option>)}
                    </select>
                  </label>
                  <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.removePublicWaitlist(entry.entryId)
                    .then(() => {
                      setNotice(tr('أُزيل الزائر من قائمة الانتظار.', 'Visitor removed from the waitlist.'));
                      return refresh();
                    }).catch(err => setError(describeError(err)))}>
                    {tr('إزالة', 'Remove')}
                  </button>
                  <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.revokePublicWaitlistToken(entry.entryId)
                    .then(() => {
                      setNotice(tr('أُلغي رابط قائمة الانتظار.', 'Waitlist link revoked.'));
                      return refresh();
                    }).catch(err => setError(describeError(err)))}>
                    {tr('إلغاء الرابط', 'Revoke link')}
                  </button>
                </div>
              ))}
              {publicBookings.map(booking => (
                <div key={booking.appointmentId} className="wa-agenda-row">
                  <span>
                    {booking.name} · <span dir="ltr">{booking.phone ?? booking.email ?? ''}</span> ·{' '}
                    {new Date(booking.startMs).toLocaleString()} · {booking.status}
                    {booking.meetingUrl && (
                      <> · <a href={booking.meetingUrl} target="_blank" rel="noreferrer">{tr('رابط الاجتماع', 'Join link')}</a></>
                    )}
                  </span>
                  <button type="button" className="wa-agenda-mini" onClick={() => void agendaApi.revokePublicToken(booking.appointmentId)
                    .then(() => {
                      setNotice(tr('أُلغي رابط إدارة الحجز.', 'Manage link revoked.'));
                      return refresh();
                    }).catch(err => setError(describeError(err)))}>
                    {tr('إلغاء رابط الإدارة', 'Revoke manage link')}
                  </button>
                </div>
              ))}
            </section>
          </div>

          <ReminderChannelsPanel
            key={`${schedule.serviceId}:${schedule.providerId}:${JSON.stringify(schedule.reminderChannels)}`}
            channels={schedule.reminderChannels}
            status={reminderStatus}
            deliveries={reminderDeliveries}
            suppressions={reminderSuppressions}
            optoutEvents={reminderOptoutEvents}
            onSaveChannels={channels => void (async () => {
              try {
                await agendaApi.saveSchedule({ ...schedule, reminderChannels: channels });
                setSchedules((await agendaApi.schedules()).schedules);
                setNotice(tr('حُفظت قنوات التذكير لهذه الخدمة.', 'Reminder channels saved for this service.'));
              } catch (err) {
                setError(describeError(err));
              }
            })()}
            onSaveTransports={transports => void agendaApi.saveReminderTransports(transports)
              .then(() => loadReminders()).catch(err => setError(describeError(err)))}
            onSuppress={(channel, address) => void agendaApi.suppressReminder(channel, address)
              .then(() => loadReminders()).catch(err => setError(describeError(err)))}
            onUnsuppress={(channel, address) => void agendaApi.unsuppressReminder(channel, address)
              .then(() => loadReminders()).catch(err => setError(describeError(err)))}
            onTest={(channel, address) => void agendaApi.testReminder(channel, address)
              .then(result => setNotice(result.sent
                ? tr('أُرسلت رسالة الاختبار بنجاح.', 'Test message sent.')
                : `${tr('فشل الاختبار', 'Test failed')}: ${result.code}`))
              .catch(err => setError(describeError(err)))}
          />

          <BookingPaymentsPanel
            key={`${schedule.serviceId}:${schedule.providerId}:${JSON.stringify(schedule.payment)}:${JSON.stringify(paymentStatus?.config ?? null)}`}
            terms={schedule.payment}
            status={paymentStatus}
            payments={payments}
            onSaveTerms={terms => void (async () => {
              try {
                await agendaApi.saveSchedule({ ...schedule, payment: terms });
                setSchedules((await agendaApi.schedules()).schedules);
                await loadPayments();
                setNotice(tr('حُفظ سعر الخدمة.', 'Service price saved.'));
              } catch (err) {
                setError(describeError(err));
              }
            })()}
            onSaveConfig={config => void agendaApi.savePaymentConfig(config)
              .then(() => loadPayments()).catch(err => setError(describeError(err)))}
            onRetry={id => void agendaApi.retryPayment(id)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
            onMarkPaid={id => void agendaApi.markPaymentPaid(id)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
            onRequestRefund={id => void agendaApi.requestRefund(id)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
            onCompleteRefund={(id, amountMinor) => void agendaApi.completeRefund(id, amountMinor)
              .then(() => refresh()).catch(err => setError(describeError(err)))}
          />
        </>
      )}
    </section>
  );
}
