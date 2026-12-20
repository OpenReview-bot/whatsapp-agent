import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  api,
  type DraftCalibrationBucketDto,
  type DraftCalibrationReportDto,
} from '../api/client';
import { useLocale } from '../locale-context';

type Translate = (ar: string, en: string) => string;

/** Threshold choices offered for the error readout; they mirror the bucket edges. */
const THRESHOLD_OPTIONS = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95] as const;

function percent(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

function bucketRange(bucket: DraftCalibrationBucketDto): string {
  return `${bucket.min.toFixed(2)}–${bucket.max.toFixed(2)}`;
}

function BucketTable({ buckets, tr }: { buckets: DraftCalibrationBucketDto[]; tr: Translate }) {
  return (
    <div className="wa-ps-calibration-scroll">
      <table className="wa-ps-calibration-table">
        <caption className="wa-ps-field-meta">
          {tr(
            'نسبة القبول بدون تعديل حسب نطاق الثقة، مع الحد الأدنى لويلسون (ثقة ٩٥٪ تقريبًا). النطاقات الفارغة لا تحمل أي ادعاء.',
            'Accepted-as-is rate by confidence bucket, with the Wilson lower bound (~95%). Empty buckets make no claim.',
          )}
        </caption>
        <thead>
          <tr>
            <th scope="col">{tr('الثقة', 'Confidence')}</th>
            <th scope="col">{tr('محسومة', 'Decided')}</th>
            <th scope="col">{tr('قُبلت كما هي', 'Accepted as-is')}</th>
            <th scope="col">{tr('قُبلت بتعديل', 'Accepted edited')}</th>
            <th scope="col">{tr('مرفوضة', 'Rejected')}</th>
            <th scope="col">{tr('نسبة القبول', 'Acceptance')}</th>
            <th scope="col">{tr('الحد الأدنى لويلسون', 'Wilson lower bound')}</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((bucket) => (
            <tr key={`${bucket.min}-${bucket.max}`}>
              <th scope="row" dir="ltr">{bucketRange(bucket)}</th>
              <td dir="ltr">{bucket.decided}</td>
              <td dir="ltr">{bucket.acceptedAsIs}</td>
              <td dir="ltr">{bucket.acceptedEdited}</td>
              <td dir="ltr">{bucket.rejected}</td>
              <td>
                {bucket.decided === 0 ? (
                  <span className="wa-ps-calibration-empty-cell">{tr('لا عينة', 'No sample')}</span>
                ) : (
                  <>
                    <span className="wa-ps-calibration-bar" aria-hidden="true">
                      <span className="wa-ps-calibration-bar-fill" style={{ width: `${Math.round((bucket.acceptanceRate ?? 0) * 100)}%` }} />
                      <span className="wa-ps-calibration-bar-wilson" style={{ insetInlineStart: `${Math.round(bucket.wilsonLowerBound * 100)}%` }} />
                    </span>
                    <bdi dir="ltr">{percent(bucket.acceptanceRate)}</bdi>
                  </>
                )}
              </td>
              <td dir="ltr">{bucket.decided === 0 ? '—' : percent(bucket.wilsonLowerBound)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface CalibrationReportViewProps {
  report: DraftCalibrationReportDto;
  threshold: number;
  onThresholdChange: (threshold: number) => void;
  selectedIntent: string;
  onIntentChange: (intent: string) => void;
}

/**
 * #297 slice 1b: renders the shadow-mode calibration report. Every rate
 * travels with its sample size and Wilson bound; below the sample minimum
 * the panel says so instead of dressing small numbers up as calibration.
 */
export function CalibrationReportView({ report, threshold, onThresholdChange, selectedIntent, onIntentChange }: CalibrationReportViewProps) {
  const { tr } = useLocale();
  const { totals, intents } = report;
  const readyIntents = intents.filter((intent) => intent.calibrationReady);
  const activeIntent = intents.find((intent) => intent.intent === selectedIntent);
  const buckets = activeIntent ? activeIntent.buckets : report.buckets;
  const error = activeIntent ? activeIntent.estimatedErrorAtThreshold : report.estimatedErrorAtThreshold;
  const errorPreliminary = error.decided < report.minSample;
  const customerReplyRate = totals.customerOutcomesRecorded > 0
    ? totals.customerReplied / totals.customerOutcomesRecorded
    : null;

  return (
    <section className="wa-ps-card wa-ps-calibration" aria-labelledby="wa-ps-calibration-title">
      <div className="wa-ps-card-head">
        <div>
          <h2 id="wa-ps-calibration-title">{tr('معايرة المسودات', 'Draft calibration')}</h2>
          <p>
            {tr(
              'وضع الظل: الأرقام دي بتتقرأ من نتائج المسودات المسجلة بس، وبوابة الإرسال التلقائي لسه شغالة بالحد الثابت. مفيش رقم هنا بيغيّر قرار إرسال.',
              'Shadow mode: these numbers only read recorded draft outcomes; the autopilot gate still uses its fixed threshold. Nothing here changes a send decision.',
            )}
          </p>
        </div>
      </div>
      <div className="wa-ps-section-body">
        {totals.decisions === 0 ? (
          <p className="wa-ps-field-meta" role="note">
            {tr(
              'لسه مفيش نتائج مسودات مسجلة. أول ما المسودات تتقرر (قبول أو تعديل أو رفض) هتظهر المعايرة هنا.',
              'No draft outcomes recorded yet. As drafts are decided (accepted, edited, or rejected), calibration evidence will appear here.',
            )}
          </p>
        ) : (
          <>
            <div className="wa-ps-detail-row">
              <span>{tr('تغطية الإرسال التلقائي', 'Auto-send coverage')}</span>
              <strong>
                <bdi dir="ltr">{percent(report.coverage)}</bdi>
                {' '}({tr(`${totals.autoSent} من ${totals.decisions} قرار`, `${totals.autoSent} of ${totals.decisions} decisions`)})
              </strong>
            </div>
            <div className="wa-ps-detail-row">
              <span>{tr('القبول بدون تعديل (كل النيات)', 'Accepted as-is (all intents)')}</span>
              <strong>
                <bdi dir="ltr">{percent(report.acceptanceRate)}</bdi>
                {' '}({tr(`${totals.acceptedAsIs} من ${totals.decided} محسومة`, `${totals.acceptedAsIs} of ${totals.decided} decided`)})
              </strong>
            </div>
            <div className="wa-ps-detail-row">
              <span>{tr('جاهزية العينة', 'Sample readiness')}</span>
              <strong>
                {tr(
                  `${readyIntents.length} من ${intents.length} نية وصلت لحد العينة (${report.minSample} نتيجة محسومة)`,
                  `${readyIntents.length} of ${intents.length} intents reached the ${report.minSample}-outcome sample`,
                )}
              </strong>
            </div>
            <div className="wa-ps-detail-row">
              <span>{tr('رد العميل بعد الإرسال', 'Customer replied after send')}</span>
              <strong>
                <bdi dir="ltr">{percent(customerReplyRate)}</bdi>
                {' '}({tr(`${totals.customerReplied} من ${totals.customerOutcomesRecorded} نتيجة مرصودة`, `${totals.customerReplied} of ${totals.customerOutcomesRecorded} observed`)})
              </strong>
            </div>
            <p className="wa-ps-field-meta">
              {tr(
                `معلقة: ${totals.pending} · مسودات أدوات: ${totals.toolDrafts} · حتمية: ${totals.deterministic} (الأخيرتين بره نطاقات الثقة)`,
                `Pending: ${totals.pending} · Tool drafts: ${totals.toolDrafts} · Deterministic: ${totals.deterministic} (the last two stay out of the confidence buckets)`,
              )}
            </p>

            <div className="wa-ps-calibration-controls">
              <label className="wa-ps-field">
                <span>{tr('النية', 'Intent')}</span>
                <select dir="ltr" value={selectedIntent} onChange={(event) => onIntentChange(event.target.value)}>
                  <option value="">{tr('كل النيات', 'All intents')}</option>
                  {intents.map((intent) => (
                    <option key={intent.intent} value={intent.intent}>{intent.intent}</option>
                  ))}
                </select>
              </label>
              <label className="wa-ps-field">
                <span>{tr('حد الثقة للقراءة', 'Readout threshold')}</span>
                <select
                  dir="ltr"
                  value={String(threshold)}
                  onChange={(event) => onThresholdChange(Number(event.target.value))}
                >
                  {THRESHOLD_OPTIONS.map((option) => (
                    <option key={option} value={String(option)}>{percent(option)}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="wa-ps-detail-row">
              <span>
                {tr(
                  `الخطأ التقديري عند حد ${percent(threshold)}`,
                  `Estimated error at the ${percent(threshold)} threshold`,
                )}
                {activeIntent ? ` — ${activeIntent.intent}` : ''}
              </span>
              <strong>
                {error.rate === null ? (
                  tr('لا عينة عند الحد ده', 'No sample at this threshold')
                ) : (
                  <>
                    <bdi dir="ltr">{percent(error.rate)}</bdi>
                    {' '}({tr(`${error.errors} من ${error.decided} محسومة عند الحد أو فوقه`, `${error.errors} of ${error.decided} decided at or above`)})
                    {errorPreliminary && (
                      <> · {tr('أولي — العينة أقل من حد الجاهزية', 'Preliminary — below the readiness sample')}</>
                    )}
                  </>
                )}
              </strong>
            </div>
            <p className="wa-ps-field-meta">
              {tr(
                'الخطأ هنا = مسودات عند الحد أو فوقه اتعدلت أو اترفضت. الرقم تقدير من قراراتك المسجلة، مش وعد عن الإرسال الجاي.',
                'Error here means drafts at or above the threshold that you edited or rejected. It is an estimate from your recorded decisions, not a promise about future sends.',
              )}
            </p>

            <BucketTable buckets={buckets} tr={tr} />

            {intents.length > 0 && (
              <>
                <h3>{tr('حسب النية', 'By intent')}</h3>
                {intents.map((intent) => (
                  <div key={intent.intent} className="wa-ps-calibration-intent">
                    <div className="wa-ps-detail-row">
                      <span dir="ltr">{intent.intent}</span>
                      <strong>
                        {intent.calibrationReady
                          ? tr('جاهز', 'Ready')
                          : tr('غير جاهز', 'Not ready')}
                        {' '}· <bdi dir="ltr">{intent.decided}/{report.minSample}</bdi>
                      </strong>
                    </div>
                    <p className="wa-ps-field-meta">
                      {tr('تغطية', 'Coverage')} <bdi dir="ltr">{percent(intent.coverage)}</bdi>
                      {' · '}{tr('قبول بدون تعديل', 'Accepted as-is')} <bdi dir="ltr">{percent(intent.acceptanceRate)}</bdi>
                      {' · '}{tr('حد ويلسون الأدنى', 'Wilson lower bound')} <bdi dir="ltr">{percent(intent.wilsonLowerBound)}</bdi>
                      {' · '}{tr('خطأ عند الحد', 'Error at threshold')} <bdi dir="ltr">{percent(intent.estimatedErrorAtThreshold.rate)}</bdi>
                      {' '}({intent.estimatedErrorAtThreshold.errors}/{intent.estimatedErrorAtThreshold.decided})
                      {' · '}{tr('رد العميل', 'Customer replied')} <bdi dir="ltr">{percent(intent.customerReplyRate)}</bdi>
                      {' · '}{tr('معلقة', 'Pending')} <bdi dir="ltr">{intent.pending}</bdi>
                    </p>
                    <progress
                      className="wa-ps-calibration-progress"
                      max={report.minSample}
                      value={Math.min(intent.decided, report.minSample)}
                      aria-label={tr(`تقدم عينة ${intent.intent}`, `${intent.intent} sample progress`)}
                    />
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** Loads the calibration report and keeps the readout threshold in sync with the API. */
export function CalibrationPanel() {
  const { tr } = useLocale();
  const [report, setReport] = useState<DraftCalibrationReportDto | null>(null);
  const [threshold, setThreshold] = useState(0.75);
  const [selectedIntent, setSelectedIntent] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const lock = useRef(false);

  const load = useCallback(async (nextThreshold: number) => {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    setError('');
    try {
      setReport(await api.getDraftCalibration(nextThreshold));
    } catch {
      setError(tr('تعذر تحميل معايرة المسودات.', 'Could not load draft calibration.'));
    } finally {
      lock.current = false;
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    let ignore = false;
    void api.getDraftCalibration(0.75).then(
      (loaded) => { if (!ignore) { setReport(loaded); setLoading(false); } return null; },
      () => { if (!ignore) { setError(tr('تعذر تحميل معايرة المسودات.', 'Could not load draft calibration.')); setLoading(false); } return null; },
    );
    return () => { ignore = true; };
  }, [tr]);

  const changeThreshold = (next: number) => {
    setThreshold(next);
    void load(next);
  };

  if (loading && !report) {
    return (
      <section className="wa-ps-card wa-ps-calibration" aria-busy="true">
        <div className="wa-ps-section-body">
          <output className="wa-ps-field-meta">{tr('جارٍ تحميل المعايرة…', 'Loading calibration…')}</output>
        </div>
      </section>
    );
  }
  if (!report) {
    return (
      <section className="wa-ps-card wa-ps-calibration">
        <div className="wa-ps-section-body">
          {error && <p className="wa-ps-field-meta" role="alert">{error}</p>}
          <button className="wa-ps-button wa-ps-button-quiet" type="button" onClick={() => void load(threshold)}>
            <RefreshCw size={16} />{tr('إعادة المحاولة', 'Retry')}
          </button>
        </div>
      </section>
    );
  }

  return (
    <div aria-busy={loading}>
      {error && <p className="wa-ps-field-meta" role="alert">{error}</p>}
      <CalibrationReportView
        report={report}
        threshold={threshold}
        onThresholdChange={changeThreshold}
        selectedIntent={selectedIntent}
        onIntentChange={setSelectedIntent}
      />
      <button className="wa-ps-button wa-ps-button-quiet" type="button" disabled={loading} onClick={() => void load(threshold)}>
        <RefreshCw size={16} />{tr('تحديث المعايرة', 'Refresh calibration')}
      </button>
    </div>
  );
}
