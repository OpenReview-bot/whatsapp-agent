import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { useLocale } from '../../locale-context';
import {
  EXECUTIVE_MESSAGE_LOCALES, NOTIFY_POLICIES, TEMPLATE_KEYS, TEMPLATE_VARIABLES, isMessageLocale, isNotifyPolicy,
  validTemplateText, validTimeZone, type ExecutiveMessageLocale, type ExecutiveTemplateKey, type NotifyPolicy,
} from './executive-validation';

export type ClaimAutoAccept = 'off' | '24' | '48' | '72' | '168';

export interface CeoAutopilotFormProps {
  autoFollowUp: boolean; setAutoFollowUp: Dispatch<SetStateAction<boolean>>;
  quietStart: number; setQuietStart: Dispatch<SetStateAction<number>>;
  quietEnd: number; setQuietEnd: Dispatch<SetStateAction<number>>;
  cadenceInput: string; setCadenceInput: Dispatch<SetStateAction<string>>;
  digestInput: string; setDigestInput: Dispatch<SetStateAction<string>>;
  timeZoneInput: string; setTimeZoneInput: Dispatch<SetStateAction<string>>;
  saving: boolean;
  scheduleValid: boolean;
  handleAutopilotSave: (e: FormEvent) => Promise<void>;
}

/** The follow-up schedule form in the CEO settings section. */
export function CeoAutopilotForm({
  autoFollowUp, setAutoFollowUp, quietStart, setQuietStart, quietEnd, setQuietEnd,
  cadenceInput, setCadenceInput, digestInput, setDigestInput, timeZoneInput, setTimeZoneInput,
  saving, scheduleValid, handleAutopilotSave,
}: CeoAutopilotFormProps) {
  const { tr } = useLocale();
  return (
        <form onSubmit={handleAutopilotSave} className="tc-schedule">
          <div className="tc-schedule-heading"><h3>{tr('جدولة المتابعة', 'Follow-up schedule')}</h3><p>{tr('اضبط فواصل التذكير ومواعيد الملخص وساعات الهدوء.', 'Set reminder intervals, digest times and quiet hours.')}</p></div>
          <label className="flex min-h-10 items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={autoFollowUp} onChange={(e) => setAutoFollowUp(e.target.checked)} disabled={saving} />
            <span>{tr('تفعيل المتابعة التلقائية (Auto-Follow-Up)', 'Auto-Initiate Follow-Up')}</span>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('فواصل التذكير (بالدقائق)', 'Nudge Cadence (mins)')}</span>
            <input type="text" dir="ltr" value={cadenceInput} onChange={(e) => setCadenceInput(e.target.value)} placeholder="180, 360, 60" disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('مواعيد الملخص اليومي (Digest)', 'Daily Digest Times')}</span>
            <input type="text" dir="ltr" value={digestInput} onChange={(e) => setDigestInput(e.target.value)} placeholder="10:00, 18:00" disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('ساعات الهدوء (من - إلى)', 'Quiet Hours (Start - End)')}</span>
            <div className="flex items-center gap-1" dir="ltr">
              <input type="number" aria-label={tr('بداية ساعات الهدوء', 'Quiet hours start')} min={0} max={23} value={Number.isNaN(quietStart) ? '' : quietStart} onChange={(e) => setQuietStart(e.target.valueAsNumber)} disabled={saving} className="min-h-10 w-16 rounded-md border border-[var(--wa-border)] bg-transparent px-2 text-sm" />
              <span>-</span>
              <input type="number" aria-label={tr('نهاية ساعات الهدوء', 'Quiet hours end')} min={0} max={23} value={Number.isNaN(quietEnd) ? '' : quietEnd} onChange={(e) => setQuietEnd(e.target.valueAsNumber)} disabled={saving} className="min-h-10 w-16 rounded-md border border-[var(--wa-border)] bg-transparent px-2 text-sm" />
            </div>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('المنطقة الزمنية', 'Time zone')}</span>
            <input type="text" dir="ltr" value={timeZoneInput} onChange={(e) => setTimeZoneInput(e.target.value)} placeholder="Africa/Cairo" aria-invalid={!validTimeZone(timeZoneInput) || undefined} disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
          </label>
          {!scheduleValid && <output className="tc-danger block text-sm">{tr('أدخل 1–5 فواصل صحيحة (5–10080 دقيقة)، و1–6 مواعيد صالحة، وساعات بين 0 و23، ومنطقة زمنية صالحة مثل Africa/Cairo.', 'Enter 1–5 whole intervals (5–10080 minutes), 1–6 valid times, hours from 0 to 23, and a valid time zone such as Africa/Cairo.')}</output>}
          <button type="submit" disabled={saving || !scheduleValid} className="min-h-10 rounded-md border border-[var(--wa-border)] px-4 text-sm font-medium">
            {tr('حفظ الجدولة', 'Save Schedule')}
          </button>
        </form>
  );
}

export interface CeoMessagesFormProps {
  messageLocale: ExecutiveMessageLocale; setMessageLocale: Dispatch<SetStateAction<ExecutiveMessageLocale>>;
  notifyPolicy: NotifyPolicy; setNotifyPolicy: Dispatch<SetStateAction<NotifyPolicy>>;
  claimAutoAccept: ClaimAutoAccept; setClaimAutoAccept: Dispatch<SetStateAction<ClaimAutoAccept>>;
  templateInputs: Record<ExecutiveTemplateKey, string>;
  setTemplateInputs: Dispatch<SetStateAction<Record<ExecutiveTemplateKey, string>>>;
  saving: boolean;
  templatesValid: boolean;
  handleMessagesSave: (e: FormEvent) => void;
}

/** The message language, notify policy and template form in the CEO settings section. */
export function CeoMessagesForm({
  messageLocale, setMessageLocale, notifyPolicy, setNotifyPolicy, claimAutoAccept, setClaimAutoAccept,
  templateInputs, setTemplateInputs, saving, templatesValid, handleMessagesSave,
}: CeoMessagesFormProps) {
  const { tr } = useLocale();
  const templateLabels: Record<ExecutiveTemplateKey, string> = {
    nudge1: tr('التذكير الأول', 'First reminder'),
    nudge2: tr('التذكير الثاني', 'Second reminder'),
    nudge3: tr('التذكير الأخير', 'Final reminder'),
    escalation: tr('رسالة التصعيد للـ CEO', 'Escalation to the CEO'),
  };
  const notifyPolicyLabels: Record<NotifyPolicy, string> = {
    important: tr('المهم بس: إنجاز، غياب، عائق أو انتظار زميل، أو رد محتاج تبص عليه (ملخص من غير كلام الموظف)', 'Only what matters: done, away, blocked or waiting on a teammate, or a reply that needs a look (a summary, never the employee\'s words)'),
    all: tr('كل رد، بكلام الموظف زي ما هو', 'Every reply, in the employee\'s own words'),
    digest_only: tr('ولا حاجة فورية، كله في الملخص', 'Nothing right away, everything in the digest'),
  };
  const localeLabels: Record<ExecutiveMessageLocale, string> = {
    'ar-EG': tr('عربي مصري', 'Egyptian Arabic'),
    'ar-SA': tr('عربي خليجي (سعودي)', 'Gulf Arabic (Saudi)'),
    ar: tr('عربي فصحى', 'Modern Standard Arabic'),
    en: tr('إنجليزي', 'English'),
  };
  return (
        <form onSubmit={handleMessagesSave} className="tc-schedule">
          <div className="tc-schedule-heading"><h3>{tr('لغة الرسائل وصياغتها', 'Message language and wording')}</h3><p>{tr('اختر لغة التذكيرات والتصعيد والملخص. اترك الحقل فارغًا لاستخدام الصياغة الافتراضية.', 'Pick the language of reminders, escalations and the digest. Leave a field empty to use the default wording.')}</p></div>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('اللغة', 'Language')}</span>
            <select value={messageLocale} onChange={(e) => { if (isMessageLocale(e.target.value)) setMessageLocale(e.target.value); }} disabled={saving} className="min-h-10 w-56 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
              {EXECUTIVE_MESSAGE_LOCALES.map((locale) => <option key={locale} value={locale}>{localeLabels[locale]}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('ردود الموظفين اللي توصل للـ CEO فوراً', 'Employee replies the CEO hears about right away')}</span>
            <select value={notifyPolicy} onChange={(e) => { if (isNotifyPolicy(e.target.value)) setNotifyPolicy(e.target.value); }} disabled={saving} className="min-h-10 w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
              {NOTIFY_POLICIES.map((policy) => <option key={policy} value={policy}>{notifyPolicyLabels[policy]}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>{tr('قبول تلقائي لإنجاز المهام منخفضة الأهمية بدون مراجعة', 'Auto-accept low-criticality completions without review')}</span>
            <select value={claimAutoAccept} onChange={(e) => { const value = e.target.value; if (value === 'off' || value === '24' || value === '48' || value === '72' || value === '168') setClaimAutoAccept(value); }} disabled={saving} className="min-h-10 w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
              <option value="off">{tr('مقفل: كل إنجاز يستنى مراجعتك', 'Off: every completion waits for your review')}</option>
              <option value="24">{tr('بعد 24 ساعة بدون اعتراض', 'After 24 hours without objection')}</option>
              <option value="48">{tr('بعد 48 ساعة بدون اعتراض', 'After 48 hours without objection')}</option>
              <option value="72">{tr('بعد 72 ساعة بدون اعتراض', 'After 72 hours without objection')}</option>
              <option value="168">{tr('بعد أسبوع بدون اعتراض', 'After a week without objection')}</option>
            </select>
            <span className="text-[var(--wa-text-muted)]">{tr('المهام العادية والمهمة تستنى مراجعتك دايماً، والملخص بيعلّم اللي اتقبل بدون مراجعة.', 'Normal and high-criticality tasks always wait for your review, and the digest marks anything accepted without review.')}</span>
          </label>
          {TEMPLATE_KEYS.map((key) => (
            <label key={key} className="flex flex-col gap-1 text-sm">
              <span>{templateLabels[key]} <span dir="ltr" className="text-[var(--wa-text-muted)]">{TEMPLATE_VARIABLES[key].map((v) => `{${v}}`).join(' ')}</span></span>
              <textarea value={templateInputs[key]} onChange={(e) => { const value = e.target.value; setTemplateInputs((prev) => ({ ...prev, [key]: value })); }} aria-invalid={!validTemplateText(key, templateInputs[key]) || undefined} maxLength={500} rows={2} disabled={saving} className="w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 py-2 text-sm" />
            </label>
          ))}
          {!templatesValid && <output className="tc-danger block text-sm">{tr('كل رسالة حتى 500 حرف، وتستخدم فقط المتغيرات المكتوبة بجانبها.', 'Each message can be up to 500 characters and use only the variables shown next to it.')}</output>}
          <button type="submit" disabled={saving || !templatesValid} className="min-h-10 rounded-md border border-[var(--wa-border)] px-4 text-sm font-medium">
            {tr('حفظ الرسائل', 'Save Messages')}
          </button>
        </form>
  );
}
