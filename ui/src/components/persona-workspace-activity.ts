import { useEffect, useState } from 'react';
import type {
  CallRecord,
  VerificationDecisionView,
  VerificationStats,
  WorkspaceStats,
} from '../api/types';
import { api } from '../api/client';
import type { useLocale } from '../locale-context';

export interface PersonaConfirmation {
  title: string;
  description: string;
  confirmLabel: string;
  run: () => void;
}

/**
 * Workspace storage, reset actions, the call log and number verification for
 * the persona settings page. The page passes its active section so each part
 * loads only when its section is open.
 */
export function usePersonaWorkspaceActivity(
  active: string,
  tr: ReturnType<typeof useLocale>['tr'],
  setConfirmation: (confirmation: PersonaConfirmation) => void,
) {
  const [stats, setStats] = useState<WorkspaceStats | null>(null);
  const [recentCalls, setRecentCalls] = useState<CallRecord[]>([]);
  const [verificationStats, setVerificationStats] = useState<VerificationStats | null>(null);
  const [recheckPhone, setRecheckPhone] = useState('');
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [recheckResult, setRecheckResult] = useState<VerificationDecisionView | null>(null);
  const [statsLoading, setStatsLoading] = useState(active === 'data');
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const statsPending = statsLoading || (stats === null && feedbackNotice?.type !== 'error');
  const [showFactoryConfirm, setShowFactoryConfirm] = useState(false);
  const [factoryConfirmText, setFactoryConfirmText] = useState('');

  const fetchCalls = async () => {
    try {
      const data = await api.listCalls(10);
      setRecentCalls(data.calls);
    } catch {
      setFeedbackNotice({type:'error',message:tr('تعذر تحميل سجل المكالمات','Could not load the call log')});
    }
  };

  const fetchVerification = async () => {
    try {
      setVerificationStats(await api.getVerificationStats());
    } catch {
      setFeedbackNotice({type:'error',message:tr('تعذر تحميل حالة التحقق من الأرقام','Could not load number verification status')});
    }
  };

  const runRecheck = async () => {
    const phone = recheckPhone.trim();
    if (!phone || recheckBusy) return;
    setRecheckBusy(true);
    try {
      const data = await api.recheckVerification(phone);
      setRecheckResult(data.decision);
      await fetchVerification();
    } catch {
      setFeedbackNotice({type:'error',message:tr('تعذر إعادة فحص الرقم','Could not recheck the number')});
    } finally {
      setRecheckBusy(false);
    }
  };

  const verificationStatusLabel = (status: string): string => {
    if (status === 'on_whatsapp') return tr('على واتساب', 'On WhatsApp');
    if (status === 'not_on_whatsapp') return tr('مش على واتساب', 'Not on WhatsApp');
    return tr('غير معروف', 'Unknown');
  };

  const callStatusLabel = (call: CallRecord): string => {
    if (call.status === 'rejected') return call.rejectOutcome === 'rejected_by_agent' ? tr('مرفوضة تلقائياً', 'Auto-rejected') : tr('مرفوضة', 'Rejected');
    if (call.status === 'timeout') return tr('فائتة', 'Missed');
    if (call.status === 'accepted') return tr('جارية', 'In progress');
    if (call.status === 'terminated') return call.acceptedAt !== undefined ? tr('تم الرد عليها', 'Answered') : tr('فائتة', 'Missed');
    return tr('واردة', 'Incoming');
  };

  useEffect(() => {
    if (active !== 'models') return undefined;
    let mounted = true;
    const loadCalls = async () => {
      try {
        const data = await api.listCalls(10);
        if (mounted) setRecentCalls(data.calls);
      } catch {
        // The refresh button surfaces load failures; initial load stays quiet.
      }
      try {
        const verification = await api.getVerificationStats();
        if (mounted) setVerificationStats(verification);
      } catch {
        // The refresh button surfaces load failures; initial load stays quiet.
      }
    };
    void loadCalls();
    return () => { mounted = false; };
  }, [active]);

  const fetchStats = async () => {
    setStatsLoading(true);
    try {
      const data = await api.getWorkspaceStats();
      setStats(data);
    } catch {
      setFeedbackNotice({type:'error',message:tr('تعذر تحميل إحصائيات التخزين','Could not load storage statistics')});
    } finally {
      setStatsLoading(false);
    }
  };

  useEffect(() => {
    if (active !== 'data') return undefined;
    let mounted = true;
    const loadInitialStats = async () => {
      try {
        const data = await api.getWorkspaceStats();
        if (mounted) setStats(data);
      } finally {
        if (mounted) setStatsLoading(false);
      }
    };
    void loadInitialStats().catch(() => { if(mounted) setFeedbackNotice({type:"error",message:tr("تعذر تحميل إحصائيات التخزين","Could not load storage statistics")}); });
    return () => {
      mounted = false;
    };
  }, [active,tr]);

  const handleCleanWorkspace = async () => {
    setActionInProgress('clean');
    setFeedbackNotice(null);
    try {
      const res = await api.cleanWorkspace();
      const freedKb = (res.freedBytes / 1024).toFixed(1);
      setFeedbackNotice({
        type: 'success',
        message: tr(
          `تم تحرير ${freedKb} كيلوبايت وتنظيف ${res.cleanedItems.length} عنصر وتقليص مساحة التخزين بنجاح`,
          `Freed ${freedKb} KB, cleaned ${res.cleanedItems.length} items, and optimized database storage`
        )
      });
      void fetchStats();
    } catch (err) {
      setFeedbackNotice({
        type: 'error',
        message: err instanceof Error ? err.message : tr('فشل تنظيف مساحة العمل', 'Failed to clean workspace')
      });
    } finally {
      setActionInProgress(null);
    }
  };

  const handleResetTarget = (target: 'chats' | 'drafts' | 'memories' | 'learning' | 'session', label: string) => {
    setConfirmation({
      title: tr('تأكيد الحذف', 'Confirm deletion'),
      description: tr(
      `هل أنت متأكد من رغبتك في حذف ${label}؟ هذا الإجراء لا يمكن التراجع عنه.`,
      `Are you sure you want to clear ${label}? This cannot be undone.`
      ),
      confirmLabel: tr('حذف', 'Delete'),
      run: () => void performResetTarget(target, label)
    });
  };

  const performResetTarget = async (target: 'chats' | 'drafts' | 'memories' | 'learning' | 'session', label: string) => {

    setActionInProgress(target);
    setFeedbackNotice(null);
    try {
      await api.resetWorkspace(target);
      setFeedbackNotice({
        type: 'success',
        message: tr(`تم حذف وإعادة ضبط ${label} بنجاح`, `Successfully reset ${label}`)
      });
      void fetchStats();
    } catch (err) {
      setFeedbackNotice({
        type: 'error',
        message: err instanceof Error ? err.message : tr('حدث خطأ أثناء إعادة الضبط', 'Failed to reset')
      });
    } finally {
      setActionInProgress(null);
    }
  };

  const handleFactoryReset = async () => {
    if (factoryConfirmText.trim().toUpperCase() !== 'RESET') return;
    setActionInProgress('all');
    setFeedbackNotice(null);
    try {
      await api.resetWorkspace('all');
      setShowFactoryConfirm(false);
      setFactoryConfirmText('');
      setFeedbackNotice({
        type: 'success',
        message: tr(
          'تمت إعادة ضبط المصنع الكاملة بنجاح وحذف كل البيانات والجلسة والذاكرة',
          'Complete factory reset performed. All data, session keys, and memories purged.'
        )
      });
      void fetchStats();
    } catch (err) {
      setFeedbackNotice({
        type: 'error',
        message: err instanceof Error ? err.message : tr('فشلت إعادة ضبط المصنع', 'Factory reset failed')
      });
    } finally {
      setActionInProgress(null);
    }
  };

  return {
    stats,
    recentCalls,
    verificationStats,
    recheckPhone,
    setRecheckPhone,
    recheckBusy,
    recheckResult,
    setStatsLoading,
    actionInProgress,
    feedbackNotice,
    setFeedbackNotice,
    showFactoryConfirm,
    setShowFactoryConfirm,
    factoryConfirmText,
    setFactoryConfirmText,
    statsPending,
    fetchCalls,
    fetchVerification,
    runRecheck,
    verificationStatusLabel,
    callStatusLabel,
    fetchStats,
    handleCleanWorkspace,
    handleResetTarget,
    handleFactoryReset,
  };
}

export type PersonaWorkspaceActivity = ReturnType<typeof usePersonaWorkspaceActivity>;
