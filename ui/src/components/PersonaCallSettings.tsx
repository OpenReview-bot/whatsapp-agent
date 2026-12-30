import type { ModeratorPersona } from '../api/types';
import { useLocale } from '../locale-context';
import { PersonaCallLog } from './PersonaActivityLogs';
import type { PersonaWorkspaceActivity } from './persona-workspace-activity';

interface PersonaCallSettingsProps {
  persona: ModeratorPersona;
  setField: <K extends keyof ModeratorPersona>(key: K, value: ModeratorPersona[K]) => void;
  workspace: PersonaWorkspaceActivity;
}

/** Incoming-call handling in persona settings: auto-reject, the fallback text, its voice-note form (#1057), its cooldown, and the call log. */
type CallFallbackMode = NonNullable<ModeratorPersona['callFallbackMode']>;

/** #1057: the select's value back to a mode; anything unexpected keeps the text default. */
function callModeFrom(value: string): CallFallbackMode {
  return value === 'voice' || value === 'voice+text' ? value : 'text';
}

export function PersonaCallSettings({ persona, setField, workspace }: PersonaCallSettingsProps) {
  const { tr } = useLocale();
  const mode: CallFallbackMode = persona.callFallbackMode ?? 'text';
  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head"><div><h2>{tr('المكالمات الواردة', 'Incoming calls')}</h2><p>{tr('رفض المكالمات تلقائياً وتحويل المتصل للرسائل، مع سجل مكالمات ظاهر في المحادثة', 'Reject calls automatically and redirect callers to messaging, with a call log in the conversation')}</p></div></div>
      <div className="wa-ps-section-body">
      <label className="wa-ps-switch-row" htmlFor="wa-ps-call-reject" aria-labelledby="wa-ps-call-reject-label"><span><strong id="wa-ps-call-reject-label">{tr('رفض المكالمات تلقائياً', 'Auto-reject calls')}</strong><small>{tr('المكالمة تترفض فور وصولها بدل ما ترن بدون رد', 'Calls are rejected as they arrive instead of ringing unanswered')}</small></span><input id="wa-ps-call-reject" type="checkbox" role="switch" aria-checked={persona.callAutoReject === true} checked={persona.callAutoReject === true} onChange={(event) => setField('callAutoReject', event.target.checked)} /></label>
      <label className="wa-ps-field"><span>{tr('نص الرد بعد المكالمة', 'Fallback text after a call')}</span><textarea dir="auto" maxLength={500} rows={3} value={persona.callFallbackText ?? ''} onChange={(event) => setField('callFallbackText', event.target.value)} placeholder={tr('سيبه فاضي لو مش عايز رد تلقائي بعد المكالمات', 'Leave empty for no automatic text after calls')} /><small>{tr('بيتبعت مرة واحدة بعد ما المكالمة تخلص بدون رد، في المحادثات الفردية اللي المساعد بيرد فيها. فاضي = مفيش رد.', 'Sent once after a call ends unanswered, in direct chats the agent answers. Empty means no text.')} {(persona.callFallbackText ?? '').length}/500</small></label>
      <label className="wa-ps-field"><span>{tr('شكل الرد بعد المكالمة', 'How to answer a missed call')}</span><select value={mode} onChange={(event) => setField('callFallbackMode', callModeFrom(event.target.value))}><option value="text">{tr('رسالة نصية', 'Text message')}</option><option value="voice">{tr('فويس نوت بصوت المساعد', 'Voice note in the assistant voice')}</option><option value="voice+text">{tr('فويس نوت وبعده الرسالة النصية', 'Voice note, then the text')}</option></select><small>{tr('الفويس نوت بيتعمل بصوت المساعد المختار. لو الصوت متعملش، بتتبعت الرسالة النصية بدله.', 'The voice note uses the selected assistant voice. If the audio cannot be made, the text goes instead.')}</small></label>
      {mode !== 'text' && <label className="wa-ps-field"><span>{tr('كلام الفويس نوت', 'What the voice note says')}</span><textarea dir="auto" maxLength={240} rows={3} value={persona.callFallbackVoiceText ?? ''} onChange={(event) => setField('callFallbackVoiceText', event.target.value)} placeholder={tr('سيبه فاضي عشان يقول نص الرد بعد المكالمة', 'Leave empty to speak the fallback text')} /><small>{tr('حوالي ١٥ ثانية كحد أقصى. خلّيه يقول إنه المساعد الآلي، ومن غير ما يوحي إن حد حاول يرد.', 'About fifteen seconds at most. Keep it clear that this is the assistant, and do not suggest that a person tried to answer.')} {(persona.callFallbackVoiceText ?? '').length}/240</small></label>}
      <label className="wa-ps-field"><span>{tr('الحد الأدنى بين ردود المكالمات (دقائق)', 'Minimum minutes between call fallback texts')}</span><input dir="ltr" type="number" min={0} max={1440} step={1} value={persona.callFallbackCooldownMinutes ?? 60} onChange={(event) => setField('callFallbackCooldownMinutes', Math.max(0, Math.min(1440, Math.trunc(Number(event.target.value) || 0))))} /><small>{tr('بيمنع تكرار نفس الرد لنفس العميل لو اتصل كذا مرة ورا بعض. صفر = بدون حد.', 'Stops the same text repeating when a customer calls several times in a row. Zero disables the limit.')}</small></label>
      <PersonaCallLog workspace={workspace} />
      </div>
    </section>
  );
}
