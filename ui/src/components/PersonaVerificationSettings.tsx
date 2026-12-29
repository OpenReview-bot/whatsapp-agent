import type { ModeratorPersona } from '../api/types';
import { useLocale } from '../locale-context';
import { PersonaVerificationLog } from './PersonaActivityLogs';
import type { PersonaWorkspaceActivity } from './persona-workspace-activity';

interface PersonaVerificationSettingsProps {
  persona: ModeratorPersona;
  setField: <K extends keyof ModeratorPersona>(key: K, value: ModeratorPersona[K]) => void;
  workspace: PersonaWorkspaceActivity;
}

/** WhatsApp number verification in persona settings (#493): the switch, both verdict lifetimes and the log. */
export function PersonaVerificationSettings({ persona, setField, workspace }: PersonaVerificationSettingsProps) {
  const { tr } = useLocale();
  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head"><div><h2>{tr('التحقق من أرقام واتساب', 'WhatsApp number verification')}</h2><p>{tr('نتأكد إن الرقم مسجل على واتساب قبل أول رسالة أو حملة أو استيراد، عشان منضيعش حصص على أرقام مش مسجلة. لو الفحص نفسه فشل، الرسالة بتتبعت عادي.', 'Check a number is registered on WhatsApp before the first send, a broadcast, or an import, so quota is not wasted on unregistered numbers. If the check itself fails, sends proceed.')}</p></div></div>
      <div className="wa-ps-section-body">
      <label className="wa-ps-switch-row" htmlFor="wa-ps-verification-enabled" aria-labelledby="wa-ps-verification-enabled-label"><span><strong id="wa-ps-verification-enabled-label">{tr('التحقق قبل الإرسال', 'Verify before sending')}</strong><small>{tr('الرقم المؤكد إنه مش على واتساب بيتمنع من أول رسالة وبيتخطى في الحملات مع سبب ظاهر', 'A number proven not on WhatsApp is blocked at first send and skipped in broadcasts with the reason shown')}</small></span><input id="wa-ps-verification-enabled" type="checkbox" role="switch" aria-checked={persona.whatsappVerificationEnabled !== false} checked={persona.whatsappVerificationEnabled !== false} onChange={(event) => setField('whatsappVerificationEnabled', event.target.checked)} /></label>
      <label className="wa-ps-field"><span>{tr('صلاحية نتيجة «على واتساب» (أيام)', '“On WhatsApp” verdict lifetime (days)')}</span><input dir="ltr" type="number" min={1} max={365} step={1} value={persona.whatsappVerificationPositiveTtlDays ?? 30} onChange={(event) => setField('whatsappVerificationPositiveTtlDays', Math.max(1, Math.min(365, Math.trunc(Number(event.target.value) || 30))))} /><small>{tr('بعد المدة دي الرقم بيتفحص تاني عند الحاجة. الافتراضي ٣٠ يوم.', 'After this the number is rechecked when needed. Default 30 days.')}</small></label>
      <label className="wa-ps-field"><span>{tr('صلاحية نتيجة «مش على واتساب» (أيام)', '“Not on WhatsApp” verdict lifetime (days)')}</span><input dir="ltr" type="number" min={1} max={90} step={1} value={persona.whatsappVerificationNegativeTtlDays ?? 7} onChange={(event) => setField('whatsappVerificationNegativeTtlDays', Math.max(1, Math.min(90, Math.trunc(Number(event.target.value) || 7))))} /><small>{tr('أقصر من الإيجابية لأن الرقم ممكن يتسجل بعدين. الافتراضي ٧ أيام.', 'Shorter than the positive lifetime because a number may register later. Default 7 days.')}</small></label>
      <PersonaVerificationLog workspace={workspace} />
      </div>
    </section>
  );
}
