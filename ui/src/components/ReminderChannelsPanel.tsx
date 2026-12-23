import { useState } from 'react';
import {
  reminderLeadsFromText,
  type AgendaReminderChannelsDto,
  type AgendaReminderDeliveryDto,
  type AgendaReminderDeliveryState,
  type AgendaReminderOptoutEventDto,
  type AgendaReminderStatusDto,
  type AgendaReminderSuppressionDto,
  type AgendaReminderTransportsDto,
  type AgendaSuppressionSource,
} from '../api/agenda';
import { useLocale } from '../locale-context';

/** Reminder channels (#461): transports, contacts, suppressions, opt-outs, test sends and the delivery log. Split out of AgendaPage.tsx for #270. */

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
