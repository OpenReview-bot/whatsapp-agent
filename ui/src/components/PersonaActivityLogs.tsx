import { useLocale } from '../locale-context';
import type { PersonaWorkspaceActivity } from './persona-workspace-activity';

/** The recent incoming calls list in the models section. */
export function PersonaCallLog({ workspace }: { workspace: PersonaWorkspaceActivity }) {
  const { language, tr } = useLocale();
  const { recentCalls, callStatusLabel, fetchCalls } = workspace;
  return (
        <div className="wa-ps-call-log">
          <div className="wa-ps-detail-row"><span>{tr('أحدث المكالمات', 'Recent calls')}</span><button type="button" className="wa-ps-text-action" onClick={() => void fetchCalls()}>{tr('تحديث', 'Refresh')}</button></div>
          {recentCalls.length === 0 ? (
            <p className="wa-ps-call-empty">{tr('لسه مفيش مكالمات متسجلة', 'No calls logged yet')}</p>
          ) : (
            <ul className="wa-ps-call-list">
              {recentCalls.map((call) => (
                <li key={call.callId} className="wa-ps-call-row">
                  <span dir="auto">{call.isVideo ? tr('مكالمة فيديو', 'Video call') : tr('مكالمة صوتية', 'Voice call')} · {callStatusLabel(call)}</span>
                  <time dir="auto">{new Date(call.offeredAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                </li>
              ))}
            </ul>
          )}
        </div>
  );
}

/** Number verification cache stats and the recheck control in the models section. */
export function PersonaVerificationLog({ workspace }: { workspace: PersonaWorkspaceActivity }) {
  const { language, tr } = useLocale();
  const { verificationStats, verificationStatusLabel, fetchVerification, recheckPhone, setRecheckPhone, recheckResult, recheckBusy, runRecheck } = workspace;
  return (
    <>
          <div className="wa-ps-call-log">
            <div className="wa-ps-detail-row"><span>{tr('حالة ذاكرة التحقق', 'Verification cache')}</span><button type="button" className="wa-ps-text-action" onClick={() => void fetchVerification()}>{tr('تحديث', 'Refresh')}</button></div>
            {verificationStats === null ? (
              <p className="wa-ps-call-empty">{tr('جارٍ التحميل…', 'Loading…')}</p>
            ) : !verificationStats.supported ? (
              <p className="wa-ps-call-empty">{tr('التحقق مش متاح على قناة Meta Cloud: المنصة بتتحقق من الأرقام بنفسها وقت الإرسال ومفيش فحص مسبق.', 'Verification is unavailable on Meta Cloud: the platform validates numbers itself at send time and offers no pre-send check.')}</p>
            ) : (
              <>
                <ul className="wa-ps-call-list">
                  <li className="wa-ps-call-row"><span>{tr('أرقام على واتساب', 'On WhatsApp')}</span><strong dir="ltr">{verificationStats.store.onWhatsapp}</strong></li>
                  <li className="wa-ps-call-row"><span>{tr('أرقام مش على واتساب', 'Not on WhatsApp')}</span><strong dir="ltr">{verificationStats.store.notOnWhatsapp}</strong></li>
                  <li className="wa-ps-call-row"><span>{tr('نتائج سارية / منتهية', 'Fresh / stale verdicts')}</span><strong dir="ltr">{verificationStats.store.fresh} / {verificationStats.store.stale}</strong></li>
                  <li className="wa-ps-call-row"><span>{tr('فحوصات حية / من الذاكرة', 'Live checks / cache hits')}</span><strong dir="ltr">{verificationStats.liveChecks} / {verificationStats.cacheHits}</strong></li>
                </ul>
                {verificationStats.recent.length === 0 ? (
                  <p className="wa-ps-call-empty">{tr('لسه مفيش أرقام اتفحصت', 'No numbers checked yet')}</p>
                ) : (
                  <ul className="wa-ps-call-list">
                    {verificationStats.recent.map((record) => (
                      <li key={record.phoneDigits} className="wa-ps-call-row">
                        <span dir="auto"><span dir="ltr">+{record.phoneDigits}</span> · {verificationStatusLabel(record.status)}</span>
                        <time dir="auto">{new Date(record.checkedAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
          <label className="wa-ps-field"><span>{tr('إعادة فحص رقم', 'Recheck a number')}</span><input dir="ltr" type="tel" value={recheckPhone} onChange={(event) => setRecheckPhone(event.target.value)} placeholder="+201000000000" /><small>{tr('فحص فوري يتجاوز الذاكرة، مفيد لو الرقم لسه مسجل نفسه على واتساب.', 'A live check that bypasses the cache, useful when a number just registered.')}</small></label>
          <div className="wa-ps-detail-row">
            <span>{recheckResult ? `${verificationStatusLabel(recheckResult.status)}${recheckResult.phoneDigits ? ` · +${recheckResult.phoneDigits}` : ''}` : tr('مفيش نتيجة بعد', 'No result yet')}</span>
            <button type="button" className="wa-ps-text-action" disabled={recheckBusy || recheckPhone.trim().length === 0} onClick={() => void runRecheck()}>{tr('افحص دلوقتي', 'Check now')}</button>
          </div>
    </>
  );
}
