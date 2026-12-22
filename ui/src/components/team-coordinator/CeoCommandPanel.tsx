import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale } from '../../locale-context';
import { confirmDialog, confirmThen } from '../confirm';
import { CeoRemindersPanel } from './CeoRemindersPanel';
import {
  contractFormOf, parseContract, parseContractHistory, validateContractForm,
  type ContractAuditView, type ContractForm, type ContractView,
} from './contract-form';
import {
  browserTimeZone, EXECUTIVE_MESSAGE_LOCALES, isMessageLocale, isNotifyPolicy, NOTIFY_POLICIES, parseSchedule, TEMPLATE_KEYS, TEMPLATE_VARIABLES,
  validExecutivePhone, validTemplateText, validTimeZone, type ExecutiveMessageLocale, type ExecutiveTemplateKey, type NotifyPolicy
} from './executive-validation';

type ExecutionMode = 'approval' | 'direct';

interface FollowUpThread {
  id?: string;
  taskKey?: string;
  chatId: string;
  employeeName: string | null;
  taskSummary: string;
  status: 'active' | 'completed';
  state: string;
  nudgeCount: number;
  deliveryFailureCount: number;
  blockerReason: string | null;
  updatedAt: number;
  snoozedUntil: number | null;
  /** #302: set once the CEO has seen the escalation; the digest stops listing it. */
  ceoAckAt: number | null;
  /** #304: the task's contract; null keeps the free-text behaviour. */
  contract: ContractView | null;
  /** #304 remainder: the revision the employee was last briefed on. */
  contractBriefedRevision: number | null;
}

interface RosterMember {
  id: string;
  name: string;
  role: string;
  phone: string;
  chatId: string;
  workStartHour: number;
  workEndHour: number;
  /** Who they are and what they are responsible for. */
  context: string;
}

/** Matches the server's limit on a member's context. */
const MAX_MEMBER_CONTEXT = 2000;

interface TeamConflict {
  id: string;
  threadChatId: string;
  summary: string;
  status: string;
  options: Array<{ key: 'A' | 'B'; label: string }>;
}

/** #465 remainder: an active executive radar alert from the CEO snapshot. */
interface RadarAlert {
  chatId: string;
  stage: string;
  severity: string;
  severityScore: number;
  risks: Array<{ code: string; days: number }>;
  alertCount: number;
}

const PREFIX = '/api/team-coordinator/v1/executive';
const CEO_SETTINGS_URL = `${PREFIX}/ceo-settings`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseThreads(value: unknown): FollowUpThread[] {
  if (!Array.isArray(value)) return [];
  const result: FollowUpThread[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.chatId !== 'string' || typeof item.taskSummary !== 'string') continue;
    result.push({
      id: typeof item.id === 'string' ? item.id : undefined,
      taskKey: typeof item.taskKey === 'string' ? item.taskKey : undefined,
      chatId: item.chatId,
      employeeName: typeof item.employeeName === 'string' ? item.employeeName : null,
      taskSummary: item.taskSummary,
      status: item.status === 'completed' ? 'completed' : 'active',
      state: typeof item.state === 'string' ? item.state : 'pending',
      nudgeCount: typeof item.nudgeCount === 'number' ? item.nudgeCount : 0,
      deliveryFailureCount: typeof item.deliveryFailureCount === 'number' ? item.deliveryFailureCount : 0,
      blockerReason: typeof item.blockerReason === 'string' ? item.blockerReason : null,
      snoozedUntil: typeof item.snoozedUntil === 'number' ? item.snoozedUntil : null,
      ceoAckAt: typeof item.ceoAckAt === 'number' ? item.ceoAckAt : null,
      contract: parseContract(item.contract),
      contractBriefedRevision: typeof item.contractBriefedRevision === 'number' ? item.contractBriefedRevision : null,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
    });
  }
  return result;
}

function parseRoster(value: unknown): RosterMember[] {
  if (!Array.isArray(value)) return [];
  const result: RosterMember[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.phone !== 'string') continue;
    result.push({
      id: item.id,
      name: item.name,
      role: typeof item.role === 'string' ? item.role : 'team',
      phone: item.phone,
      chatId: typeof item.chatId === 'string' ? item.chatId : '',
      workStartHour: typeof item.workStartHour === 'number' ? item.workStartHour : 9,
      workEndHour: typeof item.workEndHour === 'number' ? item.workEndHour : 21,
      context: typeof item.context === 'string' ? item.context : '',
    });
  }
  return result;
}

function parseConflicts(value: unknown): TeamConflict[] {
  if (!Array.isArray(value)) return [];
  const result: TeamConflict[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.summary !== 'string') continue;
    const options = Array.isArray(item.options)
      ? item.options.filter((o): o is { key: 'A' | 'B'; label: string } =>
          isRecord(o) && (o.key === 'A' || o.key === 'B') && typeof o.label === 'string'
        )
      : [];
    result.push({
      id: item.id,
      threadChatId: typeof item.threadChatId === 'string' ? item.threadChatId : '',
      summary: item.summary,
      status: typeof item.status === 'string' ? item.status : 'open',
      options,
    });
  }
  return result;
}

function parseRadarAlerts(value: unknown): RadarAlert[] {
  if (!Array.isArray(value)) return [];
  const result: RadarAlert[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.chatId !== 'string') continue;
    const risks = Array.isArray(item.risks)
      ? item.risks.flatMap((risk) =>
          isRecord(risk) && typeof risk.code === 'string'
            ? [{ code: risk.code, days: typeof risk.days === 'number' ? risk.days : 0 }]
            : []
        )
      : [];
    result.push({
      chatId: item.chatId,
      stage: typeof item.stage === 'string' ? item.stage : '',
      severity: typeof item.severity === 'string' ? item.severity : 'medium',
      severityScore: typeof item.severityScore === 'number' ? item.severityScore : 0,
      risks,
      alertCount: typeof item.alertCount === 'number' ? item.alertCount : 0,
    });
  }
  return result;
}

function isSettingsSnapshot(data: unknown): data is Record<string, unknown> {
  return isRecord(data) && (data.ceoPhone === null || typeof data.ceoPhone === 'string')
    && (data.executionMode === 'approval' || data.executionMode === 'direct')
    && typeof data.autoFollowUpEnabled === 'boolean'
    && typeof data.quietStartHour === 'number' && typeof data.quietEndHour === 'number'
    && Array.isArray(data.nudgeIntervalsMinutes) && Array.isArray(data.digestTimes)
    && Array.isArray(data.activeThreads) && Array.isArray(data.roster) && Array.isArray(data.conflicts);
}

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
  const [claimAutoAccept, setClaimAutoAccept] = useState<'off' | '24' | '48' | '72' | '168'>('off');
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
  const [contractEditor, setContractEditor] = useState<{
    threadKey: string; form: ContractForm; expectedRevision: number; stale: boolean;
  } | null>(null);
  const [contractHistory, setContractHistory] = useState<{
    threadKey: string; entries: ContractAuditView[]; failed: boolean; loading: boolean;
  } | null>(null);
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
  const templateLabels: Record<ExecutiveTemplateKey, string> = {
    nudge1: tr('التذكير الأول', 'First reminder'),
    nudge2: tr('التذكير الثاني', 'Second reminder'),
    nudge3: tr('التذكير الأخير', 'Final reminder'),
    escalation: tr('رسالة التصعيد للـ CEO', 'Escalation to the CEO'),
  };
  const notifyPolicyLabels: Record<NotifyPolicy, string> = {
    important: tr('المهم بس: إنجاز، غياب، عائق أو انتظار زميل، أو رد محتاج تبص عليه (ملخص من غير كلام الموظف)', 'Only what matters: done, away, blocked or waiting on a teammate, or a reply that needs a look (a summary, never the employee\'s words)'),
    all: tr('كل رد، بكلام الموظف زي ما هو', 'Every reply, in the employee\'s own words'),
    digest_only: tr('ولا حاجة فورية، كله في الملخص', 'Nothing right away, everything in the digest'),
  };
  const localeLabels: Record<ExecutiveMessageLocale, string> = {
    'ar-EG': tr('عربي مصري', 'Egyptian Arabic'),
    'ar-SA': tr('عربي خليجي (سعودي)', 'Gulf Arabic (Saudi)'),
    ar: tr('عربي فصحى', 'Modern Standard Arabic'),
    en: tr('إنجليزي', 'English'),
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

  // #304 remainder: the contract view, editor and audit list under one follow-up row.
  const CRITERION_SLOTS = ['criterion-first', 'criterion-second', 'criterion-third'] as const;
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
  const renderContract = (thread: FollowUpThread) => {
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
  };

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

      <form onSubmit={handleAutopilotSave} className="tc-schedule">
        <div className="tc-schedule-heading"><h3>{tr('جدولة المتابعة', 'Follow-up schedule')}</h3><p>{tr('اضبط فواصل التذكير ومواعيد الملخص وساعات الهدوء.', 'Set reminder intervals, digest times and quiet hours.')}</p></div>
        <label className="flex min-h-10 items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={autoFollowUp} onChange={(e) => setAutoFollowUp(e.target.checked)} disabled={saving} />
          <span>{tr('تفعيل المتابعة التلقائية (Auto-Follow-Up)', 'Auto-Initiate Follow-Up')}</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('فواصل التذكير (بالدقائق)', 'Nudge Cadence (mins)')}</span>
          <input type="text" dir="ltr" value={cadenceInput} onChange={(e) => setCadenceInput(e.target.value)} placeholder="180, 360, 60" disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('مواعيد الملخص اليومي (Digest)', 'Daily Digest Times')}</span>
          <input type="text" dir="ltr" value={digestInput} onChange={(e) => setDigestInput(e.target.value)} placeholder="10:00, 18:00" disabled={saving} className="min-h-10 w-36 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('ساعات الهدوء (من - إلى)', 'Quiet Hours (Start - End)')}</span>
          <div className="flex items-center gap-1" dir="ltr">
            <input type="number" aria-label={tr('بداية ساعات الهدوء', 'Quiet hours start')} min={0} max={23} value={Number.isNaN(quietStart) ? '' : quietStart} onChange={(e) => setQuietStart(e.target.valueAsNumber)} disabled={saving} className="min-h-10 w-16 rounded-md border border-[var(--wa-border)] bg-transparent px-2 text-sm" />
            <span>-</span>
            <input type="number" aria-label={tr('نهاية ساعات الهدوء', 'Quiet hours end')} min={0} max={23} value={Number.isNaN(quietEnd) ? '' : quietEnd} onChange={(e) => setQuietEnd(e.target.valueAsNumber)} disabled={saving} className="min-h-10 w-16 rounded-md border border-[var(--wa-border)] bg-transparent px-2 text-sm" />
          </div>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('المنطقة الزمنية', 'Time zone')}</span>
          <input type="text" dir="ltr" value={timeZoneInput} onChange={(e) => setTimeZoneInput(e.target.value)} placeholder="Africa/Cairo" aria-invalid={!validTimeZone(timeZoneInput) || undefined} disabled={saving} className="min-h-10 w-40 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm" />
        </label>
        {!schedule && <output className="tc-danger block text-sm">{tr('أدخل 1–5 فواصل صحيحة (5–10080 دقيقة)، و1–6 مواعيد صالحة، وساعات بين 0 و23، ومنطقة زمنية صالحة مثل Africa/Cairo.', 'Enter 1–5 whole intervals (5–10080 minutes), 1–6 valid times, hours from 0 to 23, and a valid time zone such as Africa/Cairo.')}</output>}
        <button type="submit" disabled={saving || !schedule} className="min-h-10 rounded-md border border-[var(--wa-border)] px-4 text-sm font-medium">
          {tr('حفظ الجدولة', 'Save Schedule')}
        </button>
      </form>

      <form onSubmit={handleMessagesSave} className="tc-schedule">
        <div className="tc-schedule-heading"><h3>{tr('لغة الرسائل وصياغتها', 'Message language and wording')}</h3><p>{tr('اختر لغة التذكيرات والتصعيد والملخص. اترك الحقل فارغًا لاستخدام الصياغة الافتراضية.', 'Pick the language of reminders, escalations and the digest. Leave a field empty to use the default wording.')}</p></div>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('اللغة', 'Language')}</span>
          <select value={messageLocale} onChange={(e) => { if (isMessageLocale(e.target.value)) setMessageLocale(e.target.value); }} disabled={saving} className="min-h-10 w-56 rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
            {EXECUTIVE_MESSAGE_LOCALES.map((locale) => <option key={locale} value={locale}>{localeLabels[locale]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('ردود الموظفين اللي توصل للـ CEO فوراً', 'Employee replies the CEO hears about right away')}</span>
          <select value={notifyPolicy} onChange={(e) => { if (isNotifyPolicy(e.target.value)) setNotifyPolicy(e.target.value); }} disabled={saving} className="min-h-10 w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
            {NOTIFY_POLICIES.map((policy) => <option key={policy} value={policy}>{notifyPolicyLabels[policy]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{tr('قبول تلقائي لإنجاز المهام منخفضة الأهمية بدون مراجعة', 'Auto-accept low-criticality completions without review')}</span>
          <select value={claimAutoAccept} onChange={(e) => { const value = e.target.value; if (value === 'off' || value === '24' || value === '48' || value === '72' || value === '168') setClaimAutoAccept(value); }} disabled={saving} className="min-h-10 w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 text-sm">
            <option value="off">{tr('مقفل: كل إنجاز يستنى مراجعتك', 'Off: every completion waits for your review')}</option>
            <option value="24">{tr('بعد 24 ساعة بدون اعتراض', 'After 24 hours without objection')}</option>
            <option value="48">{tr('بعد 48 ساعة بدون اعتراض', 'After 48 hours without objection')}</option>
            <option value="72">{tr('بعد 72 ساعة بدون اعتراض', 'After 72 hours without objection')}</option>
            <option value="168">{tr('بعد أسبوع بدون اعتراض', 'After a week without objection')}</option>
          </select>
          <span className="text-[var(--wa-text-muted)]">{tr('المهام العادية والمهمة تستنى مراجعتك دايماً، والملخص بيعلّم اللي اتقبل بدون مراجعة.', 'Normal and high-criticality tasks always wait for your review, and the digest marks anything accepted without review.')}</span>
        </label>
        {TEMPLATE_KEYS.map((key) => (
          <label key={key} className="flex flex-col gap-1 text-sm">
            <span>{templateLabels[key]} <span dir="ltr" className="text-[var(--wa-text-muted)]">{TEMPLATE_VARIABLES[key].map((v) => `{${v}}`).join(' ')}</span></span>
            <textarea value={templateInputs[key]} onChange={(e) => { const value = e.target.value; setTemplateInputs((prev) => ({ ...prev, [key]: value })); }} aria-invalid={!validTemplateText(key, templateInputs[key]) || undefined} maxLength={500} rows={2} disabled={saving} className="w-full max-w-xl rounded-md border border-[var(--wa-border)] bg-transparent px-3 py-2 text-sm" />
          </label>
        ))}
        {!templatesValid && <output className="tc-danger block text-sm">{tr('كل رسالة حتى 500 حرف، وتستخدم فقط المتغيرات المكتوبة بجانبها.', 'Each message can be up to 500 characters and use only the variables shown next to it.')}</output>}
        <button type="submit" disabled={saving || !templatesValid} className="min-h-10 rounded-md border border-[var(--wa-border)] px-4 text-sm font-medium">
          {tr('حفظ الرسائل', 'Save Messages')}
        </button>
      </form>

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
                {renderContract(thread)}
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
