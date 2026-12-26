import type { BusinessHoursConfig } from '../api/types';
import { useLocale } from '../locale-context';

/** #906: business-hours lane settings; the config shape mirrors src/domain/business-hours.ts. */
export function BusinessHoursSettings({ businessHours, onChange }: {
  businessHours: BusinessHoursConfig;
  onChange: (patch: Partial<BusinessHoursConfig>) => void;
}) {
  const { tr } = useLocale();
  const setBusinessHours = onChange;
  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head"><div><h2>{tr('مواعيد العمل', 'Business hours')}</h2><p>{tr('بره المواعيد العميل بيوصله تنبيه مرة واحدة في كل جلسة، وجوه المواعيد بيوصله ترحيب بأزرار اختيار سريعة. مقفول افتراضياً.', 'Outside hours the customer gets one notice per session; inside hours a greeting with quick-choice buttons. Off by default.')}</p></div></div>
      <div className="wa-ps-section-body">
      <label className="wa-ps-switch-row" htmlFor="wa-ps-business-hours" aria-labelledby="wa-ps-business-hours-label"><span><strong id="wa-ps-business-hours-label">{tr('تفعيل مواعيد العمل', 'Enable business hours')}</strong><small>{tr('إيقافه بيرجع السلوك الحالي فوراً', 'Turning it off restores current behavior immediately')}</small></span><input id="wa-ps-business-hours" type="checkbox" role="switch" aria-checked={businessHours.enabled} checked={businessHours.enabled} onChange={(event) => setBusinessHours({ enabled: event.target.checked })} /></label>
      <label className="wa-ps-field"><span>{tr('المنطقة الزمنية', 'Time zone')}</span><input dir="ltr" type="text" value={businessHours.timeZone} onChange={(event) => setBusinessHours({ timeZone: event.target.value })} placeholder="Africa/Cairo" /><small>{tr('اسم منطقة زمنية IANA، والمواعيد بتتحسب بتوقيتها حتى مع التوقيت الصيفي', 'An IANA zone name; hours are read on its clock, DST included')}</small></label>
      <label className="wa-ps-field"><span>{tr('ساعة البدء (0–23)', 'Start hour (0–23)')}</span><input dir="ltr" type="number" min={0} max={23} step={1} value={businessHours.startHour} onChange={(event) => setBusinessHours({ startHour: Math.max(0, Math.min(23, Math.trunc(Number(event.target.value) || 0))) })} /></label>
      <label className="wa-ps-field"><span>{tr('ساعة الانتهاء (0–23)', 'End hour (0–23)')}</span><input dir="ltr" type="number" min={0} max={23} step={1} value={businessHours.endHour} onChange={(event) => setBusinessHours({ endHour: Math.max(0, Math.min(23, Math.trunc(Number(event.target.value) || 0))) })} /><small>{tr('البدء أكبر من الانتهاء يعني وردية ليلية تعدي نص الليل، والتساوي يعني شغل طول اليوم', 'Start after end means an overnight shift past midnight; equal means open all day')}</small></label>
      <fieldset className="wa-ps-field"><legend>{tr('أيام العمل', 'Working days')}</legend><div>
        {[0, 1, 2, 3, 4, 5, 6].map((day) => (
          <label key={day}><input type="checkbox" checked={businessHours.days.includes(day)} onChange={(event) => setBusinessHours({ days: event.target.checked ? [...businessHours.days, day].toSorted((a, b) => a - b) : businessHours.days.filter((entry) => entry !== day) })} /> {tr(['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'][day] ?? '', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day] ?? '')}</label>
        ))}
      </div><small>{tr('لازم يوم واحد على الأقل، وإلا الحفظ هيترفض', 'At least one day is required, or saving is rejected')}</small></fieldset>
      <label className="wa-ps-field"><span>{tr('نص تنبيه خارج المواعيد', 'Out-of-hours notice text')}</span><textarea dir="auto" maxLength={500} rows={3} value={businessHours.outOfHoursText} onChange={(event) => setBusinessHours({ outOfHoursText: event.target.value })} placeholder={tr('سيبه فاضي عشان نستخدم نص قصير بيذكر المواعيد', 'Leave empty for a short default naming the hours')} /><small>{businessHours.outOfHoursText.length}/500</small></label>
      <label className="wa-ps-switch-row" htmlFor="wa-ps-business-greeting" aria-labelledby="wa-ps-business-greeting-label"><span><strong id="wa-ps-business-greeting-label">{tr('ترحيب بداية الجلسة', 'Session greeting')}</strong><small>{tr('جوه المواعيد، أول رسالة في الجلسة بتقابلها رسالة ترحيب بأزرار', 'Inside hours, the first message of a session gets a greeting with buttons')}</small></span><input id="wa-ps-business-greeting" type="checkbox" role="switch" aria-checked={businessHours.greetingEnabled} checked={businessHours.greetingEnabled} onChange={(event) => setBusinessHours({ greetingEnabled: event.target.checked })} /></label>
      <label className="wa-ps-field"><span>{tr('نص الترحيب', 'Greeting text')}</span><textarea dir="auto" maxLength={500} rows={2} value={businessHours.greetingText} onChange={(event) => setBusinessHours({ greetingText: event.target.value })} placeholder={tr('سيبه فاضي عشان نستخدم نص قصير جاهز', 'Leave empty to use a short default')} /><small>{businessHours.greetingText.length}/500</small></label>
      {businessHours.greetingButtons.map((button, index) => (
        <label className="wa-ps-field" key={button.id}><span>{tr(`زر ${index + 1}`, `Button ${index + 1}`)}</span><input dir="auto" maxLength={20} value={button.title} onChange={(event) => setBusinessHours({ greetingButtons: businessHours.greetingButtons.map((entry) => entry.id === button.id ? { ...entry, title: event.target.value } : entry) })} /><select value={button.intent} onChange={(event) => setBusinessHours({ greetingButtons: businessHours.greetingButtons.map((entry) => entry.id === button.id ? { ...entry, intent: event.target.value === 'booking_request' || event.target.value === 'human_handoff' ? event.target.value : 'general_faq' } : entry) })}><option value="general_faq">{tr('سؤال عام', 'General question')}</option><option value="booking_request">{tr('حجز موعد', 'Book an appointment')}</option><option value="human_handoff">{tr('تحويل للفريق', 'Hand off to the team')}</option></select></label>
      ))}
      <label className="wa-ps-field"><span>{tr('مدة الجلسة (دقائق)', 'Session window (minutes)')}</span><input dir="ltr" type="number" min={30} max={10080} step={30} value={businessHours.sessionWindowMinutes} onChange={(event) => setBusinessHours({ sessionWindowMinutes: Math.max(30, Math.min(10080, Math.trunc(Number(event.target.value) || 1440))) })} /><small>{tr('التنبيه أو الترحيب بيتبعت مرة واحدة بس في كل جلسة', 'The notice or greeting is sent at most once per session')}</small></label>
      </div>
    </section>
  );
}
