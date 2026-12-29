import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { OperatingLimits } from '../api/types';
import { useLocale } from '../locale-context';

type Translate = (arabic: string, english: string) => string;

const money = (microUsd: number): string =>
  `$${(microUsd / 1_000_000).toFixed(2)}`;

const budgetStatus = (status: string, tr: Translate): string => {
  const labels: Record<string, [string, string]> = {
    ok: ['متاح', 'ok'],
    warning: ['قرّب من الحد', 'near the limit'],
    exhausted: ['خلص', 'exhausted'],
    over_limit_warn_only: ['تجاوز الحد (تنبيه فقط)', 'over the limit (warn only)'],
  };
  const [arabic, english] = labels[status] ?? [status, status];
  return tr(arabic, english);
};

/**
 * #948: the limits in force, in one place - the outbound budget with what is left in each
 * window, the per-chat autopilot reply cap with the chats it is holding right now, and each
 * budget policy with what remains before it resets. Read-only: nothing here changes a limit.
 */
export function OperatingLimitsView({ limits, now }: { limits: OperatingLimits; now: number }) {
  const { tr, language } = useLocale();
  const when = (timestamp: number) => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);
  return (
    <div className="wa-ps-call-list">
      <h4>{tr('الحدود الشغالة دلوقتي', 'Limits in force right now')}</h4>
      {limits.sends === null ? (
        <p className="wa-ps-call-empty">{tr('حدود الإرسال مش متاحة في التشغيل ده.', 'Send limits are not available in this runtime.')}</p>
      ) : (
        <ul className="wa-ps-call-list">
          <li className="wa-ps-call-row"><span>{tr('المتبقي في الدقيقة', 'Left this minute')}</span><strong dir="ltr">{limits.sends.remainingMinute}/{limits.sends.perMinute}</strong></li>
          <li className="wa-ps-call-row"><span>{tr('المتبقي في الساعة', 'Left this hour')}</span><strong dir="ltr">{limits.sends.remainingHour}/{limits.sends.perHour}</strong></li>
          <li className="wa-ps-call-row"><span>{tr('المتبقي في اليوم', 'Left today')}</span><strong dir="ltr">{limits.sends.remainingDay}/{limits.sends.perDay}</strong></li>
          {limits.sends.paused && <li className="wa-ps-call-row"><span>{tr('الإرسال موقوف', 'Sending is paused')}</span><strong dir="ltr">{limits.sends.pauseReason ?? ''}</strong></li>}
          {limits.sends.heldCount > 0 && <li className="wa-ps-call-row"><span>{tr('رسائل محتجزة في الطابور', 'Messages held in the queue')}</span><strong dir="ltr">{limits.sends.heldCount}</strong></li>}
        </ul>
      )}
      <h4>{tr('حد ردود الأوتوبايلوت للمحادثة', 'Autopilot reply cap per chat')}</h4>
      {limits.autopilotReplyCap.cap === null ? (
        <p className="wa-ps-call-empty">{tr('مفيش حد متظبط لردود الأوتوبايلوت.', 'No autopilot reply cap is configured.')}</p>
      ) : (
        <>
          <ul className="wa-ps-call-list">
            <li className="wa-ps-call-row"><span>{tr('الحد', 'Cap')}</span><strong dir="ltr">{limits.autopilotReplyCap.cap}</strong></li>
            {limits.autopilotReplyCap.chatsAtCap.map((chat) => (
              <li className="wa-ps-call-row" key={chat.chatId}>
                <span dir="ltr">{chat.chatId}</span>
                <strong dir="ltr">{chat.used === null ? tr('عدد غير مؤكد', 'count unverified') : `${chat.used}/${chat.cap}`}</strong>
              </li>
            ))}
          </ul>
          <p className="wa-ps-call-empty">{tr('الحد بيتحسب من آخر رد ليك في المحادثة، مش لكل يوم. اللي فوق هي المحادثات اللي الحد واقفها دلوقتي.', 'The cap counts from your last reply in that chat, not per calendar day. Only the chats the cap is holding right now are listed.')}</p>
        </>
      )}
      <h4>{tr('حدود الميزانية', 'Budget policies')}</h4>
      {limits.budgets === null ? (
        <p className="wa-ps-call-empty">{tr('حدود الميزانية مش متاحة في التشغيل ده.', 'Budget limits are not available in this runtime.')}</p>
      ) : limits.budgets.length === 0 ? (
        <p className="wa-ps-call-empty">{tr('مفيش حدود ميزانية متظبطة.', 'No budget policies are set.')}</p>
      ) : (
        <ul className="wa-ps-call-list">
          {limits.budgets.map((budget) => (
            <li className="wa-ps-call-row" key={`${budget.scopeType}:${budget.scopeId}:${budget.windowKind}`}>
              <span dir="ltr">{budget.scopeType}/{budget.scopeId} · {budget.windowKind}</span>
              <strong dir="ltr">
                {budget.remainingMicroUsd === null
                  ? tr(`${money(budget.spentMicroUsd)} بدون حد`, `${money(budget.spentMicroUsd)}, no limit`)
                  : tr(`${money(budget.remainingMicroUsd)} متبقي`, `${money(budget.remainingMicroUsd)} left`)}
                {' · '}{budgetStatus(budget.status, tr)}
              </strong>
              <small>{tr('يتجدد', 'resets')} {when(budget.resetsAt)}</small>
            </li>
          ))}
        </ul>
      )}
      <p className="wa-ps-call-empty">{tr('آخر قراءة', 'As of')} {when(limits.asOf || now)}</p>
    </div>
  );
}

export function OperatingLimitsPanel() {
  const { tr } = useLocale();
  const [limits, setLimits] = useState<OperatingLimits | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const data = await api.getOperatingLimits();
        if (mounted) {
          setLimits(data);
          setError('');
        }
      } catch {
        if (mounted) setError(tr('تعذّر تحميل الحدود الشغالة', 'Could not load the limits in force'));
      }
    };
    void load();
    return () => { mounted = false; };
  }, [tr]);
  if (error) return <p className="wa-ps-call-empty">{error}</p>;
  if (!limits) return <p className="wa-ps-call-empty">{tr('جارٍ التحميل…', 'Loading…')}</p>;
  return <OperatingLimitsView limits={limits} now={limits.asOf} />;
}
