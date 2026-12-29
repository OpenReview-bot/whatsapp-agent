import type { DraftHoldExplanation } from '../api/types';
import { draftHoldDetail, draftHoldLabel } from './draft-hold-label';
import { useLocale } from '../locale-context';

/** #946: one line naming the guard that stopped a pending draft, for the drafts the hold
 * object does not already explain. */
export function DraftHoldNote({ explanation }: { explanation: DraftHoldExplanation }) {
  const { tr } = useLocale();
  const detail = draftHoldDetail(explanation, tr);
  return (
    <div className="wa-tool-approval-note" role="note" aria-label={tr('سبب تعليق المسودة', 'Why this draft was held')}>
      <strong>{draftHoldLabel(explanation.guard, tr)}</strong>
      {detail && <code dir="ltr">{detail}</code>}
    </div>
  );
}
