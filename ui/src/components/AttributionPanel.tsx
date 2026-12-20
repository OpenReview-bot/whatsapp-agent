import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  salesAgentApi,
  type AgentVisibleOriginDto,
  type AttributionReportDto,
  type AttributionSettingsDto,
  type AttributionSettingsResponseDto,
  type BrandScope,
} from '../api/client';
import { useLocale } from '../locale-context';

const STAGES = ['discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'] as const;
const EVENTS = ['', 'Lead', 'QualifiedLead', 'InitiateCheckout', 'Purchase', 'CompleteRegistration'] as const;
const PLATFORMS = ['meta', 'google'] as const;

function money(cents: number, currency: string): string {
  return `${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}

export interface AttributionPanelViewProps {
  report: AttributionReportDto;
  settingsResponse: AttributionSettingsResponseDto;
  draft: AttributionSettingsDto;
  busy: boolean;
  originChatId: string;
  originResult: AgentVisibleOriginDto | null | undefined;
  onDraftChange: (next: AttributionSettingsDto) => void;
  onSave: () => void;
  onRetry: (idempotencyKey: string) => void;
  onOriginChatIdChange: (value: string) => void;
  onOriginLookup: () => void;
  onRefresh: () => void;
}

/**
 * #463 attribution panel: which ad produced revenue, what the senders did
 * with it, and the owner's rules. Flat pill rows, no nested cards; every
 * number here is an aggregate or a ledger state — click ids never render.
 */
export function AttributionPanelView(props: AttributionPanelViewProps) {
  const { tr } = useLocale();
  const { report, settingsResponse, draft, busy } = props;
  const warningText = (code: string): string => {
    if (code === 'lead_on_meta_click_refused') {
      return tr('حدث Lead لن يُرسل أبدًا لضغطة Click-to-WhatsApp من Meta (يُرفض عند التخطيط)؛ يُسمح به لأصول Google وLead Ads فقط.',
        'Lead is never sent for a Meta click-to-WhatsApp click (refused at planning); only Google and Lead Ads origins may send it.');
    }
    if (code.endsWith('_sender_disabled_with_pending')) {
      const platform = code.startsWith('google') ? 'Google' : 'Meta';
      return tr(`مرسل ${platform} معطّل وهناك تحويلات منتظرة لن تُرسل حتى يُفعّل.`,
        `The ${platform} sender is disabled while conversions wait; they will not send until it is enabled.`);
    }
    if (code.endsWith('_sender_not_configured')) {
      const platform = code.startsWith('google') ? 'Google' : 'Meta';
      return tr(`مرسل ${platform} مفعّل لكنه غير مهيأ ببيانات الحساب الإعلاني؛ التحويلات تنتظر في الصندوق.`,
        `The ${platform} sender is enabled but has no ad-account credentials configured; conversions wait in the outbox.`);
    }
    return code;
  };
  const setStageEvent = (stage: string, event: string) => {
    const stageEvents = { ...draft.stageEvents };
    if (event) stageEvents[stage] = event;
    else delete stageEvents[stage];
    props.onDraftChange({ ...draft, stageEvents });
  };
  const setWindow = (key: keyof AttributionSettingsDto['windowsDays'], value: string) => {
    const days = Number(value);
    props.onDraftChange({
      ...draft,
      windowsDays: { ...draft.windowsDays, [key]: Number.isFinite(days) ? days : draft.windowsDays[key] },
    });
  };

  return (
    <div className="bb-tools">
      <div className="bb-actions">
        <button className="bb-button" type="button" disabled={busy} onClick={props.onRefresh}>
          <RefreshCw size={16} />{tr('تحديث', 'Refresh')}
        </button>
      </div>

      <h3>{tr('صحة المرسلين', 'Sender health')}</h3>
      {PLATFORMS.map((platform) => {
        const health = report.health?.[platform];
        const configured = settingsResponse.configured[platform];
        return (
          <div className="bb-tool" key={platform}>
            <strong dir="ltr">{platform === 'meta' ? 'Meta' : 'Google'}</strong>
            <span className="bb-status" data-state={configured ? 'configured' : 'inactive'}>
              {configured ? tr('مهيأ', 'Configured') : tr('غير مهيأ', 'Not configured')}
              {' · '}{draft.sendersEnabled[platform] ? tr('مفعّل', 'Enabled') : tr('معطّل', 'Disabled')}
            </span>
            <small>
              {tr('منتظر', 'Pending')} {health?.pending ?? 0} · {tr('أُرسل', 'Sent')} {health?.sent ?? 0} ·{' '}
              {tr('فشل نهائي', 'Dead')} {health?.dead ?? 0} · {tr('محجوب', 'Suppressed')} {health?.suppressed ?? 0}
              {health?.lastError ? ` · ${tr('آخر خطأ', 'Last error')}: ${health.lastError}` : ''}
            </small>
          </div>
        );
      })}
      {report.capture && (
        <p className="bb-muted">
          {tr('التقاط صفحات الهبوط', 'Funnel capture')}: {tr('منتظر', 'Pending')} {report.capture.pending} ·{' '}
          {tr('مرتبط', 'Bound')} {report.capture.bound} · {tr('منتهٍ', 'Expired')} {report.capture.expired}
        </p>
      )}
      {report.suppression && (
        <p className="bb-muted">
          {tr('تحويلات حُجبت عمدًا', 'Deliberately suppressed')}: {tr('إلغاء اشتراك', 'Opted out')} {report.suppression.optedOut} ·{' '}
          {tr('ضغطة منتهية', 'Click expired')} {report.suppression.clickExpired} ·{' '}
          {tr('عمر غير مثبت', 'Age unproven')} {report.suppression.clickAgeUnknown}
        </p>
      )}

      <h3>{tr('إيرادات الحملات', 'Campaign revenue')} <span className="bb-count">{report.campaigns.length}</span></h3>
      {report.campaigns.length === 0 && <p className="bb-muted">{tr('لا محادثات منسوبة بعد.', 'No attributed conversations yet.')}</p>}
      {report.campaigns.map((row) => (
        <div className="bb-tool" key={`${row.platform}:${row.campaign}`}>
          <strong dir="auto">{row.campaign}</strong>
          <span>{row.platform}</span>
          <small>
            {tr('محادثات', 'Conversations')} {row.conversations} · {tr('مؤهلة', 'Qualified')} {row.qualifiedConversations} ·{' '}
            {tr('فائزة', 'Won')} {row.wonConversations}
            {Object.entries(row.revenueCents).map(([currency, cents]) => ` · ${money(cents, currency)}`).join('')}
            {row.wonWithoutValue > 0 ? ` · ${tr('فائزة بلا قيمة', 'Won without value')} ${row.wonWithoutValue}` : ''}
          </small>
        </div>
      ))}
      <p className="bb-muted">
        {tr('غير منسوبة', 'Unattributed')}: {report.unattributed.conversations} {tr('محادثة', 'conversations')} ·{' '}
        {report.unattributed.wonConversations} {tr('فائزة', 'won')}
      </p>

      <h3>{tr('سجل التحويلات', 'Conversion ledger')} <span className="bb-count">{report.conversions?.length ?? 0}</span></h3>
      {(report.conversions ?? []).length === 0 && <p className="bb-muted">{tr('لا تحويلات مخططة بعد.', 'No conversions planned yet.')}</p>}
      {(report.conversions ?? []).map((row) => (
        <div className="bb-tool" key={row.idempotencyKey}>
          <strong dir="ltr">{row.eventName}</strong>
          <span>{row.platform} · {row.state}</span>
          <small>
            {tr('المحاولات', 'Attempts')} {row.attempts}
            {row.suppressionReason ? ` · ${row.suppressionReason}` : ''}
            {row.lastError ? ` · ${row.lastError}` : ''}
          </small>
          {(row.state === 'dead' || row.state === 'pending') && (
            <button className="bb-button" type="button" disabled={busy} onClick={() => props.onRetry(row.idempotencyKey)}>
              {tr('إعادة المحاولة', 'Retry')}
            </button>
          )}
        </div>
      ))}

      <h3>{tr('قواعد الإسناد', 'Attribution rules')}</h3>
      {settingsResponse.warnings.map((code) => (
        <p className="bb-error" role="alert" key={code}>{warningText(code)}</p>
      ))}
      <form className="bb-form" onSubmit={(e) => { e.preventDefault(); props.onSave(); }}>
        <fieldset disabled={busy}>
          {STAGES.map((stage) => (
            <label key={stage}>
              <span dir="ltr">{stage}</span>
              <select
                aria-label={tr(`حدث التحويل لمرحلة ${stage}`, `Conversion event for stage ${stage}`)}
                value={draft.stageEvents[stage] ?? ''}
                onChange={(e) => setStageEvent(stage, e.target.value)}
              >
                {EVENTS.map((event) => (
                  <option key={event || 'none'} value={event}>{event || tr('لا إرسال', 'Send nothing')}</option>
                ))}
              </select>
            </label>
          ))}
          <div className="bb-form-row">
            <label>{tr('نافذة ضغطة Meta (أيام)', 'Meta click window (days)')}
              <input type="number" min={1} max={7} value={draft.windowsDays.metaClick} onChange={(e) => setWindow('metaClick', e.target.value)} />
            </label>
            <label>{tr('نافذة إرسال Meta (أيام)', 'Meta send window (days)')}
              <input type="number" min={1} max={7} value={draft.windowsDays.metaSend} onChange={(e) => setWindow('metaSend', e.target.value)} />
            </label>
            <label>{tr('نافذة ضغطة Google (أيام)', 'Google click window (days)')}
              <input type="number" min={1} max={90} value={draft.windowsDays.googleClick} onChange={(e) => setWindow('googleClick', e.target.value)} />
            </label>
            <label>{tr('نافذة إرسال Google (أيام)', 'Google send window (days)')}
              <input type="number" min={1} max={90} value={draft.windowsDays.googleSend} onChange={(e) => setWindow('googleSend', e.target.value)} />
            </label>
          </div>
          <label>
            <input
              type="checkbox" checked={draft.sendersEnabled.meta}
              onChange={(e) => props.onDraftChange({ ...draft, sendersEnabled: { ...draft.sendersEnabled, meta: e.target.checked } })}
            /> {tr('مرسل Meta مفعّل', 'Meta sender enabled')}
          </label>
          <label>
            <input
              type="checkbox" checked={draft.sendersEnabled.google}
              onChange={(e) => props.onDraftChange({ ...draft, sendersEnabled: { ...draft.sendersEnabled, google: e.target.checked } })}
            /> {tr('مرسل Google مفعّل', 'Google sender enabled')}
          </label>
          <label>
            <input
              type="checkbox" checked={draft.agentOriginEnabled}
              onChange={(e) => props.onDraftChange({ ...draft, agentOriginEnabled: e.target.checked })}
            /> {tr('إظهار مصدر المحادثة للوكيل (المنصة والحملة فقط)', 'Show conversation origin to the agent (platform and campaign only)')}
          </label>
          <p className="bb-muted">
            {tr('حجب إلغاء الاشتراك ليس إعدادًا: من ألغى اشتراكه لا يُبلَّغ عنه أبدًا. النوافذ لا تتجاوز حدود المنصات.',
              'Opt-out suppression is not a setting: an opted-out contact is never reported. Windows never exceed platform maxima.')}
          </p>
          <button className="bb-button bb-primary" type="submit" disabled={busy}>
            {tr('حفظ القواعد', 'Save rules')}
          </button>
        </fieldset>
      </form>

      <h3>{tr('مصدر جهة اتصال', 'Contact origin')}</h3>
      <form className="bb-form" onSubmit={(e) => { e.preventDefault(); props.onOriginLookup(); }}>
        <label>{tr('معرف المحادثة', 'Chat id')}
          <input
            dir="ltr" value={props.originChatId} maxLength={128}
            onChange={(e) => props.onOriginChatIdChange(e.target.value)}
            placeholder="201012345678@s.whatsapp.net"
          />
        </label>
        <button className="bb-button" type="submit" disabled={busy || !props.originChatId.trim()}>
          {tr('بحث', 'Look up')}
        </button>
      </form>
      {props.originResult !== undefined && (
        props.originResult ? (
          <div className="bb-tool">
            <strong>{props.originResult.platform}</strong>
            <span dir="auto">{props.originResult.campaign ?? ''}</span>
            <small>
              {props.originResult.source ? `${tr('المصدر', 'Source')} ${props.originResult.source}` : ''}
              {props.originResult.medium ? ` · ${tr('الوسيط', 'Medium')} ${props.originResult.medium}` : ''}
            </small>
          </div>
        ) : <p className="bb-muted">{tr('لا مصدر مسجل لهذه المحادثة.', 'No origin recorded for this chat.')}</p>
      )}
    </div>
  );
}

export function AttributionPanel({ scope }: { scope: BrandScope }) {
  const { tr } = useLocale();
  const [report, setReport] = useState<AttributionReportDto | null>(null);
  const [settingsResponse, setSettingsResponse] = useState<AttributionSettingsResponseDto | null>(null);
  const [draft, setDraft] = useState<AttributionSettingsDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [originChatId, setOriginChatId] = useState('');
  const [originResult, setOriginResult] = useState<AgentVisibleOriginDto | null | undefined>(undefined);
  const lock = useRef(false);

  const applyLoaded = useCallback((nextReport: AttributionReportDto, nextSettings: AttributionSettingsResponseDto) => {
    setReport(nextReport);
    setSettingsResponse(nextSettings);
    setDraft(nextSettings.settings);
    setLoading(false);
  }, []);

  const load = useCallback(async () => {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    setError('');
    try {
      const [nextReport, nextSettings] = await Promise.all([
        salesAgentApi.attributionReport(scope),
        salesAgentApi.attributionSettings(scope),
      ]);
      applyLoaded(nextReport, nextSettings);
    } catch {
      setError(tr('تعذر تحميل الإسناد الإعلاني.', 'Could not load ad attribution.'));
      setLoading(false);
    } finally {
      lock.current = false;
    }
  }, [scope, tr, applyLoaded]);

  useEffect(() => {
    let ignore = false;
    void Promise.all([
      salesAgentApi.attributionReport(scope),
      salesAgentApi.attributionSettings(scope),
    ]).then(
      ([nextReport, nextSettings]) => { if (!ignore) applyLoaded(nextReport, nextSettings); return null; },
      () => {
        if (!ignore) {
          setError(tr('تعذر تحميل الإسناد الإعلاني.', 'Could not load ad attribution.'));
          setLoading(false);
        }
        return null;
      }
    );
    return () => { ignore = true; };
  }, [scope, tr, applyLoaded]);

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

  if (loading && !report) return <output className="bb-empty-small">{tr('جارٍ تحميل الإسناد الإعلاني…', 'Loading ad attribution…')}</output>;
  if (!report || !settingsResponse || !draft) {
    return (
      <div className="bb-tools">
        {error && <p className="bb-error" role="alert">{error}</p>}
        <button className="bb-button" type="button" onClick={() => void load()}>
          <RefreshCw size={16} />{tr('إعادة المحاولة', 'Retry')}
        </button>
      </div>
    );
  }
  return (
    <>
      {error && <p className="bb-error" role="alert">{error}</p>}
      <AttributionPanelView
        report={report}
        settingsResponse={settingsResponse}
        draft={draft}
        busy={busy}
        originChatId={originChatId}
        originResult={originResult}
        onDraftChange={setDraft}
        onSave={() => void act(async () => {
          const saved = await salesAgentApi.saveAttributionSettings(scope, draft);
          setSettingsResponse(saved);
          setDraft(saved.settings);
        })}
        onRetry={(key) => void act(() => salesAgentApi.retryAttributionConversion(scope, key))}
        onOriginChatIdChange={setOriginChatId}
        onOriginLookup={() => void act(async () => {
          const { origins } = await salesAgentApi.attributionOrigins(scope, [originChatId.trim()]);
          setOriginResult(origins[originChatId.trim()] ?? null);
        })}
        onRefresh={() => void load()}
      />
    </>
  );
}
