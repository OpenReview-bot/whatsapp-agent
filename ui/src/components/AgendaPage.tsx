import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3,
  RefreshCw, UserX, Video, X,
} from 'lucide-react';
import {
  agendaApi, type AgendaAppointmentDto, type AgendaBindingDto, type AgendaBindingHealthDto,
  type AgendaBookingOfferDto,
  type AgendaConsentAliasDto, type AgendaMessageSettingsDto, type AgendaPublicBookingDto, type AgendaPublicPageDto,
  type AgendaPublicWaitlistDto, type AgendaScheduleDto, type AgendaSlotDto, type AgendaStatusDto,
  type AgendaTemplateDto, type AgendaWaitlistEntryDto,
} from '../api/agenda';
import { ApiError } from '../api/client';
import { useLocale } from '../locale-context';

const DAY_MS = 86_400_000;

function dateKeyInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function shiftDateKey(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function mondayOf(dateKey: string): string {
  const weekday = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
  return shiftDateKey(dateKey, -((weekday + 6) % 7));
}

function timeInZone(ms: number, timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(ms));
}

function dayLabel(dateKey: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${dateKey}T00:00:00Z`));
}

export interface AgendaWeekGridProps {
  weekStartKey: string;
  timeZone: string;
  slots: AgendaSlotDto[];
  appointments: AgendaAppointmentDto[];
  slotsStatus: string;
  calendarState: 'none' | 'verified' | 'stale';
  onBookSlot?: (slot: AgendaSlotDto) => void;
  onReschedule?: (appointmentId: string, startMs: number) => void;
  onCancel?: (appointmentId: string) => void;
  onOutcome?: (appointmentId: string, outcome: 'attended' | 'no_show') => void;
}

/**
 * Week grid in the schedule timezone: free slots as bookable pills,
 * appointments as draggable chips (drop on a slot reschedules). Rendering is
 * pure over props so SSR tests cover the grid without the API.
 */
export function AgendaWeekGrid(props: AgendaWeekGridProps) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const [dragId, setDragId] = useState<string | null>(null);
  const days = useMemo(
    () => Array.from({ length: 7 }, (_, i) => shiftDateKey(props.weekStartKey, i)),
    [props.weekStartKey]);
  const slotsByDay = useMemo(() => {
    const map = new Map<string, AgendaSlotDto[]>();
    for (const slot of props.slots) {
      const key = dateKeyInZone(slot.startMs, props.timeZone);
      map.set(key, [...(map.get(key) ?? []), slot]);
    }
    return map;
  }, [props.slots, props.timeZone]);
  const appointmentsByDay = useMemo(() => {
    const map = new Map<string, AgendaAppointmentDto[]>();
    for (const appointment of props.appointments) {
      const key = dateKeyInZone(appointment.startMs, props.timeZone);
      map.set(key, [...(map.get(key) ?? []), appointment]);
    }
    return map;
  }, [props.appointments, props.timeZone]);

  const statusLabel = (appointment: AgendaAppointmentDto): string => {
    switch (appointment.status) {
      case 'held': return tr('محجوز مؤقتًا', 'Held');
      case 'confirmed': return tr('مؤكد', 'Confirmed');
      case 'attended': return tr('حضر', 'Attended');
      case 'no_show': return tr('لم يحضر', 'No-show');
      default: return appointment.status;
    }
  };

  return (
    <div className="wa-agenda-grid-wrap">
      {props.slotsStatus === 'sync_stale' && (
        <p className="wa-agenda-banner" role="alert">
          {tr('تعذّر التحقق من التقويم الخارجي — لن تُعرض مواعيد حتى يعود الاتصال، والحجوزات تحتاج تأكيد المالك.',
            'External calendar could not be verified — no slots are offered until it recovers; bookings need owner confirmation.')}
        </p>
      )}
      {props.slotsStatus === 'no_hours_published' && (
        <p className="wa-agenda-banner">
          {tr('لا توجد ساعات عمل منشورة لهذه الخدمة بعد.', 'No working hours are published for this service yet.')}
        </p>
      )}
      <div className="wa-agenda-grid" aria-label={tr('شبكة مواعيد الأسبوع', 'Weekly agenda grid')}>
        {days.map(day => (
          <div key={day} className="wa-agenda-day">
            <div className="wa-agenda-day-head">{dayLabel(day, locale)}</div>
            {(appointmentsByDay.get(day) ?? []).map(appointment => (
              <div
                key={appointment.id}
                className={`wa-agenda-chip is-${appointment.status}`}
                draggable={appointment.status === 'confirmed' || appointment.status === 'held'}
                onDragStart={() => setDragId(appointment.id)}
                onDragEnd={() => setDragId(null)}
              >
                <span className="wa-agenda-chip-time">
                  <Clock3 size={12} /> {timeInZone(appointment.startMs, props.timeZone, locale)}
                </span>
                <span className="wa-agenda-chip-meta">
                  {statusLabel(appointment)} · {appointment.contactId.replace('@s.whatsapp.net', '')}
                  {appointment.syncState !== 'none' && appointment.syncState !== 'synced' &&
                    ` · ${tr('مزامنة معلّقة', 'sync pending')}`}
                  {appointment.meetingState === 'unavailable' &&
                    ` · ${tr('رابط الاجتماع غير متاح', 'meeting link unavailable')}`}
                  {appointment.reminderState === 'held' &&
                    ` · ${tr('التذكير متوقف', 'reminder held')}`}
                  {appointment.reminderState === 'sent' &&
                    ` · ${appointment.reminderRoute === 'template'
                      ? tr('أُرسل التذكير بقالب', 'reminder sent via template')
                      : tr('أُرسل التذكير', 'reminder sent')}`}
                </span>
                {appointment.meetingState === 'created' && appointment.meetingUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.meetingUrl}
                    target="_blank" rel="noopener noreferrer">
                    <Video size={12} /> {tr('انضم للاجتماع', 'Join meeting')}
                  </a>
                )}
                <span className="wa-agenda-chip-actions">
                  {appointment.status === 'confirmed' && appointment.startMs <= Date.now() && (
                    <>
                      <button type="button" className="wa-agenda-mini" onClick={() => props.onOutcome?.(appointment.id, 'attended')}>
                        <Check size={12} /> {tr('حضر', 'Attended')}
                      </button>
                      <button type="button" className="wa-agenda-mini" onClick={() => props.onOutcome?.(appointment.id, 'no_show')}>
                        <UserX size={12} /> {tr('لم يحضر', 'No-show')}
                      </button>
                    </>
                  )}
                  {(appointment.status === 'confirmed' || appointment.status === 'held') && (
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onCancel?.(appointment.id)}>
                      <X size={12} /> {tr('إلغاء', 'Cancel')}
                    </button>
                  )}
                </span>
              </div>
            ))}
            {(slotsByDay.get(day) ?? []).map(slot => (
              <button
                key={slot.startMs}
                type="button"
                className="wa-agenda-slot"
                onClick={() => props.onBookSlot?.(slot)}
                onDragOver={event => { if (dragId) event.preventDefault(); }}
                onDrop={event => {
                  event.preventDefault();
                  if (dragId) props.onReschedule?.(dragId, slot.startMs);
                  setDragId(null);
                }}
              >
                {timeInZone(slot.startMs, props.timeZone, locale)}
              </button>
            ))}
            {(slotsByDay.get(day) ?? []).length === 0 && (appointmentsByDay.get(day) ?? []).length === 0 && (
              <span className="wa-agenda-empty">{tr('لا مواعيد', 'No slots')}</span>
            )}
          </div>
        ))}
      </div>
      <p className="wa-agenda-hint">
        {props.calendarState === 'verified'
          ? tr('المواعيد متحقق منها مقابل التقويم الخارجي. اسحب حجزًا إلى موعد آخر لإعادة الجدولة.',
            'Slots are verified against the external calendar. Drag a booking onto another slot to reschedule.')
          : tr('اسحب حجزًا إلى موعد آخر لإعادة الجدولة.', 'Drag a booking onto another slot to reschedule.')}
      </p>
    </div>
  );
}

/** Delivery badge for one offer/reminder (#461): held states name their reason. */
export function AgendaDeliveryBadge(props: {
  state: string | null; route: string | null; holdReason: string | null;
}) {
  const { tr } = useLocale();
  if (!props.state) return null;
  if (props.state === 'held') {
    return (
      <output className="wa-agenda-delivery is-held">
        {tr('متوقف مؤقتًا', 'Held')}{props.holdReason ? `: ${props.holdReason}` : ''}
      </output>
    );
  }
  if (props.state === 'sent') {
    return (
      <span className="wa-agenda-delivery is-sent">
        {props.route === 'template'
          ? tr('أُرسل بقالب معتمد', 'Sent via approved template')
          : tr('أُرسل', 'Sent')}
      </span>
    );
  }
  if (props.state === 'failed') {
    return <span className="wa-agenda-delivery is-failed">{tr('فشل الإرسال', 'Delivery failed')}</span>;
  }
  return <span className="wa-agenda-delivery">{tr('قيد الإرسال', 'Sending…')}</span>;
}

const AGENDA_VARIABLE_OPTIONS = ['name', 'service', 'provider', 'start', 'link', 'minutes_left'] as const;

function TemplateFields(props: {
  label: string;
  value: AgendaTemplateDto | null;
  onChange: (value: AgendaTemplateDto | null) => void;
}) {
  const { tr } = useLocale();
  const value = props.value;
  const [rows, setRows] = useState<Array<{ rowId: string; variable: string }>>(
    () => (value?.variables ?? []).map((variable, index) => ({ rowId: `row-${index}`, variable })));
  const [nextRowId, setNextRowId] = useState(rows.length);
  const setVariables = (next: Array<{ rowId: string; variable: string }>) => {
    setRows(next);
    if (!value) return;
    props.onChange({ ...value, variables: next.map(row => row.variable) });
  };
  return (
    <fieldset className="wa-agenda-template-fields">
      <legend>{props.label}</legend>
      <label className="wa-agenda-check">
        <input
          type="checkbox" checked={value !== null}
          onChange={event => props.onChange(event.target.checked
            ? { name: '', language: 'en_US', variables: [] }
            : null)}
        />
        {tr('استخدام قالب معتمد خارج نافذة ٢٤ ساعة', 'Use an approved template outside the 24-hour window')}
      </label>
      {value && (
        <>
          <label>
            {tr('اسم القالب', 'Template name')}
            <input
              dir="ltr" value={value.name}
              onChange={event => props.onChange({ ...value, name: event.target.value })}
              placeholder="agenda_offer"
            />
          </label>
          <label>
            {tr('لغة القالب', 'Template language')}
            <input
              dir="ltr" value={value.language}
              onChange={event => props.onChange({ ...value, language: event.target.value })}
              placeholder="en_US"
            />
          </label>
          {rows.map((row, index) => (
            <label key={row.rowId}>
              {`{{${index + 1}}}`}
              <select
                value={row.variable}
                onChange={event => setVariables(rows.map(r => (r.rowId === row.rowId ? { ...r, variable: event.target.value } : r)))}
              >
                {AGENDA_VARIABLE_OPTIONS.map(option => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
              <button
                type="button" className="wa-agenda-mini"
                onClick={() => setVariables(rows.filter(r => r.rowId !== row.rowId))}
              >
                {tr('حذف', 'Remove')}
              </button>
            </label>
          ))}
          <button
            type="button" className="wa-agenda-mini"
            onClick={() => {
              setVariables([...rows, { rowId: `row-${nextRowId}`, variable: 'name' }]);
              setNextRowId(nextRowId + 1);
            }}
          >
            {tr('إضافة متغير', 'Add variable')}
          </button>
        </>
      )}
    </fieldset>
  );
}

/**
 * Consent aliases (#461): public visitors whose form consent bound their
 * phone as a delivery identity. Revoking stops binding at once and
 * supersedes pending offers/reminders to that number.
 */
export function AgendaConsentAliasesPanel(props: {
  aliases: AgendaConsentAliasDto[];
  onRevoke: (jid: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <section className="wa-agenda-panel" aria-label={tr('هويات الموافقة', 'Consent identities')}>
      <h3>{tr('هويات الزوار بموافقتهم', 'Visitor consent identities')}</h3>
      <p className="wa-agent-hint">
        {tr('زوار الصفحة العامة الذين وافقوا صراحةً على استلام رسائل واتساب؛ تُربط أرقامهم كهوية تسليم حتى لو لم يراسلوك من قبل. الإلغاء يوقف التسليم فورًا ويُلغي الرسائل المعلّقة.',
          'Public visitors who explicitly consented to WhatsApp messages; their numbers bind as delivery identities even if they never messaged you. Revoking stops delivery at once and cancels pending messages.')}
      </p>
      {props.aliases.length === 0 && (
        <p className="wa-agent-hint">{tr('لا توجد هويات موافقة بعد.', 'No consent identities yet.')}</p>
      )}
      {props.aliases.map(alias => (
        <div key={alias.jid} className="wa-agenda-row">
          <span dir="ltr">{alias.jid.replace('@s.whatsapp.net', '')}</span>
          <span className="wa-agenda-delivery">
            {alias.state === 'active'
              ? tr('مفعّلة', 'Active')
              : tr('ملغاة', 'Revoked')}
          </span>
          {alias.state === 'active' && (
            <button type="button" className="wa-secondary-button" onClick={() => props.onRevoke(alias.jid)}>
              {tr('إلغاء', 'Revoke')}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

/**
 * Booking offers (#461 moderator booking lane): the verified slot offers
 * the moderator sent in chat and how each settled — held, confirmed, or
 * lapsed. Read-only audit; offers are created by the lane or the owner API.
 */
export function AgendaBookingOffersPanel(props: { offers: AgendaBookingOfferDto[] }) {
  const { tr, language } = useLocale();
  const stateLabel = (state: AgendaBookingOfferDto['state']): string => {
    switch (state) {
      case 'offered': return tr('بانتظار الاختيار', 'Awaiting pick');
      case 'held': return tr('محجوز مؤقتًا', 'Held');
      case 'confirmed': return tr('تم الحجز', 'Booked');
      case 'lapsed': return tr('انتهى', 'Lapsed');
      case 'superseded': return tr('استُبدل', 'Superseded');
      case 'cancelled': return tr('أُلغي', 'Cancelled');
      default: return state;
    }
  };
  const startLabel = (offer: AgendaBookingOfferDto): string => {
    const startMs = offer.claimedStartMs ?? offer.slots[0]?.startMs;
    if (startMs === undefined) return '';
    return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', {
      weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(startMs));
  };
  return (
    <section className="wa-agenda-panel" aria-label={tr('عروض الحجز', 'Booking offers')}>
      <h3>{tr('عروض الحجز داخل المحادثة', 'In-chat booking offers')}</h3>
      <p className="wa-agent-hint">
        {tr('عندما يطلب عميل حجزًا يعرض المساعد مواعيد متحققًا منها كاختيارات قابلة للضغط؛ الضغطة تحجز الموعد مؤقتًا ثم تؤكده. لا تُعرض أبدًا مواعيد غير متحقق منها.',
          'When a customer asks to book, the assistant offers verified times as tappable choices; a tap holds the slot and a confirm tap books it. Unverified times are never offered.')}
      </p>
      {props.offers.length === 0 && (
        <p className="wa-agent-hint">{tr('لا توجد عروض حجز بعد.', 'No booking offers yet.')}</p>
      )}
      {props.offers.slice(0, 20).map(offer => (
        <div key={offer.id} className="wa-agenda-row">
          <span dir="ltr">{offer.chatId.replace('@s.whatsapp.net', '')}</span>
          <span>{offer.serviceId} · {startLabel(offer)}</span>
          <span className="wa-agenda-delivery">{stateLabel(offer.state)}</span>
        </div>
      ))}
    </section>
  );
}

/**
 * Message settings (#461): approved Meta templates for out-of-window
 * offers/reminders plus the reminder lead. Saving is registry-validated
 * server-side; refusals surface verbatim so the owner can fix the template.
 */
export function AgendaMessageSettingsPanel(props: {
  settings: AgendaMessageSettingsDto;
  onSave: (settings: AgendaMessageSettingsDto) => void;
}) {
  const { tr } = useLocale();
  const [draft, setDraft] = useState<AgendaMessageSettingsDto>(props.settings);
  return (
    <section className="wa-agenda-panel" aria-label={tr('رسائل المواعيد', 'Appointment messages')}>
      <h3>{tr('رسائل المواعيد والتذكيرات', 'Appointment messages & reminders')}</h3>
      <p className="wa-agent-hint">
        {tr('خارج نافذة خدمة العملاء (٢٤ ساعة) لا يقبل واتساب الرسائل الحرة؛ تُرسل العروض والتذكيرات بقالب معتمد، وإن تعذّر ذلك تتوقف الرسالة مع إظهار السبب بدل أن تضيع بصمت.',
          'Outside the 24-hour customer-service window WhatsApp refuses free-form messages; offers and reminders ride an approved template, and when that is impossible the message holds with its reason shown instead of dropping silently.')}
      </p>
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          props.onSave(draft);
        }}
      >
        <TemplateFields
          label={tr('قالب عروض قائمة الانتظار', 'Waitlist offer template')}
          value={draft.offerTemplate}
          onChange={offerTemplate => setDraft({ ...draft, offerTemplate })}
        />
        <TemplateFields
          label={tr('قالب تذكير الحجز', 'Booking reminder template')}
          value={draft.reminderTemplate}
          onChange={reminderTemplate => setDraft({ ...draft, reminderTemplate })}
        />
        <label className="wa-agenda-check">
          <input
            type="checkbox" checked={draft.remindersEnabled}
            onChange={event => setDraft({ ...draft, remindersEnabled: event.target.checked })}
          />
          {tr('إرسال تذكير قبل الموعد المؤكد', 'Send a reminder before confirmed appointments')}
        </label>
        <label>
          {tr('قبل الموعد بـ (دقيقة)', 'Reminder lead (minutes)')}
          <input
            type="number" min={15} max={10080} value={draft.reminderLeadMinutes}
            onChange={event => setDraft({ ...draft, reminderLeadMinutes: Number(event.target.value) })}
          />
        </label>
        <button type="submit" className="wa-primary-button">{tr('حفظ إعدادات الرسائل', 'Save message settings')}</button>
      </form>
    </section>
  );
}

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
  });
  const [bindingHealth, setBindingHealth] = useState<AgendaBindingHealthDto[]>([]);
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
    setAppointments(appointmentsResult.appointments.filter(a => a.providerId === active.providerId));
    setWaitlist(waitlistResult.entries);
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
  }, [describeError, loadWeek]);

  const refresh = useCallback(async () => {
    if (!schedule || !weekStartKey) return;
    setError('');
    try {
      await loadWeek(schedule, weekStartKey);
      setStatus(await agendaApi.status());
      setBindingHealth((await agendaApi.calendarHealth()).health);
    } catch (err) {
      setError(describeError(err));
    }
  }, [describeError, loadWeek, schedule, weekStartKey]);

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
        </>
      )}
    </section>
  );
}
