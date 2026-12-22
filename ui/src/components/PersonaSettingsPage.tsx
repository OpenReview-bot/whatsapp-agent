import { useCallback, useEffect, useRef, useState } from 'react';
import { Brush, AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, ChevronDown, Cpu, HardDrive, LockKeyhole, LogOut, RefreshCw, RotateCcw, Save, Settings2, ShieldCheck, SlidersHorizontal, Trash2, Bot } from 'lucide-react';
import type { CallRecord, DisclosurePolicy, ModeratorPersona, PolicyConfig, SystemStatus, VerificationDecisionView, VerificationStats, WorkspaceStats } from '../api/types';
import { SUPPORTED_MODELS_FALLBACK } from '../api/types';
import { api } from '../api/client';
import { useLocale } from '../locale-context';
import { ConfirmAction } from './ToolDialog';
import { VoiceNotesSettings } from './VoiceNotesSettings';
import { FablePatchPanel } from './FablePatchPanel';
import { LearningCompactionPanel } from './LearningCompactionPanel';
import { EvolutionPanel } from './EvolutionPanel';
import { FastDecisionPanel } from './FastDecisionPanel';
import { PromptVersionsPanel } from './PromptVersionsPanel';
import { CalibrationPanel } from './CalibrationPanel';
import { OutboundHealthPanel } from './OutboundHealthPanel';
import { ShareableSourcesSettings } from './ShareableSourcesSettings';

type SettingsSection = 'general' | 'assistant' | 'models' | 'patches' | 'data';

interface PersonaSettingsPageProps {
  onClose: () => void;
  onOpenKnowledge?: () => void;
  onOpenConnection?: () => void;
  onSettingsNavigate?: (path: string) => void;
  registerLeaveGuard?: (guard: ((target: () => void) => void) | null) => void;
  connectionState?: SystemStatus['state'];
  initialPersona?: ModeratorPersona;
  /** False until the owner has saved the assistant settings once; autopilot stays off until then. */
  personaConfigured?: boolean;
  error?: boolean;
  onRetry?: () => void;
  onPatchApplied?: (persona: ModeratorPersona) => void;
  onSave: (persona: Partial<ModeratorPersona>, policy?: Partial<PolicyConfig>) => Promise<ModeratorPersona>;
}

// WA-AUDIT-09: same values as src/ai/persona-presets.ts DIALECT_PRESETS.
const DIALECT_OPTIONS = [
  { language: 'ar-EG', ar: 'عربي مصري', en: 'Egyptian Arabic' },
  { language: 'ar-SA', ar: 'عربي خليجي / سعودي', en: 'Gulf / Saudi Arabic' },
  { language: 'ar', ar: 'عربي فصيح', en: 'Modern Standard Arabic' },
  { language: 'en', ar: 'إنجليزي', en: 'English' },
] as const;

const sectionFromPath = (): SettingsSection => {
  if (typeof window === 'undefined') return 'assistant';
  if (window.location.pathname === '/settings' || window.location.pathname === '/settings/' || window.location.pathname === '/settings/general') return 'general';
  if (window.location.pathname === '/settings/models') return 'models';
  if (window.location.pathname === '/settings/patches') return 'patches';
  if (window.location.pathname === '/settings/data') return 'data';
  return 'assistant';
};

/** First letter of the persona name for the identity badge, or a neutral mark when unnamed. */
function personaInitial(name: string | undefined): string {
  return name?.trim().match(/^\p{L}/u)?.[0]?.toLocaleUpperCase() ?? 'AI';
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '...';
  if (bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PersonaSettingsPage(props: PersonaSettingsPageProps) {
  const { tr, direction } = useLocale();
  const [active, setActive] = useState<SettingsSection>(sectionFromPath);
  const guardRef = useRef<((target: () => void) => void) | null>(null);
  const { registerLeaveGuard } = props;
  const registerGuard = useCallback((guard: ((target: () => void) => void) | null) => {
    guardRef.current = guard;
    registerLeaveGuard?.(guard);
  }, [registerLeaveGuard]);

  const leave = (target: () => void) => {
    if (guardRef.current) guardRef.current(target);
    else target();
  };

  const navigate = (section: SettingsSection) => {
    if (section === active) return;
    const path = `/settings/${section}`;
    window.history.pushState({ waSettings: true }, '', path);
    props.onSettingsNavigate?.(path);
    setActive(section);
  };

  useEffect(() => {
    const onPopState = () => {
      if (window.location.pathname === '/settings' || window.location.pathname.startsWith('/settings/')) {
        setActive(sectionFromPath());
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const openKnowledge = props.onOpenKnowledge;
  return <>
    {active === 'general' && <GeneralSettingsPage
      connectionState={props.connectionState}
      onOpenConnection={props.onOpenConnection}
      onClose={() => leave(props.onClose)}
      onOpenKnowledge={openKnowledge ? () => leave(openKnowledge) : undefined}
      navigate={navigate}
    />}
    {props.initialPersona ? (
      <PersonaEditor key="persona-editor" {...props} initialPersona={props.initialPersona} active={active} onNavigate={navigate} registerLeaveGuard={registerGuard} />
    ) : active !== 'general' && (
      <main className="wa-premium-settings wa-premium-settings-loading" dir={direction} aria-busy={!props.error}>

        <section className="wa-ps-loading-panel" role={props.error ? 'alert' : 'status'}>
          <Settings2 size={26} />
          <h1>{tr('إعدادات المساعد', 'Assistant settings')}</h1>
          <p>{props.error ? tr('تعذّر تحميل الإعدادات', 'Could not load settings') : tr('جارٍ تحميل إعدادات المساعد', 'Loading assistant settings')}</p>
          {props.error && <button type="button" className="wa-ps-button wa-ps-button-primary" onClick={props.onRetry}>{tr('إعادة المحاولة', 'Try again')}</button>}
          <button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={() => navigate('general')}>{tr('الإعدادات العامة', 'General settings')}</button>
          <button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={props.onClose}>{tr('العودة للمحادثات', 'Back to chats')}</button>
        </section>
      </main>
    )}
  </>;
}

interface SettingsNavigationProps {
  active: SettingsSection;
  navigate: (section: SettingsSection) => void;
  onClose: () => void;
  onOpenKnowledge?: () => void;
}

function SettingsNavigation({ active, navigate, onOpenKnowledge }: SettingsNavigationProps) {
  const { tr } = useLocale();
  const sections = [
    { id: 'general', label: tr('عام', 'General') },
    { id: 'assistant', label: tr('المساعد الذكي', 'AI assistant') },
    { id: 'models', label: tr('النماذج ومزودو الخدمة', 'Models & providers') },
    { id: 'patches', label: tr('حزم الإعدادات (Fable-Patch)', 'Fable-Patch') },
    { id: 'data', label: tr('البيانات والخصوصية', 'Data & privacy') },
  ] as const;
  return (
    <nav className="wa-ps-section-nav" aria-label={tr('أقسام الإعدادات', 'Settings sections')}>
      <div className="wa-ps-section-nav-inner">
        {sections.map(section => <button key={section.id} type="button"
          className="wa-ps-section-link"
          onClick={() => navigate(section.id)}
          aria-current={active === section.id ? 'page' : undefined}>{section.label}</button>)}
        <button type="button" className="wa-ps-section-link wa-ps-knowledge-link" onClick={onOpenKnowledge} disabled={!onOpenKnowledge}>
          {tr('المعرفة', 'Knowledge')}<ArrowRight className="wa-ps-external-arrow" size={14} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}

function GeneralSettingsPage({ connectionState, onOpenConnection, ...navigation }: Omit<SettingsNavigationProps, 'active'> & Pick<PersonaSettingsPageProps, 'connectionState' | 'onOpenConnection'>) {
  const { language, direction, tr, setLanguage } = useLocale();
  const statusText = {
    connected: tr('متصل', 'Connected'),
    disconnected: tr('غير متصل', 'Not connected'),
    connecting: tr('جارٍ الاتصال', 'Connecting'),
    qr_ready: tr('بانتظار تأكيد الهاتف', 'Waiting for phone confirmation'),
    pairing_code_ready: tr('بانتظار تأكيد الهاتف', 'Waiting for phone confirmation'),
    failed: tr('فشل الاتصال', 'Connection failed'),
    disabled: tr('الربط غير متاح', 'Pairing unavailable'),
  };
  return <main className="wa-premium-settings wa-ps-general" dir={direction} aria-label={tr('الإعدادات', 'Settings')}>

    <SettingsNavigation {...navigation} active="general" />
    <section className="wa-ps-main" aria-labelledby="wa-ps-title">
      <header className="wa-ps-page-header">
        <div className="wa-ps-header-copy">
          <button type="button" className="wa-ps-mobile-back" onClick={navigation.onClose}>{language === 'ar' ? <ArrowRight size={16} /> : <ArrowLeft size={16} />}{tr('المحادثات', 'Back to chats')}</button>
          <h1 id="wa-ps-title">{tr('عام', 'General')}</h1>
          <p>{tr('تفضيلات الواجهة واتصال حساب واتساب', 'Interface preferences and WhatsApp account connection')}</p>
        </div>
      </header>
      <div className="wa-ps-scroll-area">
        <div className="wa-ps-general-content">
          <section className="wa-ps-general-section" aria-labelledby="wa-general-preferences">
            <div className="wa-ps-section-intro">
              <h2 id="wa-general-preferences">{tr('تفضيلات التطبيق', 'App preferences')}</h2>
              <p>{tr('خصص تجربة استخدام التطبيق.', 'Personalize your workspace experience.')}</p>
            </div>
            <div className="wa-ps-general-row">
              <div className="wa-ps-general-copy">
                <label htmlFor="wa-general-language">{tr('لغة الواجهة', 'Interface language')}</label>
                <p id="wa-general-language-help">{tr('تتغير لغة الواجهة فورًا دون تغيير لغة ردود المساعد.', 'Changes the interface immediately without changing the language of assistant replies.')}</p>
              </div>
              <select id="wa-general-language" aria-describedby="wa-general-language-help" value={language} onChange={event => setLanguage(event.target.value === 'en' ? 'en' : 'ar')}>
                <option value="ar" lang="ar">العربية</option>
                <option value="en" lang="en">English</option>
              </select>
            </div>
          </section>
          <section className="wa-ps-general-section" aria-labelledby="wa-general-connection">
            <div className="wa-ps-section-intro">
              <h2 id="wa-general-connection">{tr('حساب واتساب', 'WhatsApp account')}</h2>
              <p>{tr('تابع حالة ربط حسابك وأدر الاتصال.', 'Check and manage your linked account.')}</p>
            </div>
            <div className="wa-ps-general-row">
              <div className="wa-ps-general-copy">
                <strong>{tr('حالة الاتصال', 'Connection status')}</strong>
                <output className="wa-ps-general-status"><span aria-hidden="true" className={`wa-ps-status-dot ${connectionState === 'connected' ? 'is-online' : ''}`} />{connectionState ? statusText[connectionState] : tr('الحالة غير متاحة', 'Status unavailable')}</output>
              </div>
              <button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={onOpenConnection} disabled={!onOpenConnection}>{tr('إدارة الاتصال', 'Manage connection')}</button>
            </div>
          </section>
        </div>
      </div>
    </section>
  </main>;
}

function PersonaEditor({ initialPersona, personaConfigured = true, onClose, onOpenKnowledge, registerLeaveGuard, connectionState, onSave, onPatchApplied, active, onNavigate }: PersonaSettingsPageProps & { initialPersona: ModeratorPersona; active: SettingsSection; onNavigate: (section: SettingsSection) => void }) {
  const { language, tr, direction } = useLocale();
  const [savedPersona, setSavedPersona] = useState<ModeratorPersona>(() => ({ ...initialPersona, rules: [...initialPersona.rules] }));
  const [persona, setPersona] = useState<ModeratorPersona>(() => ({ ...initialPersona, rules: [...initialPersona.rules] }));
  const [ruleKeys,setRuleKeys] = useState(()=>initialPersona.rules.map(()=>crypto.randomUUID()));
  const [saving, setSaving] = useState(false);
  const [voiceReset, setVoiceReset] = useState(0);
  const [voiceDesignBusy,setVoiceDesignBusy] = useState(false);
  const saveLock = useRef(false);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [stats, setStats] = useState<WorkspaceStats | null>(null);
  // #258: the model picker follows the active provider's catalog from /api/status.
  const [llmProviderInfo, setLlmProviderInfo] = useState<SystemStatus['llmProvider']>(undefined);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const status = await api.getStatus();
        if (!cancelled) setLlmProviderInfo(status.llmProvider);
      } catch {
        /* static fallback stays */
      }
    })();
    return () => { cancelled = true; };
  }, []);
  const modelOptions = llmProviderInfo?.supportedModels?.length ? llmProviderInfo.supportedModels : SUPPORTED_MODELS_FALLBACK;
  const llmProviderId = llmProviderInfo?.id ?? 'gemini';
  const llmProviderLabel = llmProviderId === 'gemini' ? 'Google Gemini' : llmProviderId === 'openai-compatible' ? 'OpenAI-compatible' : llmProviderId === 'claude' ? 'Anthropic Claude' : llmProviderId;
  const [recentCalls, setRecentCalls] = useState<CallRecord[]>([]);
  const [verificationStats, setVerificationStats] = useState<VerificationStats | null>(null);
  const [recheckPhone, setRecheckPhone] = useState('');
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [recheckResult, setRecheckResult] = useState<VerificationDecisionView | null>(null);
  const [statsLoading, setStatsLoading] = useState(active === 'data');
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const statsPending = statsLoading || (stats === null && feedbackNotice?.type !== 'error');
  const [confirmation, setConfirmation] = useState<{ title: string; description: string; confirmLabel: string; run: () => void } | null>(null);
  const [showFactoryConfirm, setShowFactoryConfirm] = useState(false);
  const factoryDialogRef = useRef<HTMLDialogElement>(null);
  const [factoryConfirmText, setFactoryConfirmText] = useState('');
  const dirty = JSON.stringify(persona) !== JSON.stringify(savedPersona);
  // WA-AUDIT-09: a fresh install can confirm the defaults as they are, which turns autopilot on.
  const savable = dirty || !personaConfigured;
  const connected = connectionState === 'connected';
  const valid = [persona.name,persona.language,persona.tone,persona.systemPrompt].every(value=>value.trim().length>0) && persona.rules.every(rule=>rule.trim().length>0) && (!persona.voiceProfiles?.length || (persona.voiceProfiles.some(profile=>profile.enabled) && persona.voiceProfiles.every(profile=>profile.name.trim() && /^[A-Za-z][A-Za-z0-9_-]*$/.test(profile.voice))));

  useEffect(() => {
    const dialog = factoryDialogRef.current;
    if (!showFactoryConfirm || !dialog) return undefined;
    const previousOverflow = document.body.style.overflow;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
    };
  }, [showFactoryConfirm]);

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

  const setField = <K extends keyof ModeratorPersona>(key: K, value: ModeratorPersona[K]) => {
    setPersona((previous) => ({ ...previous, [key]: value }));
    setSavedNotice(false);
  };
  // WA-AUDIT-10 (#251): owner-chosen introduction; the never-claim-human guardrail is fixed.
  const disclosure: DisclosurePolicy = { mode: 'off', text: '', identityQuestion: 'answer_honestly', ...persona.disclosure };
  const setDisclosure = (patch: Partial<DisclosurePolicy>) => setField('disclosure', { ...disclosure, ...patch });

  const navigate = (section: SettingsSection) => {
    if (section === active || voiceDesignBusy) return;
    onNavigate(section);
    if(section==='data')setStatsLoading(true);
    setError('');
    setFeedbackNotice(null);
  };

  const leave = useCallback((target: () => void) => {
    if (saveLock.current || voiceDesignBusy) return;
    if (!dirty) { target(); return; }
    setConfirmation({
      title: tr('تغييرات غير محفوظة', 'Unsaved changes'),
      description: tr('هل تريد المغادرة دون حفظ التغييرات؟', 'Leave without saving your changes?'),
      confirmLabel: tr('مغادرة دون حفظ', 'Leave without saving'),
      run: target
    });
  }, [dirty, tr, voiceDesignBusy]);

  useEffect(() => {
    registerLeaveGuard?.(leave);
    return () => registerLeaveGuard?.(null);
  }, [registerLeaveGuard, leave]);

  useEffect(() => {
    if (!dirty && !saving && !voiceDesignBusy) return undefined;
    const preventLoss = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  },[dirty,saving,voiceDesignBusy]);

  const reset = () => { setVoiceReset(n=>n+1); setRuleKeys(savedPersona.rules.map(()=>crypto.randomUUID())); setPersona({ ...savedPersona, rules: [...savedPersona.rules] }); setError(''); setSavedNotice(false); };

  const save = async () => {
    if (saveLock.current || voiceDesignBusy || !savable || !valid) return;
    saveLock.current = true;
    setSaving(true);
    setError('');
    try {
      const confirmed = await onSave(persona);
      setSavedPersona({ ...confirmed, rules: [...confirmed.rules] });
      setPersona(current=>JSON.stringify(current)===JSON.stringify(persona)?confirmed:current);
      setSavedNotice(true);
    } catch {
      setError(tr('تعذّر حفظ الإعدادات، حاول مرة تانية', 'Could not save changes. Please try again'));
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  };

  const applyPreset = (tone: string, prompt: string) => {
    const apply = () => { setPersona(previous=>({...previous,tone,systemPrompt:prompt})); setSavedNotice(false); setShowPresets(false); };
    setConfirmation({title:tr('استبدال التعليمات الحالية؟','Replace current instructions?'),description:tr('سيتم استبدال النبرة والتعليمات فقط. يمكنك التراجع قبل الحفظ.','Only tone and instructions will be replaced. You can discard before saving.'),confirmLabel:tr('استخدام القالب','Use preset'),run:apply});
  };

  const confirmationDialog = confirmation && <ConfirmAction title={confirmation.title} description={confirmation.description} confirmLabel={confirmation.confirmLabel} onClose={() => setConfirmation(null)} onConfirm={() => { const action = confirmation.run; setConfirmation(null); action(); }} />;
  if (active === 'general') return confirmationDialog;
  const pageTitle =
    active === 'assistant'
      ? tr('المساعد الذكي', 'AI assistant')
      : active === 'models'
        ? tr('النماذج ومزودو الخدمة', 'Models & providers')
        : active === 'patches'
          ? tr('حزم الإعدادات (Fable-Patch)', 'Fable-Patch presets')
          : tr('البيانات والخصوصية', 'Data & privacy');
  const pageIntro =
    active === 'assistant'
      ? tr('حدد شخصية المساعد وطريقة حديثه وتعليماته في محادثات واتساب', 'Shape how your agent speaks and handles WhatsApp conversations')
      : active === 'models'
        ? tr('اختر النموذج والصوت وطريقة الاستجابة للمحادثات', 'Choose the model, voice and response controls your agent uses')
        : active === 'patches'
          ? tr('صدّر إعداداتك كملف JSON غني، ولّد حزمًا بالذكاء الاصطناعي، أو استورد وعاين التغييرات بأمان', 'Export rich JSON presets, generate configurations with AI, or preview and apply imports safely')
          : tr('إدارة وتفريغ المحادثات، الذاكرة، تنظيف التخزين المؤقت، وإعادة ضبط النظام', 'Manage and clear conversations, memories, clean workspace cache, and factory reset');

  return (
    <main className={active === 'models' ? 'wa-premium-settings wa-ps-models' : 'wa-premium-settings'} dir={direction} aria-label={tr('الإعدادات', 'Settings')}>

      <SettingsNavigation active={active} navigate={navigate} onClose={() => leave(onClose)} onOpenKnowledge={onOpenKnowledge ? () => leave(onOpenKnowledge) : undefined} />

      <section className="wa-ps-main" aria-labelledby="wa-ps-title">
        <header className="wa-ps-page-header">
          <div className="wa-ps-header-copy">
            <button type="button" className="wa-ps-mobile-back" onClick={() => leave(onClose)}>{language === 'ar' ? <ArrowRight size={16} /> : <ArrowLeft size={16} />}{tr('المحادثات', 'Back to chats')}</button>
            <h1 id="wa-ps-title">{pageTitle}</h1>
            <p>{pageIntro}</p>
          </div>
        </header>

        {error && <p className="wa-ps-error" role="alert">{error}</p>}
        {!valid && <output className="wa-ps-error">{tr('أكمل حقول المساعد والأصوات المطلوبة قبل الحفظ','Complete required assistant and voice profile fields before saving')}</output>}
        <div className="wa-ps-scroll-area" key={active}>
          <div className="wa-ps-columns">
            <fieldset className="wa-ps-primary-column" disabled={saving} aria-busy={saving}>
              {feedbackNotice && (
                <div className={`wa-ps-feedback-banner is-${feedbackNotice.type}`} role="alert">
                  {feedbackNotice.type === 'success' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                  <span>{feedbackNotice.message}</span>
                </div>
              )}
              {active === 'assistant' ? (
                <>
                  {!personaConfigured && <output className="wa-ps-feedback-banner is-success">
                    <span>{tr('الوضع التلقائي متوقف لحد ما تراجع اسم المساعد ولهجته وتحفظ الإعدادات. لحد كده كل الردود بتتحفظ كمسودات.', 'Autopilot stays off until you review the assistant name and dialect and save. Until then, every reply is kept as a draft.')}</span>
                  </output>}
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head"><div><h2>{tr('الهوية والشخصية', 'Identity & persona')}</h2><p>{tr('الاسم واللغة والأسلوب الذي يتحدث به المساعد', 'Define the agent’s identity, language and tone')}</p></div><button type="button" className="wa-ps-text-action" onClick={() => setShowPresets((show) => !show)} aria-expanded={showPresets}><SlidersHorizontal size={16} />{tr('قوالب جاهزة', 'Quick presets')}<ChevronDown size={14} /></button></div>
                    <div className="wa-ps-section-body">
                    <div className="wa-ps-identity-preview">
                      <span className="wa-ps-identity-avatar" aria-hidden="true">{personaInitial(persona.name)}</span>
                      <div>
                        <strong className="wa-ps-identity-name">{persona.name || tr('مساعد واتساب', 'WhatsApp Assistant')}</strong>
                        <span className="wa-ps-identity-tone">{persona.tone || tr('نبرة متوازنة وطبيعية', 'Balanced, natural tone')}</span>
                      </div>
                    </div>
                    {showPresets && <div className="wa-ps-presets"><button type="button" onClick={() => applyPreset('طبيعي وبشوش باللهجة المصرية', ['أنت مسؤول عن مساعدة صاحب الحساب في الرد على رسائل واتساب', 'استخدم عامية مصرية طبيعية، وراعِ سياق كل محادثة', 'لا تختلق معلومات أو مواعيد أو وعودًا غير موجودة في سياق المحادثة'].join('\n'))}><strong>{tr('مصري ودود', 'Friendly Egyptian')}</strong><span>{tr('أسلوب قريب وطبيعي', 'Warm, natural tone')}</span></button><button type="button" onClick={() => applyPreset('ودود ومحترم باللهجة الخليجية', ['أنت مسؤول عن مساعدة صاحب الحساب في الرد على رسائل واتساب', 'استخدم اللهجة الخليجية السعودية البيضاء، وراعِ سياق كل محادثة', 'لا تختلق معلومات أو مواعيد أو وعودًا غير موجودة في سياق المحادثة'].join('\n'))}><strong>{tr('خليجي ودود', 'Friendly Gulf')}</strong><span>{tr('لهجة خليجية مهذبة', 'Polite Gulf dialect')}</span></button><button type="button" onClick={() => applyPreset('Friendly, clear and professional', ['You help the account owner answer WhatsApp messages', 'Write short, friendly English and follow the context of each conversation', 'Never invent facts, dates or promises that are not in the conversation'].join('\n'))}><strong>{tr('إنجليزي', 'English')}</strong><span>{tr('أسلوب إنجليزي واضح', 'Clear English tone')}</span></button><button type="button" onClick={() => applyPreset('مهني وواضح باللغة العربية الفصحى المعاصرة', ['أنت مساعد خدمة عملاء على واتساب', 'قدّم إجابات واضحة ومختصرة بلغة عربية فصحى معاصرة', 'التزم بالمعلومات المتاحة واطلب توضيحًا عند الحاجة'].join('\n'))}><strong>{tr('خدمة العملاء', 'Customer support')}</strong><span>{tr('لغة مهنية واضحة', 'Clear, professional tone')}</span></button></div>}
                    <div className="wa-ps-field-grid">
                      <label className="wa-ps-field"><span>{tr('اسم المساعد', 'Assistant name')}</span><input dir="auto" maxLength={120} required value={persona.name} onChange={(event) => setField('name', event.target.value)} /></label>
                      <label className="wa-ps-field"><span>{tr('اللغة واللهجة', 'Language & dialect')}</span><select required value={persona.language} onChange={(event) => setField('language', event.target.value)}>{DIALECT_OPTIONS.map(option => <option key={option.language} value={option.language}>{language === 'ar' ? option.ar : option.en}</option>)}{!DIALECT_OPTIONS.some(option => option.language === persona.language) && <option value={persona.language}>{persona.language}</option>}</select></label>
                    </div>
                    <label className="wa-ps-field"><span>{tr('نبرة الحديث', 'Tone of voice')}</span><input dir="auto" maxLength={2000} required value={persona.tone} onChange={(event) => setField('tone', event.target.value)} /></label>
                    </div>
                  </section>
                  <section className="wa-ps-card" aria-labelledby="wa-ps-disclosure-title">
                    <div className="wa-ps-card-head"><div><h2 id="wa-ps-disclosure-title">{tr('التعريف بالمساعد', 'Assistant disclosure')}</h2><p>{tr('اختار إزاي المساعد يعرّف نفسه للعملاء. لو حد سأل بجدية إذا كان بيكلم بوت، المساعد عمره ما هيقول إنه إنسان، مهما كان الاختيار.', 'Choose how the assistant introduces itself. Whatever you pick, it never claims to be human when someone sincerely asks.')}</p></div></div>
                    <div className="wa-ps-section-body">
                      <div className="wa-ps-field-grid">
                        <label className="wa-ps-field"><span>{tr('التعريف التلقائي', 'Automatic introduction')}</span><select value={disclosure.mode} onChange={(event) => setDisclosure({ mode: event.target.value === 'first_message' || event.target.value === 'always_signature' ? event.target.value : 'off' })}>
                          <option value="off">{tr('من غير تعريف', 'Off')}</option>
                          <option value="first_message">{tr('في أول رد في المحادثة', 'On the first reply in a chat')}</option>
                          <option value="always_signature">{tr('في آخر كل رد', 'At the end of every reply')}</option>
                        </select></label>
                        <label className="wa-ps-field"><span>{tr('لو حد سأل: إنت بوت؟', 'When asked "are you a bot?"')}</span><select value={disclosure.identityQuestion} onChange={(event) => setDisclosure({ identityQuestion: event.target.value === 'handoff_to_human' ? 'handoff_to_human' : 'answer_honestly' })}>
                          <option value="answer_honestly">{tr('يرد بصراحة إنه مساعد آلي', 'Answer honestly that it is an assistant')}</option>
                          <option value="handoff_to_human">{tr('يحوّل المحادثة لحد من الفريق', 'Hand the chat to a person')}</option>
                        </select></label>
                      </div>
                      {disclosure.mode !== 'off' && <label className="wa-ps-field"><span>{tr('نص التعريف', 'Introduction text')}</span><input dir="auto" maxLength={500} value={disclosure.text} placeholder={tr('سيبه فاضي عشان نستخدم نص قصير جاهز', 'Leave empty to use a short default')} onChange={(event) => setDisclosure({ text: event.target.value })} /></label>}
                      <p className="wa-ps-field-meta">{tr('قوانين الإفصاح بتختلف من بلد للتاني، وانت المسؤول عن الاختيار المناسب لنشاطك.', 'Disclosure rules differ by country; you are responsible for the setting that fits your business.')}</p>
                    </div>
                  </section>
                  <section className="wa-ps-card" aria-labelledby="wa-ps-reactions-label">
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-reactions" aria-labelledby="wa-ps-reactions-label"><span><strong id="wa-ps-reactions-label">{tr('ريأكشن بالإيموجي', 'Emoji reactions')}</strong><small>{tr('المساعد يحط ريأكشن بس لما يكون مناسب تماماً، وما بيضحكش أبداً على شكوى أو خبر حزين', 'The assistant reacts only when it clearly fits, and never laughs at a complaint or bad news')}</small></span><input id="wa-ps-reactions" type="checkbox" role="switch" aria-checked={persona.reactions !== 'off'} checked={persona.reactions !== 'off'} onChange={(event) => setField('reactions', event.target.checked ? 'on' : 'off')} /></label>
                    </div>
                  </section>
                  <section className="wa-ps-card wa-ps-instructions">
                    <div className="wa-ps-card-head"><div><h2>{tr('التعليمات الأساسية', 'Core instructions')}</h2><p>{tr('يرجع المساعد للتعليمات دي أثناء التعامل مع المحادثات', 'The agent uses these directions when handling conversations')}</p></div></div>
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-field"><span className="wa-ps-technical-label">{tr('تعليمات المساعد', 'Assistant instructions')}</span><textarea dir="auto" rows={11} maxLength={30000} required value={persona.systemPrompt} onChange={(event) => setField('systemPrompt', event.target.value)} /></label>
                    <div className="wa-ps-field-meta"><span>{tr('تقدر تكتب بالعربية أو الإنجليزية', 'Write in Arabic or English')}</span><span>{persona.systemPrompt.length.toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')} {tr('حرف', 'characters')}</span></div>
                    </div>
                  </section>
                  <section className="wa-ps-card wa-ps-rules">
                    <div className="wa-ps-card-head"><div><h2>{tr('قواعد التعامل','Conversation rules')}</h2><p>{tr('تعليمات محددة يلتزم بها المساعد في كل محادثة','Specific instructions the assistant should follow in every conversation')}</p></div></div>
                    <div className="wa-ps-section-body">
                    {ruleKeys.map((key,index)=><div key={key} className="wa-ps-rule-row">
                      <label className="wa-ps-field"><span>{tr('قاعدة','Rule')} {index+1}</span><textarea rows={2} maxLength={2000} dir="auto" value={persona.rules[index]??''} onChange={e=>setField('rules',persona.rules.map((value,i)=>i===index?e.target.value:value))}/></label>
                      <button type="button" className="wa-ps-button wa-ps-button-quiet" aria-label={tr('حذف قاعدة','Remove rule')+' '+(index+1)} onClick={()=>{setRuleKeys(keys=>keys.filter((_,i)=>i!==index));setField('rules',persona.rules.filter((_,i)=>i!==index));}}><Trash2 size={16}/></button>
                    </div>)}
                    {persona.rules.length===0&&<p>{tr('لم تضف قواعد مخصصة','No custom rules yet')}</p>}
                    <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={persona.rules.length>=100} onClick={()=>{setRuleKeys(keys=>[...keys,crypto.randomUUID()]);setField('rules',[...persona.rules,'']);}}>{tr('إضافة قاعدة','Add rule')}</button>
                    </div>
                  </section>
                  <ShareableSourcesSettings
                    locations={persona.businessLocations ?? []}
                    cards={persona.shareableContactCards ?? []}
                    onLocationsChange={(businessLocations) => setField('businessLocations', businessLocations)}
                    onCardsChange={(shareableContactCards) => setField('shareableContactCards', shareableContactCards)}
                  />
                  <LearningCompactionPanel />
                  <EvolutionPanel />
                </>
              ) : active === 'models' ? (
                <>
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head"><div><h2 className="flex items-center gap-2"><Bot size={20} className="wa-ai-mark" aria-hidden="true" /> {tr('النموذج الأساسي', 'Primary AI model')}</h2><p>{tr('النموذج الافتراضي للمحادثات. قد يختار التوجيه الذكي نموذجًا آخر.', 'Default for conversations. Smart routing may select another model.')}</p></div></div>
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-field">
                      <span>{tr('النموذج', 'Model')}</span>
                      <select dir="ltr" value={persona.model} onChange={(event) => setField('model', event.target.value)}>
                        {modelOptions.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}
                        {!modelOptions.some((m) => m.id === persona.model) && (
                          <option value={persona.model}>{persona.model}</option>
                        )}
                      </select>
                    </label>
                    <div className="wa-ps-detail-row"><span>{tr('مزود الخدمة', 'API provider')}</span><strong className="flex items-center gap-1.5"><Cpu size={15} aria-hidden="true" /> {llmProviderLabel}</strong></div>
                    {llmProviderInfo?.webSearch && (<div className="wa-ps-detail-row"><span>{tr('البحث على الويب', 'Web search')}</span><strong>{llmProviderInfo.webSearch.available ? tr('متاح', 'Available') : tr('غير متاح مع المزود الحالي', 'Unavailable with the current provider')}</strong></div>)}
                    {llmProviderInfo?.transcription && (<div className="wa-ps-detail-row"><span>{tr('تفريغ الرسائل الصوتية', 'Voice-note transcription')}</span><strong>{llmProviderInfo.transcription.available ? tr('متاح', 'Available') : tr('غير متاح مع المزود الحالي', 'Unavailable with the current provider')}</strong></div>)}
                    {llmProviderInfo?.tts && (<div className="wa-ps-detail-row"><span>{tr('الردود الصوتية', 'Voice replies')}</span><strong>{llmProviderInfo.tts.available ? tr(`متاح عبر ${llmProviderInfo.tts.provider === 'openai-compatible-tts' ? 'OpenAI-compatible TTS' : 'Google TTS'}`, `Available via ${llmProviderInfo.tts.provider === 'openai-compatible-tts' ? 'OpenAI-compatible TTS' : 'Google TTS'}`) : tr('غير متاح — راجع إعدادات الصوت', 'Unavailable — check voice credentials')}</strong></div>)}
                    {llmProviderInfo?.draft && (<div className="wa-ps-detail-row"><span>{tr('صياغة الأهداف', 'Objective drafting')}</span><strong>{llmProviderInfo.draft.available ? (llmProviderInfo.draft.implementation === 'vertex-rest' ? tr(`متاح عبر Vertex (${llmProviderInfo.draft.location ?? 'global'})`, `Available via Vertex (${llmProviderInfo.draft.location ?? 'global'})`) : tr('متاح', 'Available')) : tr('غير متاح مع المزود الحالي', 'Unavailable with the current provider')}</strong></div>)}
                    </div>
                  </section>
                  <VoiceNotesSettings onDesignBusy={setVoiceDesignBusy} key={voiceReset} profiles={persona.voiceProfiles ?? []} legacyVoice={persona.voiceName} ttsProvider={llmProviderInfo?.tts?.provider} ttsStreaming={llmProviderInfo?.tts?.streaming} ttsStoredVoices={llmProviderInfo?.tts?.storedVoices} ttsDesignedVoices={llmProviderInfo?.tts?.designedVoices} ttsVoiceCloning={llmProviderInfo?.tts?.voiceCloning} ttsClonedVoices={llmProviderInfo?.tts?.clonedVoices} onChange={profiles=>setField('voiceProfiles', profiles)} onLegacyChange={voice=>setField('voiceName',voice)} />
                  <FastDecisionPanel />
                  <PromptVersionsPanel />
                  <CalibrationPanel />
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head"><div><h2>{tr('التحكم في الاستجابة', 'Response controls')}</h2><p>{tr('اضبط شروط الرد والتوقيت في المحادثات', 'Fine-tune when and how the agent responds')}</p></div></div>
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-range"><span>{tr('الحد الأدنى للثقة', 'Minimum confidence')}</span><strong dir="ltr">{Math.round(persona.minConfidence * 100)}%</strong><input type="range" min="0" max="1" step="0.01" value={persona.minConfidence} onChange={(event) => setField('minConfidence', Number(event.target.value))} /><small>{tr('يُطبق الحد الأعلى بين هذه القيمة وسياسة الصلاحيات', 'The stricter of this value and the permission policy is applied')}</small></label>
                    <label className="wa-ps-field"><span>{tr('intents بحد ثقة معاير (يرفع بس)', 'Intents with a calibrated threshold (raise-only)')}</span><input dir="ltr" type="text" key={(persona.calibratedGateIntents ?? []).join(',')} defaultValue={(persona.calibratedGateIntents ?? []).join(', ')} placeholder="general_faq, pricing" onBlur={(event) => { const intents = [...new Set(event.target.value.split(',').map((intent) => intent.trim().toLowerCase()).filter(Boolean))]; setField('calibratedGateIntents', intents); }} /><small>{tr('لكل intent هنا، لو المعايرة لقت حد أعلى من الحالي بعد 50 مسودة متقيمة على الأقل، المساعد يطبقه. عمره ما بيقلل الحد.', 'For each intent listed, once calibration finds a higher threshold from at least 50 labelled drafts, the agent applies it. It never lowers the threshold.')}</small></label>
                    <label className="wa-ps-field"><span>{tr('أقصى نسبة تعديل أو رفض مقبولة', 'Highest acceptable edit or reject rate')}</span><select dir="ltr" value={persona.calibratedGateTargetErrorRate ?? 0.05} onChange={(event) => setField('calibratedGateTargetErrorRate', Number(event.target.value))}>{[0.01, 0.02, 0.05, 0.1].map((rate) => <option key={rate} value={rate}>{Math.round(rate * 100)}%</option>)}</select></label>
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-typing-delay" aria-labelledby="wa-ps-typing-delay-label"><span><strong id="wa-ps-typing-delay-label">{tr('محاكاة الكتابة الطبيعية', 'Natural typing delay')}</strong><small>{tr('مدة ظهور «بيكتب…» قبل كل رسالة — دي مش مدة الانتظار قبل الرد', 'How long "typing…" shows before each message — not the wait before replying')}</small></span><input id="wa-ps-typing-delay" type="checkbox" role="switch" aria-checked={persona.simulateTypingDelay} checked={persona.simulateTypingDelay} onChange={(event) => setField('simulateTypingDelay', event.target.checked)} /></label>
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-link-previews" aria-labelledby="wa-ps-link-previews-label"><span><strong id="wa-ps-link-previews-label">{tr('معاينة الروابط', 'Link previews')}</strong><small>{tr('إظهار عنوان وصورة الرابط في الرسائل الصادرة', 'Show a link title and image on outbound messages')}</small></span><input id="wa-ps-link-previews" type="checkbox" role="switch" aria-checked={persona.linkPreviews !== false} checked={persona.linkPreviews !== false} onChange={(event) => setField('linkPreviews', event.target.checked)} /></label>
                    <label className="wa-ps-field"><span>{tr('الانتظار قبل الرد — الحد الأدنى (ثواني)', 'Wait before replying — minimum (seconds)')}</span><input dir="ltr" type="number" min={0} max={600} step={1} value={persona.replyDelayMinSeconds ?? 0} onChange={(event) => setField('replyDelayMinSeconds', Math.max(0, Math.min(600, Math.trunc(Number(event.target.value) || 0))))} /><small>{tr('المساعد بيستنى مدة عشوائية بين الحد الأدنى والأقصى قبل ما يرد، ووقت التفكير بيتحسب من المدة دي. صفر/صفر = رد فوري زي دلوقتي.', 'The agent waits a random time between the minimum and maximum before replying; thinking time counts toward it. 0/0 means reply immediately, as today.')}</small></label>
                    <label className="wa-ps-field"><span>{tr('الانتظار قبل الرد — الحد الأقصى (ثواني)', 'Wait before replying — maximum (seconds)')}</span><input dir="ltr" type="number" min={0} max={600} step={1} value={persona.replyDelayMaxSeconds ?? 0} onChange={(event) => setField('replyDelayMaxSeconds', Math.max(0, Math.min(600, Math.trunc(Number(event.target.value) || 0))))} /><small>{(persona.replyDelayMinSeconds ?? 0) > (persona.replyDelayMaxSeconds ?? 0) ? tr('الحد الأدنى أكبر من الأقصى — الحفظ هيترفض لحد ما تصلّح المدى.', 'The minimum exceeds the maximum — saving is rejected until the range is fixed.') : tr('مثال: ١٠–٦٠ يعني الرد ييجي بعد ١٠ ثواني مرة و٤٣ مرة تانية. لو العميل بعت رسالة جديدة أو رديت بنفسك أثناء الانتظار، الرد المتأخر بيتلغي.', 'Example: 10–60 replies after 10s once, 43s another time. If the customer writes again or you reply yourself during the wait, the pending reply is cancelled.')}</small></label>
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-presence-turns" aria-labelledby="wa-ps-presence-turns-label"><span><strong id="wa-ps-presence-turns-label">{tr('انتظار العميل يخلّص كتابة', 'Wait while the customer types')}</strong><small>{tr('المساعد مبيبدأش يرد والعميل لسه بيكتب، بحد أقصى قصير عشان الرد ميعلقش', 'The agent holds its reply while the customer is typing, within a short cap so replies never stall')}</small></span><input id="wa-ps-presence-turns" type="checkbox" role="switch" aria-checked={persona.presenceAwareTurnTaking !== false} checked={persona.presenceAwareTurnTaking !== false} onChange={(event) => setField('presenceAwareTurnTaking', event.target.checked)} /></label>
                    <label className="wa-ps-field"><span>{tr('الظهور أونلاين', 'Online presence')}</span><select value={persona.presenceMode ?? 'always_online'} onChange={(event) => setField('presenceMode', event.target.value === 'online_when_replying' ? 'online_when_replying' : 'always_online')}><option value="always_online">{tr('أونلاين دايماً', 'Always online')}</option><option value="online_when_replying">{tr('أونلاين وقت الرد بس', 'Online only while replying')}</option></select><small>{tr('«وقت الرد بس» بيخلي الحساب يبان أوفلاين إلا لحظات إرسال الردود (واتساب العادي بس).', '"Only while replying" keeps the account appearing offline except around sends (Baileys transport only).')}</small></label>                    </div>
                  </section>
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head"><div><h2>{tr('المكالمات الواردة', 'Incoming calls')}</h2><p>{tr('رفض المكالمات تلقائياً وتحويل المتصل للرسائل، مع سجل مكالمات ظاهر في المحادثة', 'Reject calls automatically and redirect callers to messaging, with a call log in the conversation')}</p></div></div>
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-call-reject" aria-labelledby="wa-ps-call-reject-label"><span><strong id="wa-ps-call-reject-label">{tr('رفض المكالمات تلقائياً', 'Auto-reject calls')}</strong><small>{tr('المكالمة تترفض فور وصولها بدل ما ترن بدون رد', 'Calls are rejected as they arrive instead of ringing unanswered')}</small></span><input id="wa-ps-call-reject" type="checkbox" role="switch" aria-checked={persona.callAutoReject === true} checked={persona.callAutoReject === true} onChange={(event) => setField('callAutoReject', event.target.checked)} /></label>
                    <label className="wa-ps-field"><span>{tr('نص الرد بعد المكالمة', 'Fallback text after a call')}</span><textarea dir="auto" maxLength={500} rows={3} value={persona.callFallbackText ?? ''} onChange={(event) => setField('callFallbackText', event.target.value)} placeholder={tr('سيبه فاضي لو مش عايز رد تلقائي بعد المكالمات', 'Leave empty for no automatic text after calls')} /><small>{tr('بيتبعت مرة واحدة بعد ما المكالمة تخلص بدون رد، في المحادثات الفردية اللي المساعد بيرد فيها. فاضي = مفيش رد.', 'Sent once after a call ends unanswered, in direct chats the agent answers. Empty means no text.')} {(persona.callFallbackText ?? '').length}/500</small></label>
                    <label className="wa-ps-field"><span>{tr('الحد الأدنى بين ردود المكالمات (دقائق)', 'Minimum minutes between call fallback texts')}</span><input dir="ltr" type="number" min={0} max={1440} step={1} value={persona.callFallbackCooldownMinutes ?? 60} onChange={(event) => setField('callFallbackCooldownMinutes', Math.max(0, Math.min(1440, Math.trunc(Number(event.target.value) || 0))))} /><small>{tr('بيمنع تكرار نفس الرد لنفس العميل لو اتصل كذا مرة ورا بعض. صفر = بدون حد.', 'Stops the same text repeating when a customer calls several times in a row. Zero disables the limit.')}</small></label>
                    <div className="wa-ps-call-log">
                      <div className="wa-ps-detail-row"><span>{tr('أحدث المكالمات', 'Recent calls')}</span><button type="button" className="wa-ps-text-action" onClick={() => void fetchCalls()}>{tr('تحديث', 'Refresh')}</button></div>
                      {recentCalls.length === 0 ? (
                        <p className="wa-ps-call-empty">{tr('لسه مفيش مكالمات متسجلة', 'No calls logged yet')}</p>
                      ) : (
                        <ul className="wa-ps-call-list">
                          {recentCalls.map((call) => (
                            <li key={call.callId} className="wa-ps-call-row">
                              <span dir="auto">{call.isVideo ? tr('مكالمة فيديو', 'Video call') : tr('مكالمة صوتية', 'Voice call')} · {callStatusLabel(call)}</span>
                              <time dir="auto">{new Date(call.offeredAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    </div>
                  </section>
                  <OutboundHealthPanel persona={persona} setField={setField} />
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head"><div><h2>{tr('التحقق من أرقام واتساب', 'WhatsApp number verification')}</h2><p>{tr('نتأكد إن الرقم مسجل على واتساب قبل أول رسالة أو حملة أو استيراد، عشان منضيعش حصص على أرقام مش مسجلة. لو الفحص نفسه فشل، الرسالة بتتبعت عادي.', 'Check a number is registered on WhatsApp before the first send, a broadcast, or an import, so quota is not wasted on unregistered numbers. If the check itself fails, sends proceed.')}</p></div></div>
                    <div className="wa-ps-section-body">
                    <label className="wa-ps-switch-row" htmlFor="wa-ps-verification-enabled" aria-labelledby="wa-ps-verification-enabled-label"><span><strong id="wa-ps-verification-enabled-label">{tr('التحقق قبل الإرسال', 'Verify before sending')}</strong><small>{tr('الرقم المؤكد إنه مش على واتساب بيتمنع من أول رسالة وبيتخطى في الحملات مع سبب ظاهر', 'A number proven not on WhatsApp is blocked at first send and skipped in broadcasts with the reason shown')}</small></span><input id="wa-ps-verification-enabled" type="checkbox" role="switch" aria-checked={persona.whatsappVerificationEnabled !== false} checked={persona.whatsappVerificationEnabled !== false} onChange={(event) => setField('whatsappVerificationEnabled', event.target.checked)} /></label>
                    <label className="wa-ps-field"><span>{tr('صلاحية نتيجة «على واتساب» (أيام)', '“On WhatsApp” verdict lifetime (days)')}</span><input dir="ltr" type="number" min={1} max={365} step={1} value={persona.whatsappVerificationPositiveTtlDays ?? 30} onChange={(event) => setField('whatsappVerificationPositiveTtlDays', Math.max(1, Math.min(365, Math.trunc(Number(event.target.value) || 30))))} /><small>{tr('بعد المدة دي الرقم بيتفحص تاني عند الحاجة. الافتراضي ٣٠ يوم.', 'After this the number is rechecked when needed. Default 30 days.')}</small></label>
                    <label className="wa-ps-field"><span>{tr('صلاحية نتيجة «مش على واتساب» (أيام)', '“Not on WhatsApp” verdict lifetime (days)')}</span><input dir="ltr" type="number" min={1} max={90} step={1} value={persona.whatsappVerificationNegativeTtlDays ?? 7} onChange={(event) => setField('whatsappVerificationNegativeTtlDays', Math.max(1, Math.min(90, Math.trunc(Number(event.target.value) || 7))))} /><small>{tr('أقصر من الإيجابية لأن الرقم ممكن يتسجل بعدين. الافتراضي ٧ أيام.', 'Shorter than the positive lifetime because a number may register later. Default 7 days.')}</small></label>
                    <div className="wa-ps-call-log">
                      <div className="wa-ps-detail-row"><span>{tr('حالة ذاكرة التحقق', 'Verification cache')}</span><button type="button" className="wa-ps-text-action" onClick={() => void fetchVerification()}>{tr('تحديث', 'Refresh')}</button></div>
                      {verificationStats === null ? (
                        <p className="wa-ps-call-empty">{tr('جارٍ التحميل…', 'Loading…')}</p>
                      ) : !verificationStats.supported ? (
                        <p className="wa-ps-call-empty">{tr('التحقق مش متاح على قناة Meta Cloud: المنصة بتتحقق من الأرقام بنفسها وقت الإرسال ومفيش فحص مسبق.', 'Verification is unavailable on Meta Cloud: the platform validates numbers itself at send time and offers no pre-send check.')}</p>
                      ) : (
                        <>
                          <ul className="wa-ps-call-list">
                            <li className="wa-ps-call-row"><span>{tr('أرقام على واتساب', 'On WhatsApp')}</span><strong dir="ltr">{verificationStats.store.onWhatsapp}</strong></li>
                            <li className="wa-ps-call-row"><span>{tr('أرقام مش على واتساب', 'Not on WhatsApp')}</span><strong dir="ltr">{verificationStats.store.notOnWhatsapp}</strong></li>
                            <li className="wa-ps-call-row"><span>{tr('نتائج سارية / منتهية', 'Fresh / stale verdicts')}</span><strong dir="ltr">{verificationStats.store.fresh} / {verificationStats.store.stale}</strong></li>
                            <li className="wa-ps-call-row"><span>{tr('فحوصات حية / من الذاكرة', 'Live checks / cache hits')}</span><strong dir="ltr">{verificationStats.liveChecks} / {verificationStats.cacheHits}</strong></li>
                          </ul>
                          {verificationStats.recent.length === 0 ? (
                            <p className="wa-ps-call-empty">{tr('لسه مفيش أرقام اتفحصت', 'No numbers checked yet')}</p>
                          ) : (
                            <ul className="wa-ps-call-list">
                              {verificationStats.recent.map((record) => (
                                <li key={record.phoneDigits} className="wa-ps-call-row">
                                  <span dir="auto"><span dir="ltr">+{record.phoneDigits}</span> · {verificationStatusLabel(record.status)}</span>
                                  <time dir="auto">{new Date(record.checkedAt).toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')}</time>
                                </li>
                              ))}
                            </ul>
                          )}
                        </>
                      )}
                    </div>
                    <label className="wa-ps-field"><span>{tr('إعادة فحص رقم', 'Recheck a number')}</span><input dir="ltr" type="tel" value={recheckPhone} onChange={(event) => setRecheckPhone(event.target.value)} placeholder="+201000000000" /><small>{tr('فحص فوري يتجاوز الذاكرة، مفيد لو الرقم لسه مسجل نفسه على واتساب.', 'A live check that bypasses the cache, useful when a number just registered.')}</small></label>
                    <div className="wa-ps-detail-row">
                      <span>{recheckResult ? `${verificationStatusLabel(recheckResult.status)}${recheckResult.phoneDigits ? ` · +${recheckResult.phoneDigits}` : ''}` : tr('مفيش نتيجة بعد', 'No result yet')}</span>
                      <button type="button" className="wa-ps-text-action" disabled={recheckBusy || recheckPhone.trim().length === 0} onClick={() => void runRecheck()}>{tr('افحص دلوقتي', 'Check now')}</button>
                    </div>
                    </div>
                  </section>                </>
              ) : active === 'patches' ? (
                <FablePatchPanel
                  onPatchApplied={(updated) => {
                    setSavedPersona({ ...updated, rules: [...updated.rules] });
                    setPersona({ ...updated, rules: [...updated.rules] });
                    setRuleKeys(updated.rules.map(() => crypto.randomUUID()));
                    setSavedNotice(true);
                    onPatchApplied?.(updated);
                  }}
                />
              ) : (
                <>
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head">
                      <div>
                        <h2 className="flex items-center gap-2">
                          <HardDrive size={18} />
                          {tr('إحصائيات واستخدام التخزين', 'Storage & data overview')}
                        </h2>
                        <p>{tr('حجم قاعدة البيانات المحلية وعدد العناصر المخزنة', 'Local SQLite database size and stored entity metrics')}</p>
                      </div>
                      <button
                        type="button"
                        className="wa-ps-text-action"
                        onClick={() => void fetchStats()}
                        disabled={statsPending}
                        title={tr('تحديث الإحصائيات', 'Refresh stats')}
                      >
                        <RefreshCw size={14} className={statsPending ? 'animate-spin' : ''} />
                        {tr('تحديث', 'Refresh')}
                      </button>
                    </div>
                    <div className="wa-ps-section-body">

                    <div className="wa-ps-stats-grid">
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{formatBytes(stats?.dbSizeBytes)}</span>
                        <span className="wa-ps-stat-box-label">{tr('حجم قاعدة البيانات', 'Database size')}</span>
                      </div>
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{stats?.chatsCount?.toLocaleString() ?? '—'}</span>
                        <span className="wa-ps-stat-box-label">{tr('المحادثات', 'Chats')}</span>
                      </div>
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{stats?.messagesCount?.toLocaleString() ?? '—'}</span>
                        <span className="wa-ps-stat-box-label">{tr('الرسائل', 'Messages')}</span>
                      </div>
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{stats?.draftsCount?.toLocaleString() ?? '—'}</span>
                        <span className="wa-ps-stat-box-label">{tr('المسودات المعلقة', 'Pending drafts')}</span>
                      </div>
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{stats?.memoriesCount?.toLocaleString() ?? '—'}</span>
                        <span className="wa-ps-stat-box-label">{tr('عناصر الذاكرة', 'Memory items')}</span>
                      </div>
                      <div className="wa-ps-stat-box">
                        <span className="wa-ps-stat-box-value">{stats?.foldsCount?.toLocaleString() ?? '—'}</span>
                        <span className="wa-ps-stat-box-label">{tr('سجلات التلخيص والطي', 'Summarized folds')}</span>
                      </div>
                    </div>
                    </div>
                  </section>

                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head">
                      <div>
                        <h2 className="flex items-center gap-2">
                          <Brush size={18} />
                          {tr('تنظيف الكاش والملفات المؤقتة', 'Cache & temporary files cleaner')}
                        </h2>
                        <p>{tr('حذف المجلدات المؤقتة، إفراغ سجلات WAL، واستعادة المساحة التالفة عبر VACUUM', 'Remove temporary test folders, truncate SQLite WAL logs, and reclaim unused disk space with VACUUM')}</p>
                      </div>
                    </div>
                    <div className="wa-ps-section-body">
                    <button
                      type="button"
                      className="wa-ps-button wa-ps-button-primary"
                      onClick={() => void handleCleanWorkspace()}
                      disabled={actionInProgress !== null}
                    >
                      <Brush size={16} />
                      {actionInProgress === 'clean' ? tr('جارٍ التنظيف...', 'Cleaning...') : tr('تنظيف مساحة العمل والكاش الآن', 'Clean workspace & cache now')}
                    </button>
                    </div>
                  </section>

                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head">
                      <div>
                        <h2>{tr('حذف مخصص للبيانات', 'Granular data deletion')}</h2>
                        <p>{tr('حذف فئات معينة من البيانات دون التأثير على بقية إعدادات النظام', 'Delete specific categories of records without affecting other settings')}</p>
                      </div>
                    </div>
                    <div className="wa-ps-section-body">

                    <div className="wa-ps-action-list">
                      <div className="wa-ps-action-item">
                        <div className="wa-ps-action-item-info">
                          <strong>{tr('كل المحادثات والرسائل', 'All conversations & messages')}</strong>
                          <small>{tr('حذف جميع سجلات المحادثات والرسائل الواردة والصادرة بالكامل', 'Purge all conversation threads and messages')}</small>
                        </div>
                        <button
                          type="button"
                          className="wa-ps-button wa-ps-button-danger"
                          onClick={() => handleResetTarget('chats', tr('كل المحادثات والرسائل', 'All chats and messages'))}
                          disabled={actionInProgress !== null}
                        >
                          <Trash2 size={15} />
                          {actionInProgress === 'chats' ? tr('جارٍ الحذف...', 'Deleting...') : tr('حذف المحادثات', 'Clear chats')}
                        </button>
                      </div>

                      <div className="wa-ps-action-item">
                        <div className="wa-ps-action-item-info">
                          <strong>{tr('المسودات المقترحة المعلقة', 'Pending AI drafts')}</strong>
                          <small>{tr('مسح كل مسودات الردود التلقائية التي تنتظر الموافقة', 'Clear all pending AI draft responses awaiting review')}</small>
                        </div>
                        <button
                          type="button"
                          className="wa-ps-button wa-ps-button-danger"
                          onClick={() => handleResetTarget('drafts', tr('المسودات المقترحة', 'Drafts'))}
                          disabled={actionInProgress !== null}
                        >
                          <Trash2 size={15} />
                          {actionInProgress === 'drafts' ? tr('جارٍ الحذف...', 'Deleting...') : tr('حذف المسودات', 'Clear drafts')}
                        </button>
                      </div>

                      <div className="wa-ps-action-item">
                        <div className="wa-ps-action-item-info">
                          <strong>{tr('ذاكرة العملاء وملفاتهم', 'Contact memories & dossiers')}</strong>
                          <small>{tr('مسح الحقائق والالتزامات وسجلات الذاكرة الخاصة بجهات الاتصال', 'Wipe custom facts, commitments, and contact dossiers')}</small>
                        </div>
                        <button
                          type="button"
                          className="wa-ps-button wa-ps-button-danger"
                          onClick={() => handleResetTarget('memories', tr('ذاكرة العملاء', 'Contact memories'))}
                          disabled={actionInProgress !== null}
                        >
                          <Trash2 size={15} />
                          {actionInProgress === 'memories' ? tr('جارٍ الحذف...', 'Deleting...') : tr('تفريغ الذاكرة', 'Clear memory')}
                        </button>
                      </div>

                      <div className="wa-ps-action-item">
                        <div className="wa-ps-action-item-info">
                          <strong>{tr('قواعد التعلم والتصحيح الذاتي', 'Self-correction & learning rules')}</strong>
                          <small>{tr('إعادة ضبط دليل القواعد وسجل الانعكاسات على الإعدادات الافتراضية', 'Reset procedural workbook rules and reflection history to defaults')}</small>
                        </div>
                        <button
                          type="button"
                          className="wa-ps-button wa-ps-button-danger"
                          onClick={() => handleResetTarget('learning', tr('قواعد التعلم', 'Learning rules'))}
                          disabled={actionInProgress !== null}
                        >
                          <Trash2 size={15} />
                          {actionInProgress === 'learning' ? tr('جارٍ الحذف...', 'Deleting...') : tr('إعادة ضبط التعلم', 'Reset learning')}
                        </button>
                      </div>

                      <div className="wa-ps-action-item">
                        <div className="wa-ps-action-item-info">
                          <strong>{tr('جلسة واتساب ومفاتيح الربط', 'WhatsApp session & auth keys')}</strong>
                          <small>{tr('تسجيل الخروج وفصل الحساب وحذف مفاتيح التشفير من القرص بالكامل', 'Log out of WhatsApp, disconnect account, and purge encryption keys from disk')}</small>
                        </div>
                        <button
                          type="button"
                          className="wa-ps-button wa-ps-button-danger"
                          onClick={() => handleResetTarget('session', tr('جلسة واتساب', 'WhatsApp session'))}
                          disabled={actionInProgress !== null}
                        >
                          <LogOut size={15} />
                          {actionInProgress === 'session' ? tr('جارٍ الفصل...', 'Disconnecting...') : tr('فصل الحساب وحذف الجلسة', 'Disconnect & purge')}
                        </button>
                      </div>
                    </div>
                    </div>
                  </section>

                  <section className="wa-ps-card wa-ps-card-danger">
                    <div className="wa-ps-card-head">
                      <div>
                        <h2 className="flex items-center gap-2">
                          <AlertTriangle size={18} />
                          {tr('منطقة الخطر: إعادة ضبط المصنع الكاملة', 'Danger zone: Factory reset everything')}
                        </h2>
                        <p>{tr('حذف شامل وغير قابل للاسترجاع لكل المحادثات، الذكريات، المسودات، القواعد، والجلسة', 'Irrevocably erase all conversations, memories, drafts, learning rules, session keys, and cache')}</p>
                      </div>
                    </div>
                    <div className="wa-ps-section-body">
                    <button
                      type="button"
                      className="wa-ps-button wa-ps-button-danger"
                      onClick={() => setShowFactoryConfirm(true)}
                      disabled={actionInProgress !== null}
                    >
                      <AlertTriangle size={16} />
                      {tr('إعادة ضبط المصنع وحذف كل شيء', 'Factory reset everything')}
                    </button>
                    </div>
                  </section>
                </>
              )}
            </fieldset>
            <details className="wa-ps-context-disclosure">
              <summary>{active === 'data' ? tr('تفاصيل التخزين والجلسة', 'Storage & session details') : tr('الإعدادات المستخدمة حاليًا', 'Current saved configuration')}</summary>
              <aside className="wa-ps-context-column" aria-label={tr('معلومات مساعدة', 'Contextual information')}>
              {active === 'assistant' || active === 'patches' ? (
                <>
                  <section className="wa-ps-card"><div className="wa-ps-card-head"><div><h2>{tr('حالة المساعد', 'Agent status')}</h2><p>{tr('الإعدادات المحفوظة التي يستخدمها المساعد', 'Saved settings used by the assistant')}</p></div></div><div className="wa-ps-status-line"><span className={`wa-ps-status-dot ${connected ? 'is-online' : ''}`} />{connected ? tr('واتساب متصل', 'WhatsApp connected') : tr('واتساب غير متصل', 'WhatsApp not connected')}</div><div className="wa-ps-detail-row"><span>{tr('النموذج', 'AI model')}</span><strong dir="ltr">{savedPersona.model}</strong></div><div className="wa-ps-detail-row"><span>{tr('اللغة', 'Language')}</span><strong dir="auto">{savedPersona.language}</strong></div><div className="wa-ps-detail-row"><span>{tr('ملف تشخيص للدعم الفني، من غير أسرار أو أرقام عملاء', 'Support diagnostics file, without secrets or customer numbers')}</span><a className="wa-ps-text-action" href={api.diagnosticsExportUrl()} download>{tr('تنزيل', 'Download')}</a></div></section>
                </>
              ) : active === 'models' ? (
                <>
                  <section className="wa-ps-card">
                    <h2>{tr('الإعدادات المستخدمة الآن', 'Live configuration')}</h2>
                    <p>{tr('القيم المحفوظة فقط تُستخدم عند إرسال الرسائل.', 'Only saved settings are used for outgoing messages.')}</p>
                    <div className="wa-ps-detail-row"><span>{tr('نموذج المحادثة', 'Conversation model')}</span><strong dir="ltr">{savedPersona.model}</strong></div>
                    <div className="wa-ps-detail-row"><span>{tr('الملفات الصوتية المفعلة', 'Active voice profiles')}</span><strong>{savedPersona.voiceProfiles?.filter(profile=>profile.enabled).length ?? 0}</strong></div>
                    {!savedPersona.voiceProfiles?.length && <div className="wa-ps-detail-row"><span>{tr('الصوت الافتراضي', 'Default voice')}</span><strong dir="ltr">{savedPersona.voiceName || 'kore'}</strong></div>}
                    <p className="wa-ps-context-note">{tr('يُوزع المساعد الأصوات المفعلة بين العملاء مع الحفاظ على صوت ثابت للعميل ما دامت القائمة كما هي.', 'Active voices are distributed across contacts, with a consistent voice for each contact while the pool stays unchanged.')}</p>
                    <a className="wa-ps-doc-link" href="https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/text-to-speech/prompting-guide" target="_blank" rel="noreferrer">{tr('دليل Gemini للصوت', 'Gemini voice prompting guide')}</a>
                  </section>
                </>
              ) : (
                <>
                  <section className="wa-ps-card">
                    <div className="wa-ps-card-head">
                      <div>
                        <h2>{tr('الخصوصية والسيادة', 'Privacy & data sovereignty')}</h2>
                        <p>{tr('إحصائيات التخزين المحلي فقط', 'Local storage statistics only')}</p>
                      </div>
                      <ShieldCheck size={22} className="wa-ps-muted-icon" />
                    </div>
                    <div className="wa-ps-detail-row">
                      <span>{tr('مكان التخزين', 'Storage location')}</span>
                      <strong dir="ltr">SQLite / data</strong>
                    </div>
                    <div className="wa-ps-detail-row">
                      <span>{tr('تصفية البيانات الحساسة', 'Credential sanitization')}</span>
                      <strong>{tr('مفعلة تلقائيًا', 'Fail-closed active')}</strong>
                    </div>
                    <div className="wa-ps-detail-row">
                      <span>{tr('حذف آمن للبيانات', 'Secure deletion')}</span>
                      <strong>{tr('تقليص WAL فوري', 'Immediate WAL truncate')}</strong>
                    </div>
                  </section>
                  <section className="wa-ps-card">
                    <h2>{tr('حالة الحساب والجلسة', 'Account & session state')}</h2>
                    <div className="wa-ps-status-line">
                      <span className={`wa-ps-status-dot ${connected ? 'is-online' : ''}`} />
                      {connected ? tr('واتساب متصل', 'WhatsApp connected') : tr('واتساب غير متصل', 'WhatsApp not connected')}
                    </div>
                    <p style={{ fontSize: '11px', color: 'var(--ps-muted)', lineHeight: '1.6', marginTop: '8px' }}>
                      {tr(
                        'عند فصل الحساب يتم مسح مفاتيح المصادقة في data/session بشكل نهائي من القرص.',
                        'Disconnecting purges all auth credentials in data/session permanently from disk.'
                      )}
                    </p>
                  </section>
                </>
              )}
              <p className="wa-ps-context-note"><LockKeyhole size={15} />{tr('إعدادات المساعد محفوظة على استضافتك', 'Assistant settings are saved on your host')}</p>
              </aside>
            </details>
          </div>
          <div className="wa-ps-bottom-space" />
        </div>
        {(active !== 'data' && active !== 'patches' || dirty) && <footer className="wa-ps-edit-footer"><div className="wa-ps-header-actions">
            <output className={`wa-ps-save-status ${dirty ? 'is-unsaved' : ''}`}>{dirty ? tr('تغييرات غير محفوظة', 'Unsaved changes') : savedNotice ? tr('تم حفظ التغييرات', 'Changes saved') : tr('كل التغييرات محفوظة', 'All changes saved')}</output>
            <button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={reset} disabled={!dirty || saving || voiceDesignBusy}><RotateCcw size={16} />{tr('تراجع', 'Discard')}</button>
            <button type="button" className="wa-ps-button wa-ps-button-primary" onClick={() => void save()} disabled={!savable || saving || voiceDesignBusy || !valid}><Save size={16} />{saving ? tr('جارٍ الحفظ', 'Saving') : tr('حفظ التغييرات', 'Save changes')}</button>
          </div></footer>}
        {confirmationDialog}
        {showFactoryConfirm && (
          <dialog
            ref={factoryDialogRef}
            aria-modal="true"
            aria-labelledby="factory-reset-title"
            className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none border-0 bg-transparent p-0 text-inherit backdrop:bg-transparent"
            onCancel={(event) => {
              event.preventDefault();
              setShowFactoryConfirm(false);
              setFactoryConfirmText('');
            }}
          >
          <div
            className="wa-modal-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                setShowFactoryConfirm(false);
                setFactoryConfirmText('');
              }
            }}
          >
            <section
              className="wa-modal"
              style={{ maxHeight: 'min(90dvh, 720px)', overflowY: 'auto' }}
            >
              <div className="wa-modal-header">
                <div className="wa-modal-heading">
                  <span className="wa-modal-icon" style={{ background: 'var(--fy-rose-bg)', color: 'var(--fy-danger-text)' }}>
                    <AlertTriangle size={20} />
                  </span>
                  <div>
                    <h2 id="factory-reset-title">{tr('تأكيد إعادة ضبط المصنع', 'Confirm factory reset')}</h2>
                    <p>{tr('إجراء لا يمكن التراجع عنه', 'Irreversible action')}</p>
                  </div>
                </div>
                <button
                  type="button"
                  className="wa-icon-button"
                  onClick={() => {
                    setShowFactoryConfirm(false);
                    setFactoryConfirmText('');
                  }}
                  aria-label={tr('إغلاق', 'Close')}
                >
                  <ArrowLeft size={18} />
                </button>
              </div>
              <div className="wa-modal-content">
                <div className="wa-ps-modal-danger-box">
                  <strong>{tr('تحذير شديد:', 'Critical Warning:')}</strong>{' '}
                  {tr(
                    'سيتم مسح كافة الرسائل، المحادثات، المسودات، الذكريات، قواعد التعلم، وجلسة واتساب نهائيًا. لن تتمكن من استعادة أي بيانات.',
                    'All messages, conversations, drafts, customer memories, learning rules, and WhatsApp session keys will be permanently destroyed.'
                  )}
                </div>
                <label className="wa-ps-field">
                  <span>{tr('لتأكيد الإجراء، اكتب كلمة RESET أدناه:', 'To confirm, type RESET below:')}</span>
                  <input
                    type="text"
                    className="wa-ps-modal-confirm-input"
                    value={factoryConfirmText}
                    onChange={(e) => setFactoryConfirmText(e.target.value)}
                    placeholder="RESET"
                    autoFocus
                  />
                </label>
                <div className="wa-modal-actions" style={{ justifyContent: 'flex-end', marginTop: '20px' }}>
                  <button
                    type="button"
                    className="wa-ps-button wa-ps-button-quiet"
                    onClick={() => {
                      setShowFactoryConfirm(false);
                      setFactoryConfirmText('');
                    }}
                  >
                    {tr('إلغاء', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    className="wa-ps-button wa-ps-button-danger"
                    disabled={factoryConfirmText.trim().toUpperCase() !== 'RESET' || actionInProgress !== null}
                    onClick={() => void handleFactoryReset()}
                  >
                    <Trash2 size={16} />
                    {actionInProgress === 'all' ? tr('جارٍ الحذف...', 'Resetting...') : tr('تأكيد وحذف كل شيء', 'Confirm & reset everything')}
                  </button>
                </div>
              </div>
            </section>
          </div>
          </dialog>
        )}
      </section>
    </main>
  );
}
