import { useCallback, useEffect, useState } from 'react';
import { BellRing, CalendarCheck, CheckCircle2, RefreshCw, Sparkles, XCircle } from 'lucide-react';
import { api, type ProactiveOverviewResponse } from '../api/client';
import { useLocale } from '../locale-context';

interface ProactiveIntelligencePanelProps {
  onSelectChat: (chatId: string) => void;
}

export function ProactiveIntelligencePanel({ onSelectChat }: ProactiveIntelligencePanelProps) {
  const { tr } = useLocale();
  const [overview, setOverview] = useState<ProactiveOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [sweeping, setSweeping] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const loadOverview = useCallback(async () => {
    setError('');
    try {
      const data = await api.getProactiveOverview();
      setOverview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذّر تحميل الذكاء الاستباقي', 'Failed to load proactive overview'));
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    let active = true;
    void api.getProactiveOverview().then(
      (data) => {
        if (!active) return null;
        setOverview(data);
        setLoading(false);
        return null;
      },
      (err: unknown) => {
        if (!active) return null;
        setError(err instanceof Error ? err.message : tr('تعذّر تحميل الذكاء الاستباقي', 'Failed to load proactive overview'));
        setLoading(false);
        return null;
      }
    );
    return () => {
      active = false;
    };
  }, [tr]);

  const handleSweep = async () => {
    if (sweeping) return;
    setSweeping(true);
    setError('');
    try {
      const next = await api.triggerProactiveSweep();
      setOverview(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذّر تشغيل الفحص الاستباقي', 'Failed to run proactive sweep'));
    } finally {
      setSweeping(false);
    }
  };

  const runAction = async (id: string, fn: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(id);
    setError('');
    try {
      await fn();
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذّر تنفيذ الإجراء', 'Action failed'));
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <section className="wa-agent-section" aria-busy="true">
        <p className="wa-agent-hint">{tr('جاري تحميل الفرص والالتزامات...', 'Loading proactive opportunities...')}</p>
      </section>
    );
  }

  if (error && !overview) {
    return (
      <section className="wa-agent-section">
        <p className="wa-inline-error" role="alert">{error}</p>
        <button type="button" className="wa-primary-button" onClick={() => void loadOverview()}>
          {tr('إعادة المحاولة', 'Retry')}
        </button>
      </section>
    );
  }

  if (!overview) return null;

  const activeOpportunities = overview.opportunities.filter((o) => o.state === 'detected' || o.state === 'drafted');

  return (
    <section className="wa-agent-section">
      <div className="wa-agent-section-heading">
        <h3><Sparkles size={15} /> {tr('الذكاء الاستباقي', 'Proactive Intelligence')}</h3>
        <button
          type="button"
          className="wa-secondary-button"
          disabled={sweeping}
          onClick={() => void handleSweep()}
          aria-label={tr('فحص الفرص الآن', 'Scan opportunities now')}
        >
          <RefreshCw size={14} /> {sweeping ? tr('جاري الفحص...', 'Scanning...') : tr('فحص الآن', 'Scan')}
        </button>
      </div>

      {error && <p className="wa-inline-error" role="alert">{error}</p>}

      <div className="wa-memory-group">
        <div className="wa-memory-group-heading">
          <span><BellRing size={15} /> {tr('ملخص الصباح', 'Morning Brief')}</span>
        </div>
        <p className="wa-memory-item">
          {tr(
            `الوفاء بالوعود: ${Math.round(overview.commitmentMetrics.promiseKeptRate * 100)}% · معدل الرد: ${Math.round(overview.outcomeMetrics.replyRate * 100)}% · قيمة متوقعة: ${Math.round(overview.morningBrief.expectedPipelineValue)}`,
            `Promise-kept: ${Math.round(overview.commitmentMetrics.promiseKeptRate * 100)}% · Reply rate: ${Math.round(overview.outcomeMetrics.replyRate * 100)}% · Est. pipeline: ${Math.round(overview.morningBrief.expectedPipelineValue)}`
          )}
        </p>
      </div>

      <div className="wa-memory-group">
        <div className="wa-memory-group-heading">
          <span>{tr('فرص تحتاج تحرك', 'Actionable opportunities')}</span>
          <span className="wa-count wa-count-subtle">{activeOpportunities.length}</span>
        </div>
        {activeOpportunities.length === 0 ? (
          <p className="wa-agent-hint">{tr('لا توجد فرص مفتوحة حالياً', 'No open opportunities right now')}</p>
        ) : (
          activeOpportunities.slice(0, 8).map((opp) => (
            <div className="wa-memory-item" key={opp.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: '6px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="wa-draft-contact"
                  onClick={() => onSelectChat(opp.chatId)}
                  style={{ padding: 0 }}
                >
                  <strong dir="auto">{opp.title}</strong>
                </button>
                <span className="wa-count wa-count-subtle">{opp.state}</span>
              </div>
              <small dir="auto">{opp.reason}</small>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {opp.state === 'detected' && (
                  <button
                    type="button"
                    className="wa-primary-button"
                    disabled={busyId === opp.id}
                    onClick={() => void runAction(opp.id, () => api.actOnProactiveOpportunity(opp.id, 'draft'))}
                  >
                    {tr('إنشاء مسودة', 'Create draft')}
                  </button>
                )}
                <button
                  type="button"
                  className="wa-secondary-button"
                  disabled={busyId === opp.id}
                  onClick={() => void runAction(opp.id, () => api.actOnProactiveOpportunity(opp.id, 'dismiss'))}
                >
                  {tr('تجاهل', 'Dismiss')}
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="wa-memory-group">
        <div className="wa-memory-group-heading">
          <span><CalendarCheck size={15} /> {tr('الوعود المفتوحة', 'Open commitments')}</span>
          <span className="wa-count wa-count-subtle">{overview.commitments.length}</span>
        </div>
        {overview.commitments.length === 0 ? (
          <p className="wa-agent-hint">{tr('لا توجد وعود معلقة', 'No pending commitments')}</p>
        ) : (
          overview.commitments.slice(0, 6).map((c) => (
            <div className="wa-memory-item" key={c.id} style={{ justifyContent: 'space-between', gap: '8px' }}>
              <span dir="auto">
                {c.party === 'agent' ? tr('وعدنا: ', 'Ours: ') : tr('وعد العميل: ', 'Customer: ')}
                {c.description}
              </span>
              <button
                type="button"
                className="wa-secondary-button"
                disabled={busyId === c.id}
                onClick={() => void runAction(c.id, () => api.fulfillProactiveCommitment(c.id))}
                aria-label={tr('تحديد كمكتمل', 'Mark fulfilled')}
              >
                <CheckCircle2 size={14} />
              </button>
            </div>
          ))
        )}
      </div>

      {overview.knowledgeGaps.length > 0 && (
        <div className="wa-memory-group">
          <div className="wa-memory-group-heading">
            <span>{tr('ثغرات معرفية مقترحة', 'Knowledge gaps')}</span>
            <span className="wa-count wa-count-subtle">{overview.knowledgeGaps.length}</span>
          </div>
          {overview.knowledgeGaps.slice(0, 4).map((gap) => (
            <div className="wa-memory-item" key={gap.id} style={{ justifyContent: 'space-between', gap: '8px' }}>
              <span dir="auto">{gap.sampleQuestion} ({gap.occurrenceCount}×)</span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  type="button"
                  className="wa-secondary-button"
                  disabled={busyId === gap.id}
                  onClick={() => void runAction(gap.id, () => api.resolveKnowledgeGap(gap.id, 'approve'))}
                  aria-label={tr('اعتماد', 'Approve')}
                >
                  <CheckCircle2 size={14} />
                </button>
                <button
                  type="button"
                  className="wa-secondary-button"
                  disabled={busyId === gap.id}
                  onClick={() => void runAction(gap.id, () => api.resolveKnowledgeGap(gap.id, 'dismiss'))}
                  aria-label={tr('تجاهل', 'Dismiss')}
                >
                  <XCircle size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="wa-memory-group">
        <div className="wa-memory-group-heading">
          <span>{tr('أوضاع التشغيل الاستباقي', 'Playbook modes')}</span>
        </div>
        {overview.playbooks.map((pb) => (
          <div className="wa-memory-item" key={pb.kind} style={{ justifyContent: 'space-between', gap: '8px' }}>
            <span dir="ltr">{pb.kind}</span>
            <select
              aria-label={`${pb.kind} mode`}
              value={pb.mode}
              disabled={busyId === pb.kind}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'shadow' || v === 'copilot' || v === 'autopilot') {
                  void runAction(pb.kind, () => api.setProactivePlaybookMode(pb.kind, v, pb.weeklyCap));
                }
              }}
            >
              <option value="shadow">shadow</option>
              <option value="copilot">copilot</option>
              <option value="autopilot">autopilot</option>
            </select>
          </div>
        ))}
      </div>
    </section>
  );
}
