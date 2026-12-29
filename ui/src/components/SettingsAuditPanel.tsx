import { useCallback, useEffect, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import {
  AUDIT_RESOURCE_TYPES,
  type AuditAction,
  type AuditCursor,
  type AuditEntry,
  type AuditResourceType,
} from '../api/audit';
import { api } from '../api/client';
import { useLocale } from '../locale-context';

export interface SettingsAuditPanelProps {
  /** When set, restricts the view to a single resource's activity trail. */
  readonly resourceType?: AuditResourceType;
  readonly resourceId?: string;
  readonly compact?: boolean;
  readonly initialEntries?: readonly AuditEntry[];
}

const RESOURCE_LABELS: Readonly<Record<AuditResourceType, { ar: string; en: string }>> = {
  persona: { ar: 'الشخصية', en: 'Persona' },
  policy: { ar: 'السياسة', en: 'Policy' },
  automation: { ar: 'الأتمتة', en: 'Automation' },
  quick_reply: { ar: 'رد سريع', en: 'Quick reply' },
  template: { ar: 'قالب', en: 'Template' },
  settings: { ar: 'إعدادات', en: 'Settings' },
};

const ACTION_LABELS: Readonly<Record<AuditAction, { ar: string; en: string }>> = {
  create: { ar: 'إنشاء', en: 'Created' },
  update: { ar: 'تعديل', en: 'Updated' },
  delete: { ar: 'حذف', en: 'Deleted' },
  sync: { ar: 'مزامنة', en: 'Synced' },
};

function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.length > 140 ? `${value.slice(0, 140)}…` : value;
  const serialized = JSON.stringify(value);
  return serialized.length > 140 ? `${serialized.slice(0, 140)}…` : serialized;
}

type FeedState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; entries: AuditEntry[]; nextCursor: AuditCursor | null; loadingMore: boolean };

/**
 * Append-only audit diff viewer. Renders the global operator activity feed
 * (with resource filter pills) or a compact per-resource activity trail.
 */
export function SettingsAuditPanel({
  resourceType,
  resourceId,
  compact = false,
  initialEntries,
}: SettingsAuditPanelProps) {
  const { language, tr } = useLocale();
  const [filterType, setFilterType] = useState<AuditResourceType | 'all'>('all');
  const [state, setState] = useState<FeedState>(() =>
    initialEntries
      ? { kind: 'ready', entries: [...initialEntries], nextCursor: null, loadingMore: false }
      : { kind: 'loading' },
  );

  const fetchPage = useCallback(async (cursor?: AuditCursor) => {
    const pageLimit = compact ? 15 : 30;
    if (resourceType && resourceId) {
      return api.getResourceAudit(resourceType, resourceId, {
        limit: pageLimit,
        ...(cursor ? { before: cursor.createdAt, beforeId: cursor.id } : {}),
      });
    }
    return api.getSettingsAudit({
      ...(filterType !== 'all' ? { resourceType: filterType } : {}),
      limit: pageLimit,
      ...(cursor ? { before: cursor.createdAt, beforeId: cursor.id } : {}),
    });
  }, [compact, filterType, resourceId, resourceType]);

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const data = await fetchPage();
      setState({ kind: 'ready', entries: data.entries, nextCursor: data.nextCursor, loadingMore: false });
    } catch {
      setState({ kind: 'error' });
    }
  }, [fetchPage]);

  useEffect(() => {
    if (initialEntries) return undefined;
    let active = true;
    const loadInitial = async () => {
      try {
        const data = await fetchPage();
        if (active) setState({ kind: 'ready', entries: data.entries, nextCursor: data.nextCursor, loadingMore: false });
      } catch {
        if (active) setState({ kind: 'error' });
      }
    };
    void loadInitial();
    return () => { active = false; };
  }, [fetchPage, initialEntries]);

  const loadMore = async () => {
    if (state.kind !== 'ready' || !state.nextCursor || state.loadingMore) return;
    const cursor = state.nextCursor;
    setState({ ...state, loadingMore: true });
    try {
      const data = await fetchPage(cursor);
      setState((prev) => prev.kind === 'ready'
        ? { kind: 'ready', entries: [...prev.entries, ...data.entries], nextCursor: data.nextCursor, loadingMore: false }
        : prev);
    } catch {
      setState({ kind: 'error' });
    }
  };

  const title = compact
    ? tr('سجل تعديلات هذا المورد', 'Activity history')
    : tr('سجل التعديلات الموحّد', 'Unified audit log');
  const description = compact
    ? tr('آخر التغييرات المسجّلة بالحقول القديمة والجديدة (للقراءة فقط)', 'Recent field diffs recorded for this resource (read-only)')
    : tr('سجل إضافات فقط لكل تعديلات الشخصية والأتمتة والردود السريعة والقوالب والإعدادات', 'Append-only record of persona, automation, quick-reply, template, and settings changes');

  return (
    <section className={`wa-ps-card wa-ps-audit${compact ? ' wa-ps-audit-compact' : ''}`} aria-label={title}>
      <div className="wa-ps-card-head">
        <div>
          <h2 className="flex items-center gap-2">
            <History size={compact ? 16 : 18} aria-hidden="true" />
            {title}
          </h2>
          <p>{description}</p>
        </div>
        <button type="button" className="wa-ps-text-action" onClick={() => void load()}>
          <RefreshCw size={14} aria-hidden="true" />
          {tr('تحديث', 'Refresh')}
        </button>
      </div>

      {!resourceType && !compact && (
        <fieldset className="wa-ps-audit-filters" aria-label={tr('تصفية حسب النوع', 'Filter by resource')}>
          <button
            type="button"
            className={`wa-ps-audit-pill${filterType === 'all' ? ' is-active' : ''}`}
            aria-pressed={filterType === 'all'}
            onClick={() => setFilterType('all')}
          >
            {tr('الكل', 'All')}
          </button>
          {AUDIT_RESOURCE_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              className={`wa-ps-audit-pill${filterType === type ? ' is-active' : ''}`}
              aria-pressed={filterType === type}
              onClick={() => setFilterType(type)}
            >
              {tr(RESOURCE_LABELS[type].ar, RESOURCE_LABELS[type].en)}
            </button>
          ))}
        </fieldset>
      )}

      <div className="wa-ps-section-body">
        {state.kind === 'loading' ? (
          <output className="wa-ps-call-empty">{tr('جارٍ تحميل سجل التعديلات…', 'Loading audit log…')}</output>
        ) : state.kind === 'error' ? (
          <div className="wa-ps-audit-error" role="alert">
            <span>{tr('تعذّر تحميل سجل التعديلات', 'Could not load the audit log')}</span>
            <button type="button" className="wa-ps-text-action" onClick={() => void load()}>{tr('إعادة المحاولة', 'Try again')}</button>
          </div>
        ) : state.entries.length === 0 ? (
          <p className="wa-ps-call-empty">{tr('لا توجد تعديلات مسجّلة بعد', 'No audit entries recorded yet')}</p>
        ) : (
          <>
            <ul className="wa-ps-audit-list">
              {state.entries.map((entry) => {
                const resLabel = RESOURCE_LABELS[entry.resourceType];
                const actLabel = ACTION_LABELS[entry.action];
                return (
                  <li key={entry.id} className="wa-ps-audit-row">
                    <div className="wa-ps-audit-meta">
                      <span className="wa-ps-audit-badge" data-action={entry.action}>{tr(actLabel.ar, actLabel.en)}</span>
                      <strong>{tr(resLabel.ar, resLabel.en)}</strong>
                      <span dir="auto" className="wa-ps-audit-resource">{entry.summary ?? entry.resourceId}</span>
                      <span className="wa-ps-audit-actor">{entry.actor}</span>
                      <time dir="auto">{new Date(entry.createdAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                    </div>
                    <ul className="wa-ps-audit-diffs">
                      {entry.diffs.map((diff) => (
                        <li key={`${entry.id}-${diff.field}`} className="wa-ps-audit-diff">
                          <code dir="ltr">{diff.field}</code>
                          <span dir="auto" className="wa-ps-audit-from">{formatDiffValue(diff.from)}</span>
                          <span aria-hidden="true">→</span>
                          <span dir="auto" className="wa-ps-audit-to">{formatDiffValue(diff.to)}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
            {state.nextCursor && (
              <button
                type="button"
                className="wa-ps-button wa-ps-button-quiet wa-ps-audit-more"
                disabled={state.loadingMore}
                onClick={() => void loadMore()}
              >
                {state.loadingMore ? tr('جارٍ التحميل…', 'Loading…') : tr('عرض المزيد', 'Load more')}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
