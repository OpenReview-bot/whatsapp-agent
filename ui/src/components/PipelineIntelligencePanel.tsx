import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { salesAgentApi, type BrandScope, type PipelineIntelligenceDto, type SalesFollowUpConfigWarningDto } from '../api/client';
import { useLocale } from '../locale-context';

const OPEN_STAGES = ['discovery', 'value_framing', 'objection_handling', 'closing'] as const;

function money(cents: number, currency: string): string {
  return `${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}

/**
 * #509: owner-visible follow-up configuration warning. Renders only while
 * the saved playbook config cannot schedule follow-ups; saving an approved
 * Meta template name clears it.
 */
export function FollowUpConfigWarningBanner({ warning, onSave }: {
  warning: SalesFollowUpConfigWarningDto | null;
  onSave: (followUpTemplate: string) => Promise<void>;
}) {
  const { tr } = useLocale();
  const [template, setTemplate] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  if (!warning) return null;
  const save = () => {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    void onSave(template.trim()).then(
      () => { setSaving(false); return null; },
      () => { setSaving(false); setSaveError(tr('تعذر حفظ القالب. تأكد أنه اسم قالب Meta معتمد (حرف صغير ثم حروف صغيرة وأرقام وشرطات سفلية).', 'Could not save the template. Check it is an approved Meta template name (a lowercase letter, then lowercase letters, digits or underscores).')); return null; }
    );
  };
  return <div className="bb-error" role="alert">
    <p>
      <strong>{tr('متابعات المبيعات غير مهيأة', 'Sales follow-ups are not configured')}</strong>
      {' — '}
      {warning.code === 'invalid_template'
        ? tr('اسم قالب المتابعة الحالي ليس اسم قالب Meta صالحًا، فلن تُجدول أي متابعة. أدخل اسم قالب معتمد على حساب واتساب للأعمال.', 'The configured follow-up template is not a valid Meta template name, so no follow-up will be scheduled. Enter a template name approved on the WhatsApp Business account.')
        : tr('وكيل المبيعات مفعّل بدون قالب متابعة، فلن تُجدول أي متابعة. أدخل اسم قالب Meta معتمد على حساب واتساب للأعمال لتفعيل المتابعات.', 'The sales agent is enabled with no follow-up template, so no follow-up will be scheduled. Enter a Meta template name approved on the WhatsApp Business account to enable follow-ups.')}
    </p>
    <div className="bb-form-row">
      <label>{tr('اسم قالب Meta للمتابعة', 'Follow-up Meta template name')}
        <input dir="ltr" value={template} onChange={(e) => setTemplate(e.target.value)} placeholder="sales_followup" />
      </label>
      <button className="bb-button bb-primary" type="button" disabled={saving || template.trim() === ''} onClick={save}>{tr('حفظ القالب', 'Save template')}</button>
    </div>
    {saveError && <p>{saveError}</p>}
  </div>;
}

/**
 * #465 pipeline intelligence panel: per-currency weighted forecast (currencies
 * are never summed), suggest-only stage calibration, loss taxonomy analytics,
 * the at-risk radar, monthly goal, stage settings and the owner next-action
 * inbox. Suggestions apply only when the owner saves them.
 */
export function PipelineIntelligencePanel({ scope }: { scope: BrandScope }) {
  const { tr } = useLocale();
  const [data, setData] = useState<PipelineIntelligenceDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [probabilities, setProbabilities] = useState<Record<string, string>>({});
  const [cooling, setCooling] = useState<Record<string, string>>({});
  const [goalCents, setGoalCents] = useState('');
  const [goalCurrency, setGoalCurrency] = useState('EGP');
  const [radarEnabled, setRadarEnabled] = useState(false);
  const [radarThreshold, setRadarThreshold] = useState('3');
  const [radarCooldown, setRadarCooldown] = useState('1440');
  const [resolveChat, setResolveChat] = useState<Record<number, string>>({});
  const [followUpWarning, setFollowUpWarning] = useState<SalesFollowUpConfigWarningDto | null>(null);
  const lock = useRef(false);

  const applyIntel = useCallback((intel: PipelineIntelligenceDto) => {
    setData(intel);
    setProbabilities(Object.fromEntries(OPEN_STAGES.map((s) => [s, String(intel.settings.stageProbabilities[s] ?? '')])));
    setCooling(Object.fromEntries(OPEN_STAGES.map((s) => [s, String(intel.settings.coolingDays[s] ?? '')])));
    setGoalCents(intel.settings.monthlyGoalCents !== undefined ? String(intel.settings.monthlyGoalCents) : '');
    setGoalCurrency(intel.settings.monthlyGoalCurrency ?? 'EGP');
    const radar = intel.settings.radarAlerts ?? { enabled: false, minSeverityScore: 3, cooldownMinutes: 1440 };
    setRadarEnabled(radar.enabled);
    setRadarThreshold(String(radar.minSeverityScore));
    setRadarCooldown(String(radar.cooldownMinutes));
    setLoading(false);
  }, []);

  const loadWarning = useCallback(async () => {
    try {
      const { config } = await salesAgentApi.getConfig(scope);
      setFollowUpWarning(config.followUpConfigWarning ?? null);
    } catch {
      // The warning is advisory: a failed config read hides the banner
      // rather than failing the whole panel.
      setFollowUpWarning(null);
    }
  }, [scope]);

  const load = useCallback(async () => {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    setError('');
    try {
      applyIntel(await salesAgentApi.intelligence(scope));
      await loadWarning();
    } catch {
      setError(tr('تعذر تحميل ذكاء خط المبيعات.', 'Could not load pipeline intelligence.'));
      setLoading(false);
    } finally {
      lock.current = false;
    }
  }, [scope, tr, applyIntel, loadWarning]);

  useEffect(() => {
    let ignore = false;
    void salesAgentApi.intelligence(scope).then(
      (intel) => { if (!ignore) applyIntel(intel); return null; },
      () => { if (!ignore) { setError(tr('تعذر تحميل ذكاء خط المبيعات.', 'Could not load pipeline intelligence.')); setLoading(false); } return null; }
    );
    void salesAgentApi.getConfig(scope).then(
      ({ config }) => { if (!ignore) setFollowUpWarning(config.followUpConfigWarning ?? null); return null; },
      () => { if (!ignore) setFollowUpWarning(null); return null; }
    );
    return () => { ignore = true; };
  }, [scope, tr, applyIntel]);

  const saveFollowUpTemplate = async (followUpTemplate: string) => {
    const { config } = await salesAgentApi.saveConfig(scope, { followUpTemplate });
    setFollowUpWarning(config.followUpConfigWarning ?? null);
  };

  const act = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      await load();
    } catch {
      setError(tr('تعذر إكمال الإجراء.', 'Could not complete the action.'));
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = () => void act(async () => {
    const stageProbabilities: Record<string, number> = {};
    const coolingDays: Record<string, number> = {};
    for (const stage of OPEN_STAGES) {
      const pct = Number(probabilities[stage]);
      if (Number.isSafeInteger(pct) && pct >= 0 && pct <= 100) stageProbabilities[stage] = pct;
      const days = Number(cooling[stage]);
      if (Number.isSafeInteger(days) && days >= 1 && days <= 365) coolingDays[stage] = days;
    }
    const goal = Number(goalCents);
    const threshold = Number(radarThreshold);
    const cooldown = Number(radarCooldown);
    await salesAgentApi.savePipelineSettings(scope, {
      stageProbabilities,
      coolingDays,
      ...(Number.isSafeInteger(goal) && goal >= 0 && goalCents.trim() !== '' ? { monthlyGoalCents: goal, monthlyGoalCurrency: goalCurrency.trim().toUpperCase() } : {}),
      ...(Number.isFinite(threshold) && threshold >= 0 && threshold <= 30 && Number.isSafeInteger(cooldown) && cooldown >= 15 && cooldown <= 10080
        ? { radarAlerts: { enabled: radarEnabled, minSeverityScore: threshold, cooldownMinutes: cooldown } }
        : {})
    });
  });

  if (loading && !data) return <output className="bb-empty-small">{tr('جارٍ تحميل ذكاء خط المبيعات…', 'Loading pipeline intelligence…')}</output>;
  if (!data) {
    return <div>
      {error && <p className="bb-error" role="alert">{error}</p>}
      <button className="bb-button" type="button" onClick={() => void load()}><RefreshCw size={16} />{tr('إعادة المحاولة', 'Retry')}</button>
    </div>;
  }

  const stageLabel = (stage: string) => tr(
    { discovery: 'اكتشاف', value_framing: 'عرض القيمة', objection_handling: 'معالجة الاعتراضات', closing: 'إغلاق', post_sale: 'بعد البيع', lost: 'خسارة' }[stage] ?? stage,
    stage
  );
  const riskLabel = (code: string) => tr(
    { cooling: 'تبريد', no_next_step: 'بدون خطوة تالية', next_action_overdue: 'خطوة متأخرة', proposal_expired: 'عرض منتهي' }[code] ?? code,
    { cooling: 'Cooling', no_next_step: 'No next step', next_action_overdue: 'Next action overdue', proposal_expired: 'Proposal expired' }[code] ?? code
  );

  return <div aria-busy={busy}>
    {error && <p className="bb-error" role="alert">{error}</p>}
    <FollowUpConfigWarningBanner warning={followUpWarning} onSave={saveFollowUpTemplate} />
    {data.forecast.warnings.includes('intent_drift_flagged_stage_probabilities_used') && (
      <p className="bb-error" role="alert">{tr('انحراف درجة النية مكتشف: التوقع يستخدم احتمالات المراحل بدل درجة النية.', 'Intent-score drift detected: the forecast uses stage probabilities instead of intent scores.')}</p>
    )}

    <section aria-labelledby="bb-forecast-title">
      <h3 id="bb-forecast-title">{tr('التوقع المرجح (لكل عملة على حدة)', 'Weighted forecast (per currency, never summed)')}</h3>
      {data.forecast.currencies.length === 0 && <p className="bb-muted">{tr('لا صفقات مفتوحة بعد.', 'No open deals yet.')}</p>}
      {data.forecast.currencies.map((entry) => (
        <div key={entry.currency} className="bb-tool">
          <strong dir="ltr">{entry.currency}</strong>
          <span>{tr('قيمة مفتوحة', 'Open value')}: <bdi>{money(entry.openValueCents, entry.currency)}</bdi> · {tr('مرجح', 'Weighted')}: <bdi>{money(entry.weightedCents, entry.currency)}</bdi></span>
          <small>
            {tr('متكرر شهريًا', 'Recurring monthly')}: <bdi>{money(entry.recurringMonthlyCents, entry.currency)}</bdi> ({tr('مرجح', 'weighted')} <bdi>{money(entry.recurringWeightedMonthlyCents, entry.currency)}</bdi>) ·
            {' '}{tr('بدون احتمال', 'No probability')}: <bdi>{entry.semProbabilidade.deals}</bdi> ·
            {' '}{tr('بدون تاريخ إغلاق', 'No close date')}: <bdi>{entry.semData.deals}</bdi> ·
            {' '}{tr('بدون قيمة', 'No value')}: <bdi>{entry.semValor.deals}</bdi>
          </small>
          {entry.buckets.map((bucket) => (
            <small key={bucket.month} dir="ltr">{bucket.month}: {money(bucket.weightedCents, entry.currency)} / {money(bucket.valueCents, entry.currency)} ({bucket.deals})</small>
          ))}
          {entry.goal && <small>{tr('هدف الشهر', 'Monthly goal')}: <bdi>{entry.goal.progressPct}%</bdi> ({tr('محقق', 'won')} <bdi>{money(entry.goal.wonThisMonthCents, entry.currency)}</bdi> + {tr('توقع', 'forecast')} <bdi>{money(entry.goal.forecastThisMonthWeightedCents, entry.currency)}</bdi> / <bdi>{money(entry.goal.goalCents, entry.currency)}</bdi>)</small>}
        </div>
      ))}
    </section>

    <section aria-labelledby="bb-radar-title">
      <h3 id="bb-radar-title">{tr('رادار الصفقات المعرضة للخطر', 'At-risk radar')} <span className="bb-count">{data.atRisk.length}</span></h3>
      <p className="bb-muted">
        {data.settings.radarAlerts?.enabled
          ? tr(`تنبيهات تنفيذية نشطة: ${data.radarAlerts?.length ?? 0} — تصل للمدير التنفيذي عند تجاوز النتيجة ${data.settings.radarAlerts.minSeverityScore}.`, `Active executive alerts: ${data.radarAlerts?.length ?? 0} — the CEO is alerted when a score reaches ${data.settings.radarAlerts.minSeverityScore}.`)
          : tr('التنبيهات التنفيذية متوقفة: الرادار يعرض هنا فقط. فعّلها من الإعدادات بالأسفل لتصل للمدير التنفيذي.', 'Executive alerts are off: the radar only shows here. Enable them in the settings below to alert the CEO.')}
      </p>
      {data.atRisk.length === 0 && <p className="bb-muted">{tr('لا صفقات معرضة للخطر الآن.', 'No at-risk deals right now.')}</p>}
      {data.atRisk.map((entry) => (
        <div key={entry.chatId} className="bb-tool">
          <code dir="ltr">{entry.chatId}</code>
          <span>{stageLabel(entry.stage)}</span>
          <small>
            {tr('النتيجة', 'Score')} <bdi>{entry.severityScore}</bdi> · {entry.risks.map((risk) => `${riskLabel(risk.code)} (${risk.days}${tr('ي', 'd')})`).join(' · ')}
            {entry.alert
              ? <> · <strong>{tr(`تنبيه نشط (${entry.alert.severity}) ×${entry.alert.alertCount}`, `Alert active (${entry.alert.severity}) ×${entry.alert.alertCount}`)}</strong></>
              : data.settings.radarAlerts?.enabled && entry.severityScore >= data.settings.radarAlerts.minSeverityScore
                ? <> · {tr('تنبيه قيد الانتظار', 'Alert pending')}</>
                : null}
          </small>
        </div>
      ))}
    </section>

    <section aria-labelledby="bb-inbox-title">
      <h3 id="bb-inbox-title">{tr('صندوق قرارات المالك', 'Owner decision inbox')} <span className="bb-count">{data.inbox.length}</span></h3>
      {data.inbox.length === 0 && <p className="bb-muted">{tr('لا قرارات معلقة.', 'Nothing awaiting a decision.')}</p>}
      {data.inbox.map((proposal) => (
        <div key={proposal.id} className="bb-tool">
          <span dir="auto">{proposal.kind === 'loss_confirmation'
            ? `${tr('تأكيد خسارة', 'Confirm loss')}: ${proposal.proposedReason ?? 'other'} (${proposal.chatId ?? ''})`
            : proposal.text}</span>
          <div className="bb-actions">
            {proposal.kind === 'next_action' && (
              <input
                aria-label={tr('معرف محادثة الصفقة', 'Deal chat ID')}
                dir="ltr"
                value={resolveChat[proposal.id] ?? proposal.chatId ?? ''}
                onChange={(e) => setResolveChat({ ...resolveChat, [proposal.id]: e.target.value })}
                placeholder="chat-id"
              />
            )}
            <button className="bb-button bb-primary" type="button" disabled={busy} onClick={() => void act(() => salesAgentApi.resolveProposal(scope, proposal.id, { chatId: resolveChat[proposal.id] || undefined }))}>{tr('تطبيق', 'Apply')}</button>
            <button className="bb-button" type="button" disabled={busy} onClick={() => void act(() => salesAgentApi.resolveProposal(scope, proposal.id, { dismiss: true }))}>{tr('رفض', 'Dismiss')}</button>
          </div>
        </div>
      ))}
    </section>

    <section aria-labelledby="bb-calibration-title">
      <h3 id="bb-calibration-title">{tr('معايرة احتمالات المراحل (اقتراح فقط)', 'Stage probability calibration (suggest-only)')}</h3>
      {data.calibration.map((row) => (
        <div key={row.stage} className="bb-tool">
          <span>{stageLabel(row.stage)}</span>
          <small>
            {tr('عينة', 'Sample')} <bdi>{row.sampleSize}</bdi> · {tr('حالي', 'Current')} <bdi>{row.currentPct ?? '—'}%</bdi> ·
            {' '}{row.suppressed
              ? tr('عينة صغيرة — الاقتراح مكبوت', 'Small sample — suggestion suppressed')
              : <>{tr('مقترح', 'Suggested')} <bdi>{row.suggestedPct}%</bdi></>}
          </small>
          {!row.suppressed && row.suggestedPct !== null && row.suggestedPct !== row.currentPct && (
            <button className="bb-button" type="button" disabled={busy} onClick={() => setProbabilities({ ...probabilities, [row.stage]: String(row.suggestedPct) })}>{tr('استخدام الاقتراح', 'Use suggestion')}</button>
          )}
        </div>
      ))}
      <p className="bb-muted">{tr('انحراف درجة النية', 'Intent-score drift')}: {data.intentCalibration.driftFlagged ? tr('مكتشف — راجع العشرات أدناه', 'detected — see deciles below') : tr('غير مكتشف', 'not detected')}</p>
      {data.intentCalibration.deciles.filter((d) => d.sampleSize > 0).map((d) => (
        <small key={d.decile} dir="ltr">{d.rangeLabel}: n={d.sampleSize} actual={d.actualRatePct ?? '—'}% expected≈{d.expectedMidpointPct}%{d.drift ? ' DRIFT' : ''}</small>
      ))}
    </section>

    <section aria-labelledby="bb-losses-title">
      <h3 id="bb-losses-title">{tr('تحليل الخسائر', 'Loss analytics')}</h3>
      {data.losses.length === 0 && <p className="bb-muted">{tr('لا خسائر مسجلة بعد.', 'No recorded losses yet.')}</p>}
      {data.losses.map((row) => (
        <div key={`${row.reason}|${row.lostFromStage}|${row.currency}`} className="bb-tool">
          <span dir="ltr">{row.reason}</span>
          <small>{row.category} · {stageLabel(row.lostFromStage)} · <bdi>{row.deals}</bdi> · <bdi>{money(row.valueCents, row.currency)}</bdi></small>
        </div>
      ))}
    </section>

    <section aria-labelledby="bb-stage-settings-title">
      <h3 id="bb-stage-settings-title">{tr('إعدادات المراحل والهدف الشهري', 'Stage settings & monthly goal')}</h3>
      {OPEN_STAGES.map((stage) => (
        <div key={stage} className="bb-form-row">
          <label>{stageLabel(stage)} — {tr('احتمال %', 'Probability %')}
            <input inputMode="numeric" dir="ltr" value={probabilities[stage] ?? ''} onChange={(e) => setProbabilities({ ...probabilities, [stage]: e.target.value })} />
          </label>
          <label>{tr('نافذة التبريد (أيام)', 'Cooling window (days)')}
            <input inputMode="numeric" dir="ltr" value={cooling[stage] ?? ''} onChange={(e) => setCooling({ ...cooling, [stage]: e.target.value })} />
          </label>
        </div>
      ))}
      <div className="bb-form-row">
        <label>{tr('الهدف الشهري (بالقروش/السنت)', 'Monthly goal (cents)')}
          <input inputMode="numeric" dir="ltr" value={goalCents} onChange={(e) => setGoalCents(e.target.value)} />
        </label>
        <label>{tr('عملة الهدف', 'Goal currency')}
          <input dir="ltr" maxLength={3} value={goalCurrency} onChange={(e) => setGoalCurrency(e.target.value)} />
        </label>
      </div>
      <h4>{tr('تنبيهات الرادار التنفيذية', 'Executive radar alerts')}</h4>
      <p className="bb-muted">{tr('عند التفعيل، تصل الصفقات التي تتجاوز حد الخطر للمدير التنفيذي في محادثته والملخص اليومي، مع فترة تهدئة لكل صفقة. متوقفة افتراضيًا.', 'When enabled, deals crossing the risk threshold alert the CEO in their chat and the daily digest, with a per-deal cooldown. Off by default.')}</p>
      <div className="bb-form-row">
        <label>
          <input type="checkbox" checked={radarEnabled} onChange={(e) => setRadarEnabled(e.target.checked)} />
          {' '}{tr('تفعيل تنبيهات المدير التنفيذي', 'Alert the CEO about at-risk deals')}
        </label>
        <label>{tr('حد النتيجة (0-30)', 'Score threshold (0-30)')}
          <input inputMode="decimal" dir="ltr" value={radarThreshold} onChange={(e) => setRadarThreshold(e.target.value)} />
        </label>
        <label>{tr('فترة التهدئة (دقائق)', 'Cooldown (minutes)')}
          <input inputMode="numeric" dir="ltr" value={radarCooldown} onChange={(e) => setRadarCooldown(e.target.value)} />
        </label>
      </div>
      <button className="bb-button bb-primary" type="button" disabled={busy} onClick={saveSettings}>{tr('حفظ الإعدادات', 'Save settings')}</button>
    </section>
  </div>;
}
