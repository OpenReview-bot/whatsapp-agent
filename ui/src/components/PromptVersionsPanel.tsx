import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { useLocale } from '../locale-context';

type Layer = 'tenant' | 'campaign';

interface VersionRow {
  id: string;
  version: number;
  contentHash: string;
  createdAt: number;
  publishedAt?: number;
  pointed: boolean;
}

interface TestVerdict {
  outcome: 'pass' | 'regression' | 'inconclusive';
  failingCaseIds?: string[];
  detail?: string;
}

/**
 * #459: prompt versions operator panel. Persona and sales text edits land as
 * drafts; this panel is where a draft is tested, diffed, published through the
 * gate, or rolled back. The live prompt changes only when a pointer moves.
 */
export function PromptVersionsPanel() {
  const { tr } = useLocale();
  const [layer, setLayer] = useState<Layer>('tenant');
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [pointedId, setPointedId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ added: string[]; removed: string[] } | null>(null);
  const [verdict, setVerdict] = useState<TestVerdict | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (nextLayer: Layer) => {
    const result = await api.getPromptVersions(nextLayer);
    setVersions(result.versions);
    setPointedId(result.pointedVersionId);
    setSelectedId(null);
    setContent(null);
    setDiff(null);
    setVerdict(null);
    setError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.getPromptVersions(layer);
        if (cancelled) return;
        setVersions(result.versions);
        setPointedId(result.pointedVersionId);
        setSelectedId(null);
        setContent(null);
        setDiff(null);
        setVerdict(null);
        setError(null);
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : tr('تعذّر تحميل نسخ البرومبت', 'Could not load prompt versions'));
      }
    })();
    return () => { cancelled = true; };
  }, [layer, tr]);

  const select = async (versionId: string) => {
    setSelectedId(versionId);
    setVerdict(null);
    setNotice(null);
    setError(null);
    try {
      const detail = await api.getPromptVersion(versionId);
      setContent(detail.version.content);
      if (pointedId && pointedId !== versionId) {
        const result = await api.getPromptDiff(pointedId, versionId);
        setDiff({ added: result.added, removed: result.removed });
      } else {
        setDiff(null);
      }
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : tr('تعذّر تحميل النسخة', 'Could not load the version'));
    }
  };

  const runTest = async () => {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.testPromptVersion(selectedId);
      setVerdict({
        outcome: result.outcome,
        ...(result.failingCaseIds ? { failingCaseIds: result.failingCaseIds } : {}),
        ...(result.detail ? { detail: result.detail } : {}),
      });
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : tr('تعذّر تشغيل اختبار النسخة', 'Could not run the version test'));
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.publishPromptVersion(selectedId);
      setNotice(tr('اتنشرت النسخة وبقت هي اللي شغالة من الرد الجاي', 'Published; the next reply runs under this version'));
      await load(layer);
    } catch (publishError) {
      setError(publishError instanceof Error ? publishError.message : tr('النشر اترفض', 'Publish refused'));
    } finally {
      setBusy(false);
    }
  };

  const rollback = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.rollbackPromptLayer(layer);
      setNotice(tr(`رجعنا لنسخة ${result.version.version}`, `Rolled back to version ${result.version.version}`));
      await load(layer);
    } catch (rollbackError) {
      setError(rollbackError instanceof Error ? rollbackError.message : tr('الرجوع اترفض', 'Rollback refused'));
    } finally {
      setBusy(false);
    }
  };

  const selected = versions.find((version) => version.id === selectedId);
  const isDraft = selected !== undefined && !selected.pointed;

  return (
    <section className="wa-ps-prompt-versions" aria-label={tr('نسخ البرومبت', 'Prompt versions')}>
      <div className="wa-ps-detail-row">
        <span>{tr('نسخ البرومبت', 'Prompt versions')}</span>
        <span>
          <button type="button" className="wa-ps-button wa-ps-button-quiet" aria-pressed={layer === 'tenant'} onClick={() => setLayer('tenant')}>
            {tr('الشخصية', 'Persona')}
          </button>
          <button type="button" className="wa-ps-button wa-ps-button-quiet" aria-pressed={layer === 'campaign'} onClick={() => setLayer('campaign')}>
            {tr('المبيعات', 'Sales')}
          </button>
        </span>
      </div>
      <p className="wa-ps-field-meta">
        {tr('أي تعديل على نص الشخصية أو المبيعات بيتحفظ كمسودة، والنص اللي شغال ما بيتغيرش غير لما تنشر النسخة بعد ما تعدي الاختبار.', 'Persona and sales text edits save as drafts; the live text changes only when a version passes its test and you publish it.')}
      </p>
      {error && <p className="wa-ps-field-meta" role="alert">{error}</p>}
      {notice && <output className="wa-ps-field-meta">{notice}</output>}
      {versions.length === 0 ? (
        <p className="wa-ps-field-meta">{tr('لسه مفيش نسخ محفوظة', 'No versions saved yet')}</p>
      ) : (
        <ul className="wa-ps-prompt-version-list">
          {versions.map((version) => (
            <li key={version.id}>
              <button
                type="button"
                className="wa-ps-button wa-ps-button-quiet"
                aria-pressed={version.id === selectedId}
                onClick={() => void select(version.id)}
              >
                {tr(`نسخة ${version.version}`, `Version ${version.version}`)}
                {version.pointed ? tr(' · شغالة دلوقتي', ' · live now') : version.publishedAt ? tr(' · اتنشرت قبل كده', ' · previously published') : tr(' · مسودة', ' · draft')}
                {` · ${version.contentHash.slice(0, 8)}`}
              </button>
            </li>
          ))}
        </ul>
      )}
      {selected && content !== null && (
        <>
          {diff && (
            <div className="wa-ps-prompt-diff">
              <p className="wa-ps-field-meta">{tr('الفرق عن النسخة الشغالة', 'Difference from the live version')}</p>
              {diff.removed.map((line) => (
                <p key={`r-${line}`} className="wa-ps-field-meta" dir="auto">{`− ${line}`}</p>
              ))}
              {diff.added.map((line) => (
                <p key={`a-${line}`} className="wa-ps-field-meta" dir="auto">{`+ ${line}`}</p>
              ))}
              {diff.added.length === 0 && diff.removed.length === 0 && (
                <p className="wa-ps-field-meta">{tr('مفيش فرق في النص', 'No text difference')}</p>
              )}
            </div>
          )}
          <pre className="wa-ps-prompt-content" dir="auto">{content}</pre>
          {verdict && (
            <output className="wa-ps-field-meta">
              {verdict.outcome === 'pass'
                ? tr('اختبار النسخة عدى', 'Version test passed')
                : verdict.outcome === 'regression'
                  ? tr(`اختبار النسخة لقى تراجع في حالات: ${(verdict.failingCaseIds ?? []).join(', ')}`, `Version test found a regression in cases: ${(verdict.failingCaseIds ?? []).join(', ')}`)
                  : tr(`اختبار النسخة ما قدرش يحسم: ${verdict.detail ?? ''}`, `Version test could not decide: ${verdict.detail ?? ''}`)}
            </output>
          )}
          <div className="wa-ps-compaction-actions">
            <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => void runTest()}>
              {tr('شغّل اختبار النسخة', 'Run version test')}
            </button>
            {isDraft && (
              <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={busy} onClick={() => void publish()}>
                {tr('انشر النسخة دي', 'Publish this version')}
              </button>
            )}
            <button type="button" className="wa-ps-button wa-ps-button-quiet" disabled={busy} onClick={() => void rollback()}>
              {tr('ارجع للنسخة اللي قبلها', 'Roll back to previous version')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
