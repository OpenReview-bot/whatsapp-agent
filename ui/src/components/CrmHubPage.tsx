import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowLeftRight, Clipboard, Download, KeyRound, Plus, RefreshCw, Search, Tag, ListChecks, Trash2, Upload, Webhook, Workflow, Zap } from 'lucide-react';
import { crmApi, type ContactChatDto, type ContactStage, type LastInteractionDto, type WebhookAlertDto, type WebhookDeliveryDto, type LabelSyncReconcileDto } from '../api/crm';
import { useLocale } from '../locale-context';
import { IdentityReviewPanel } from './IdentityReviewPanel';
import { ChatwootPanel } from './ChatwootPanel';
import { CrmCustomFieldsPanel } from './CrmCustomFieldsPanel';
import { TimeRulesPanel } from './TimeRulesPanel';
import { confirmDialog, confirmThen } from './confirm';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { buildAutomationAction, STAGES, type ActionType } from './crm-helpers';

type CrmTab = 'contacts' | 'labels' | 'customFields' | 'quickReplies' | 'automations' | 'developer';
const isCrmTab = (value: string): value is CrmTab =>
  value === 'contacts' || value === 'labels' || value === 'customFields' || value === 'quickReplies' || value === 'automations' || value === 'developer';

/** #502: sync conflict codes in owner language; the detail carries the name/chat involved. */
const LABEL_CONFLICT_LABELS: Record<string, { ar: string; en: string }> = {
  duplicate_label_name: { ar: 'يوجد ملصقان بنفس الاسم على الهاتف', en: 'Two phone labels share one name' },
  ambiguous_crm_tag: { ar: 'يوجد وسمان بنفس الاسم في CRM', en: 'Two CRM tags share one name' },
  rename_conflict_crm_wins: { ar: 'أُعيدت التسمية في الجهتين — اعتمد اسم CRM', en: 'Renamed on both sides — the CRM name won' },
  unknown_contact: { ar: 'محادثة غير معروفة في CRM', en: 'Chat unknown to the CRM' },
  unknown_label_membership: { ar: 'عضوية لملصق غير معروف', en: 'Membership for an unknown label' },
  invalid_label: { ar: 'ملصق غير صالح', en: 'Invalid label' },
  label_deleted_tag_kept: { ar: 'حُذف الملصق من الهاتف وبقي الوسم في CRM', en: 'Label deleted on the phone; the CRM tag was kept' },
};

const STAGE_LABELS: Record<ContactStage, { ar: string; en: string }> = {
  lead: { ar: 'عميل محتمل', en: 'Lead' },
  qualified: { ar: 'مؤهل', en: 'Qualified' },
  negotiation: { ar: 'تفاوض', en: 'Negotiation' },
  customer: { ar: 'عميل', en: 'Customer' },
  vip: { ar: 'VIP', en: 'VIP' },
  archived: { ar: 'مؤرشف', en: 'Archived' },
};
const AVAILABLE_SCOPES = ['contacts:read', 'contacts:read:dossier', 'contacts:write', 'conversations:read', 'messages:read', 'messages:send'];
/** #492 fallback mirror of the server catalog (used until the list loads); Arabic descriptions live here, names/descriptions come from the API when present. */
const EVENT_DESCRIPTIONS_AR: Record<string, string> = {
  'message.received': 'رسالة واردة جديدة من عميل',
  'message.sent': 'رسالة صادرة تم إرسالها',
  'contact.created': 'تم إنشاء جهة اتصال جديدة',
  'contact.stage_changed': 'تغيّرت مرحلة جهة اتصال',
  'contact.tagged': 'أُضيف وسم لجهة اتصال',
  'automation.triggered': 'تطابقت قاعدة أتمتة',
  'conversation.status_changed': 'تغيّرت حالة محادثة',
  'conversation.assigned': 'أُسندت محادثة',
  'conversation.reopened': 'أُعيد فتح محادثة',
  'connection.state_changed': 'تغيّرت حالة اتصال واتساب',
  'connection.qr_updated': 'رمز اقتران جديد جاهز',
  'message.receipt_updated': 'إيصال تسليم أو قراءة',
  'message.status_changed': 'تغيّرت حالة رسالة',
  'template.status_changed': 'تغيّرت حالة قالب أو جودته',
  'interactive.prompt_sent': 'أُرسل سؤال اختيارات تفاعلي',
  'interactive.selection_matched': 'طابق اختيار العميل سؤالًا حيًا',
  'interactive.selection_rejected': 'لم يطابق اختيار العميل سؤالًا حيًا',
  'presence.updated': 'تغيّر حضور جهة اتصال',
  'call.received': 'مكالمة واردة',
  'label.created': 'ظهر ملصق واتساب جديد',
  'label.updated': 'تغيّر ملصق واتساب (إعادة تسمية/لون/حذف)',
  'label.association_changed': 'أُضيف أو أُزيل ملصق من محادثة',
  'deal.at_risk': 'صفقة معرّضة للخطر',
  'deal.risk_resolved': 'زال خطر صفقة',
};
const FALLBACK_CATALOG = Object.keys(EVENT_DESCRIPTIONS_AR).map(name => ({ name, description: name }));

function formatDurationMinutes(ms?: number): string {
  if (ms === undefined) return '—';
  return ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60000)}m`;
}

function useCrmResource<T>(enabled: boolean, load: () => Promise<T>, revision: number) {
  const [result, setResult] = useState<{ load: () => Promise<T>; revision: number; data: T | null; error: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let ignore = false;
    void load().then(
      data => {
        if (!ignore) setResult({ load, revision, data, error: false });
        return null;
      },
      () => {
        if (!ignore) setResult({ load, revision, data: null, error: true });
        return null;
      },
    );
    return () => { ignore = true; };
  }, [enabled, load, revision]);
  const current = result?.load === load && result.revision === revision ? result : null;
  return { data: current?.data ?? null, loading: current === null, error: current?.error ?? false };
}

function Field({ label, children, hint, wide = false }: { label: string; children: ReactNode; hint?: string; wide?: boolean }) {
  return <label className={wide ? 'crm-field crm-field-wide' : 'crm-field'}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
function ResourceState({ loading, error, loadingText, onRetry }: { loading: boolean; error: boolean; loadingText: string; onRetry: () => void }) {
  const { tr } = useLocale();
  if (loading) return <output className="crm-state">{loadingText}</output>;
  if (error) return <div className="crm-state crm-error" role="alert"><p>{tr('تعذر تحميل البيانات. حاول مرة أخرى.', 'Could not load data. Try again.')}</p><button className="crm-button" type="button" onClick={onRetry}>{tr('إعادة المحاولة', 'Retry')}</button></div>;
  return null;
}
function StageOptions() {
  const { tr } = useLocale();
  return <>{STAGES.map(stage => <option key={stage} value={stage}>{tr(STAGE_LABELS[stage].ar, STAGE_LABELS[stage].en)}</option>)}</>;
}

export function CrmHubPage({ onClose }: { onClose: () => void }) {
  const { tr, direction } = useLocale();
  const [tab, setTab] = useState<CrmTab>('contacts');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const mutationLock = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stageFilter, setStageFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [tagInputs, setTagInputs] = useState<Record<string, string>>({});
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [identityReviewOpen, setIdentityReviewOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [qrTitle, setQrTitle] = useState('');
  const [qrShortcut, setQrShortcut] = useState('');
  const [qrContent, setQrContent] = useState('');
  const [autoName, setAutoName] = useState('');
  const [autoKeywords, setAutoKeywords] = useState('');
  const [autoActionType, setAutoActionType] = useState<ActionType>('add_tag');
  const [autoActionValue, setAutoActionValue] = useState('');
  const [dryRunText, setDryRunText] = useState('');
  const [dryRunResult, setDryRunResult] = useState<{ id: string; matched: boolean; actions: string[] } | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyScopes, setKeyScopes] = useState<string[]>(['contacts:read', 'messages:read']);
  const [revealedKey, setRevealedKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookEvents, setWebhookEvents] = useState<string[]>(['message.received', 'contact.stage_changed']);
  const [revealedSecret, setRevealedSecret] = useState('');
  const [activityOpen, setActivityOpen] = useState<string | null>(null);
  const [activity, setActivity] = useState<{ chats: ContactChatDto[]; lastInteraction: LastInteractionDto | null } | null>(null);
  const [deliveriesOpen, setDeliveriesOpen] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryDto[]>([]);
  const [editingEventsFor, setEditingEventsFor] = useState<string | null>(null);
  const [editedEvents, setEditedEvents] = useState<string[]>([]);
  const [testEventByWebhook, setTestEventByWebhook] = useState<Record<string, string>>({});
  const [labelRenameInputs, setLabelRenameInputs] = useState<Record<string, string>>({});
  const [reconcilePreview, setReconcilePreview] = useState<LabelSyncReconcileDto | null>(null);

  async function toggleActivity(chatId: string) {
    if (activityOpen === chatId) {
      setActivityOpen(null);
      return;
    }
    setActivityOpen(chatId);
    setActivity(null);
    try {
      const [chats, last] = await Promise.all([crmApi.getContactChats(chatId), crmApi.getLastInteraction(chatId)]);
      setActivity({ chats: chats.chats, lastInteraction: last.interaction });
    } catch {
      setActivity({ chats: [], lastInteraction: null });
      setError(tr('تعذر تحميل نشاط جهة الاتصال.', 'Could not load contact activity.'));
    }
  }

  async function toggleDeliveries(webhookId: string) {
    if (deliveriesOpen === webhookId) {
      setDeliveriesOpen(null);
      return;
    }
    setDeliveriesOpen(webhookId);
    try {
      setDeliveries((await crmApi.listWebhookDeliveries(webhookId)).deliveries);
    } catch {
      setDeliveries([]);
      setError(tr('تعذر تحميل سجل التسليمات.', 'Could not load deliveries.'));
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const loadContacts = useCallback(() => crmApi.listContacts({
    stage: stageFilter !== 'all' ? stageFilter : undefined,
    tag: tagFilter || undefined,
    search: debouncedSearch || undefined,
  }), [stageFilter, tagFilter, debouncedSearch]);
  const contacts = useCrmResource(tab === 'contacts', loadContacts, revision);
  const tags = useCrmResource(tab === 'contacts', crmApi.listTags, revision);
  const overview = useCrmResource(tab === 'contacts', crmApi.getOverview, revision);
  const quickReplies = useCrmResource(tab === 'quickReplies', crmApi.listQuickReplies, revision);
  const automations = useCrmResource(tab === 'automations', crmApi.listAutomations, revision);
  const labelStatus = useCrmResource(tab === 'labels', crmApi.getLabelSyncStatus, revision);
  const apiKeys = useCrmResource(tab === 'developer', crmApi.listApiKeys, revision);
  const webhooks = useCrmResource(tab === 'developer', crmApi.listWebhooks, revision);
  const webhookAlerts = useCrmResource(tab === 'developer', crmApi.listWebhookAlerts, revision);
  const eventCatalog = webhooks.data?.catalog?.length ? webhooks.data.catalog : FALLBACK_CATALOG;
  const refresh = () => setRevision(value => value + 1);

  // #453: webhook alerts arrive live over SSE; refetch so the panel and
  // endpoint pause states reconcile from the authoritative API.
  const [alertsNowMs, setAlertsNowMs] = useState(0);
  useEffect(() => {
    if (tab !== 'developer') return undefined;
    const firstTick = setTimeout(() => setAlertsNowMs(Date.now()), 0);
    const ticker = setInterval(() => setAlertsNowMs(Date.now()), 60_000);
    if (typeof EventSource === 'undefined') {
      return () => {
        clearTimeout(firstTick);
        clearInterval(ticker);
      };
    }
    const events = new EventSource('/api/events');
    const onAlertEvent = () => setRevision(value => value + 1);
    events.addEventListener('crm_webhook_alert', onAlertEvent);
    events.addEventListener('crm_webhook_alert_resolved', onAlertEvent);
    // #213: missed alert transitions can no longer be replayed; reload them.
    events.addEventListener('resync_required', onAlertEvent);
    return () => {
      clearTimeout(firstTick);
      clearInterval(ticker);
      events.close();
    };
  }, [tab]);

  const alertEndpointUrl = (alert: WebhookAlertDto) =>
    webhooks.data?.webhooks.find(webhook => webhook.id === alert.endpointId)?.url ?? alert.endpointId;
  const activeAlerts = (webhookAlerts.data?.alerts ?? []).filter(alert => !alert.resolvedAt);
  const resolvedAlerts = (webhookAlerts.data?.alerts ?? []).filter(alert => alert.resolvedAt).slice(0, 5);

  async function runAction(action: () => Promise<void>, failure: string, reload = true) {
    if (mutationLock.current) return;
    mutationLock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      if (reload) refresh();
    } catch {
      setError(failure);
    } finally {
      mutationLock.current = false;
      setBusy(false);
    }
  }

  function confirmAction(title: string, action: () => Promise<void>, failure: string, confirmLabel = tr('حذف', 'Delete')) {
    if (mutationLock.current) return;
    confirmThen({ title, confirmLabel, tone: 'danger' }, () => { if (!mutationLock.current) void runAction(action, failure); });
  }
  function addTag(chatId: string) {
    const value = (tagInputs[chatId] ?? '').trim();
    if (!value) return;
    void runAction(async () => {
      await crmApi.addContactTag(chatId, value);
      setTagInputs(prev => ({ ...prev, [chatId]: '' }));
    }, tr('فشل إضافة الوسم.', 'Failed to add tag.'));
  }
  function importCsv(event: FormEvent) {
    event.preventDefault();
    if (!csvText.trim()) return;
    void runAction(async () => {
      const result = await crmApi.importContactsCsv(csvText);
      const possibleDuplicates = result.possibleDuplicates ?? [];
      const duplicateCount = possibleDuplicates.length || (result.duplicates?.length ?? 0);
      const duplicateSummary = possibleDuplicates.length > 0
        ? ` (${possibleDuplicates.slice(0, 3).map((d) => `${d.phone ?? d.chatId} -> ${d.existingChatId}`).join(', ')}${possibleDuplicates.length > 3 ? ', ...' : ''})`
        : '';
      setNotice(tr(
        `تم استيراد ${result.imported} جهة اتصال، وتخطي ${result.skipped} صف غير صالح و${duplicateCount} صف مكرر محتمل${duplicateSummary}.`,
        `Imported ${result.imported} contacts; skipped ${result.skipped} invalid and ${duplicateCount} possible duplicate rows${duplicateSummary}.`,
      ));
      setCsvImportOpen(false);
      setCsvText('');
    }, tr('فشل استيراد CSV. تحقق من الملف.', 'CSV import failed. Check the file.'));
  }
  function createQuickReply(event: FormEvent) {
    event.preventDefault();
    if (!qrTitle.trim() || !qrContent.trim()) return;
    void runAction(async () => {
      await crmApi.createQuickReply({ title: qrTitle.trim(), contentText: qrContent.trim(), shortcut: qrShortcut.trim() || undefined });
      setQrTitle(''); setQrShortcut(''); setQrContent('');
      setNotice(tr('تم حفظ الرد السريع.', 'Quick reply saved.'));
    }, tr('فشل حفظ الرد السريع.', 'Failed to save quick reply.'));
  }
  const keywords = autoKeywords.split(/[,،]/).map(value => value.trim()).filter(Boolean);
  const automationAction = buildAutomationAction(autoActionType, autoActionValue);
  async function createAutomation(event: FormEvent) {
    event.preventDefault();
    if (!autoName.trim() || !keywords.length || !automationAction) return;
    if (automationAction.type === 'send_text' && !(await confirmDialog({ title: tr('إنشاء قاعدة ترسل ردودًا تلقائية؟', 'Create an auto-reply rule?'), description: tr('سترسل القاعدة ردودًا تلقائية للعملاء عند التطابق.', 'This rule will send automatic replies to customers when matched.'), confirmLabel: tr('إنشاء القاعدة', 'Create rule'), tone: 'danger' }))) return;
    void runAction(async () => {
      await crmApi.createAutomation({ name: autoName.trim(), trigger: { type: 'keyword_contains', keywords }, actions: [automationAction] });
      setAutoName(''); setAutoKeywords(''); setAutoActionValue('');
      setNotice(tr('تم إنشاء القاعدة.', 'Automation created.'));
    }, tr('فشل إنشاء القاعدة.', 'Failed to create automation.'));
  }
  function dryRun(id: string) {
    if (!dryRunText.trim()) return;
    setDryRunResult(null);
    void runAction(async () => {
      const result = await crmApi.testAutomation(id, dryRunText.trim());
      setDryRunResult({ id, matched: result.matched, actions: result.actions.map(action => action.type) });
    }, tr('تعذر اختبار القاعدة.', 'Could not test rule.'), false);
  }
  function createKey(event: FormEvent) {
    event.preventDefault();
    if (!keyName.trim() || !keyScopes.length || revealedKey) return;
    void runAction(async () => {
      const result = await crmApi.createApiKey(keyName.trim(), keyScopes);
      setRevealedKey(result.plaintextKey); setKeyName('');
    }, tr('فشل إنشاء المفتاح.', 'Failed to create API key.'));
  }
  function createWebhook(event: FormEvent) {
    event.preventDefault();
    if (!webhookUrl.trim() || !webhookEvents.length || revealedSecret) return;
    void runAction(async () => {
      const result = await crmApi.createWebhook(webhookUrl.trim(), webhookEvents);
      setRevealedSecret(result.secret); setWebhookUrl('');
    }, tr('فشل تسجيل الويب هوك. تحقق من الرابط.', 'Failed to register webhook. Check the URL.'));
  }
  function copySecret(value: string) {
    void runAction(async () => {
      await navigator.clipboard.writeText(value);
      setNotice(tr('تم النسخ.', 'Copied to clipboard.'));
    }, tr('تعذر النسخ. تحقق من إذن الحافظة ثم أعد المحاولة.', 'Copy failed. Check clipboard permission and try again.'), false);
  }

  const loading = tab === 'contacts' ? contacts.loading : tab === 'labels' ? labelStatus.loading : tab === 'quickReplies' ? quickReplies.loading : tab === 'automations' ? automations.loading : apiKeys.loading || webhooks.loading;
  const searching = search.trim() !== debouncedSearch;
  const filtered = stageFilter !== 'all' || !!tagFilter || !!search.trim();
  const tabItems = [
    { value: 'contacts', label: tr('جهات الاتصال', 'Contacts & Pipeline'), icon: Tag },
    { value: 'labels', label: tr('مزامنة الملصقات', 'Label sync'), icon: ArrowLeftRight },
    { value: 'customFields', label: tr('حقول مخصصة', 'Custom Fields'), icon: ListChecks },
    { value: 'quickReplies', label: tr('الردود السريعة', 'Quick Replies'), icon: Zap },
    { value: 'automations', label: tr('الأتمتة', 'Automations'), icon: Workflow },
    { value: 'developer', label: tr('مفاتيح API والويب هوك', 'API & Webhooks'), icon: KeyRound },
  ] as const;
  const credential = (value: string, dismiss: () => void) => value && (
    <div className="crm-credential">
      <div><strong>{tr('انسخ بيانات الاعتماد الآن', 'Copy your credential now')}</strong><p>{tr('لن تتمكن من استرجاعها بعد الإغلاق.', 'It cannot be retrieved after dismissal.')}</p></div>
      <code aria-hidden="true">••••••••••••••••</code>
      <div className="crm-actions"><button type="button" className="crm-button" disabled={busy} onClick={() => copySecret(value)}><Clipboard size={15}/>{tr('نسخ', 'Copy')}</button><button type="button" className="crm-button" disabled={busy} onClick={() => { confirmThen({ title: tr('هل حفظت بيانات الاعتماد؟', 'Have you saved this credential?'), description: tr('لن تتمكن من عرضها مرة أخرى بعد الإغلاق.', 'You will not be able to see it again after dismissing.'), confirmLabel: tr('نعم، إغلاق', 'Yes, dismiss'), tone: 'danger' }, () => { dismiss(); }); }}>{tr('إغلاق', 'Dismiss')}</button></div>
    </div>
  );

  return (
    <section className="crm-page" aria-label={tr('مركز إدارة علاقات العملاء', 'CRM Hub')} dir={direction}>
      <header className="crm-header">
        <div className="crm-title"><button type="button" className="crm-icon-button crm-back" onClick={onClose} aria-label={tr('العودة للدردشات', 'Back to chats')}><ArrowLeft size={20}/></button><div><h1>{tr('إدارة علاقات العملاء', 'CRM')}</h1><p>{tr('إدارة جهات الاتصال والردود وقواعد الأتمتة والتكاملات.', 'Manage contacts, replies, automation and integrations.')}</p></div></div>
        <button type="button" className="crm-button" onClick={refresh} disabled={loading || busy}><RefreshCw size={16}/>{tr('تحديث', 'Refresh')}</button>
      </header>
      <Tabs value={tab} dir={direction} onValueChange={value => { if (isCrmTab(value)) { setTab(value); setError(''); setNotice(''); } }}>
        <TabsList className="crm-tabs" aria-label={tr('أقسام إدارة العملاء', 'CRM sections')}>
          {tabItems.map(({ value, label, icon: Icon }) => <TabsTrigger key={value} value={value} className="crm-tab"><Icon size={16}/>{label}</TabsTrigger>)}
        </TabsList>
        {error && <div className="crm-feedback crm-error" role="alert">{error}</div>}
        {notice && <output className="crm-feedback">{notice}</output>}

        <TabsContent value="contacts" className="crm-panel">
          <div className="crm-section-heading"><div><h2>{tr('جهات الاتصال', 'Contacts')}</h2><p>{overview.data ? tr(`${overview.data.overview.totalContacts} جهة اتصال إجمالًا`, `${overview.data.overview.totalContacts} total contacts`) : tr('متابعة مراحل العملاء والوسوم.', 'Track customer stages and tags.')}</p></div><div className="crm-actions"><a className="crm-button" href={crmApi.exportContactsCsvUrl()}><Download size={16}/>{tr('تصدير الكل', 'Export all')}</a><button type="button" className="crm-button crm-primary" onClick={() => setCsvImportOpen(value => !value)} aria-expanded={csvImportOpen} aria-controls="crm-csv-import"><Upload size={16}/>{tr('استيراد CSV', 'Import CSV')}</button></div></div>
          {overview.data?.overview.conversations && (() => {
            const c = overview.data.overview.conversations;
            return <output className="crm-state">{tr(
              `المحادثات: ${c.statusCounts.open} مفتوحة · ${c.statusCounts.pending} معلّقة · ${c.statusCounts.resolved} مقفولة · ${c.awaitingFirstResponse} بانتظار أول رد · وسيط أول رد ${formatDurationMinutes(c.firstResponse.medianMs)}`,
              `Conversations: ${c.statusCounts.open} open · ${c.statusCounts.pending} pending · ${c.statusCounts.resolved} resolved · ${c.awaitingFirstResponse} awaiting first response · median first response ${formatDurationMinutes(c.firstResponse.medianMs)}`,
            )}</output>;
          })()}
          <div className="crm-actions">
            <button type="button" className="crm-button" aria-expanded={identityReviewOpen} aria-controls={identityReviewOpen ? 'crm-identity-review' : undefined} onClick={() => setIdentityReviewOpen((open) => !open)}>
              {identityReviewOpen ? tr('إخفاء مراجعة التكرار', 'Hide duplicate review') : tr('مراجعة جهات الاتصال المحتمل تكرارها', 'Review possible duplicates')}
            </button>
          </div>
          {identityReviewOpen && <IdentityReviewPanel id="crm-identity-review" />}
          {csvImportOpen && <form id="crm-csv-import" className="crm-form" onSubmit={importCsv}><h3>{tr('استيراد جهات الاتصال', 'Import contacts')}</h3><fieldset disabled={busy}><Field wide label={tr('محتوى CSV', 'CSV content')} hint={tr('الأعمدة: رقم الهاتف، الاسم، المرحلة، الوسوم.', 'Columns: phone, name, stage, tags.')}><textarea rows={5} dir="ltr" value={csvText} onChange={e => setCsvText(e.target.value)} placeholder="phone,name,stage,tags" className="crm-mono" required/></Field><div className="crm-actions"><button type="submit" className="crm-button crm-primary" disabled={!csvText.trim()}>{tr('تنفيذ الاستيراد', 'Import contacts')}</button><button type="button" className="crm-button" onClick={() => { setCsvImportOpen(false); setCsvText(''); }}>{tr('إلغاء', 'Cancel')}</button></div></fieldset></form>}
          <div className="crm-filters">
            <Field label={tr('بحث في جهات الاتصال', 'Search contacts')}><div className="crm-search"><Search size={16}/><input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={tr('الاسم أو الرقم', 'Name or phone')}/></div></Field>
            <Field label={tr('المرحلة', 'Stage')}><select value={stageFilter} onChange={e => setStageFilter(e.target.value)}><option value="all">{tr('كل المراحل', 'All stages')}</option><StageOptions/></select></Field>
            <Field label={tr('الوسم', 'Tag')}><select value={tagFilter} disabled={tags.loading || tags.error} onChange={e => setTagFilter(e.target.value)}><option value="">{tr('كل الوسوم', 'All tags')}</option>{tags.data?.tags.map(tag => <option key={tag.id} value={tag.name}>{tag.name}</option>)}</select></Field>
            {filtered && <button type="button" className="crm-button" onClick={() => { setSearch(''); setDebouncedSearch(''); setStageFilter('all'); setTagFilter(''); }}>{tr('مسح الفلاتر', 'Clear filters')}</button>}
          </div>
          {tags.error && <ResourceState loading={false} error loadingText="" onRetry={refresh}/>}
          <ResourceState loading={searching || contacts.loading} error={contacts.error} loadingText={tr('جارٍ تحميل جهات الاتصال…', 'Loading contacts…')} onRetry={refresh}/>
          {!searching && contacts.data && <div className="crm-list">
            <div className="crm-list-header"><span>{tr('جهة الاتصال', 'Contact')}</span><span>{tr('الوسوم', 'Tags')}</span><span>{tr('المرحلة', 'Stage')}</span></div>
            {contacts.data.contacts.length === 0 ? <p className="crm-state">{filtered ? tr('لا توجد نتائج مطابقة. جرّب تغيير الفلاتر.', 'No matching contacts. Try changing your filters.') : tr('لا توجد جهات اتصال بعد.', 'No contacts yet.')}</p> : contacts.data.contacts.map(contact => <div key={contact.chatId}><div className="crm-contact-row">
              <div className="crm-contact-name"><strong dir="auto">{contact.name || contact.phone || contact.chatId}</strong><small><bdi>{contact.phone ?? contact.chatId}</bdi></small>{contact.origin && <small>{tr('المصدر', 'Origin')}: {contact.origin.platform}{contact.origin.campaign ? <> · <span dir="auto">{contact.origin.campaign}</span></> : ''}{contact.origin.source ? <> · <span dir="auto">{contact.origin.source}</span></> : ''}</small>}<button type="button" className="crm-button" aria-expanded={activityOpen === contact.chatId} aria-controls={activityOpen === contact.chatId ? `crm-activity-${contact.chatId}` : undefined} onClick={() => { void toggleActivity(contact.chatId); }}>{activityOpen === contact.chatId ? tr('إخفاء نشاط المجموعات', 'Hide group activity') : tr('نشاط المجموعات وآخر تفاعل', 'Group activity & last interaction')}</button></div>
              <div className="crm-contact-tags"><div className="crm-tags">{contact.tags.map(tag => <span key={tag} className="crm-tag" dir="auto">{tag}</span>)}</div><form className="crm-tag-form" onSubmit={e => { e.preventDefault(); addTag(contact.chatId); }}><input aria-label={tr(`وسم لـ ${contact.name}`, `Tag for ${contact.name}`)} type="text" value={tagInputs[contact.chatId] ?? ''} onChange={e => setTagInputs(prev => ({ ...prev, [contact.chatId]: e.target.value }))} placeholder={tr('إضافة وسم', 'Add tag')} disabled={busy}/><button type="submit" className="crm-icon-button" aria-label={tr(`إضافة وسم لـ ${contact.name}`, `Add tag for ${contact.name}`)} disabled={busy || !(tagInputs[contact.chatId] ?? '').trim()}><Plus size={17}/></button></form></div>
              <Field label={tr('المرحلة', 'Stage')}><select aria-label={tr(`مرحلة ${contact.name}`, `Stage for ${contact.name}`)} value={contact.stage ?? ''} disabled={busy} onChange={e => { const stage = STAGES.find(value => value === e.target.value); if (stage) void runAction(async () => { await crmApi.updateContactStage(contact.chatId, stage); }, tr('فشل تحديث المرحلة.', 'Failed to update stage.')); }}><option value="" disabled>{tr('غير مصنف', 'Unclassified')}</option><StageOptions/></select></Field>
            </div>
            {activityOpen === contact.chatId && <div className="crm-activity" id={`crm-activity-${contact.chatId}`}>
              {activity === null ? <output className="crm-state">{tr('جارٍ تحميل النشاط…', 'Loading activity…')}</output> : <>
                {activity.lastInteraction ? <p className="crm-state">{tr(`آخر تفاعل: ${activity.lastInteraction.direction === 'inbound' ? 'وارد' : 'صادر'} في ${activity.lastInteraction.chatName} · ${new Date(activity.lastInteraction.timestamp).toLocaleString()}`, `Last interaction: ${activity.lastInteraction.direction} in ${activity.lastInteraction.chatName} · ${new Date(activity.lastInteraction.timestamp).toLocaleString()}`)}<br/><bdi>{activity.lastInteraction.text}</bdi></p> : <p className="crm-state">{tr('لا يوجد تفاعل مسجل بعد.', 'No recorded interaction yet.')}</p>}
                {activity.chats.filter(chat => chat.isGroup).length === 0 ? <p className="crm-state">{tr('لا نشاط في مجموعات.', 'No group activity.')}</p> : activity.chats.filter(chat => chat.isGroup).map(chat => <div className="crm-record" key={chat.chatId}><div className="crm-record-text"><strong dir="auto">{chat.name}</strong><p>{tr(`${chat.contactMessageCount} رسالة · ${chat.unreadCount} غير مقروءة`, `${chat.contactMessageCount} messages · ${chat.unreadCount} unread`)}</p>{chat.lastMessage && <small><bdi>{chat.lastMessage.text}</bdi></small>}</div></div>)}
              </>}
            </div>}
            </div>)}
            <div className="crm-list-footer">{tr(`${contacts.data.contacts.length} نتيجة`, `${contacts.data.contacts.length} results`)}</div>
          </div>}
        </TabsContent>

        <TabsContent value="labels" className="crm-panel">
          <div className="crm-section-heading"><div><h2>{tr('مزامنة ملصقات واتساب والوسوم', 'WhatsApp label & tag sync')}</h2><p>{tr('ملصقات الهاتف ووسوم CRM وجهان لنفس التصنيف: عند إعادة التسمية يفوز اسم CRM، والإضافات تتحد ولا تُحذف تلقائيًا.', 'Phone labels and CRM tags are two views of one classification: the CRM name wins renames, and additions union instead of deleting.')}</p></div>{labelStatus.data?.supported && <div className="crm-actions"><button type="button" className="crm-button" disabled={busy || !labelStatus.data.hydrated} onClick={() => void runAction(async () => { setReconcilePreview(await crmApi.reconcileLabels(true)); }, tr('تعذرت المعاينة.', 'Preview failed.'), false)}>{tr('معاينة المزامنة', 'Preview sync')}</button><button type="button" className="crm-button crm-primary" disabled={busy || !labelStatus.data.hydrated} onClick={() => void runAction(async () => { const result = await crmApi.reconcileLabels(false); setReconcilePreview(result); setNotice(tr('اكتملت المزامنة.', 'Sync complete.')); }, tr('تعذرت المزامنة.', 'Sync failed.'))}>{tr('مزامنة الآن', 'Sync now')}</button></div>}</div>
          <ResourceState {...labelStatus} loadingText={tr('جارٍ تحميل حالة المزامنة…', 'Loading sync status…')} onRetry={refresh}/>
          {labelStatus.data && !labelStatus.data.supported && <p className="crm-state" role="alert">{tr('ملصقات واتساب غير متاحة على هذا النقل؛ تبقى وسوم CRM محلية.', 'WhatsApp labels are unavailable on this transport; CRM tags stay local.')}</p>}
          {labelStatus.data?.supported && !labelStatus.data.hydrated && <p className="crm-state">{tr('بانتظار اتصال واتساب: تصل الملصقات مع أول مزامنة بعد الاتصال.', 'Waiting for the WhatsApp connection: labels arrive with the first sync after connecting.')}</p>}
          {labelStatus.data?.supported && labelStatus.data.hydrated && <>
            {labelStatus.data.lastReconcile && <output className="crm-state">{tr(
              `آخر مزامنة: ${labelStatus.data.lastReconcile.tagsCreated} وسوم جديدة · ${labelStatus.data.lastReconcile.labelsCreated} ملصقات جديدة · ${labelStatus.data.lastReconcile.labelsRenamed} إعادة تسمية · ${labelStatus.data.lastReconcile.associationsAdded} ارتباطات · ${labelStatus.data.lastReconcile.conflictCount} تعارضات`,
              `Last sync: ${labelStatus.data.lastReconcile.tagsCreated} tags created · ${labelStatus.data.lastReconcile.labelsCreated} labels created · ${labelStatus.data.lastReconcile.labelsRenamed} renames · ${labelStatus.data.lastReconcile.associationsAdded} associations · ${labelStatus.data.lastReconcile.conflictCount} conflicts`,
            )}</output>}
            {labelStatus.data.lastError && <p className="crm-state crm-error" role="alert">{tr('آخر خطأ مزامنة:', 'Last sync error:')} <bdi>{labelStatus.data.lastError}</bdi></p>}
            {reconcilePreview && <output className="crm-dry-result">{reconcilePreview.dryRun ? tr('معاينة (بدون كتابة): ', 'Preview (nothing written): ') : tr('نتيجة المزامنة: ', 'Sync result: ')}{tr(
              `${reconcilePreview.pull?.tagsCreated ?? 0} وسوم ستُنشأ · ${reconcilePreview.push?.labelsCreated ?? 0} ملصقات ستُنشأ · ${reconcilePreview.push?.labelsRenamed ?? 0} إعادة تسمية · ${(reconcilePreview.pull?.associationsAdded ?? 0) + (reconcilePreview.push?.associationsAdded ?? 0)} ارتباطات · ${reconcilePreview.conflicts.length} تعارضات`,
              `${reconcilePreview.pull?.tagsCreated ?? 0} tags to create · ${reconcilePreview.push?.labelsCreated ?? 0} labels to create · ${reconcilePreview.push?.labelsRenamed ?? 0} renames · ${(reconcilePreview.pull?.associationsAdded ?? 0) + (reconcilePreview.push?.associationsAdded ?? 0)} associations · ${reconcilePreview.conflicts.length} conflicts`,
            )}</output>}
            <div className="crm-list">
              {labelStatus.data.labels.length === 0 ? <p className="crm-state">{tr('لا توجد ملصقات على الهاتف بعد. أنشئ ملصقًا في واتساب أو وسمًا هنا وستتم مزامنته.', 'No phone labels yet. Create a label in WhatsApp or a tag here and it will sync.')}</p> : labelStatus.data.labels.map(label => <div className="crm-record" key={label.labelId}>
                <div className="crm-record-text">
                  <strong dir="auto">{label.color && <span className="crm-tag" aria-hidden="true" style={{ background: label.color }} />} {label.name}</strong>
                  <p>{label.tagName ? <>{tr('الوسم المرتبط:', 'Linked tag:')} <span className="crm-tag" dir="auto">{label.tagName}</span></> : tr('غير مرتبط بوسم بعد', 'Not linked to a tag yet')} · {tr(`${label.memberCount} محادثة`, `${label.memberCount} chats`)}</p>
                </div>
                {label.tagId && <form className="crm-tag-form" onSubmit={e => { e.preventDefault(); const value = (labelRenameInputs[label.labelId] ?? '').trim(); const tagId = label.tagId; if (!value || !tagId) return; void runAction(async () => { await crmApi.renameTag(tagId, value); setLabelRenameInputs(prev => ({ ...prev, [label.labelId]: '' })); setNotice(tr('أُعيدت التسمية وستتبعها الملصقات.', 'Renamed; the label will follow.')); }, tr('تعذرت إعادة التسمية.', 'Rename failed.')); }}>
                  <input aria-label={tr(`إعادة تسمية ${label.name}`, `Rename ${label.name}`)} type="text" value={labelRenameInputs[label.labelId] ?? ''} onChange={e => setLabelRenameInputs(prev => ({ ...prev, [label.labelId]: e.target.value }))} placeholder={tr('اسم جديد', 'New name')} disabled={busy}/>
                  <button type="submit" className="crm-button" disabled={busy || !(labelRenameInputs[label.labelId] ?? '').trim()}>{tr('إعادة تسمية', 'Rename')}</button>
                </form>}
              </div>)}
            </div>
            {labelStatus.data.recentConflicts.length > 0 && <div className="crm-list">
              <div className="crm-list-header"><span>{tr('تعارضات تحتاج انتباهك', 'Conflicts needing your attention')}</span></div>
              {labelStatus.data.recentConflicts.map(conflict => <div className="crm-record" key={`${conflict.code}-${conflict.at}-${conflict.detail}`}><div className="crm-record-text"><p>{tr(LABEL_CONFLICT_LABELS[conflict.code]?.ar ?? conflict.code, LABEL_CONFLICT_LABELS[conflict.code]?.en ?? conflict.code)}: <bdi>{conflict.detail}</bdi></p></div></div>)}
            </div>}
          </>}
        </TabsContent>

        <TabsContent value="customFields" className="crm-panel">
          <CrmCustomFieldsPanel />
          <TimeRulesPanel />
        </TabsContent>

        <TabsContent value="quickReplies" className="crm-panel">
          <div className="crm-section-heading"><div><h2>{tr('الردود السريعة', 'Quick replies')}</h2><p>{tr('احفظ النصوص المتكررة لإعادة استخدامها أثناء المحادثات.', 'Save reusable messages for customer conversations.')}</p></div>{quickReplies.data && <span className="crm-count">{quickReplies.data.quickReplies.length}</span>}</div>
          <form className="crm-form" onSubmit={createQuickReply}><h3>{tr('رد سريع جديد', 'New quick reply')}</h3><fieldset disabled={busy || quickReplies.loading || quickReplies.error}><div className="crm-form-grid"><Field label={tr('العنوان', 'Title')}><input value={qrTitle} onChange={e => setQrTitle(e.target.value)} required placeholder={tr('مثال: الأسعار', 'e.g. Pricing')}/></Field><Field label={tr('اختصار (اختياري)', 'Shortcut (optional)')}><input dir="ltr" value={qrShortcut} onChange={e => setQrShortcut(e.target.value)} placeholder="/price"/></Field><Field wide label={tr('نص الرسالة', 'Message text')} hint={tr('يدعم {{name}} و {{phone}} و {{stage}}.', 'Supports {{name}}, {{phone}} and {{stage}}.')}><textarea value={qrContent} onChange={e => setQrContent(e.target.value)} rows={4} dir="auto" required/></Field></div><button type="submit" className="crm-button crm-primary" disabled={!qrTitle.trim() || !qrContent.trim()}><Plus size={16}/>{tr('حفظ الرد السريع', 'Save quick reply')}</button></fieldset></form>
          <ResourceState {...quickReplies} loadingText={tr('جارٍ تحميل الردود…', 'Loading quick replies…')} onRetry={refresh}/>
          {quickReplies.data && <div className="crm-list">{quickReplies.data.quickReplies.length === 0 ? <p className="crm-state">{tr('لا توجد ردود سريعة بعد. أضف ردك الأول.', 'No quick replies yet. Create your first reply above.')}</p> : quickReplies.data.quickReplies.map(reply => <div className="crm-record" key={reply.id}><div className="crm-record-text"><strong dir="auto">{reply.title}</strong>{reply.shortcut && <code dir="ltr">{reply.shortcut}</code>}<p dir="auto">{reply.contentText}</p><small>{tr(`تم الاستخدام ${reply.usageCount} مرة`, `Used ${reply.usageCount} times`)}</small></div><button type="button" className="crm-icon-button crm-danger" disabled={busy} aria-label={tr(`حذف ${reply.title}`, `Delete ${reply.title}`)} onClick={() => confirmAction(tr('حذف هذا الرد السريع؟', 'Delete this quick reply?'), async () => { if (!(await crmApi.deleteQuickReply(reply.id)).deleted) throw new Error('not deleted'); }, tr('تعذر حذف الرد.', 'Could not delete quick reply.'))}><Trash2 size={17}/></button></div>)}</div>}
        </TabsContent>

        <TabsContent value="automations" className="crm-panel">
          <div className="crm-section-heading"><div><h2>{tr('قواعد الأتمتة', 'Automation rules')}</h2><p>{tr('حدد الكلمات المفتاحية والإجراء المناسب، واختبر القواعد قبل استخدامها.', 'Define keyword triggers and actions, and test your rules.')}</p></div>{automations.data && <span className="crm-count">{automations.data.automations.filter(rule => rule.enabled).length} {tr('نشطة', 'active')}</span>}</div>
          <form className="crm-form" onSubmit={createAutomation}><h3>{tr('قاعدة جديدة', 'New rule')}</h3><fieldset disabled={busy || automations.loading || automations.error}><div className="crm-form-grid"><Field label={tr('اسم القاعدة', 'Rule name')}><input value={autoName} onChange={e => setAutoName(e.target.value)} required/></Field><Field label={tr('الكلمات المفتاحية', 'Keywords')} hint={tr('افصل الكلمات بفاصلة.', 'Separate keywords with commas.')}><input value={autoKeywords} onChange={e => setAutoKeywords(e.target.value)} placeholder={tr('سعر، حجز', 'price, quote')} required/></Field><Field label={tr('الإجراء', 'Action')}><select value={autoActionType} onChange={e => { const value = e.target.value; if (value === 'send_text' || value === 'add_tag' || value === 'set_stage') { setAutoActionType(value); setAutoActionValue(''); } }}><option value="add_tag">{tr('إضافة وسم', 'Add tag')}</option><option value="set_stage">{tr('تغيير المرحلة', 'Set stage')}</option><option value="send_text">{tr('إرسال رد نصي', 'Send text reply')}</option></select></Field><Field label={autoActionType === 'set_stage' ? tr('المرحلة الجديدة', 'New stage') : autoActionType === 'add_tag' ? tr('اسم الوسم', 'Tag name') : tr('نص الرد', 'Reply text')} wide={autoActionType === 'send_text'}>{autoActionType === 'set_stage' ? <select value={autoActionValue} onChange={e => setAutoActionValue(e.target.value)} required><option value="">{tr('اختر مرحلة', 'Choose a stage')}</option><StageOptions/></select> : autoActionType === 'send_text' ? <textarea rows={3} value={autoActionValue} onChange={e => setAutoActionValue(e.target.value)} required dir="auto"/> : <input value={autoActionValue} onChange={e => setAutoActionValue(e.target.value)} required/>}</Field></div><button type="submit" className="crm-button crm-primary" disabled={!autoName.trim() || !keywords.length || !automationAction}><Plus size={16}/>{tr('إنشاء قاعدة نشطة', 'Create active rule')}</button></fieldset></form>
          <ResourceState {...automations} loadingText={tr('جارٍ تحميل القواعد…', 'Loading automation rules…')} onRetry={refresh}/>
          {automations.data && <div className="crm-list">{automations.data.automations.length === 0 ? <p className="crm-state">{tr('لا توجد قواعد أتمتة بعد.', 'No automation rules yet.')}</p> : <><div className="crm-test-area"><Field label={tr('رسالة اختبار', 'Test message')} hint={tr('الاختبار لا يرسل رسائل أو ينفذ الإجراءات.', 'Dry runs do not send messages or execute actions.')}><input value={dryRunText} onChange={e => { setDryRunText(e.target.value); setDryRunResult(null); }} disabled={busy}/></Field></div>{automations.data.automations.map(rule => <div className="crm-record" key={rule.id}><div className="crm-record-text"><strong dir="auto">{rule.name}</strong><span className="crm-tag" data-enabled={rule.enabled}>{rule.enabled ? tr('نشطة', 'Enabled') : tr('متوقفة', 'Disabled')}</span><p><bdi>{rule.trigger.type}</bdi> · <bdi>{rule.actions.map(action => action.type).join(', ')}</bdi></p><small>{tr(`${rule.runCount} تشغيل`, `${rule.runCount} runs`)}</small>{dryRunResult?.id === rule.id && <output className="crm-dry-result">{dryRunResult.matched ? tr(`تطابق: ${dryRunResult.actions.join(', ')}`, `Matched: ${dryRunResult.actions.join(', ')}`) : tr('لا يوجد تطابق.', 'No match.')}</output>}</div><div className="crm-actions"><button type="button" className="crm-button" disabled={busy || !dryRunText.trim()} onClick={() => dryRun(rule.id)}>{tr('اختبار', 'Test')}</button><button type="button" className="crm-button" disabled={busy} onClick={() => void runAction(async () => { await crmApi.toggleAutomation(rule.id, !rule.enabled); }, tr('تعذر تحديث القاعدة.', 'Could not update rule.'))}>{rule.enabled ? tr('إيقاف', 'Disable') : tr('تفعيل', 'Enable')}</button><button type="button" className="crm-icon-button crm-danger" disabled={busy} aria-label={tr(`حذف ${rule.name}`, `Delete ${rule.name}`)} onClick={() => confirmAction(tr('حذف قاعدة الأتمتة؟', 'Delete this automation?'), async () => { if (!(await crmApi.deleteAutomation(rule.id)).deleted) throw new Error('not deleted'); }, tr('تعذر حذف القاعدة.', 'Could not delete rule.'))}><Trash2 size={17}/></button></div></div>)}</>}</div>}
        </TabsContent>

        <TabsContent value="developer" className="crm-panel">
          <div className="crm-section-heading"><div><h2>{tr('التكاملات', 'Integrations')}</h2><p>{tr('إدارة صلاحيات API وإشعارات الويب هوك.', 'Manage API access and outbound webhook events.')}</p></div></div>
          <section className="crm-integration"><div className="crm-section-heading"><div><h3>{tr('مفاتيح API المحدودة', 'Scoped API keys')}</h3><p><code dir="ltr">/api/v1</code> · {apiKeys.data ? tr(`${apiKeys.data.apiKeys.filter(key => !key.revokedAt).length} نشطة`, `${apiKeys.data.apiKeys.filter(key => !key.revokedAt).length} active`) : tr('حدد صلاحيات كل تكامل.', 'Choose permissions for each integration.')}</p></div></div>
            {credential(revealedKey, () => setRevealedKey(''))}
            <form className="crm-form" onSubmit={createKey}><fieldset disabled={busy || apiKeys.loading || apiKeys.error || !!revealedKey}><Field label={tr('اسم التكامل', 'Integration name')}><input value={keyName} onChange={e => setKeyName(e.target.value)} placeholder="n8n-crm" required/></Field><fieldset className="crm-check-group"><legend>{tr('الصلاحيات', 'Permissions')}</legend><div className="crm-check-grid">{AVAILABLE_SCOPES.map(scope => <label key={scope}><input type="checkbox" checked={keyScopes.includes(scope)} onChange={e => setKeyScopes(prev => e.target.checked ? [...prev, scope] : prev.filter(value => value !== scope))}/><code dir="ltr">{scope}</code></label>)}</div></fieldset><button className="crm-button crm-primary" type="submit" disabled={!keyName.trim() || !keyScopes.length}><Plus size={16}/>{tr('إنشاء مفتاح', 'Create API key')}</button></fieldset></form>
            <ResourceState {...apiKeys} loadingText={tr('جارٍ تحميل المفاتيح…', 'Loading API keys…')} onRetry={refresh}/>
            {apiKeys.data && <div className="crm-list">{apiKeys.data.apiKeys.length === 0 ? <p className="crm-state">{tr('لا توجد مفاتيح API بعد.', 'No API keys yet.')}</p> : apiKeys.data.apiKeys.map(key => <div className="crm-record" key={key.id}><div className="crm-record-text"><strong dir="auto">{key.name}</strong> <code dir="ltr">{key.keyPrefix}…</code><p><bdi>{key.scopes.join(', ')}</bdi></p><small>{key.revokedAt ? tr('ملغى', 'Revoked') : tr('نشط', 'Active')}</small></div>{!key.revokedAt && <button type="button" className="crm-button crm-danger" disabled={busy} onClick={() => confirmAction(tr('إلغاء هذا المفتاح؟ سيفقد التكامل إمكانية الوصول.', 'Revoke this key? The integration will lose access.'), async () => { if (!(await crmApi.revokeApiKey(key.id)).revoked) throw new Error('not revoked'); }, tr('تعذر إلغاء المفتاح.', 'Could not revoke API key.'), tr('إلغاء المفتاح', 'Revoke key'))}>{tr('إلغاء المفتاح', 'Revoke key')}</button>}</div>)}</div>}
          </section>
          <section className="crm-integration"><div className="crm-section-heading"><div><h3>{tr('تنبيهات الويب هوك', 'Webhook alerts')}</h3><p>{webhookAlerts.data ? tr(`${webhookAlerts.data.summary.active} تحتاج انتباهًا · ${webhookAlerts.data.summary.acknowledged} مكتومة`, `${webhookAlerts.data.summary.active} need attention · ${webhookAlerts.data.summary.acknowledged} acknowledged`) : tr('تنبيهات قاطع الدائرة والتسليمات الميتة.', 'Circuit-breaker and dead-letter alerts.')}</p></div></div>
            <ResourceState loading={webhookAlerts.loading} error={webhookAlerts.error} loadingText={tr('جارٍ تحميل التنبيهات...', 'Loading alerts...')} onRetry={refresh}/>
            {webhookAlerts.data && (activeAlerts.length === 0 ? <p className="crm-state">{tr('لا توجد تنبيهات نشطة — كل الوجهات سليمة.', 'No active alerts — every endpoint is healthy.')}</p> : <div className="crm-list">{activeAlerts.map(alert => <div className="crm-record" key={alert.id} role={alert.acknowledgedAt ? undefined : 'alert'}><div className="crm-record-text"><p><bdi>{alert.kind === 'circuit_open' ? tr('قاطع الدائرة مفتوح', 'Circuit-breaker open') : tr('تسليم ميت', 'Dead-letter delivery')}</bdi> · <code dir="ltr">{alertEndpointUrl(alert)}</code></p><small>{alert.message} · {tr(`منذ ${formatDurationMinutes(alertsNowMs - alert.createdAt)}`, `${formatDurationMinutes(alertsNowMs - alert.createdAt)} ago`)}{alert.acknowledgedAt ? <> · {tr('مكتوم', 'acknowledged')}</> : null}</small></div>{!alert.acknowledgedAt && <div className="crm-actions"><button type="button" className="crm-button" disabled={busy} onClick={() => { void runAction(async () => { await crmApi.acknowledgeWebhookAlert(alert.id); setNotice(tr('كُتم التنبيه؛ سيُغلق تلقائيًا عند تعافي الوجهة.', 'Alert acknowledged; it resolves automatically when the endpoint recovers.')); }, tr('تعذر كتم التنبيه.', 'Could not acknowledge alert.')); }}>{tr('كتم', 'Acknowledge')}</button></div>}</div>)}</div>)}
            {resolvedAlerts.length > 0 && <div className="crm-list">{resolvedAlerts.map(alert => <div className="crm-record" key={alert.id}><div className="crm-record-text"><p><bdi>{alert.kind === 'circuit_open' ? tr('قاطع الدائرة مفتوح', 'Circuit-breaker open') : tr('تسليم ميت', 'Dead-letter delivery')}</bdi> · <code dir="ltr">{alertEndpointUrl(alert)}</code></p><small>{tr('أُغلق بعد التعافي', 'Resolved after recovery')} · <bdi>{new Date(alert.resolvedAt ?? alert.createdAt).toLocaleTimeString()}</bdi></small></div></div>)}</div>}
          </section>
          <section className="crm-integration"><div className="crm-section-heading"><div><h3><Webhook size={18}/>{tr('ويب هوك صادرة', 'Outbound webhooks')}</h3><p>HMAC-SHA256 · {webhooks.data ? tr(`${webhooks.data.webhooks.filter(webhook => webhook.enabled).length} نشطة`, `${webhooks.data.webhooks.filter(webhook => webhook.enabled).length} active`) : tr('إشعارات موقّعة للأحداث المحددة.', 'Signed notifications for selected events.')}</p></div></div>
            {credential(revealedSecret, () => setRevealedSecret(''))}
            <form className="crm-form" onSubmit={createWebhook}><fieldset disabled={busy || webhooks.loading || webhooks.error || !!revealedSecret}><Field label={tr('رابط الوجهة', 'Endpoint URL')}><input type="url" dir="ltr" value={webhookUrl} onChange={e => setWebhookUrl(e.target.value)} placeholder="https://example.com/webhook" required/></Field><fieldset className="crm-check-group"><legend>{tr('الأحداث', 'Events')}</legend><div className="crm-check-grid">{eventCatalog.map(entry => <label key={entry.name}><input type="checkbox" checked={webhookEvents.includes(entry.name)} onChange={e => setWebhookEvents(prev => e.target.checked ? [...prev, entry.name] : prev.filter(value => value !== entry.name))}/><code dir="ltr">{entry.name}</code><small>{tr(EVENT_DESCRIPTIONS_AR[entry.name] ?? entry.description, entry.description)}</small></label>)}</div></fieldset><button type="submit" className="crm-button crm-primary" disabled={!webhookUrl.trim() || !webhookEvents.length}><Plus size={16}/>{tr('تسجيل ويب هوك', 'Register webhook')}</button></fieldset></form>
            <ResourceState {...webhooks} loadingText={tr('جارٍ تحميل الويب هوك…', 'Loading webhooks…')} onRetry={refresh}/>
            {webhooks.data && <div className="crm-list">{webhooks.data.webhooks.length === 0 ? <p className="crm-state">{tr('لا توجد وجهات ويب هوك بعد.', 'No webhook endpoints yet.')}</p> : webhooks.data.webhooks.map(webhook => <div className="crm-record" key={webhook.id}><div className="crm-record-text"><code dir="ltr">{webhook.url}</code><p><bdi>{webhook.events.join(', ')}</bdi></p><small>{webhook.paused ? tr('موقوف مؤقتًا (قاطع الدائرة)', 'Paused (circuit-breaker)') : webhook.enabled ? tr('نشط', 'Enabled') : tr('متوقف', 'Disabled')} · {tr(`${webhook.failureCount} إخفاقات متتالية`, `${webhook.failureCount} consecutive failures`)}</small>{editingEventsFor === webhook.id && <fieldset className="crm-check-group"><legend>{tr('تعديل الأحداث', 'Edit events')}</legend><div className="crm-check-grid">{eventCatalog.map(entry => <label key={entry.name}><input type="checkbox" checked={editedEvents.includes(entry.name)} onChange={e => setEditedEvents(prev => e.target.checked ? [...prev, entry.name] : prev.filter(value => value !== entry.name))}/><code dir="ltr">{entry.name}</code><small>{tr(EVENT_DESCRIPTIONS_AR[entry.name] ?? entry.description, entry.description)}</small></label>)}</div><button type="button" className="crm-button crm-primary" disabled={busy || !editedEvents.length} onClick={() => { void runAction(async () => { await crmApi.updateWebhookEvents(webhook.id, editedEvents); setEditingEventsFor(null); setNotice(tr('حُدّثت الأحداث.', 'Events updated.')); }, tr('تعذر تحديث الأحداث.', 'Could not update events.')); }}>{tr('حفظ الأحداث', 'Save events')}</button></fieldset>}{deliveriesOpen === webhook.id && <div className="crm-deliveries">{deliveries.length === 0 ? <p className="crm-state">{tr('لا توجد تسليمات بعد.', 'No deliveries yet.')}</p> : deliveries.map(delivery => <div className="crm-record" key={delivery.id}><div className="crm-record-text"><p><bdi>{delivery.event}</bdi> · <bdi>{delivery.state}</bdi>{delivery.statusCode ? <> · HTTP {delivery.statusCode}</> : null}</p><small>{tr(`${delivery.attemptCount} محاولات`, `${delivery.attemptCount} attempts`)}{delivery.nextAttemptAt ? <> · {tr('المحاولة التالية', 'next attempt')} <bdi>{new Date(delivery.nextAttemptAt).toLocaleTimeString()}</bdi></> : null}{delivery.lastError ? <> · <bdi>{delivery.lastError}</bdi></> : null}</small></div>{(delivery.state === 'dead' || delivery.state === 'failed') && <div className="crm-actions"><button type="button" className="crm-button" disabled={busy} onClick={() => { void runAction(async () => { await crmApi.redriveWebhookDelivery(webhook.id, delivery.id); setDeliveries((await crmApi.listWebhookDeliveries(webhook.id)).deliveries); setNotice(tr('أُعيدت جدولة التسليم.', 'Delivery redriven.')); }, tr('تعذرت إعادة التسليم.', 'Could not redrive delivery.'), false); }}>{tr('إعادة التسليم', 'Redrive')}</button></div>}</div>)}</div>}</div><div className="crm-actions"><button type="button" className="crm-button" disabled={busy} onClick={() => { setEditingEventsFor(editingEventsFor === webhook.id ? null : webhook.id); setEditedEvents(webhook.events); }}>{tr('تعديل الأحداث', 'Edit events')}</button><select aria-label={tr('حدث الاختبار', 'Test event')} value={testEventByWebhook[webhook.id] ?? webhook.events[0] ?? ''} disabled={busy} onChange={e => setTestEventByWebhook(prev => ({ ...prev, [webhook.id]: e.target.value }))}>{webhook.events.map(event => <option key={event} value={event}>{event}</option>)}</select><button type="button" className="crm-button" disabled={busy} onClick={() => { void toggleDeliveries(webhook.id); }}>{tr('التسليمات', 'Deliveries')}</button>{webhook.paused && <button type="button" className="crm-button" disabled={busy} onClick={() => { void runAction(async () => { const result = await crmApi.resumeWebhook(webhook.id); setNotice(result.webhook.paused ? tr('فشل اختبار الاستئناف؛ ما تزال الوجهة موقوفة.', 'Resume probe failed; endpoint is still paused.') : tr('استُؤنفت الوجهة بنجاح.', 'Endpoint resumed.')); }, tr('تعذر استئناف الوجهة.', 'Could not resume endpoint.')); }}>{tr('استئناف', 'Resume')}</button>}<button type="button" className="crm-button" disabled={busy} onClick={() => { confirmThen({ title: tr('إرسال حدث اختبار إلى الوجهة؟', 'Send a test event to this endpoint?'), confirmLabel: tr('إرسال الاختبار', 'Send test'), tone: 'default' }, () => { void runAction(async () => { const result = await crmApi.testWebhook(webhook.id, testEventByWebhook[webhook.id] ?? webhook.events[0]); if (!result.delivery?.ok) throw new Error('delivery failed'); setNotice(tr('نجح الاختبار.', 'Test succeeded.')); }, tr('فشل توصيل حدث الاختبار.', 'Test delivery failed.'), false); }); }}>{tr('اختبار', 'Test')}</button><button type="button" className="crm-icon-button crm-danger" disabled={busy} aria-label={tr('حذف وجهة ويب هوك', 'Delete webhook endpoint')} onClick={() => confirmAction(tr('حذف وجهة الويب هوك؟', 'Delete this webhook endpoint?'), async () => { if (!(await crmApi.deleteWebhook(webhook.id)).deleted) throw new Error('not deleted'); }, tr('تعذر حذف الويب هوك.', 'Could not delete webhook.'))}><Trash2 size={17}/></button></div></div>)}</div>}
          </section>
          <ChatwootPanel />
        </TabsContent>
      </Tabs>
    </section>
  );
}
