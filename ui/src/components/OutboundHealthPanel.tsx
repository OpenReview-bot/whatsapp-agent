import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ModeratorPersona, OutboundHealth } from '../api/types';
import { useLocale } from '../locale-context';

interface OutboundHealthPanelProps {
  persona: ModeratorPersona;
  setField: <K extends keyof ModeratorPersona>(key: K, value: ModeratorPersona[K]) => void;
}

const clampInt = (value: string, min: number, max: number, fallback: number): number => {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
};

/**
 * #719: on Meta Cloud the number is limited by the messaging tier Meta reports (distinct customers
 * a number may start conversations with in 24 hours), so the panel shows that tier beside the
 * chats this number started, instead of the Baileys budget.
 */
export function MetaTierRows({ tier }: { tier: NonNullable<OutboundHealth['metaTier']> }) {
  const { tr } = useLocale();
  const limit = tier.unlimited ? tr('بدون حد', 'Unlimited')
    : tier.limitPerDay !== null ? String(tier.limitPerDay)
    : tier.state === 'unavailable' ? tr('مش متاح دلوقتي', 'Unavailable right now') : tr('ميتا ما بلّغتش عنه', 'Not reported by Meta');
  return <>
    <ul className="wa-ps-call-list">
      <li className="wa-ps-call-row"><span>{tr('حد ميتا للعملاء في 24 ساعة', 'Meta tier: customers per 24 hours')}</span><strong dir="ltr">{limit}</strong></li>
      <li className="wa-ps-call-row"><span>{tr('محادثات بدأها الرقم في آخر 24 ساعة', 'Chats this number started in 24 hours')}</span><strong dir="ltr">{tier.initiatedChatsDay}</strong></li>
      {tier.remainingDay !== null && <li className="wa-ps-call-row"><span>{tr('المتبقي حسب السجل المحلي', 'Remaining by the local record')}</span><strong dir="ltr">{tier.remainingDay}</strong></li>}
    </ul>
    {tier.nearLimit && <output className="wa-ps-call-empty block">{tr('الرقم قرّب من حد ميتا اليومي. الحملات الجديدة ممكن ميتا ترفضها لحد ما الحد يتجدد.', 'This number is close to its Meta daily tier. Meta may refuse new campaign messages until the window rolls over.')}</output>}
    <p className="wa-ps-call-empty">{tr('العدد المحلي بيحسب الرسائل اللي اتبعتت من هنا بس. ميتا هي اللي بتطبّق الحد.', 'The local count covers sends made from here only. Meta enforces the tier itself.')}</p>
  </>;
}

/**
 * #719: which broadcast campaigns the low-reply rule is reading, lowest reply rate first, so a
 * low-reply pause can be traced to the campaign behind it.
 */
export function CampaignReplyRates({ rates, lowReplyPause }: { rates: NonNullable<OutboundHealth['campaignReplyRates']>; lowReplyPause: boolean }) {
  const { tr } = useLocale();
  return <>
    <p className="wa-ps-call-empty">{lowReplyPause
      ? tr('الإيقاف بسبب قلة الردود. دي الحملات اللي ردودها أقل في نفس الفترة:', 'Paused for low replies. These campaigns had the fewest replies in the same window:')
      : tr('نسبة الردود لكل حملة في فترة فحص الردود:', 'Reply rate per campaign over the reply-check window:')}</p>
    <ul className="wa-ps-call-list">
      {rates.map((rate) => <li className="wa-ps-call-row" key={rate.campaignId}>
        <span><bdi>{rate.name}</bdi></span>
        <strong dir="ltr">{rate.repliedChats} / {rate.initiatedChats} ({rate.initiatedChats > 0 ? Math.round((rate.repliedChats / rate.initiatedChats) * 100) : 0}%)</strong>
      </li>)}
    </ul>
  </>;
}

/**
 * #257: number-health panel — outbound budget remaining, warm-up day and
 * pause state for the paired Baileys number, with the owner's budget,
 * warm-up, eligibility and auto-pause controls. Limits reduce ban risk;
 * they do not remove it.
 */
export function OutboundHealthPanel({ persona, setField }: OutboundHealthPanelProps) {
  const { tr } = useLocale();
  const [health, setHealth] = useState<OutboundHealth | undefined>(undefined);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const data = await api.getOutboundHealth();
      setHealth(data.outbound);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const loadHealth = async () => {
      try {
        const data = await api.getOutboundHealth();
        if (mounted) setHealth(data.outbound);
      } catch {
        if (mounted) setLoadError(true);
      }
    };
    void loadHealth();
    return () => { mounted = false; };
  }, []);

  const togglePause = async () => {
    if (!health || busy) return;
    setBusy(true);
    try {
      const data = health.paused ? await api.resumeOutbound() : await api.pauseOutbound();
      setHealth(data.outbound);
    } catch {
      setLoadError(true);
    } finally {
      setBusy(false);
    }
  };

  const pauseReasonLabel = (reason: OutboundHealth['pauseReason']): string => {
    switch (reason) {
      case 'opt_out_spike': return tr('ارتفاع مفاجئ في طلبات إلغاء الاشتراك', 'Opt-out spike');
      case 'disconnect_spike': return tr('انقطاعات متكررة في الاتصال', 'Repeated disconnects');
      case 'restriction': return tr('إشارة تقييد من واتساب', 'WhatsApp restriction signal');
      case 'low_reply_rate': return tr('نسبة ردود منخفضة على المحادثات البادئة', 'Low reply rate on initiated chats');
      default: return tr('إيقاف يدوي', 'Manual pause');
    }
  };

  const enabled = persona.outboundGateEnabled === true;

  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head">
        <div>
          <h2>{tr('صحة الرقم وميزانية الإرسال', 'Number health & outbound budget')}</h2>
          <p>{tr('حدود إرسال للرسائل البادئة من المساعد على رقم Baileys، مع تسخين تدريجي للأرقام الجديدة وإيقاف تلقائي عند إشارات الخطر. الحدود تقلل خطر الحظر ولا تلغيه.', 'Budgets for agent-initiated sends on the Baileys number, with gradual warm-up for new numbers and automatic pause on risk signals. Limits reduce ban risk; they do not remove it.')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        <label className="wa-ps-switch-row" htmlFor="wa-ps-outbound-gate" aria-labelledby="wa-ps-outbound-gate-label">
          <span>
            <strong id="wa-ps-outbound-gate-label">{tr('تفعيل ميزانية الإرسال', 'Enable outbound budget')}</strong>
            <small>{tr('لما تتفعل، الرسائل البادئة (حملات، متابعات، تواصل MCP) بتتحسب على ميزانية واحدة للرقم. ردود العملاء ما بتتوقفش أبداً.', 'When on, initiated sends (campaigns, follow-ups, MCP outreach) share one per-number budget. Customer replies are never blocked.')}</small>
          </span>
          <input id="wa-ps-outbound-gate" type="checkbox" role="switch" aria-checked={enabled} checked={enabled} onChange={(event) => setField('outboundGateEnabled', event.target.checked)} />
        </label>

        {health && (
          <div className="wa-ps-call-log">
            <div className="wa-ps-detail-row">
              <span>{tr('حالة الرقم الآن', 'Number health now')}</span>
              <button type="button" className="wa-ps-text-action" onClick={() => void refresh()}>{tr('تحديث', 'Refresh')}</button>
            </div>
            {health.paused ? (
              <p className="wa-ps-call-empty">{tr('الإرسال البادئ متوقف', 'Proactive sends are paused')}: {pauseReasonLabel(health.pauseReason)}</p>
            ) : (
              <p className="wa-ps-call-empty">{tr('الإرسال البادئ شغال', 'Proactive sends are active')}</p>
            )}
            {health.metaTier ? <MetaTierRows tier={health.metaTier}/> : <ul className="wa-ps-call-list">
              <li className="wa-ps-call-row"><span>{tr('المتبقي اليوم', 'Remaining today')}</span><strong dir="ltr">{health.remainingDay} / {health.effectivePerDay}</strong></li>
              <li className="wa-ps-call-row"><span>{tr('المتبقي في الساعة', 'Remaining this hour')}</span><strong dir="ltr">{health.remainingHour} / {health.effectivePerHour}</strong></li>
              <li className="wa-ps-call-row"><span>{tr('المتبقي في الدقيقة', 'Remaining this minute')}</span><strong dir="ltr">{health.remainingMinute} / {health.effectivePerMinute}</strong></li>
              <li className="wa-ps-call-row"><span>{tr('يوم التسخين', 'Warm-up day')}</span><strong dir="ltr">{health.warmupDay}</strong></li>
              <li className="wa-ps-call-row"><span>{tr('رسائل محجوزة اليوم', 'Sends held today')}</span><strong dir="ltr">{health.heldCount}</strong></li>
              {health.lastRefusal && (
                <li className="wa-ps-call-row"><span>{tr('آخر حجز', 'Last hold')}</span><strong dir="ltr">{health.lastRefusal.reason}{health.lastRefusal.window ? ` (${health.lastRefusal.window})` : ''}</strong></li>
              )}
            </ul>}
            {health.campaignReplyRates && health.campaignReplyRates.length > 0 && <CampaignReplyRates rates={health.campaignReplyRates} lowReplyPause={health.pauseReason === 'low_reply_rate'}/>}
            {!health.metaTier && <button type="button" className="wa-ps-text-action" disabled={busy} onClick={() => void togglePause()}>
              {health.paused ? tr('استئناف الإرسال البادئ', 'Resume proactive sends') : tr('إيقاف الإرسال البادئ', 'Pause proactive sends')}
            </button>}
          </div>
        )}
        {loadError && !health && (
          <p className="wa-ps-call-empty">{tr('تعذر تحميل حالة الرقم', 'Could not load number health')}</p>
        )}

        <label className="wa-ps-field"><span>{tr('حد الرسائل البادئة في الدقيقة', 'Initiated sends per minute')}</span><input dir="ltr" type="number" min={0} max={600} step={1} value={persona.outboundPerMinute ?? 30} onChange={(event) => setField('outboundPerMinute', clampInt(event.target.value, 0, 600, 30))} /></label>
        <label className="wa-ps-field"><span>{tr('حد الرسائل البادئة في الساعة', 'Initiated sends per hour')}</span><input dir="ltr" type="number" min={0} max={10000} step={1} value={persona.outboundPerHour ?? 300} onChange={(event) => setField('outboundPerHour', clampInt(event.target.value, 0, 10000, 300))} /></label>
        <label className="wa-ps-field"><span>{tr('حد الرسائل البادئة في اليوم', 'Initiated sends per day')}</span><input dir="ltr" type="number" min={0} max={100000} step={1} value={persona.outboundPerDay ?? 1000} onChange={(event) => setField('outboundPerDay', clampInt(event.target.value, 0, 100000, 1000))} /></label>

        <label className="wa-ps-switch-row" htmlFor="wa-ps-outbound-warmup" aria-labelledby="wa-ps-outbound-warmup-label">
          <span>
            <strong id="wa-ps-outbound-warmup-label">{tr('تسخين الرقم الجديد', 'New-number warm-up')}</strong>
            <small>{tr('الرقم الجديد يبدأ بنسبة صغيرة من الميزانية وتزيد تدريجياً لحد ما توصل للكامل.', 'A new number starts at a small share of the budget and ramps up to the full budget.')}</small>
          </span>
          <input id="wa-ps-outbound-warmup" type="checkbox" role="switch" aria-checked={persona.outboundWarmupEnabled !== false} checked={persona.outboundWarmupEnabled !== false} onChange={(event) => setField('outboundWarmupEnabled', event.target.checked)} />
        </label>
        <label className="wa-ps-field"><span>{tr('أيام التسخين', 'Warm-up days')}</span><input dir="ltr" type="number" min={1} max={90} step={1} value={persona.outboundWarmupDays ?? 14} onChange={(event) => setField('outboundWarmupDays', clampInt(event.target.value, 1, 90, 14))} /></label>
        <label className="wa-ps-field"><span>{tr('نسبة البداية من الميزانية (%)', 'Starting share of budget (%)')}</span><input dir="ltr" type="number" min={0} max={100} step={1} value={persona.outboundWarmupStartPercent ?? 10} onChange={(event) => setField('outboundWarmupStartPercent', clampInt(event.target.value, 0, 100, 10))} /></label>

        <label className="wa-ps-switch-row" htmlFor="wa-ps-outbound-cold" aria-labelledby="wa-ps-outbound-cold-label">
          <span>
            <strong id="wa-ps-outbound-cold-label">{tr('السماح بالتواصل البارد', 'Allow cold outreach')}</strong>
            <small>{tr('لما تكون مقفولة، الرسائل البادئة تروح بس لجهات ليها رسائل واردة سابقة أو موافقة صريحة.', 'When off, initiated sends only reach contacts with prior inbound history or explicit opt-in.')}</small>
          </span>
          <input id="wa-ps-outbound-cold" type="checkbox" role="switch" aria-checked={persona.outboundAllowColdOutreach === true} checked={persona.outboundAllowColdOutreach === true} onChange={(event) => setField('outboundAllowColdOutreach', event.target.checked)} />
        </label>

        <label className="wa-ps-switch-row" htmlFor="wa-ps-outbound-autopause" aria-labelledby="wa-ps-outbound-autopause-label">
          <span>
            <strong id="wa-ps-outbound-autopause-label">{tr('الإيقاف التلقائي عند الخطر', 'Auto-pause on risk signals')}</strong>
            <small>{tr('يوقف الإرسال البادئ عند ارتفاع طلبات إلغاء الاشتراك أو الانقطاعات المتكررة أو انخفاض الردود، والاستئناف يدوي.', 'Pauses proactive sends on opt-out spikes, repeated disconnects or low reply rates; resuming is manual.')}</small>
          </span>
          <input id="wa-ps-outbound-autopause" type="checkbox" role="switch" aria-checked={persona.outboundAutoPauseEnabled !== false} checked={persona.outboundAutoPauseEnabled !== false} onChange={(event) => setField('outboundAutoPauseEnabled', event.target.checked)} />
        </label>
        <label className="wa-ps-field"><span>{tr('حد طلبات إلغاء الاشتراك في الساعة', 'Opt-outs per hour before pause')}</span><input dir="ltr" type="number" min={1} max={1000} step={1} value={persona.outboundOptOutSpikeThreshold ?? 5} onChange={(event) => setField('outboundOptOutSpikeThreshold', clampInt(event.target.value, 1, 1000, 5))} /></label>
        <label className="wa-ps-field"><span>{tr('حد الانقطاعات في الساعة', 'Disconnects per hour before pause')}</span><input dir="ltr" type="number" min={1} max={1000} step={1} value={persona.outboundDisconnectThreshold ?? 4} onChange={(event) => setField('outboundDisconnectThreshold', clampInt(event.target.value, 1, 1000, 4))} /></label>
        <label className="wa-ps-field"><span>{tr('أقل عدد محادثات بادئة لفحص الردود', 'Minimum initiated chats for reply-rate check')}</span><input dir="ltr" type="number" min={1} max={10000} step={1} value={persona.outboundLowReplyMinSample ?? 20} onChange={(event) => setField('outboundLowReplyMinSample', clampInt(event.target.value, 1, 10000, 20))} /></label>
        <label className="wa-ps-field"><span>{tr('أقل نسبة ردود مقبولة (%)', 'Minimum acceptable reply rate (%)')}</span><input dir="ltr" type="number" min={0} max={100} step={1} value={persona.outboundLowReplyRatePercent ?? 10} onChange={(event) => setField('outboundLowReplyRatePercent', clampInt(event.target.value, 0, 100, 10))} /></label>
      </div>
    </section>
  );
}
