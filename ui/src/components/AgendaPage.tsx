import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3,
  Copy, KeyRound, RefreshCw, UserX, Video, X,
} from 'lucide-react';
import {
  agendaApi,
  personFilterPersonsFromText,
  reminderLeadsFromText,
  type AgendaAppointmentDto,
  type AgendaBindingDto,
  type AgendaBindingHealthDto,
  type AgendaOAuthResultDto,
  type AgendaPersonFilterDto,
  type AgendaReminderChannelsDto,
  type AgendaReminderDeliveryDto,
  type AgendaReminderDeliveryState,
  type AgendaReminderOptoutEventDto,
  type AgendaReminderStatusDto,
  type AgendaReminderSuppressionDto,
  type AgendaReminderTransportsDto,
  type AgendaPaymentConfigDto,
  type AgendaPaymentDto,
  type AgendaPaymentStatusDto,
  type AgendaServicePaymentDto,
  type AgendaSuppressionSource,
  type AgendaScheduleDto,
  type AgendaSlotDto,
  type AgendaStatusDto,
  type AgendaPublicBookingDto,
  type AgendaPublicPageDto,
  type AgendaPublicWaitlistDto,
  type AgendaWaitlistEntryDto,
  type AgendaMessageSettingsDto,
  type AgendaTemplateDto,
  type AgendaConsentAliasDto,
  type AgendaBookingOfferDto,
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
  /** Effective person filter the slots were read under (#461 remainder). */
  personFilter?: AgendaPersonFilterDto;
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
    // A priced hold waiting on its verified payment reads payment_pending.
    if (appointment.status === 'held' && appointment.payment?.state === 'payment_pending') {
      return tr('بانتظار الدفع', 'Payment pending');
    }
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
                  {appointment.payment?.state === 'refund_pending' &&
                    ` · ${tr('استرداد معلّق', 'refund pending')}`}
                  {appointment.payment?.state === 'partially_refunded' &&
                    ` · ${tr('استرداد جزئي', 'partially refunded')}`}
                  {appointment.payment?.state === 'balance_overdue' &&
                    ` · ${tr('الباقي متأخر', 'balance overdue')}`}
                </span>
                {appointment.payment?.state === 'payment_pending' && appointment.payment.checkoutUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.payment.checkoutUrl}
                    target="_blank" rel="noopener noreferrer">
                    {tr('رابط الدفع', 'Payment link')} · {((appointment.payment.depositMinor ?? appointment.payment.amountMinor) / 100).toFixed(2)} {appointment.payment.currency}
                  </a>
                )}
                {(appointment.payment?.state === 'balance_pending' || appointment.payment?.state === 'balance_overdue' ||
                  appointment.payment?.state === 'deposit_paid') && appointment.payment.balanceCheckoutUrl && (
                  <a className="wa-agenda-meeting-link" href={appointment.payment.balanceCheckoutUrl}
                    target="_blank" rel="noopener noreferrer">
                    {tr('رابط الباقي', 'Balance link')} · {(appointment.payment.balanceMinor / 100).toFixed(2)} {appointment.payment.currency}
                  </a>
                )}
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
        {props.personFilter?.enabled &&
          ` ${tr('تصفية حسب الشخص مفعّلة', 'Person filter on')} (${props.personFilter.persons.join(', ')}).`}
      </p>
    </div>
  );
}

export type MicrosoftTenantChoice = 'common' | 'organizations' | 'consumers' | 'custom';

function isMicrosoftTenantChoice(value: string): value is MicrosoftTenantChoice {
  return value === 'common' || value === 'organizations' || value === 'consumers' || value === 'custom';
}

/** Microsoft tenant picker (#461 remainder): named tenants or a validated custom GUID. */
export function MicrosoftTenantPicker(props: {
  choice: MicrosoftTenantChoice;
  customGuid: string;
  onChoice: (choice: MicrosoftTenantChoice) => void;
  onCustomGuid: (guid: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <>
      <label>
        {tr('مستأجر Microsoft (Tenant)', 'Microsoft tenant')}
        <select
          value={props.choice}
          onChange={event => {
            if (isMicrosoftTenantChoice(event.target.value)) props.onChoice(event.target.value);
          }}
        >
          <option value="common">{tr('عام (حسابات عمل وشخصية)', 'Common (work + personal)')}</option>
          <option value="organizations">{tr('منظمات فقط', 'Organizations only')}</option>
          <option value="consumers">{tr('حسابات شخصية فقط', 'Consumers only')}</option>
          <option value="custom">{tr('مستأجر محدد (GUID)', 'Specific tenant (GUID)')}</option>
        </select>
      </label>
      {props.choice === 'custom' && (
        <label>
          {tr('معرّف المستأجر (GUID)', 'Tenant id (GUID)')}
          <input
            value={props.customGuid}
            dir="ltr"
            placeholder="123e4567-e89b-12d3-a456-426614174000"
            onChange={event => props.onCustomGuid(event.target.value)}
          />
        </label>
      )}
    </>
  );
}

/**
 * Cross-provider person filter (#461 remainder): when on, external events
 * block this provider only when they verifiably involve a listed person.
 * Unverifiable events still block — the hint says so in both locales.
 */
export function PersonFilterFields(props: {
  enabled: boolean;
  personsText: string;
  onEnabled: (enabled: boolean) => void;
  onPersonsText: (text: string) => void;
}) {
  const { tr } = useLocale();
  return (
    <>
      <label className="wa-agenda-check">
        <input type="checkbox" checked={props.enabled}
          onChange={event => props.onEnabled(event.target.checked)} />
        {tr('تصفية الأحداث حسب الشخص (تقويم مشترك)', 'Filter events by person (shared calendar)')}
      </label>
      {props.enabled && (
        <>
          <label>
            {tr('الأشخاص (بريد إلكتروني أو رقم واتساب، واحد في كل سطر)', 'People (email or WhatsApp number, one per line)')}
            <textarea
              value={props.personsText}
              dir="ltr"
              rows={3}
              placeholder={'dr@example.com\n201111222333@s.whatsapp.net'}
              onChange={event => props.onPersonsText(event.target.value)}
            />
          </label>
          <p className="wa-agent-hint">
            {tr('الأحداث التي لا تخص أي شخص مدرج لن تحجب المواعيد. الأحداث التي لا يمكن التحقق من أطرافها تظل حاجبة دائمًا.',
              'Events involving none of the listed people will not block slots. Events whose parties cannot be verified always still block.')}
          </p>
        </>
      )}
    </>
  );
}

function isTestChannelChoice(value: string): value is 'email' | 'sms' | 'whatsapp' {
  return value === 'email' || value === 'sms' || value === 'whatsapp';
}

function isReminderChannelChoice(value: string): value is 'email' | 'sms' {
  return value === 'email' || value === 'sms';
}

function isSmtpSecureChoice(value: string): value is 'tls' | 'starttls' | 'plain' {
  return value === 'tls' || value === 'starttls' || value === 'plain';
}

function isReminderDeliveryState(value: string): value is AgendaReminderDeliveryState {
  return value in REMINDER_STATE_LABELS;
}

const SUPPRESSION_SOURCE_LABELS: Record<AgendaSuppressionSource, [string, string]> = {
  owner: ['سجّله المالك', 'recorded by owner'],
  sms_webhook: ['رسالة STOP واردة', 'inbound STOP'],
  email_unsubscribe: ['رابط إلغاء البريد', 'email unsubscribe'],
};

const OPTOUT_ACTION_LABELS: Record<AgendaReminderOptoutEventDto['action'], [string, string]> = {
  suppressed: ['تم الإيقاف', 'Suppressed'],
  unsuppressed: ['أعيد التفعيل', 'Re-enabled'],
  ignored: ['رسالة عادية — بلا تغيير', 'Ordinary message — no change'],
};

const REMINDER_STATE_LABELS: Record<AgendaReminderDeliveryState, [string, string]> = {
  pending: ['قيد الانتظار', 'Pending'],
  sent: ['تم الإرسال', 'Sent'],
  failed: ['فشل — ستعاد المحاولة', 'Failed — will retry'],
  dead: ['فشل نهائي', 'Failed permanently'],
  suppressed: ['موقوف (إلغاء اشتراك)', 'Suppressed (opted out)'],
  unconfigured: ['القناة غير مهيأة', 'Channel unconfigured'],
  no_address: ['لا يوجد عنوان', 'No address on file'],
  skipped_cancelled: ['تخطي (ألغي الحجز)', 'Skipped (booking changed)'],
  missed: ['فات الموعد', 'Missed window'],
  uncertain: ['غير مؤكد — قد يكون وصل', 'Uncertain — may have arrived'],
  held: ['محجوز — بانتظار الإرسال', 'Held — awaiting send'],
};

/** Named template-hold reasons (#461 remainder): why a held WhatsApp reminder waits. */
const TEMPLATE_HOLD_LABELS: Record<string, [string, string]> = {
  template_not_configured: ['لا يوجد قالب واتساب معتمد مهيأ', 'No approved WhatsApp template configured'],
  template_unapproved: ['القالب غير معتمد حاليًا من ميتا', 'Template not currently approved by Meta'],
  template_variable_missing: ['قيمة متغير في القالب غير متوفرة', 'A template variable value is missing'],
  dispatch_blocked: ['رفض الإرسال عند التحقق — ستعاد المحاولة', 'Dispatch refused at verification — will retry'],
  legacy_draft_pending: ['محجوز لمسودة سابقة', 'Held by an earlier draft'],
};

function holdReasonLabel(delivery: AgendaReminderDeliveryDto): [string, string] | null {
  if (delivery.state !== 'held' || !delivery.lastError) return null;
  return TEMPLATE_HOLD_LABELS[delivery.lastError] ?? [delivery.lastError, delivery.lastError];
}

/** Unified (agenda + SendLedger) state label for one delivery row. */
function unifiedStateLabel(delivery: AgendaReminderDeliveryDto): [string, string] {
  if (delivery.unifiedState === 'sending') return ['جارٍ الإرسال', 'Sending'];
  if (delivery.unifiedState && isReminderDeliveryState(delivery.unifiedState)) {
    return REMINDER_STATE_LABELS[delivery.unifiedState];
  }
  return REMINDER_STATE_LABELS[delivery.state];
}

/**
 * Reminder channels (#461, unified ledger): per-service WhatsApp/email/SMS
 * enablement, env-name transport config, the audited delivery ledger with
 * unified SendLedger state for WhatsApp rows, and opt-out suppressions. A
 * delivery that cannot send records its honest state instead of dropping
 * silently.
 */
export function ReminderChannelsPanel(props: {
  channels: AgendaReminderChannelsDto | null;
  status: AgendaReminderStatusDto | null;
  deliveries: AgendaReminderDeliveryDto[];
  suppressions: AgendaReminderSuppressionDto[];
  optoutEvents: AgendaReminderOptoutEventDto[];
  onSaveChannels: (channels: AgendaReminderChannelsDto | null) => void;
  onSaveTransports: (transports: AgendaReminderTransportsDto) => void;
  onSuppress: (channel: 'email' | 'sms', address: string) => void;
  onUnsuppress: (channel: 'email' | 'sms', address: string) => void;
  onTest: (channel: 'email' | 'sms' | 'whatsapp', address: string) => void;
}) {
  const { tr } = useLocale();
  const [whatsappOn, setWhatsappOn] = useState(props.channels?.whatsapp ?? true);
  const [emailOn, setEmailOn] = useState(props.channels?.email ?? false);
  const [smsOn, setSmsOn] = useState(props.channels?.sms ?? false);
  const [leadsText, setLeadsText] = useState((props.channels?.leadMinutes ?? [1440, 60]).join(', '));
  const smtp = props.status?.transports.smtp;
  const smsHook = props.status?.transports.smsWebhook;
  const [smtpForm, setSmtpForm] = useState<{
    hostEnv: string; portEnv: string; secure: 'tls' | 'starttls' | 'plain';
    userEnv: string; passEnv: string; fromEnv: string;
  }>({
    hostEnv: smtp?.hostEnv ?? '', portEnv: smtp?.portEnv ?? '',
    secure: smtp?.secure ?? 'starttls',
    userEnv: smtp?.userEnv ?? '', passEnv: smtp?.passEnv ?? '', fromEnv: smtp?.fromEnv ?? '',
  });
  const [smsForm, setSmsForm] = useState({ urlEnv: smsHook?.urlEnv ?? '', secretEnv: smsHook?.secretEnv ?? '' });
  const optout = props.status?.transports.optout;
  const [optoutForm, setOptoutForm] = useState({
    smsSecretEnv: optout?.smsSecretEnv ?? '', emailSecretEnv: optout?.emailSecretEnv ?? '',
    publicBaseUrlEnv: optout?.publicBaseUrlEnv ?? '',
  });
  const [suppressForm, setSuppressForm] = useState({ channel: 'email' as 'email' | 'sms', address: '' });
  const waTemplate = props.status?.transports.whatsappTemplate;
  const [templateForm, setTemplateForm] = useState({
    name: waTemplate?.name ?? '', languageCode: waTemplate?.languageCode ?? 'en_US',
    bindings: (waTemplate?.bindings ?? []).join(', '),
    testNumber: props.status?.transports.whatsappTestNumber ?? '',
  });
  const [testForm, setTestForm] = useState({ channel: 'email' as 'email' | 'sms' | 'whatsapp', address: '' });
  const counts = props.status?.deliveryCounts ?? {};
  const countText = Object.entries(counts)
    .map(([state, count]) => `${count} ${tr(...(isReminderDeliveryState(state)
      ? REMINDER_STATE_LABELS[state] : [state, state] as [string, string]))}`)
    .join(' · ');
  return (
    <section className="wa-agenda-panel" aria-label={tr('قنوات تذكير المواعيد', 'Appointment reminder channels')}>
      <h3>{tr('تذكيرات المواعيد', 'Appointment reminders')}</h3>
      <p className="wa-agent-hint">
        {tr('كل قنوات التذكير (واتساب والبريد والرسائل النصية) تعمل من سجل توصيل واحد؛ تذكيرات واتساب تُرسَل عبر سجل الإرسال بحالة موحدة، وأي تذكير لا يمكن إرساله يُسجَّل بحالته الصريحة بدل أن يضيع بصمت.',
          'Every reminder channel (WhatsApp, email, SMS) runs from one delivery ledger; WhatsApp reminders send through the send ledger with a unified state, and a reminder that cannot send records its honest state instead of dropping silently.')}
        {props.status && ` ${tr('واتساب', 'WhatsApp')}: ${props.status.whatsappConfigured
          ? tr('يعمل', 'on') : tr('غير مهيأ', 'not configured')} · ${tr('البريد', 'Email')}: ${props.status.emailConfigured
          ? tr('مهيأ', 'configured') : tr('غير مهيأ', 'not configured')} · SMS: ${props.status.smsConfigured
          ? tr('مهيأة', 'configured') : tr('غير مهيأة', 'not configured')}.`}
        {props.status && ` ${tr('استقبال الإلغاء', 'Opt-out ingestion')}: SMS STOP ${props.status.optout.smsInboundConfigured
          ? tr('يعمل', 'on') : tr('متوقف', 'off')} · ${tr('رابط إلغاء البريد', 'email unsubscribe')} ${props.status.optout.emailUnsubscribeConfigured
          ? tr('يعمل', 'on') : tr('متوقف', 'off')}.`}
        {props.status?.whatsappTransportKind === 'meta-cloud' && ` ${tr('قالب خارج النافذة', 'Out-of-window template')}: ${props.status.whatsappTemplateSendable
          ? tr('معتمد وجاهز', 'approved and ready')
          : props.status.whatsappTemplateConfigured
            ? tr('مهيأ لكن غير معتمد حاليًا', 'configured but not currently approved')
            : tr('غير مهيأ — التذكيرات خارج النافذة تنتظر', 'not configured — out-of-window reminders wait')}.`}
        {countText && ` ${countText}.`}
      </p>
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          props.onSaveChannels({
            leadMinutes: reminderLeadsFromText(leadsText),
            email: emailOn, sms: smsOn, whatsapp: whatsappOn,
          });
        }}
      >
        <label className="wa-agenda-check">
          <input type="checkbox" checked={whatsappOn} onChange={event => setWhatsappOn(event.target.checked)} />
          {tr('تذكير واتساب', 'WhatsApp reminders')}
        </label>
        <label className="wa-agenda-check">
          <input type="checkbox" checked={emailOn} onChange={event => setEmailOn(event.target.checked)} />
          {tr('تذكير بالبريد الإلكتروني', 'Email reminders')}
        </label>
        <label className="wa-agenda-check">
          <input type="checkbox" checked={smsOn} onChange={event => setSmsOn(event.target.checked)} />
          {tr('تذكير برسالة نصية SMS', 'SMS reminders')}
        </label>
        {(whatsappOn || emailOn || smsOn) && (
          <label>
            {tr('قبل الموعد بـ (دقائق، حتى ٣ قيم)', 'Minutes before start (up to 3 values)')}
            <input value={leadsText} dir="ltr" placeholder="1440, 60"
              onChange={event => setLeadsText(event.target.value)} />
          </label>
        )}
        <button type="submit" className="wa-primary-button">{tr('حفظ قنوات الخدمة', 'Save service channels')}</button>
      </form>
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          props.onSaveTransports({
            smtp: smtpForm.hostEnv.trim() ? {
              hostEnv: smtpForm.hostEnv.trim(), portEnv: smtpForm.portEnv.trim() || null,
              secure: smtpForm.secure,
              userEnv: smtpForm.userEnv.trim() || null, passEnv: smtpForm.passEnv.trim() || null,
              fromEnv: smtpForm.fromEnv.trim(),
            } : null,
            smsWebhook: smsForm.urlEnv.trim() ? {
              urlEnv: smsForm.urlEnv.trim(), secretEnv: smsForm.secretEnv.trim(),
            } : null,
            optout: (optoutForm.smsSecretEnv.trim() || optoutForm.emailSecretEnv.trim() ||
              optoutForm.publicBaseUrlEnv.trim()) ? {
              smsSecretEnv: optoutForm.smsSecretEnv.trim() || null,
              emailSecretEnv: optoutForm.emailSecretEnv.trim() || null,
              publicBaseUrlEnv: optoutForm.publicBaseUrlEnv.trim() || null,
            } : null,
            whatsappTemplate: templateForm.name.trim() ? {
              name: templateForm.name.trim(),
              languageCode: templateForm.languageCode.trim() || 'en_US',
              bindings: templateForm.bindings.split(/[\s,;]+/u).map(b => b.trim()).filter(b => b.length > 0)
                .filter((b): b is 'name' | 'service' | 'provider' | 'start' | 'link' | 'minutes_left' =>
                  ['name', 'service', 'provider', 'start', 'link', 'minutes_left'].includes(b)),
            } : null,
            whatsappTestNumber: templateForm.testNumber.trim() || null,
          });
        }}
      >
        <label>
          {tr('متغير مضيف SMTP', 'SMTP host env-var')}
          <input value={smtpForm.hostEnv} dir="ltr" placeholder="WA_REMINDER_SMTP_HOST"
            onChange={event => setSmtpForm({ ...smtpForm, hostEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير منفذ SMTP (اختياري)', 'SMTP port env-var (optional)')}
          <input value={smtpForm.portEnv} dir="ltr" placeholder="WA_REMINDER_SMTP_PORT"
            onChange={event => setSmtpForm({ ...smtpForm, portEnv: event.target.value })} />
        </label>
        <label>
          {tr('وضع التشفير', 'TLS mode')}
          <select value={smtpForm.secure} onChange={event => {
            if (isSmtpSecureChoice(event.target.value)) {
              setSmtpForm({ ...smtpForm, secure: event.target.value });
            }
          }}>
            <option value="starttls">STARTTLS</option>
            <option value="tls">TLS</option>
            <option value="plain">{tr('بدون تشفير', 'Plain')}</option>
          </select>
        </label>
        <label>
          {tr('متغير مستخدم SMTP', 'SMTP user env-var')}
          <input value={smtpForm.userEnv} dir="ltr" placeholder="WA_REMINDER_SMTP_USER"
            onChange={event => setSmtpForm({ ...smtpForm, userEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير كلمة مرور SMTP', 'SMTP password env-var')}
          <input value={smtpForm.passEnv} dir="ltr" placeholder="WA_REMINDER_SMTP_PASS"
            onChange={event => setSmtpForm({ ...smtpForm, passEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير عنوان المرسل', 'From-address env-var')}
          <input value={smtpForm.fromEnv} dir="ltr" placeholder="WA_REMINDER_SMTP_FROM"
            onChange={event => setSmtpForm({ ...smtpForm, fromEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير رابط ويب هوك SMS', 'SMS webhook URL env-var')}
          <input value={smsForm.urlEnv} dir="ltr" placeholder="WA_REMINDER_SMS_URL"
            onChange={event => setSmsForm({ ...smsForm, urlEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير سر توقيع SMS', 'SMS signing-secret env-var')}
          <input value={smsForm.secretEnv} dir="ltr" placeholder="WA_REMINDER_SMS_SECRET"
            onChange={event => setSmsForm({ ...smsForm, secretEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير سر SMS الوارد (STOP)', 'Inbound SMS secret env-var (STOP)')}
          <input value={optoutForm.smsSecretEnv} dir="ltr" placeholder="WA_REMINDER_SMS_IN_SECRET"
            onChange={event => setOptoutForm({ ...optoutForm, smsSecretEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير سر رابط إلغاء البريد', 'Email unsubscribe secret env-var')}
          <input value={optoutForm.emailSecretEnv} dir="ltr" placeholder="WA_REMINDER_UNSUB_SECRET"
            onChange={event => setOptoutForm({ ...optoutForm, emailSecretEnv: event.target.value })} />
        </label>
        <label>
          {tr('متغير الرابط العام الأساسي', 'Public base URL env-var')}
          <input value={optoutForm.publicBaseUrlEnv} dir="ltr" placeholder="WA_REMINDER_PUBLIC_BASE"
            onChange={event => setOptoutForm({ ...optoutForm, publicBaseUrlEnv: event.target.value })} />
        </label>
        <label>
          {tr('قالب واتساب المعتمد (خارج نافذة ٢٤ ساعة)', 'Approved WhatsApp template (outside 24h window)')}
          <input value={templateForm.name} dir="ltr" placeholder="appointment_reminder"
            onChange={event => setTemplateForm({ ...templateForm, name: event.target.value })} />
        </label>
        <label>
          {tr('لغة القالب', 'Template language')}
          <input value={templateForm.languageCode} dir="ltr" placeholder="en_US"
            onChange={event => setTemplateForm({ ...templateForm, languageCode: event.target.value })} />
        </label>
        <label>
          {tr('متغيرات القالب بالترتيب (name, service, provider, start, link, minutes_left)', 'Template variables in order (name, service, provider, start, link, minutes_left)')}
          <input value={templateForm.bindings} dir="ltr" placeholder="name, service, start"
            onChange={event => setTemplateForm({ ...templateForm, bindings: event.target.value })} />
        </label>
        <label>
          {tr('رقم واتساب الخاص بك (لرسائل الاختبار فقط)', 'Your own WhatsApp number (test sends only)')}
          <input value={templateForm.testNumber} dir="ltr" placeholder="201999888777"
            onChange={event => setTemplateForm({ ...templateForm, testNumber: event.target.value })} />
        </label>
        <button type="submit" className="wa-primary-button">{tr('حفظ إعدادات النقل', 'Save transports')}</button>
      </form>
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          if (testForm.address.trim()) props.onTest(testForm.channel, testForm.address.trim());
        }}
      >
        <label>
          {tr('قناة الاختبار', 'Test channel')}
          <select value={testForm.channel} onChange={event => {
            if (isTestChannelChoice(event.target.value)) {
              setTestForm({ ...testForm, channel: event.target.value });
            }
          }}>
            <option value="email">{tr('بريد', 'Email')}</option>
            <option value="sms">SMS</option>
            <option value="whatsapp">{tr('واتساب', 'WhatsApp')}</option>
          </select>
        </label>
        <label>
          {tr('عنوان الاختبار', 'Test address')}
          <input value={testForm.address} dir="ltr"
            onChange={event => setTestForm({ ...testForm, address: event.target.value })} />
        </label>
        {testForm.channel === 'whatsapp' && (
          <p className="wa-agent-hint">
            {tr('رسالة اختبار واتساب تصل إلى رقمك المهيأ فقط — أبدًا إلى عميل. أي رقم آخر يُرفض.',
              'A WhatsApp test goes only to your configured number — never to a customer. Any other number is refused.')}
          </p>
        )}
        <button type="submit" className="wa-secondary-button">{tr('إرسال رسالة اختبار', 'Send test')}</button>
      </form>
      {props.deliveries.length > 0 && (
        <div aria-label={tr('سجل التوصيل', 'Delivery ledger')}>
          {props.deliveries.slice(-8).map(delivery => (
            <div key={delivery.id} className="wa-agenda-row">
              <span>
                {delivery.channel === 'whatsapp' ? tr('واتساب', 'WhatsApp')
                  : delivery.channel === 'email' ? tr('بريد', 'Email') : 'SMS'} ·{' '}
                {tr(...unifiedStateLabel(delivery))} ·{' '}
                {delivery.kind === 'test'
                  ? tr('رسالة اختبار', 'test send')
                  : `${delivery.leadMinutes} ${tr('دقيقة قبل', 'min before')}`}
                {delivery.sendRoute === 'template' && ` · ${tr('عبر القالب', 'via template')}`}
                {delivery.attempts > 1 && ` · ${delivery.attempts} ${tr('محاولات', 'attempts')}`}
                {delivery.nativeMessageId && ` · ${delivery.nativeMessageId}`}
                {(() => { const hold = holdReasonLabel(delivery); return hold ? ` · ${tr(...hold)}` : ''; })()}
                {delivery.state !== 'held' && delivery.lastError && ` · ${delivery.lastError}`}
              </span>
            </div>
          ))}
        </div>
      )}
      <form
        className="wa-agenda-form"
        onSubmit={event => {
          event.preventDefault();
          if (suppressForm.address.trim()) props.onSuppress(suppressForm.channel, suppressForm.address.trim());
        }}
      >
        <label>
          {tr('قناة الإيقاف', 'Suppression channel')}
          <select value={suppressForm.channel} onChange={event => {
            if (isReminderChannelChoice(event.target.value)) {
              setSuppressForm({ ...suppressForm, channel: event.target.value });
            }
          }}>
            <option value="email">{tr('بريد', 'Email')}</option>
            <option value="sms">SMS</option>
          </select>
        </label>
        <label>
          {tr('عنوان ألغى الاشتراك', 'Opted-out address')}
          <input value={suppressForm.address} dir="ltr"
            onChange={event => setSuppressForm({ ...suppressForm, address: event.target.value })} />
        </label>
        <button type="submit" className="wa-secondary-button">{tr('إيقاف العنوان', 'Suppress address')}</button>
      </form>
      {props.suppressions.map(suppression => (
        <div key={`${suppression.channel}:${suppression.address}`} className="wa-agenda-row">
          <span dir="ltr">{suppression.channel} · {suppression.address}</span>
          <span>{tr(...SUPPRESSION_SOURCE_LABELS[suppression.source])}</span>
          <button type="button" className="wa-agenda-mini"
            onClick={() => props.onUnsuppress(suppression.channel, suppression.address)}>
            {tr('رفع الإيقاف', 'Unsuppress')}
          </button>
        </div>
      ))}
      {props.optoutEvents.length > 0 && (
        <div aria-label={tr('سجل أحداث الإلغاء', 'Opt-out event log')}>
          {props.optoutEvents.slice(-8).map(event => (
            <div key={event.id} className="wa-agenda-row">
              <span>
                {tr(...OPTOUT_ACTION_LABELS[event.action])} ·{' '}
                {event.channel === 'email' ? tr('بريد', 'Email') : 'SMS'} ·{' '}
                {tr(...SUPPRESSION_SOURCE_LABELS[event.source])}
                {event.keyword && ` · ${event.keyword}`}
              </span>
              <span dir="ltr">{event.address}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Refresh token shown exactly once after OAuth acquisition (#461 remainder).
 * The server never stores it; the owner copies it into the named env var.
 */
export function OAuthTokenOncePanel(props: { result: AgendaOAuthResultDto; onDismiss: () => void }) {
  const { tr } = useLocale();
  const { result } = props;
  const assignment = `${result.refreshTokenEnv}=${result.refreshToken}`;
  return (
    <div className="wa-agenda-oauth-result" role="alert">
      <p>
        <KeyRound size={14} />{' '}
        {tr('تم الحصول على رمز تجديد OAuth. يُعرض مرة واحدة فقط — انسخه الآن.',
          'OAuth refresh token acquired. It is shown once only — copy it now.')}
      </p>
      <p>
        {tr('ضعه في متغير البيئة التالي في إعدادات النشر (ملف .env بصلاحيات 0600)، ثم أعد تشغيل الخدمة. لا يُحفظ الرمز على الخادم أبدًا.',
          'Set it in the env var below in your deployment config (.env with 0600 permissions), then restart the service. The token is never stored on the server.')}
      </p>
      <code dir="ltr" className="wa-agenda-oauth-token">{assignment}</code>
      <p>
        {result.health.state === 'ok'
          ? tr('تم التحقق من صلاحية التفويض بنجاح.', 'The grant was verified healthy.')
          : `${tr('التحقق من التفويض لم ينجح بعد', 'Grant verification did not pass yet')}: ${result.health.detail}`}
      </p>
      <span className="wa-agenda-form-actions">
        <button
          type="button"
          className="wa-secondary-button"
          onClick={() => { void navigator.clipboard?.writeText(assignment).catch(() => undefined); }}
        >
          <Copy size={14} /> {tr('نسخ', 'Copy')}
        </button>
        <button type="button" className="wa-primary-button" onClick={props.onDismiss}>
          {tr('حفظته — إخفاء', 'Saved it — hide')}
        </button>
      </span>
    </div>
  );
}

function paymentStateLabel(state: string): [string, string] {
  switch (state) {
    case 'pending': return ['بانتظار الدفع', 'Payment pending'];
    case 'paid': return ['مدفوع', 'Paid'];
    case 'paid_manual': return ['مدفوع يدويًا', 'Paid manually'];
    case 'failed': return ['فشل الدفع', 'Payment failed'];
    case 'expired': return ['انتهى', 'Expired'];
    case 'voided': return ['ملغي', 'Voided'];
    case 'refund_pending': return ['استرداد معلّق', 'Refund pending'];
    case 'refunded': return ['مُسترد', 'Refunded'];
    case 'deposit_paid': return ['العربون مدفوع', 'Deposit paid'];
    case 'balance_pending': return ['بانتظار الباقي', 'Balance pending'];
    case 'balance_overdue': return ['الباقي متأخر', 'Balance overdue'];
    case 'partially_refunded': return ['استرداد جزئي', 'Partially refunded'];
    default: return [state, state];
  }
}

export function BookingPaymentsPanel(props: {
  terms: AgendaServicePaymentDto | null;
  status: AgendaPaymentStatusDto | null;
  payments: AgendaPaymentDto[];
  onSaveTerms: (terms: AgendaServicePaymentDto | null) => void;
  onSaveConfig: (config: AgendaPaymentConfigDto | null) => void;
  onRetry: (appointmentId: string) => void;
  onMarkPaid: (appointmentId: string) => void;
  onRequestRefund: (appointmentId: string) => void;
  onCompleteRefund: (appointmentId: string, amountMinor?: number) => void;
}) {
  const { tr } = useLocale();
  const [priced, setPriced] = useState(props.terms !== null);
  const [amountText, setAmountText] = useState(
    props.terms ? (props.terms.amountMinor / 100).toFixed(2) : '');
  const [currencyText, setCurrencyText] = useState(props.terms?.currency ?? 'EGP');
  const [depositMode, setDepositMode] = useState<'none' | 'amount' | 'percent'>(
    props.terms?.deposit?.kind ?? 'none');
  const [depositText, setDepositText] = useState(
    props.terms?.deposit?.kind === 'amount' ? (props.terms.deposit.amountMinor / 100).toFixed(2)
      : props.terms?.deposit?.kind === 'percent' ? String(props.terms.deposit.percent) : '');
  const [dueHoursText, setDueHoursText] = useState(
    String(props.terms?.deposit?.balanceDueHoursBefore ?? 0));
  const [refundText, setRefundText] = useState<Record<string, string>>({});
  const config = props.status?.config;
  const [configForm, setConfigForm] = useState({
    checkoutEndpointEnv: config?.checkoutEndpointEnv ?? '',
    apiSecretEnv: config?.apiSecretEnv ?? '',
    webhookSecretEnv: config?.webhookSecretEnv ?? '',
  });
  const counts = props.status?.counts;
  const countText = counts
    ? Object.entries(counts).filter(([, n]) => n > 0)
      .map(([state, n]) => `${tr(...paymentStateLabel(state))}: ${n}`).join(' · ')
    : '';
  const saveTerms = () => {
    if (!priced) {
      props.onSaveTerms(null);
      return;
    }
    const amountMinor = Math.round(Number(amountText) * 100);
    const dueHours = Math.round(Number(dueHoursText));
    const withDue = dueHours > 0 ? { balanceDueHoursBefore: dueHours } : {};
    const deposit = depositMode === 'amount'
      ? { kind: 'amount' as const, amountMinor: Math.round(Number(depositText) * 100), ...withDue }
      : depositMode === 'percent'
        ? { kind: 'percent' as const, percent: Math.round(Number(depositText)), ...withDue }
        : null;
    props.onSaveTerms({ amountMinor, currency: currencyText.trim().toUpperCase(), deposit });
  };
  return (
    <section className="wa-agenda-panel" aria-label={tr('مدفوعات الحجوزات', 'Booking payments')}>
      <h3>{tr('مدفوعات الحجوزات', 'Booking payments')}</h3>
      <p className="wa-agenda-hint">
        {tr('الدفع اختياري ومطفأ افتراضيًا. عند تسعير خدمة يبقى الحجز «بانتظار الدفع» حتى يؤكد مزوّد الدفع عبر webhook موقّع؛ روابط الدفع مستضافة لدى المزوّد ولا تصلنا بيانات بطاقات أبدًا. الاسترداد يدوي: أكمله لدى المزوّد ثم علّمه كمكتمل هنا.',
          'Payments are off by default. A priced service holds bookings payment_pending until the provider confirms by signed webhook; checkout links are hosted by the provider and card data never reaches this system. Refunds are manual: complete the refund at the provider, then mark it done here.')}
      </p>
      <p className="wa-agenda-hint">
        {props.status?.checkoutResolvable && props.status.webhookConfigured
          ? tr('خانة الدفع جاهزة: رابط الدفع والـ webhook يعملان.', 'Payment slot ready: checkout and webhook resolve.')
          : props.status?.configured
            ? tr('خانة الدفع مهيأة لكن متغيرات البيئة لا تكتمل بعد — الحجوزات المسعّرة ستنتظر بلا رابط دفع.', 'Payment slot configured but its env vars do not resolve yet — priced holds will wait without a checkout link.')
            : tr('خانة الدفع غير مهيأة.', 'Payment slot not configured.')}
        {countText ? ` ${countText}` : ''}
      </p>
      <div className="wa-agenda-form">
        <label>
          <input type="checkbox" checked={priced} onChange={event => setPriced(event.target.checked)} />{' '}
          {tr('هذه الخدمة مدفوعة', 'This service is priced')}
        </label>
        {priced && (
          <>
            <label>
              {tr('السعر', 'Price')}
              <input value={amountText} onChange={event => setAmountText(event.target.value)}
                inputMode="decimal" placeholder="250.00" />
            </label>
            <label>
              {tr('العملة (ISO)', 'Currency (ISO)')}
              <input value={currencyText} onChange={event => setCurrencyText(event.target.value)}
                placeholder="EGP" maxLength={3} />
            </label>
            <label>
              {tr('العربون', 'Deposit')}
              <select value={depositMode}
                onChange={event => {
                  const value = event.target.value;
                  if (value === 'none' || value === 'amount' || value === 'percent') setDepositMode(value);
                }}>
                <option value="none">{tr('بدون عربون (دفع كامل)', 'No deposit (full payment)')}</option>
                <option value="amount">{tr('مبلغ ثابت', 'Fixed amount')}</option>
                <option value="percent">{tr('نسبة من السعر', 'Percent of price')}</option>
              </select>
            </label>
            {depositMode !== 'none' && (
              <>
                <label>
                  {depositMode === 'amount' ? tr('مبلغ العربون', 'Deposit amount') : tr('نسبة العربون %', 'Deposit percent %')}
                  <input value={depositText} onChange={event => setDepositText(event.target.value)}
                    inputMode="decimal" placeholder={depositMode === 'amount' ? '100.00' : '40'} />
                </label>
                <label>
                  {tr('الباقي يستحق قبل الموعد بساعات', 'Balance due hours before appointment')}
                  <input value={dueHoursText} onChange={event => setDueHoursText(event.target.value)}
                    inputMode="numeric" placeholder="0" />
                </label>
              </>
            )}
          </>
        )}
        <span className="wa-agenda-form-actions">
          <button type="button" className="wa-secondary-button" onClick={saveTerms}>
            {tr('حفظ سعر الخدمة', 'Save service price')}
          </button>
        </span>
      </div>
      <div className="wa-agenda-form">
        <label>
          {tr('متغير رابط إنشاء الدفع', 'Checkout endpoint env')}
          <input value={configForm.checkoutEndpointEnv}
            onChange={event => setConfigForm({ ...configForm, checkoutEndpointEnv: event.target.value })}
            placeholder="PAY_CHECKOUT_URL" />
        </label>
        <label>
          {tr('متغير سر الـ API', 'API secret env')}
          <input value={configForm.apiSecretEnv}
            onChange={event => setConfigForm({ ...configForm, apiSecretEnv: event.target.value })}
            placeholder="PAY_API_SECRET" />
        </label>
        <label>
          {tr('متغير سر الـ webhook', 'Webhook secret env')}
          <input value={configForm.webhookSecretEnv}
            onChange={event => setConfigForm({ ...configForm, webhookSecretEnv: event.target.value })}
            placeholder="PAY_WEBHOOK_SECRET" />
        </label>
        <span className="wa-agenda-form-actions">
          <button type="button" className="wa-secondary-button"
            onClick={() => props.onSaveConfig({
              checkoutEndpointEnv: configForm.checkoutEndpointEnv.trim(),
              apiSecretEnv: configForm.apiSecretEnv.trim(),
              webhookSecretEnv: configForm.webhookSecretEnv.trim(),
            })}>
            {tr('حفظ خانة الدفع', 'Save payment slot')}
          </button>
          {props.status?.configured && (
            <button type="button" className="wa-secondary-button" onClick={() => props.onSaveConfig(null)}>
              {tr('إيقاف المدفوعات', 'Turn payments off')}
            </button>
          )}
        </span>
      </div>
      {props.payments.length > 0 && (
        <ul className="wa-agenda-deliveries">
          {props.payments.slice(0, 20).map(payment => (
            <li key={payment.id}>
              <span>
                {tr(...paymentStateLabel(payment.state))} · {(payment.amountMinor / 100).toFixed(2)} {payment.currency}
                {payment.depositMinor !== null && (
                  <> · {tr('عربون', 'deposit')} {(payment.depositMinor / 100).toFixed(2)}
                    {' · '}{tr('باقي', 'balance')} {(payment.balanceMinor / 100).toFixed(2)}</>
                )}
                {payment.refundedMinor > 0 && (
                  <> · {tr('مُسترد', 'refunded')} {(payment.refundedMinor / 100).toFixed(2)}</>
                )}
                {' · '}{payment.contactId.replace('@s.whatsapp.net', '')}
                {payment.lastError ? ` · ${payment.lastError}` : ''}
                {payment.balanceLastError ? ` · ${payment.balanceLastError}` : ''}
              </span>
              <span className="wa-agenda-form-actions">
                {payment.checkoutUrl && (
                  <a href={payment.checkoutUrl} target="_blank" rel="noopener noreferrer">
                    {tr('رابط الدفع', 'Payment link')}
                  </a>
                )}
                {payment.balanceCheckoutUrl && (
                  <a href={payment.balanceCheckoutUrl} target="_blank" rel="noopener noreferrer">
                    {tr('رابط الباقي', 'Balance link')}
                  </a>
                )}
                {(payment.state === 'pending' || payment.state === 'failed' ||
                  payment.state === 'deposit_paid' || payment.state === 'balance_pending' ||
                  payment.state === 'balance_overdue') && (
                  <>
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onRetry(payment.reservationId)}>
                      {tr('رابط جديد', 'New link')}
                    </button>
                    <button type="button" className="wa-agenda-mini" onClick={() => props.onMarkPaid(payment.reservationId)}>
                      {tr('تعليم كمدفوع', 'Mark paid')}
                    </button>
                  </>
                )}
                {(payment.state === 'paid' || payment.state === 'paid_manual' ||
                  payment.state === 'deposit_paid' || payment.state === 'balance_pending' ||
                  payment.state === 'balance_overdue') && (
                  <button type="button" className="wa-agenda-mini" onClick={() => props.onRequestRefund(payment.reservationId)}>
                    {tr('طلب استرداد', 'Request refund')}
                  </button>
                )}
                {(payment.state === 'refund_pending' || payment.state === 'partially_refunded') && (
                  <>
                    <input value={refundText[payment.id] ?? ''}
                      onChange={event => setRefundText({ ...refundText, [payment.id]: event.target.value })}
                      inputMode="decimal" placeholder={tr('جزئي (اختياري)', 'Partial (optional)')} />
                    <button type="button" className="wa-agenda-mini" onClick={() => {
                      const text = (refundText[payment.id] ?? '').trim();
                      props.onCompleteRefund(payment.reservationId,
                        text ? Math.round(Number(text) * 100) : undefined);
                    }}>
                      {tr('اكتمل الاسترداد', 'Refund done')}
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Delivery badge for one waitlist offer (#461): held states name their reason. */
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
 * Message settings (#461): the approved Meta template for out-of-window
 * waitlist offers. Booking reminder templates live in the reminder
 * channel settings above. Saving is registry-validated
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
      <h3>{tr('رسائل عروض قائمة الانتظار', 'Waitlist offer messages')}</h3>
      <p className="wa-agent-hint">
        {tr('خارج نافذة خدمة العملاء (٢٤ ساعة) لا يقبل واتساب الرسائل الحرة؛ تُرسل عروض قائمة الانتظار بقالب معتمد، وإن تعذّر ذلك يتوقف العرض مع إظهار السبب بدل أن يضيع بصمت.',
          'Outside the 24-hour customer-service window WhatsApp refuses free-form messages; waitlist offers ride an approved template, and when that is impossible the offer holds with its reason shown instead of dropping silently.')}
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
