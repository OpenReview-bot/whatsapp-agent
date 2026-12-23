import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { confirmDialog, confirmThen } from '../confirm';
import { CeoRemindersPanel } from './CeoRemindersPanel';
import { ThreadContract } from './ThreadContract';
import { CeoAutopilotForm, CeoMessagesForm, type ClaimAutoAccept } from './CeoSettingsForms';
import type { ContractEditorState, ContractHistoryState } from './ceo-command-data';
import {
  parseContractHistory, validateContractForm,
} from './contract-form';
import {
  browserTimeZone, isMessageLocale, isNotifyPolicy, parseSchedule, TEMPLATE_KEYS, 
  validExecutivePhone, validTemplateText, validTimeZone, type ExecutiveMessageLocale, type ExecutiveTemplateKey, type NotifyPolicy
} from './executive-validation';
import {
  CEO_SETTINGS_URL,
  type ExecutionMode,
  type FollowUpThread,
  MAX_MEMBER_CONTEXT,
  PREFIX,
  type RadarAlert,
  type RosterMember,
  type TeamConflict,
  isRecord,
  isSettingsSnapshot,
  parseConflicts,
  parseRadarAlerts,
  parseRoster,
  parseThreads,
} from './ceo-command-data';

export function CeoCommandPanel({ section = 'settings' }: { section?: 'overview' | 'tasks' | 'team' | 'decisions' | 'reports' | 'settings' }) {
  const { language, direction, tr } = useLocale();
  const [ceoPhone, setCeoPhone] = useState('');
  const [savedPhone, setSavedPhone] = useState<string | null>(null);
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('approval');
  const [autoFollowUp, setAutoFollowUp] = useState(false);
  const [quietStart, setQuietStart] = useState(21);
  const [quietEnd, setQuietEnd] = useState(9);
  const [cadenceInput, setCadenceInput] = useState('180, 360, 60');
  const [digestInput, setDigestInput] = useState('10:00, 18:00');
  const [timeZoneInput, setTimeZoneInput] = useState('');
  const [messageLocale, setMessageLocale] = useState<ExecutiveMessageLocale>('ar-EG');
  const [notifyPolicy, setNotifyPolicy] = useState<NotifyPolicy>('important');
  // #305: auto-accept for low-criticality completion claims; 'off' keeps every claim waiting.
  const [claimAutoAccept, setClaimAutoAccept] = useState<ClaimAutoAccept>('off');
  const [templateInputs, setTemplateInputs] = useState<Record<ExecutiveTemplateKey, string>>(
    { nudge1: '', nudge2: '', nudge3: '', escalation: '' }
  );
  const [threads, setThreads] = useState<FollowUpThread[]>([]);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [conflicts, setConflicts] = useState<TeamConflict[]>([]);
  const [radarAlerts, setRadarAlerts] = useState<RadarAlert[]>([]);
  const [memberName, setMemberName] = useState('');
  const [memberRole, setMemberRole] = useState('');
  const [memberPhone, setMemberPhone] = useState('');
  const [memberContext, setMemberContext] = useState('');
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const memberNameRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const lock = useRef(false);
  const [pageCursor, setPageCursor] = useState<{ section: string; offset: number; revision: number }>({
    section,
    offset: 0,
    revision: 0,
  });
  // #304 remainder: the open contract editor and audit list, one thread at a time.
  // The editor keeps the revision it opened against; after a conflict it is `stale` and cannot
  // save until the owner reloads the current contract, so a stale form never overwrites newer terms.
  const [contractEditor, setContractEditor] = useState<ContractEditorState | null>(null);
  const [contractHistory, setContractHistory] = useState<ContractHistoryState | null>(null);
  // Fences history responses: only the newest request may write, and closing or saving retires it.
  const historyEpoch = useRef(0);
  const pageOffset = pageCursor.section === section ? pageCursor.offset : 0;
  const pageRevision = pageCursor.section === section ? pageCursor.revision : 0;
  const updatePageOffset = useCallback((next: number | ((prev: number) => number)) => {
    setPageCursor(prev => {
      const base = prev.section === section ? prev : { section, offset: 0, revision: 0 };
      return { ...base, offset: typeof next === 'function' ? next(base.offset) : next };
    });
  }, [section]);
  const bumpPageRevision = useCallback(() => {
    setPageCursor(prev => {
      const base = prev.section === section ? prev : { section, offset: 0, revision: 0 };
      return { ...base, revision: base.revision + 1 };
    });
  }, [section]);

  const listSection = section === 'tasks' || section === 'reports' || section === 'decisions';
  const pageKey = `${section}:${pageOffset}:${pageRevision}`;
  const [recordPageState, setRecordPageState] = useState<{
    key: string;
    page: { section: string; offset: number; items: unknown[]; total: number; nextOffset: number | null } | null;
    failed: boolean;
  } | null>(null);
  const activePageState = recordPageState?.key === pageKey ? recordPageState : null;
  const visiblePage = activePageState?.page ?? null;
  const pageFailed = activePageState?.failed ?? false;

  useEffect(() => {
    if (!listSection || loading || loadFailed) return undefined;
    const c = new AbortController();
    const url = section === 'decisions'
      ? `${PREFIX}/conflict-page?offset=${pageOffset}`
      : `${PREFIX}/followups?status=${section === 'tasks' ? 'active' : 'completed'}&offset=${pageOffset}`;
    const loadPage = async () => {
      try {
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: c.signal });
        if (!res.ok) throw Error('Page unavailable');
        const data: unknown = await res.json();
        if (
          !isRecord(data)
          || !Array.isArray(data.items)
          || data.items.length > 20
          || typeof data.total !== 'number'
          || !Number.isSafeInteger(data.total)
          || data.total < 0
          || (data.nextOffset !== null && (typeof data.nextOffset !== 'number' || !Number.isSafeInteger(data.nextOffset) || data.nextOffset !== pageOffset + 20))
        ) {
          throw Error('Invalid page');
        }
        if (c.signal.aborted) return;
        if (data.total > 0 && pageOffset >= data.total) {
          updatePageOffset(Math.floor((data.total - 1) / 20) * 20);
          return;
        }
        setRecordPageState({
          key: pageKey,
          page: { section, offset: pageOffset, items: data.items, total: data.total, nextOffset: data.nextOffset },
          failed: false,
        });
      } catch {
        if (!c.signal.aborted) setRecordPageState({ key: pageKey, page: null, failed: true });
      }
    };
    void loadPage();
    return () => c.abort();
  }, [section, listSection, pageOffset, pageKey, loading, loadFailed, updatePageOffset]);

  const parsedSchedule = parseSchedule(cadenceInput, digestInput, quietStart, quietEnd);
  const schedule = parsedSchedule && validTimeZone(timeZoneInput) ? { ...parsedSchedule, timeZone: timeZoneInput.trim() || null } : null;
  const phoneValid = !ceoPhone.trim() || validExecutivePhone(ceoPhone);

  const applyServerState = useCallback((data: Record<string, unknown>, patch?: Record<string, unknown>) => {
    const phone = typeof data.ceoPhone === 'string' ? data.ceoPhone : null;
    const mode: ExecutionMode = data.executionMode === 'direct' ? 'direct' : 'approval';
    setSavedPhone(phone);
    if (!patch || 'ceoPhone' in patch) setCeoPhone(phone ?? '');
    setExecutionMode(mode);
    if ((!patch || 'autoFollowUpEnabled' in patch) && typeof data.autoFollowUpEnabled === 'boolean') setAutoFollowUp(data.autoFollowUpEnabled);
    if ((!patch || 'quietStartHour' in patch) && typeof data.quietStartHour === 'number') setQuietStart(data.quietStartHour);
    if ((!patch || 'quietEndHour' in patch) && typeof data.quietEndHour === 'number') setQuietEnd(data.quietEndHour);
    if ((!patch || 'nudgeIntervalsMinutes' in patch) && Array.isArray(data.nudgeIntervalsMinutes)) {
      setCadenceInput(data.nudgeIntervalsMinutes.join(', '));
    }
    if ((!patch || 'digestTimes' in patch) && Array.isArray(data.digestTimes)) {
      setDigestInput(data.digestTimes.join(', '));
    }
    // WA-AUDIT-05: on first load, a workspace without a saved zone is pre-filled with the
    // browser's zone. After a save, the field shows what was stored, so a cleared zone stays blank.
    if (!patch) setTimeZoneInput(typeof data.timeZone === 'string' ? data.timeZone : browserTimeZone());
    else if ('timeZone' in patch) setTimeZoneInput(typeof data.timeZone === 'string' ? data.timeZone : '');
    // #268: message language and the owner's rewritten nudges.
    if ((!patch || 'messageLocale' in patch) && isMessageLocale(data.messageLocale)) setMessageLocale(data.messageLocale);
    if ((!patch || 'notifyPolicy' in patch) && isNotifyPolicy(data.notifyPolicy)) setNotifyPolicy(data.notifyPolicy);
    if (!patch || 'claimAutoAcceptHours' in patch) {
      const hours = data.claimAutoAcceptHours;
      setClaimAutoAccept(hours === 24 ? '24' : hours === 48 ? '48' : hours === 72 ? '72' : hours === 168 ? '168' : 'off');
    }
    if (!patch || 'messageTemplates' in patch) {
      const stored = isRecord(data.messageTemplates) ? data.messageTemplates : {};
      setTemplateInputs({
        nudge1: typeof stored.nudge1 === 'string' ? stored.nudge1 : '',
        nudge2: typeof stored.nudge2 === 'string' ? stored.nudge2 : '',
        nudge3: typeof stored.nudge3 === 'string' ? stored.nudge3 : '',
        escalation: typeof stored.escalation === 'string' ? stored.escalation : '',
      });
    }
    if ('activeThreads' in data) setThreads(parseThreads(data.activeThreads));
    if ('roster' in data) setRoster(parseRoster(data.roster));
    if ('conflicts' in data) setConflicts(parseConflicts(data.conflicts));
    if ('radarAlerts' in data) setRadarAlerts(parseRadarAlerts(data.radarAlerts));
    setNow(Date.now());
  }, []);

  const refreshExecutive = () => {
    setLoading(true);
    setLoadFailed(false);
    setError(null);
    setRevision(n => n + 1);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(CEO_SETTINGS_URL, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: unknown = await res.json();
        if (!active) return;
        if (!isSettingsSnapshot(data)) throw new Error('Invalid response');
        applyServerState(data);
      } catch {
        if (active) setLoadFailed(true);
      } finally {
        if (active) setLoading(false);
      }
    };
    if (revision >= 0) void load();
    return () => { active = false; };
  }, [applyServerState, revision]);

  const persistSettings = async (patch: Record<string, unknown>) => {
    if (lock.current || loading || loadFailed) return;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(CEO_SETTINGS_URL, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok) {
        const msg = isRecord(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      if (!isSettingsSnapshot(data)) throw new Error(tr('تعذر تأكيد الحفظ. حدّث البيانات للتحقق.', 'Save could not be confirmed. Refresh to verify.'));
      applyServerState(data, patch);
      setNotice(tr('تم حفظ الإعدادات بنجاح.', 'Settings saved.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('فشل الحفظ.', 'Save failed.'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const templatesValid = TEMPLATE_KEYS.every((key) => validTemplateText(key, templateInputs[key]));
  const handleMessagesSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!templatesValid) return;
    void persistSettings({ messageLocale, messageTemplates: templateInputs, notifyPolicy, claimAutoAcceptHours: claimAutoAccept === 'off' ? null : Number(claimAutoAccept) });
  };

  const handleAutopilotSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedule) return;
    if (autoFollowUp && !(await confirmDialog({ title: tr('حفظ جدولة المتابعات التلقائية؟','Save automatic follow-up schedule?'), description: tr('تفعيل المتابعات التلقائية قد يؤدي إلى إرسال رسائل.','Automatic follow-ups may send messages.'), confirmLabel: tr('حفظ الجدولة','Save schedule'), tone: 'danger' }))) return;
    void persistSettings({ autoFollowUpEnabled: autoFollowUp, ...schedule });
  };

  const handleAddRoster = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberName.trim() || !validExecutivePhone(memberPhone)) return;
    if (lock.current || loading || loadFailed) return;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/roster`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(editingMemberId ? { id: editingMemberId } : {}),
          name: memberName.trim(), role: memberRole.trim() || 'team', phone: memberPhone.trim(), context: memberContext.trim(),
        }),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(isRecord(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
      if (!isRecord(data) || !Array.isArray(data.roster) || !isRecord(data.member)) throw new Error(tr('تعذر تأكيد إضافة العضو', 'Member save could not be confirmed'));
      setRoster(parseRoster(data.roster));
      setMemberName('');
      setMemberRole('');
      setMemberPhone('');
      setMemberContext('');
      setNotice(editingMemberId ? tr('تم تحديث بيانات العضو.', 'Team member updated.') : tr('تمت إضافة العضو لدليل الفريق.', 'Team member saved.'));
      setEditingMemberId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر حفظ العضو.', 'Failed to save member.'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const startEditMember = (member: RosterMember) => {
    setEditingMemberId(member.id);
    setMemberName(member.name);
    setMemberRole(member.role);
    setMemberPhone(member.phone);
    setMemberContext(member.context);
    setNotice(null);
    setError(null);
    memberNameRef.current?.focus();
  };
  const cancelEditMember = () => {
    setEditingMemberId(null);
    setMemberName('');
    setMemberRole('');
    setMemberPhone('');
    setMemberContext('');
  };

  const handleDeleteRoster = async (id: string) => {
    if (lock.current || !(await confirmDialog({ title: tr('إزالة هذا العضو من الدليل؟','Remove this member from the roster?'), confirmLabel: tr('إزالة','Remove'), tone: 'danger' }))) return;
    if (lock.current || loading || loadFailed) return;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/roster/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !isRecord(data) || data.ok !== true || !Array.isArray(data.roster)) throw new Error(tr('تعذر تنفيذ الإجراء', 'Action failed'));
      setRoster(parseRoster(data.roster));
      setNotice(tr('تم حذف العضو.', 'Member removed.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر تنفيذ الإجراء', 'Action failed'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const handleThreadAction = async (targetId: string, action: 'snooze' | 'complete' | 'acknowledge') => {
    if (lock.current || (action === 'complete' && !(await confirmDialog({ title: tr('إغلاق هذه المتابعة؟','Complete this follow-up?'), confirmLabel: tr('إغلاق المتابعة','Complete'), tone: 'default' })))) return;
    if (lock.current || loading || loadFailed) return;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/followups/${encodeURIComponent(targetId)}/${action}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'snooze' ? { hours: 24 } : {}),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !isRecord(data) || !Array.isArray(data.activeThreads)) throw new Error(tr('تعذر تنفيذ الإجراء', 'Action failed'));
      setThreads(parseThreads(data.activeThreads));
      bumpPageRevision();
      setNotice(action === 'snooze' ? tr('تم تأجيل المتابعة 24 ساعة.', 'Follow-up snoozed for 24 hours.')
        : action === 'acknowledge' ? tr('تم تسجيل اطّلاعك على التصعيد.', 'Escalation acknowledged.')
        : tr('تم إغلاق المتابعة.', 'Follow-up completed.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر تنفيذ الإجراء', 'Action failed'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  // #304 remainder: save the edited contract under the revision the editor saw.
  const handleSaveContract = async (thread: FollowUpThread) => {
    if (!contractEditor || contractEditor.stale || lock.current || loading || loadFailed) return;
    const checked = validateContractForm(contractEditor.form);
    if (!checked.ok) {
      setError(tr('راجع شروط المهمة: المطلوب ومعيار إنجاز واحد على الأقل، والمتابعة بين 5 و10080 دقيقة.', 'Check the contract: a deliverable, at least one done criterion, and a cadence of 5-10080 minutes.'));
      return;
    }
    const threadKey = thread.id || thread.taskKey || thread.chatId;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/followups/${encodeURIComponent(threadKey)}/contract`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: contractEditor.expectedRevision, contract: checked.contract }),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (res.status === 409) {
        setError(tr('الشروط اتغيرت من مكان تاني. حمّل الشروط الحالية وعدّل من جديد.', 'The contract changed elsewhere. Reload the current contract and edit again.'));
        setContractEditor((current) => current && current.threadKey === threadKey ? { ...current, stale: true } : current);
        bumpPageRevision();
        return;
      }
      if (!res.ok || !isRecord(data) || !Array.isArray(data.activeThreads)) {
        throw new Error(isRecord(data) && typeof data.error === 'string' ? data.error : tr('تعذر حفظ الشروط', 'Contract save failed'));
      }
      setThreads(parseThreads(data.activeThreads));
      bumpPageRevision();
      setContractEditor(null);
      historyEpoch.current += 1;
      setContractHistory(null);
      setNotice(tr('تم حفظ شروط المهمة. الموظف هيوصله تحديث بالشروط الجديدة.', 'Contract saved. The employee will receive the updated terms.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر حفظ الشروط', 'Contract save failed'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const handleToggleContractHistory = async (thread: FollowUpThread) => {
    const threadKey = thread.id || thread.taskKey || thread.chatId;
    historyEpoch.current += 1;
    const epoch = historyEpoch.current;
    if (contractHistory?.threadKey === threadKey) {
      setContractHistory(null);
      return;
    }
    setContractHistory({ threadKey, entries: [], failed: false, loading: true });
    try {
      const res = await fetch(`${PREFIX}/followups/${encodeURIComponent(threadKey)}/contract-history`, {
        credentials: 'include', cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: unknown = await res.json();
      if (!isRecord(data) || !Array.isArray(data.history)) throw new Error('Invalid history');
      if (epoch !== historyEpoch.current) return;
      setContractHistory({ threadKey, entries: parseContractHistory(data.history), failed: false, loading: false });
    } catch {
      if (epoch !== historyEpoch.current) return;
      setContractHistory({ threadKey, entries: [], failed: true, loading: false });
    }
  };

  const handleResolveConflict = async (id: string, resolution: string) => {
    if (lock.current || !(await confirmDialog({ title: tr('اعتماد هذا القرار؟','Confirm this resolution?'), confirmLabel: tr('اعتماد','Confirm'), tone: 'default' }))) return;
    if (lock.current || loading || loadFailed) return;
    lock.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${PREFIX}/conflicts/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution }),
      });
      const data: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !isRecord(data) || !Array.isArray(data.conflicts)) throw new Error(tr('تعذر تنفيذ الإجراء', 'Action failed'));
      setConflicts(parseConflicts(data.conflicts));
      bumpPageRevision();
      setNotice(tr('تم تسجيل القرار.', 'Resolution recorded.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('تعذر تنفيذ الإجراء', 'Action failed'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const activeThreads = threads.filter(thread => thread.status === 'active');
  const completedThreads = threads.filter(thread => thread.status === 'completed');
  const openConflicts = conflicts.filter((c) => c.status === 'open' || c.status === 'escalated_to_ceo');
  const pageThreads=visiblePage&&section!=='decisions'?parseThreads(visiblePage.items):[];
  const pageConflicts=visiblePage&&section==='decisions'?parseConflicts(visiblePage.items):[];
  const nextOffset = visiblePage?.nextOffset ?? null;
  const pagination=visiblePage&&<div className="tc-pagination"><span>{visiblePage.total? Math.min(pageOffset+1,visiblePage.total):0}–{Math.min(pageOffset+visiblePage.items.length,visiblePage.total)} / {visiblePage.total}</span>
    {pageOffset>0&&<button type="button" className="tc-secondary" disabled={saving} onClick={()=>updatePageOffset(n=>Math.max(0,n-20))}>{tr('السابق','Previous')}</button>}
    {nextOffset!==null&&<button type="button" className="tc-secondary" disabled={saving} onClick={()=>updatePageOffset(nextOffset)}>{tr('التالي','Next')}</button>}
    <button type="button" className="tc-secondary" disabled={saving} onClick={bumpPageRevision}>{tr('تحديث','Refresh records')}</button></div>;
  const recordState=!visiblePage&&(pageFailed?<div className="tc-state" role="alert">{tr('تعذر تحميل السجلات.','Could not load records.')}<button type="button" onClick={bumpPageRevision}>{tr('إعادة المحاولة','Retry records')}</button></div>:<output className="tc-state block">{tr('جارٍ تحميل السجلات…','Loading records…')}</output>);

  return (
    <section
      lang={language}
      dir={direction}
      aria-label={tr('تحكم الـ CEO وأوامر المتابعة', 'CEO Command & Follow-up Control')}
      className="tc-executive flex flex-col gap-5 text-[var(--wa-text)]"
    >
      {loading ? <output className="tc-state block">{tr('جارٍ تحميل بيانات الفريق…', 'Loading executive data…')}</output>
        : loadFailed ? <div className="tc-state" role="alert"><p>{tr('تعذر تحميل بيانات الفريق.', 'Could not load executive data.')}</p><button type="button" onClick={refreshExecutive}>{tr('إعادة المحاولة', 'Retry')}</button></div>
        : <>
      {section === 'overview' && <><div className="tc-executive-toolbar"><p>{tr('المتابعات والتعارضات: آخر 20 سجلًا لكل منهما.', 'Follow-ups and conflicts: latest 20 records each.')}</p><button type="button" className="tc-secondary" disabled={saving} onClick={refreshExecutive}>{tr('تحديث','Refresh')}</button></div><div className="tc-summary" aria-label={tr('ملخص المتابعة', 'Executive summary')}>
        <div><span>{tr('المتابعات النشطة', 'Active follow-ups')}</span><strong>{activeThreads.length}</strong></div>
        <div><span>{tr('المتابعات المكتملة', 'Completed follow-ups')}</span><strong>{completedThreads.length}</strong></div>
        <div><span>{tr('أعضاء الفريق', 'Roster members')}</span><strong>{roster.length}</strong></div>
        <div><span>{tr('تعارضات مفتوحة', 'Open conflicts')}</span><strong>{openConflicts.length}</strong></div>
        <div><span>{tr('تنبيهات صفقات معرضة للخطر', 'At-risk deal alerts')}</span><strong>{radarAlerts.length}</strong></div>
      </div>
      {radarAlerts.length > 0 && <div className="tc-radar-alerts">
        <h3>{tr('صفقات معرضة للخطر تحتاج قرارك', 'At-risk deals needing your decision')}</h3>
        {radarAlerts.map((alert) => (
          <p key={alert.chatId}>
            <code dir="ltr">{alert.chatId.endsWith('@s.whatsapp.net') ? `+${alert.chatId.replace(/@.*/, '')}` : alert.chatId}</code>
            {' '}· {alert.stage} · {tr('الخطورة', 'severity')} {alert.severity} ({tr('النتيجة', 'score')} {alert.severityScore})
            {alert.risks.length > 0 && <> · {alert.risks.map((risk) => `${risk.code} ${risk.days}${tr('ي', 'd')}`).join(' · ')}</>}
            {' '}· {tr(`تنبيه ×${alert.alertCount}`, `alert ×${alert.alertCount}`)}
          </p>
        ))}
      </div>}</>}
      {section === 'settings' && <>
      <div className="tc-executive-settings-head flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">
            {tr('رقم الـ CEO ووضع تنفيذ الأوامر', 'CEO WhatsApp Number & Execution Mode')}
          </h2>
          <p className="text-sm text-[var(--wa-text-muted)]">
            {tr(
              'فقط رسائل الرقم الموثق هنا تقدر تطلب من المساعد متابعة الموظفين على واتساب.',
              'Only WhatsApp messages from this verified CEO number can instruct the assistant to follow up with team members.'
            )}
          </p>
        </div>

        <fieldset
          className="flex flex-wrap gap-2 border-0 p-0"
          aria-label={tr('وضع تنفيذ أوامر الـ CEO', 'CEO command execution mode')}
          disabled={saving}
        >
          <button
            type="button"
            aria-pressed={executionMode === 'approval'}
            onClick={() => !saving && executionMode !== 'approval' && void persistSettings({ executionMode: 'approval' })}
            className={`min-h-10 rounded-md border px-3 text-sm font-medium ${
              executionMode === 'approval'
                ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)] text-[var(--bg-surface)]'
                : 'border-[var(--wa-border)] bg-transparent text-[var(--wa-text)]'
            }`}
          >
            {tr('وضع الموافقة (Draft)', 'Approval Mode (Draft)')}
          </button>
          <button
            type="button"
            aria-pressed={executionMode === 'direct'}
            onClick={() => { if (saving || executionMode === 'direct') return; confirmThen({ title: tr('تفعيل الإرسال المباشر؟','Enable direct execution?'), description: tr('الإرسال المباشر يسمح بتنفيذ الأوامر وإرسال الرسائل دون مراجعة المسودة.','Direct execution may send messages without draft approval.'), confirmLabel: tr('تفعيل','Enable'), tone: 'danger' }, () => { void persistSettings({ executionMode: 'direct' }); }); }}
            className={`min-h-10 rounded-md border px-3 text-sm font-medium ${
              executionMode === 'direct'
                ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)] text-[var(--bg-surface)]'
                : 'border-[var(--wa-border)] bg-transparent text-[var(--wa-text)]'
            }`}
          >
            {tr('إرسال مباشر (Direct)', 'Direct Execute')}
          </button>
        </fieldset>
      </div>

      <form onSubmit={async (e) => { e.preventDefault(); if (!phoneValid) return; if (!ceoPhone.trim() && savedPhone && !(await confirmDialog({ title: tr('إزالة رقم المدير؟','Clear the CEO number?'), confirmLabel: tr('إزالة','Clear'), tone: 'danger' }))) return; void persistSettings({ ceoPhone: ceoPhone.trim() || null }); }} className="tc-form">
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('رقم واتساب الـ CEO (بالكود الدولي)', 'CEO WhatsApp Number (with country code)')}</span>
          <input
            type="tel"
            dir="ltr"
            value={ceoPhone}
            aria-invalid={!phoneValid || undefined}
            onChange={(e) => setCeoPhone(e.target.value)}
            placeholder="+20…"
            disabled={saving}
            className="min-h-10 w-60 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm"
          />
        </label>
        <button type="submit" disabled={saving || !phoneValid} className="min-h-10 rounded-md border border-[var(--wa-border)] px-4 text-sm font-medium">
          {saving ? tr('جاري الحفظ...', 'Saving...') : tr('حفظ الرقم', 'Save Number')}
        </button>
        {!phoneValid && <p className="tc-danger text-sm">{tr('أدخل الرقم بكود الدولة، مثلاً +201xxxxxxxxx (من 8 إلى 15 رقمًا).', 'Enter the number with its country code, e.g. +201xxxxxxxxx (8–15 digits).')}</p>}
        {savedPhone && <span className="text-sm text-[var(--wa-text-muted)]" dir="ltr">{tr('المفعّل:', 'Active:')} +{savedPhone}</span>}
      </form>

      <CeoAutopilotForm
        autoFollowUp={autoFollowUp} setAutoFollowUp={setAutoFollowUp}
        quietStart={quietStart} setQuietStart={setQuietStart} quietEnd={quietEnd} setQuietEnd={setQuietEnd}
        cadenceInput={cadenceInput} setCadenceInput={setCadenceInput}
        digestInput={digestInput} setDigestInput={setDigestInput}
        timeZoneInput={timeZoneInput} setTimeZoneInput={setTimeZoneInput}
        saving={saving} scheduleValid={schedule !== null} handleAutopilotSave={handleAutopilotSave}
      />

      <CeoMessagesForm
        messageLocale={messageLocale} setMessageLocale={setMessageLocale}
        notifyPolicy={notifyPolicy} setNotifyPolicy={setNotifyPolicy}
        claimAutoAccept={claimAutoAccept} setClaimAutoAccept={setClaimAutoAccept}
        templateInputs={templateInputs} setTemplateInputs={setTemplateInputs}
        saving={saving} templatesValid={templatesValid} handleMessagesSave={handleMessagesSave}
      />

      </>}
      {section === 'team' && <div className="tc-section flex flex-col gap-3">
        <h3 className="text-base font-semibold">{tr('دليل الفريق (Team Roster)', 'Team Roster')} ({roster.length})</h3>
        <form onSubmit={(e) => void handleAddRoster(e)} className="tc-form">
          <label className="flex flex-col gap-1 text-sm"><span>{tr('اسم العضو', 'Member name')}</span><input ref={memberNameRef} type="text" value={memberName} onChange={(e) => setMemberName(e.target.value)} aria-label={tr('اسم العضو', 'Member name')} placeholder={tr('الاسم', 'Name')} disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
          <label className="flex flex-col gap-1 text-sm"><span>{tr('الدور', 'Role')}</span><input type="text" value={memberRole} onChange={(e) => setMemberRole(e.target.value)} aria-label={tr('الدور', 'Role')} placeholder={tr('الدور', 'Role')} disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
          <label className="flex flex-col gap-1 text-sm"><span>{tr('رقم العضو', 'Member phone')}</span><input type="tel" dir="ltr" value={memberPhone} aria-invalid={!!memberPhone.trim() && !validExecutivePhone(memberPhone) || undefined} onChange={(e) => setMemberPhone(e.target.value)} aria-label={tr('رقم العضو', 'Member phone')} placeholder="+20…" disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" /></label>
          <label className="tc-member-context flex flex-col gap-1 text-sm">
            <span>{tr('مين هو ومسؤول عن إيه', 'Who they are and what they own')}</span>
            <textarea value={memberContext} onChange={(e) => setMemberContext(e.target.value)} maxLength={MAX_MEMBER_CONTEXT} rows={3} dir="auto" disabled={saving}
              placeholder={tr('مثال: مسؤول الـ media buying لكل العملاء، بيتابع الـ campaigns على Meta و TikTok، وبيرجعله أي حاجة تخص الـ budget أو الـ ads.', 'e.g. Owns media buying for all clients, runs Meta and TikTok campaigns; anything about budgets or ads goes to them.')}
              className="rounded-md border border-[var(--wa-border)] bg-transparent px-3 py-2 text-sm" />
            <small className="text-[var(--wa-text-muted)]">{tr('يحيى بيستخدم الوصف ده عشان يعرف يوجّه الشغل والمتابعات للشخص الصح.', 'Yahya uses this to send work and follow-ups to the right person.')} <bdi>{memberContext.length}/{MAX_MEMBER_CONTEXT}</bdi></small>
          </label>
          <button type="submit" disabled={saving || !memberName.trim() || !validExecutivePhone(memberPhone)} className="min-h-10 rounded-md border border-[var(--wa-border)] px-3 text-sm font-medium">
            {editingMemberId ? tr('حفظ التعديلات', 'Save changes') : tr('إضافة عضو', 'Add Member')}
          </button>
          {editingMemberId && <button type="button" onClick={cancelEditMember} disabled={saving} className="min-h-10 rounded-md px-3 text-sm">{tr('إلغاء التعديل', 'Cancel edit')}</button>}
        </form>
        {memberPhone.trim() && !validExecutivePhone(memberPhone) && <p className="tc-danger text-sm">{tr('أدخل الرقم بكود الدولة، مثلاً +201xxxxxxxxx.', 'Enter the number with its country code, e.g. +201xxxxxxxxx.')}</p>}
        {roster.length === 0 ? <p className="tc-state">{tr('لم تتم إضافة أعضاء بعد.', 'No roster members yet.')}</p> : (
          <ul className="tc-roster-list">
            {roster.map((m) => (
              <li key={m.id} className="tc-roster-row">
                <span className="font-medium">{m.name}</span>
                <span className="text-[var(--wa-text-muted)]">({m.role})</span>
                <span dir="ltr" className="text-[var(--wa-text-muted)]">{m.phone}</span>
                <span className="tc-roster-actions">
                  <button type="button" onClick={() => startEditMember(m)} disabled={saving} aria-label={tr('تعديل ', 'Edit ') + m.name} className="tc-remove">{tr('تعديل','Edit')}</button>
                  <button type="button" onClick={() => void handleDeleteRoster(m.id)} disabled={saving} aria-label={tr('إزالة ', 'Remove ') + m.name} className="tc-danger tc-remove">{tr('إزالة','Remove')}</button>
                </span>
                {m.context
                  ? <p className="tc-roster-context" dir="auto">{m.context}</p>
                  : <p className="tc-roster-context tc-roster-context-empty">{tr('مفيش وصف لمسؤولياته لسه، اضغط تعديل وضيفه.', 'No responsibilities described yet; use Edit to add them.')}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>}
      {error && <p role="alert" className="tc-danger text-sm">{error}</p>}
      {notice && <output className="text-sm text-[var(--brand-primary)]">{notice}</output>}

      {section === 'decisions' && (
        <div className="tc-section flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-[var(--mode-copilot-text)]">{tr('تعارضات بانتظار قرارك', 'Open Team Conflicts')} ({visiblePage?.total??'…'})</h3>
          {recordState}
          {visiblePage&&pageConflicts.length === 0 && <p className="tc-state">{tr('لا توجد تعارضات مفتوحة.', 'No open conflicts.')}</p>}
          <ul className="flex flex-col gap-2 text-sm">
            {pageConflicts.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wa-border)] pb-2">
                <span>{c.summary}</span>
                <div className="flex flex-wrap gap-2">
                  {c.options.map((opt) => (
                    <button key={opt.key} type="button" disabled={saving} onClick={() => void handleResolveConflict(c.id, opt.label)} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2.5 text-sm">
                      {opt.key}: {opt.label}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          {pagination}
        </div>
      )}

      {section === 'tasks' && <CeoRemindersPanel />}
      {(section === 'tasks' || section === 'reports') && (
        <div className="tc-section flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-[var(--wa-text-muted)]">
            {section === 'tasks' ? tr('متابعات الفريق النشطة', 'Active team follow-ups') : tr('المتابعات المكتملة', 'Completed follow-ups')} ({visiblePage?.total??'…'})
          </h3>
          {recordState}
          {visiblePage&&pageThreads.length === 0 && <p className="tc-state">{tr('لا توجد متابعات في هذه الحالة.', 'No follow-ups in this state.')}</p>}
          <ul className="tc-followup-list">
            {pageThreads.map((thread) => {
              const threadKey = thread.id || thread.taskKey || thread.chatId;
              return (
              <li key={threadKey} className="flex flex-col gap-1 border-b border-[var(--wa-border)] py-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{thread.employeeName || thread.chatId.replace(/@.*/, '')}</span>
                  <span className="rounded-full border border-[var(--wa-border)] px-2 py-0.5">{thread.state}</span>
                  {thread.nudgeCount > 0 && <span className="text-[var(--wa-text-muted)]">#{thread.nudgeCount}</span>}
                  {thread.deliveryFailureCount > 0 && <span className="tc-danger text-sm">{tr('تعذّر توصيل المتابعة', 'Follow-up not delivered')} ×{thread.deliveryFailureCount}</span>}
                  <span className="text-[var(--wa-text-muted)]">{thread.taskSummary}</span>
                  {thread.blockerReason && <span className="tc-danger text-sm" dir="auto">{thread.blockerReason}</span>}
                  {thread.snoozedUntil && thread.snoozedUntil > now && <span className="text-sm text-[var(--text-muted)]">{tr('مؤجلة حتى', 'Snoozed until')} <bdi>{new Date(thread.snoozedUntil).toLocaleString(language==='ar'?'ar-EG':'en-GB')}</bdi></span>}
                </div>
                {thread.status === 'active' && (
                  <div className="flex gap-1.5">
                    {thread.state === 'escalated' && !thread.ceoAckAt && (
                      <button type="button" disabled={saving} onClick={() => void handleThreadAction(threadKey, 'acknowledge')} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">
                        {tr('اطّلعت', 'Acknowledge')}
                      </button>
                    )}
                    <button type="button" disabled={saving} onClick={() => void handleThreadAction(threadKey, 'snooze')} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">
                      {tr('تأجيل 24س', 'Snooze 24h')}
                    </button>
                    <button type="button" disabled={saving} onClick={() => void handleThreadAction(threadKey, 'complete')} className="min-h-8 rounded-md border border-[var(--wa-border)] px-2 text-sm">
                      {tr('إغلاق', 'Done')}
                    </button>
                  </div>
                )}
                </div>
                <ThreadContract
                  thread={thread} roster={roster} saving={saving}
                  contractEditor={contractEditor} setContractEditor={setContractEditor}
                  contractHistory={contractHistory} handleSaveContract={handleSaveContract}
                  handleToggleContractHistory={handleToggleContractHistory}
                />
              </li>
              );
            })}
          </ul>
          {pagination}
        </div>
      )}
      </>}
    </section>
  );
}
