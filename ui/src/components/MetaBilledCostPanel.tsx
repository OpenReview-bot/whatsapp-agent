import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { MetaBilledAnalyticsResponse } from '../api/types';
import { useLocale } from '../locale-context';

const RANGE_OPTIONS = [7, 30, 90, 120] as const;

function formatMoney(value: number, currency: string): string {
  return `${currency} ${value.toFixed(2)}`;
}

function isoRangeForDays(days: number): { start: string; end: string } {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

export interface MetaBilledCostViewProps {
  report: MetaBilledAnalyticsResponse | undefined;
  loading: boolean;
  loadError: boolean;
}

/**
 * Pure presentation for Meta Cloud billed analytics (#904). Never renders a
 * silent zero for failed/unavailable sections, and surfaces uncached currency
 * fallbacks plus 90-day template lookback clamping transparently.
 */
export function MetaBilledCostView({ report, loading, loadError }: MetaBilledCostViewProps) {
  const { tr } = useLocale();

  if (loading && !report) {
    return <p className="wa-ps-call-empty">{tr('جارٍ تحميل تكاليف ميتا...', 'Loading Meta billing analytics...')}</p>;
  }
  if (loadError && !report) {
    return <p className="wa-ps-call-empty">{tr('تعذر تحميل تكاليف ميتا الآن.', 'Unavailable: could not load Meta billing analytics.')}</p>;
  }
  if (!report) return null;

  if (!report.available) {
    return (
      <p className="wa-ps-call-empty">
        {tr('تحليلات الفوترة متاحة فقط لحسابات ميتا كلاود (Meta Cloud API).', 'Billed analytics are only available on Meta Cloud API installs.')}
      </p>
    );
  }

  const currencyCode = report.currency.code;

  return (
    <div className="wa-ps-call-log">
      {report.currency.fallback && (
        <output className="wa-ps-call-empty block">
          {tr(
            `تعذر قراءة عملة الفوترة من ميتا. يتم استخدام ${currencyCode} مؤقتاً (غير محفوظة في الكاش).`,
            `Could not resolve WABA billing currency from Meta; using ${currencyCode} temporarily (not cached).`,
          )}
        </output>
      )}
      {report.granularity.adjusted && report.granularity.note && (
        <p className="wa-ps-call-empty">{report.granularity.note}</p>
      )}
      <ul className="wa-ps-call-list">
        <li className="wa-ps-call-row">
          <span>{tr('الدقة الزمنية', 'Granularity')}</span>
          <strong dir="ltr">{report.granularity.pricing}</strong>
        </li>
        <li className="wa-ps-call-row">
          <span>{tr('العملة', 'Currency')}</span>
          <strong dir="ltr">
            {currencyCode} {report.currency.fallback ? tr('(احتياطية)', '(fallback)') : report.currency.cached ? tr('(كاش)', '(cached)') : ''}
          </strong>
        </li>
      </ul>

      <h3>{tr('تكلفة التسعير والفئات', 'Pricing cost by category & country')}</h3>
      {report.pricing.state === 'unavailable' ? (
        <p className="wa-ps-call-empty">
          {tr('غير متاح', 'Unavailable')}: {report.pricing.summary}
          {report.pricing.fbtraceId ? ` (trace ${report.pricing.fbtraceId})` : ''}
        </p>
      ) : (
        <>
          <ul className="wa-ps-call-list">
            <li className="wa-ps-call-row">
              <span>{tr('إجمالي التكلفة المفوترة', 'Total billed cost')}</span>
              <strong dir="ltr">{formatMoney(report.pricing.totalCost, currencyCode)}</strong>
            </li>
            <li className="wa-ps-call-row">
              <span>{tr('إجمالي الحجم المفوتر', 'Total billed volume')}</span>
              <strong dir="ltr">{report.pricing.totalVolume}</strong>
            </li>
          </ul>
          {report.pricing.byCategory.length > 0 && (
            <ul className="wa-ps-call-list">
              {report.pricing.byCategory.map((row) => (
                <li className="wa-ps-call-row" key={row.category}>
                  <span dir="ltr">{row.category} ({row.volume})</span>
                  <strong dir="ltr">{formatMoney(row.cost, currencyCode)}</strong>
                </li>
              ))}
            </ul>
          )}
          {report.pricing.byCountry.length > 0 && (
            <ul className="wa-ps-call-list">
              {report.pricing.byCountry.map((row) => (
                <li className="wa-ps-call-row" key={row.country}>
                  <span dir="ltr">{row.country} ({row.volume})</span>
                  <strong dir="ltr">{formatMoney(row.cost, currencyCode)}</strong>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <h3>{tr('تحليلات القوالب', 'Template analytics')}</h3>
      {report.templates.clamped && (
        <output className="wa-ps-call-empty block">
          {report.templates.note ?? tr(
            `ميتا تحدد سجل القوالب بآخر ${report.templates.lookbackDays} يوماً فقط.`,
            `Template analytics lookback is limited to ${report.templates.lookbackDays} days by Meta.`,
          )}
        </output>
      )}
      {report.templates.state === 'unavailable' ? (
        <p className="wa-ps-call-empty">
          {tr('غير متاح', 'Unavailable')}: {report.templates.summary}
          {report.templates.fbtraceId ? ` (trace ${report.templates.fbtraceId})` : ''}
        </p>
      ) : (
        <ul className="wa-ps-call-list">
          {report.templates.items.map((item) => (
            <li className="wa-ps-call-row" key={item.templateId}>
              <span><bdi>{item.templateId}</bdi> ({item.sent} / {item.delivered} / {item.read})</span>
              <strong dir="ltr">{formatMoney(item.cost, currencyCode)}</strong>
            </li>
          ))}
        </ul>
      )}

      <h3>{tr('ملخص الرسائل', 'Messaging totals')}</h3>
      {report.messaging.state === 'unavailable' ? (
        <p className="wa-ps-call-empty">
          {tr('غير متاح', 'Unavailable')}: {report.messaging.summary}
          {report.messaging.fbtraceId ? ` (trace ${report.messaging.fbtraceId})` : ''}
        </p>
      ) : (
        <ul className="wa-ps-call-list">
          <li className="wa-ps-call-row">
            <span>{tr('الرسائل المرسلة', 'Sent')}</span>
            <strong dir="ltr">{report.messaging.sent}</strong>
          </li>
          <li className="wa-ps-call-row">
            <span>{tr('الرسائل المسلمة', 'Delivered')}</span>
            <strong dir="ltr">{report.messaging.delivered}</strong>
          </li>
        </ul>
      )}
    </div>
  );
}

/**
 * #904: read-only Meta Cloud billed cost panel, sibling to OutboundHealthPanel.
 */
export function MetaBilledCostPanel() {
  const { tr } = useLocale();
  const [rangeDays, setRangeDays] = useState<number>(30);
  const [report, setReport] = useState<MetaBilledAnalyticsResponse | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(async (days: number, refresh = false) => {
    setLoading(true);
    try {
      const { start, end } = isoRangeForDays(days);
      const data = await api.getMetaBilledAnalytics({ start, end, refresh });
      setReport(data);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const fetchInitial = async () => {
      try {
        const { start, end } = isoRangeForDays(rangeDays);
        const data = await api.getMetaBilledAnalytics({ start, end, refresh: false });
        if (active) {
          setReport(data);
          setLoadError(false);
        }
      } catch {
        if (active) setLoadError(true);
      } finally {
        if (active) setLoading(false);
      }
    };
    void fetchInitial();
    return () => { active = false; };
  }, [rangeDays]);

  return (
    <section className="wa-ps-card">
      <div className="wa-ps-card-head">
        <div>
          <h2>{tr('فوترة ميتا وتحليلات التكلفة', 'Meta billed cost & analytics')}</h2>
          <p>{tr('عرض للقراءة فقط لتكاليف ميتا الفعلية حسب الفئة والدولة والقالب. لا يؤثر على مسارات الإرسال أو الميزانية.', 'Read-only view of actual Meta billed cost by category, country and template. Does not affect send paths or outbound budgets.')}</p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        <div className="wa-ps-detail-row">
          <label className="wa-ps-field">
            <span>{tr('المدى الزمني (أيام)', 'Range (days)')}</span>
            <select dir="ltr" value={rangeDays} onChange={(event) => setRangeDays(Number(event.target.value))}>
              {RANGE_OPTIONS.map((days) => <option key={days} value={days}>{days}</option>)}
            </select>
          </label>
          <button type="button" className="wa-ps-text-action" disabled={loading} onClick={() => void load(rangeDays, true)}>
            {tr('تحديث', 'Refresh')}
          </button>
        </div>
        <MetaBilledCostView report={report} loading={loading} loadError={loadError} />
      </div>
    </section>
  );
}
