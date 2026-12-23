import type { Dispatch, SetStateAction } from 'react';
import { useLocale } from '../../locale-context';
import {
  contractFormOf,
  validateContractForm,
  type ContractForm,
  type ContractView,
} from './contract-form';
import type {
  ContractEditorState, ContractHistoryState, FollowUpThread, RosterMember,
} from './ceo-command-data';

const CRITERION_SLOTS = ['criterion-first', 'criterion-second', 'criterion-third'] as const;

export interface ThreadContractProps {
  thread: FollowUpThread;
  roster: RosterMember[];
  saving: boolean;
  contractEditor: ContractEditorState | null;
  setContractEditor: Dispatch<SetStateAction<ContractEditorState | null>>;
  contractHistory: ContractHistoryState | null;
  handleSaveContract: (thread: FollowUpThread) => Promise<void>;
  handleToggleContractHistory: (thread: FollowUpThread) => Promise<void>;
}

/** #304 remainder: the contract view, editor and audit list under one follow-up row. */
export function ThreadContract({
  thread, roster, saving, contractEditor, setContractEditor, contractHistory,
  handleSaveContract, handleToggleContractHistory,
}: ThreadContractProps) {
  const { tr, language } = useLocale();
  const authorityLabels: Record<ContractView['authority'], string> = {
    report_only: tr('تقارير بس', 'Report only'),
    decide_within_scope: tr('يقرر في حدود الشروط', 'Decide within scope'),
    needs_ceo_approval: tr('أي قرار بموافقتك', 'Needs your approval'),
  };
  const criticalityLabels: Record<ContractView['criticality'], string> = {
    low: tr('منخفضة', 'Low'),
    normal: tr('عادية', 'Normal'),
    high: tr('عالية', 'High'),
  };
  const verifierLabel = (verifier: ContractView['verifier']): string => {
    if (verifier === 'ceo') return tr('إنت', 'You');
    if (verifier === 'none') return tr('بدون مراجعة', 'No verifier');
    return roster.find((member) => member.id === verifier.rosterMemberId)?.name ?? verifier.rosterMemberId;
  };
  const contractFieldLabels: Record<string, string> = {
    deliverable: tr('المطلوب', 'Deliverable'),
    doneWhen: tr('معايير الإنجاز', 'Done criteria'),
    dueAt: tr('الموعد', 'Deadline'),
    authority: tr('الصلاحية', 'Authority'),
    scopeNotes: tr('حدود الصلاحية', 'Scope'),
    checkInEveryMinutes: tr('إيقاع المتابعة', 'Check-in cadence'),
    verifier: tr('مين يقبل الإنجاز', 'Verifier'),
    criticality: tr('الأهمية', 'Criticality'),
  };
    const threadKey = thread.id || thread.taskKey || thread.chatId;
    const contract = thread.contract;
    const editing = contractEditor?.threadKey === threadKey;
    const historyOpen = contractHistory?.threadKey === threadKey;
    const briefed = contract !== null && (thread.contractBriefedRevision ?? 0) >= contract.revision;
    const form = editing ? contractEditor.form : null;
    const formValid = form ? validateContractForm(form).ok : false;
    const setForm = (patch: Partial<ContractForm>) => {
      if (contractEditor?.threadKey === threadKey) {
        setContractEditor({ ...contractEditor, form: { ...contractEditor.form, ...patch } });
      }
    };
    return (
      <div className="flex w-full flex-col gap-1.5 pt-1 text-sm">
        {contract ? (
          <dl className="flex flex-col gap-0.5">
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.deliverable}</dt><dd dir="auto">{contract.deliverable}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.doneWhen}</dt><dd dir="auto">{contract.doneWhen.join(' · ')}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.dueAt}</dt><dd>{contract.dueAt ? <bdi>{new Date(contract.dueAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-GB')}</bdi> : tr('من غير موعد', 'No deadline')}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.authority}</dt><dd>{authorityLabels[contract.authority]}</dd></div>
            {contract.scopeNotes && <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.scopeNotes}</dt><dd dir="auto">{contract.scopeNotes}</dd></div>}
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.checkInEveryMinutes}</dt><dd>{contract.checkInEveryMinutes !== null ? tr(`كل ${contract.checkInEveryMinutes} دقيقة`, `Every ${contract.checkInEveryMinutes} minutes`) : tr('الإيقاع العام', 'Global cadence')}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.verifier}</dt><dd>{verifierLabel(contract.verifier)}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{contractFieldLabels.criticality}</dt><dd>{criticalityLabels[contract.criticality]}</dd></div>
            <div className="flex flex-wrap gap-x-2"><dt className="text-[var(--wa-text-muted)]">{tr('المراجعة', 'Revision')}</dt><dd><bdi>{contract.revision}</bdi> · {briefed ? tr('الموظف استلم الشروط', 'Employee briefed') : tr('بانتظار إرسال تحديث الشروط', 'Update briefing pending')}</dd></div>
          </dl>
        ) : (
          <p className="text-[var(--wa-text-muted)]">{tr('مفيش شروط متفق عليها للمهمة دي.', 'No contract on this task.')}</p>
        )}
        <div className="flex flex-wrap gap-1.5">
          {thread.status === 'active' && !editing && (
            <button type="button" disabled={saving} onClick={() => setContractEditor({ threadKey, form: contractFormOf(contract), expectedRevision: contract?.revision ?? 0, stale: false })} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">
              {contract ? tr('تعديل الشروط', 'Edit contract') : tr('إضافة شروط', 'Add contract')}
            </button>
          )}
          {contract && (
            <button type="button" disabled={saving} onClick={() => void handleToggleContractHistory(thread)} aria-expanded={historyOpen} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">
              {tr('سجل التعديلات', 'History')}
            </button>
          )}
        </div>
        {editing && form && (
          <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void handleSaveContract(thread); }}>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.deliverable}</span>
              <input type="text" dir="auto" value={form.deliverable} maxLength={300} disabled={saving} onChange={(e) => setForm({ deliverable: e.target.value })} className="min-h-10 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
            </label>
            {form.doneWhen.map((criterion, index) => (
              <label key={CRITERION_SLOTS[index]} className="flex flex-col gap-1"><span>{contractFieldLabels.doneWhen} <bdi>{index + 1}</bdi></span>
                <input type="text" dir="auto" value={criterion} maxLength={200} disabled={saving} onChange={(e) => {
                  const doneWhen: [string, string, string] = [...form.doneWhen];
                  doneWhen[index] = e.target.value;
                  setForm({ doneWhen });
                }} className="min-h-10 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
              </label>
            ))}
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.dueAt}</span>
              <input type="datetime-local" dir="ltr" value={form.dueAtLocal} disabled={saving} onChange={(e) => setForm({ dueAtLocal: e.target.value })} className="min-h-10 w-64 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
            </label>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.authority}</span>
              <select value={form.authority} disabled={saving} onChange={(e) => { const value = e.target.value; if (value === 'report_only' || value === 'decide_within_scope' || value === 'needs_ceo_approval') setForm({ authority: value }); }} className="min-h-10 w-64 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
                <option value="report_only">{authorityLabels.report_only}</option>
                <option value="decide_within_scope">{authorityLabels.decide_within_scope}</option>
                <option value="needs_ceo_approval">{authorityLabels.needs_ceo_approval}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.scopeNotes}</span>
              <textarea dir="auto" value={form.scopeNotes} maxLength={2000} rows={2} disabled={saving} onChange={(e) => setForm({ scopeNotes: e.target.value })} className="rounded-md border border-[var(--wa-border)] bg-transparent px-3 py-2 text-sm" />
            </label>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.checkInEveryMinutes} ({tr('بالدقائق، فاضي يعني الإيقاع العام', 'minutes, empty keeps the global cadence')})</span>
              <input type="number" dir="ltr" min={5} max={10080} value={form.checkInEveryMinutes} disabled={saving} onChange={(e) => setForm({ checkInEveryMinutes: e.target.value })} className="min-h-10 w-32 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
            </label>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.verifier}</span>
              <select value={form.verifier} disabled={saving} onChange={(e) => setForm({ verifier: e.target.value })} className="min-h-10 w-64 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
                <option value="ceo">{tr('إنت', 'You')}</option>
                <option value="none">{tr('بدون مراجعة', 'No verifier')}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1"><span>{contractFieldLabels.criticality}</span>
              <select value={form.criticality} disabled={saving} onChange={(e) => { const value = e.target.value; if (value === 'low' || value === 'normal' || value === 'high') setForm({ criticality: value }); }} className="min-h-10 w-64 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
                <option value="low">{criticalityLabels.low}</option>
                <option value="normal">{criticalityLabels.normal}</option>
                <option value="high">{criticalityLabels.high}</option>
              </select>
            </label>
            <p className="text-[var(--wa-text-muted)]">{tr('شغل الفلوس والعملاء والقانون والإنتاج بيترفع للأهمية العالية تلقائيًا، والشغل العالي مبيتقبلش من غير مراجعة.', 'Money, client, legal and production work is raised to high automatically, and high work is never accepted without a verifier.')}</p>
            {contractEditor.stale && (
              <p role="alert" className="tc-danger">{tr('الشروط دي قديمة: حد عدّلها بعد ما فتحت المحرر. حمّل الشروط الحالية قبل الحفظ.', 'This form is out of date: the contract changed after you opened it. Reload the current contract before saving.')}</p>
            )}
            <div className="flex gap-1.5">
              {contractEditor.stale && (
                <button type="button" disabled={saving} onClick={() => setContractEditor({ threadKey, form: contractFormOf(contract), expectedRevision: contract?.revision ?? 0, stale: false })} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">{tr('تحميل الشروط الحالية', 'Reload current contract')}</button>
              )}
              <button type="submit" disabled={saving || !formValid || contractEditor.stale} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">{tr('حفظ الشروط', 'Save contract')}</button>
              <button type="button" disabled={saving} onClick={() => setContractEditor(null)} className="min-h-8 rounded-md px-2 text-sm">{tr('إلغاء', 'Cancel')}</button>
            </div>
          </form>
        )}
        {historyOpen && (
          contractHistory.failed
            ? <p role="alert" className="tc-danger">{tr('تعذر تحميل سجل التعديلات.', 'Could not load the history.')}</p>
            : contractHistory.loading
              ? <p className="text-[var(--wa-text-muted)]">{tr('جارٍ تحميل السجل…', 'Loading history…')}</p>
              : contractHistory.entries.length === 0
              ? <p className="text-[var(--wa-text-muted)]">{tr('مفيش تعديلات مسجلة على الشروط دي لسه.', 'No recorded changes to this contract yet.')}</p>
              : (
                <ul className="flex flex-col gap-1">
                  {contractHistory.entries.map((entry) => (
                    <li key={`${entry.revision}-${entry.createdAt}`} className="flex flex-wrap gap-x-2">
                      <bdi>{new Date(entry.createdAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-GB')}</bdi>
                      <span>{tr('مراجعة', 'Revision')} <bdi>{entry.previousRevision} → {entry.revision}</bdi></span>
                      <span>{entry.actor === 'panel' ? tr('من اللوحة', 'Panel edit') : tr('عند التفويض', 'At delegation')}</span>
                      {entry.changedFields.length > 0 && <span dir="auto">{entry.changedFields.map((field) => contractFieldLabels[field] ?? field).join(' · ')}</span>}
                    </li>
                  ))}
                </ul>
              )
        )}
      </div>
    );
}
