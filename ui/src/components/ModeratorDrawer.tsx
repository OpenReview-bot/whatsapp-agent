import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BarChart3, BookOpenText, Bot, CalendarCheck, Check, CheckCircle2, ChevronLeft, Edit3, Lightbulb, Mic, Plus, SlidersHorizontal, Trash2, X, ShieldAlert, Zap } from 'lucide-react';
import { ModelIcon } from '@lobehub/icons';
import { Tabs, TabsList, TabsTrigger, TabsContent } from './ui/tabs';
import type { AgentDecision, AgentDraft, AgentMode, ContactDossier, DossierFactRecord, ModeratorPersona, PollResults } from '../api/types';
import { api } from '../api/client';
import { pollPercent } from '../lib/poll-composer';
import { RuleTraceNote } from './RuleTraceNote';
import { ClaimGateNote } from './ClaimGateNote';
import { useLocale } from '../locale-context';
import { ProactiveIntelligencePanel } from './ProactiveIntelligencePanel';

export interface ModeratorThought {
  chatId: string;
  messageId: string;
  decision: Pick<AgentDecision, 'intent' | 'reasoning' | 'confidence' | 'modelRouting' | 'automationStandDown'>;
}

interface ModeratorDrawerProps {
  view: 'assistant' | 'drafts' | 'memory';
  assistantTab?: string;
  onAssistantTabChange?: (tab: string) => void;
  drafts: AgentDraft[];
  latestThought?: ModeratorThought;
  persona?: ModeratorPersona;
  selectedChatId?: string;
  selectedChatMode?: AgentMode;
  onSelectChat: (chatId: string) => void;
  onApproveDraft: (draftId: string, editedText?: string, asVoice?: boolean) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  /** Names and phone numbers for the queue, keyed by chat id, so a card says who is waiting. */
  contacts?: Record<string, { name?: string; phone?: string }>;
}

const MINUTE = 60_000;

/** How long the customer behind a draft has been waiting, in the owner's language. */
function waitedLabel(createdAt: number, now: number, tr: (arabic: string, english: string) => string): string {
  const minutes = Math.max(0, Math.floor((now - createdAt) / MINUTE));
  if (minutes < 1) return tr('وصلت دلوقتي', 'Just arrived');
  if (minutes < 60) return tr(`مستني من ${minutes} دقيقة`, `Waiting ${minutes} min`);
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return tr(`مستني من ${hours} ساعة`, `Waiting ${hours} h`);
  return tr(`مستني من ${Math.floor(hours / 24)} يوم`, `Waiting ${Math.floor(hours / 24)} d`);
}

/** The contact behind a chat id: its saved name and number, or the number in a phone-based id. */
function contactLabel(chatId: string, contacts: ModeratorDrawerProps['contacts']): { name: string; phone?: string } | undefined {
  const [user, server] = chatId.split('@');
  // A @lid id is WhatsApp's internal number, not the customer's phone. The chat store
  // also saves it as the chat's phone and, with no sender name, as its name.
  const lid = server === 'lid';
  const known = contacts?.[chatId];
  const isLidNumber = (value?: string) => lid && Boolean(value) && value?.replace(/\D/g, '') === user;
  const storedPhone = known?.phone?.trim() || undefined;
  const phone = isLidNumber(storedPhone) ? undefined : storedPhone;
  const savedName = known?.name?.trim();
  const name = isLidNumber(savedName) ? undefined : savedName;
  if (name) return { name, phone: phone && phone.replace(/\D/g, '') !== name.replace(/\D/g, '') ? phone : undefined };
  if (phone) return { name: phone };
  return lid || !user ? undefined : { name: user };
}

function confidenceLabel(value: number): string {
  return Math.round(Math.max(0, Math.min(1, value)) * 100).toString() + '%';
}

/** #625: provenance label for one dossier record (source messages, operator, or legacy unknown). */
function provenanceLabel(record: DossierFactRecord, tr: (arabic: string, english: string) => string): string {
  if (record.provenance === 'operator') return tr('أضافها المشغّل', 'Added by operator');
  if (record.provenance === 'unknown') return tr('مصدر غير موثّق (سجل قديم)', 'Unverified source (legacy)');
  const count = record.sourceMessageIds.length;
  return count === 1
    ? tr('من رسالة واحدة', 'From 1 message')
    : tr(`من ${count} رسائل`, `From ${count} messages`);
}

/** #625: one dossier record row — active/stale show text; retracted tombstones never do. */
export function DossierRecordRow({ record, tr }: { record: DossierFactRecord; tr: (arabic: string, english: string) => string }) {
  if (record.status === 'retracted' || record.status === 'superseded') {
    const reason = record.status === 'superseded'
      ? tr('استُبدلت بعد إعادة الاستخراج', 'Superseded after re-extraction')
      : record.retractReason === 'source_deleted'
        ? tr('سُحبت: حُذفت رسالة المصدر', 'Retracted: source message deleted')
        : record.retractReason === 'support_vanished'
          ? tr('سُحبت: لم يعد النص المصحح يدعمها', 'Retracted: corrected text no longer supports it')
          : tr('سُحبت', 'Retracted');
    return (
      <p className="wa-memory-item wa-memory-retracted" key={record.id}>
        <span aria-hidden="true">🚫</span> {reason}
      </p>
    );
  }
  return (
    <p className="wa-memory-item" dir="auto" key={record.id}>
      {record.text}
      <span className="wa-memory-provenance"> · {provenanceLabel(record, tr)}</span>
      {record.status === 'stale' && (
        <span className="wa-memory-stale"> · {tr('قيد إعادة التحقق بعد تعديل/حذف رسالة المصدر', 'Re-verifying after source edit/delete')}</span>
      )}
    </p>
  );
}

export function ModeratorDrawer({
  view, drafts, latestThought, persona, selectedChatId, selectedChatMode, assistantTab, onAssistantTabChange,
  onSelectChat, onApproveDraft, onRejectDraft, contacts
}: ModeratorDrawerProps) {
  const { tr, direction } = useLocale();
  const [dossier, setDossier] = useState<ContactDossier | null>(null);
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [workingDraftId, setWorkingDraftId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [newFact, setNewFact] = useState('');
  const [newCommitment, setNewCommitment] = useState('');
  const [addingFact, setAddingFact] = useState(false);
  const [addingCommitment, setAddingCommitment] = useState(false);

  // Matured Contact Memories & Adaptive Style
  const [memories, setMemories] = useState<Array<{ id: string; content: string; created_at: number }>>([]);
  const [newMemory, setNewMemory] = useState('');
  const [addingMemory, setAddingMemory] = useState(false);
  const [chatStyle, setChatStyle] = useState<string | null>(null);
  const [memoryState, setMemoryState] = useState<{ key: string; failed: boolean } | null>(null);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [polls, setPolls] = useState<PollResults[]>([]);
  const [pollState, setPollState] = useState<{ key: string; failed: boolean } | null>(null);
  const [pollRevision, setPollRevision] = useState(0);
  const [closingPollId, setClosingPollId] = useState<string | null>(null);
  const pollReadRevision = useRef(0);
  const memoryLock = useRef(false);
  const draftLock = useRef(false);
  const readRevision = useRef(0);
  const [localTab, setLocalTab] = useState('review');
  const [now, setNow] = useState(() => Date.now());
  const hasPendingDrafts = drafts.some(draft => draft.status === 'pending');
  useEffect(() => {
    if (!hasPendingDrafts) return undefined;
    // Keep each card's waiting time current while someone is waiting.
    // Start from the current time: drafts can arrive after a quiet spell with a stale clock.
    const refresh = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE / 2);
    return () => { window.clearTimeout(refresh); window.clearInterval(timer); };
  }, [hasPendingDrafts]);
  const activeTab = assistantTab ?? localTab;
  const memoryVisible = view === 'memory' || (view === 'assistant' && activeTab === 'memory');

  const contactThought = latestThought?.chatId === selectedChatId ? latestThought : undefined;
  const memoryKey = selectedChatId && memoryVisible ? `${selectedChatId}:${memoryRevision}:${contactThought?.messageId ?? ''}` : null;
  const memoryLoading = Boolean(memoryKey && memoryState?.key !== memoryKey);
  const memoryFailed = Boolean(memoryKey && memoryState?.key === memoryKey && memoryState.failed);
  const pollKey = selectedChatId && memoryVisible ? `${selectedChatId}:${pollRevision}` : null;
  const pollsLoading = Boolean(pollKey && pollState?.key !== pollKey);
  const pollsFailed = Boolean(pollKey && pollState?.key === pollKey && pollState.failed);
  useEffect(() => {
    if (!selectedChatId || !memoryVisible || !memoryKey) return undefined;
    let active = true;
    const revision = ++readRevision.current;
    void Promise.all([
      api.getDossier(selectedChatId),
      api.getMemories(selectedChatId),
      api.getChatStyle(selectedChatId)
    ]).then(([details, saved, style]) => {
      if (!active || revision !== readRevision.current) return null;
      setDossier(details.dossier);
      setMemories(saved.memories);
      setChatStyle(style.style);
      setMemoryState({ key: memoryKey, failed: false });
      return null;
    }, () => {
      if (active && revision === readRevision.current) setMemoryState({ key: memoryKey, failed: true });
      return null;
    });
    return () => { active = false; };
  }, [selectedChatId, memoryVisible, memoryKey]);

  // #497: poll results are part of the contact view; the store's tally is the
  // only tally, refreshed on demand rather than guessed from message text.
  useEffect(() => {
    if (!selectedChatId || !memoryVisible || !pollKey) return undefined;
    let active = true;
    const revision = ++pollReadRevision.current;
    void api.listPolls(selectedChatId, 10).then((response) => {
      if (!active || revision !== pollReadRevision.current) return null;
      setPolls(response.polls);
      setPollState({ key: pollKey, failed: false });
      return null;
    }, () => {
      if (active && revision === pollReadRevision.current) setPollState({ key: pollKey, failed: true });
      return null;
    });
    return () => { active = false; };
  }, [selectedChatId, memoryVisible, pollKey]);

  async function runMemoryAction(action: () => Promise<void>) {
    if (memoryLock.current || memoryLoading || memoryFailed) return;
    memoryLock.current = true;
    setMemoryBusy(true);
    setError('');
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : tr('تعذّر تنفيذ الطلب', 'Action failed')); }
    finally { memoryLock.current = false; setMemoryBusy(false); }
  }

  const addMemoryEntry = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedChatId || !newMemory.trim()) return;
    void runMemoryAction(async () => {
      const res = await api.addMemory(selectedChatId, newMemory.trim());
      if (res.status !== 'saved') throw new Error(res.status === 'rejected_credential'
        ? tr('لا يمكن حفظ كلمات المرور أو البيانات السرية', 'Passwords or secrets cannot be stored')
        : tr('تعذّر حفظ التفضيل', 'Could not save memory'));
      setNewMemory(''); setAddingMemory(false);
      const nextMemories = res.memories;
      if (nextMemories) setMemories(previous => [...new Map([...previous, ...nextMemories].map(item => [item.id, item])).values()].toSorted((a, b) => a.created_at - b.created_at));
      else setMemoryRevision(value => value + 1);
    });
  };

  const deleteMemoryEntry = (id: string) => {
    if (!selectedChatId) return;
    void runMemoryAction(async () => {
      const response = await api.deleteMemory(selectedChatId, id);
      if (!response.success) throw new Error(tr('تعذّر حذف التفضيل', 'Could not delete memory'));
      setMemories(previous => previous.filter(m => m.id !== id));
    });
  };

  const handleStyleChange = (newStyle: string) => {
    if (!selectedChatId || newStyle === chatStyle) return;
    void runMemoryAction(async () => {
      const response = await api.setChatStyle(selectedChatId, newStyle);
      if (!response.success) throw new Error(tr('تعذّر تغيير الأسلوب', 'Could not update style'));
      setChatStyle(response.style);
    });
  };

  const addEntry = (event: FormEvent, type: 'fact' | 'commitment') => {
    event.preventDefault();
    if (!selectedChatId) return;
    const value = type === 'fact' ? newFact.trim() : newCommitment.trim();
    if (!value) return;
    void runMemoryAction(async () => {
      const response = type === 'fact'
        ? await api.addFact(selectedChatId, value)
        : await api.addCommitment(selectedChatId, value);
      if (!response.success) throw new Error(tr('تعذّر حفظ المعلومة', 'Could not save information'));
      setDossier(response.dossier);
      if (type === 'fact') { setNewFact(''); setAddingFact(false); }
      else { setNewCommitment(''); setAddingCommitment(false); }
    });
  };

  const reextractDossier = () => {
    if (!selectedChatId) return;
    void runMemoryAction(async () => {
      const response = await api.reextractDossier(selectedChatId);
      if (!response.success) throw new Error(tr('تعذّرت إعادة الاستخراج', 'Re-extraction failed'));
      setDossier(response.dossier);
    });
  };

  const closePoll = async (poll: PollResults) => {
    if (!selectedChatId || closingPollId === poll.pollMessageId) return;
    setClosingPollId(poll.pollMessageId);
    setError('');
    try {
      const response = await api.closePoll(selectedChatId, poll.pollMessageId);
      setPolls((previous) => previous.map((item) => (item.pollMessageId === poll.pollMessageId ? response.poll : item)));
    } catch {
      setError(tr('تعذّر قفل الاستطلاع', 'Could not close the poll'));
    } finally {
      setClosingPollId(null);
    }
  };

  const performDraftAction = async (draft: AgentDraft, action: 'approve' | 'voice' | 'reject') => {
    if (draftLock.current || draft.status !== 'pending' || (action !== 'reject' && (!draft.toolCall && !draft.shareSelection && !(editingDraftId === draft.id ? editText : draft.proposedReply).trim()))) return;
    draftLock.current = true;
    setWorkingDraftId(draft.id);
    setError('');
    try {
      if (action === 'reject') await onRejectDraft(draft.id);
      else await onApproveDraft(draft.id, editingDraftId === draft.id ? editText : undefined, action === 'voice');
      setEditingDraftId(null);
    } catch {
      setError(tr('تعذّر تنفيذ الطلب، المسودة لسه موجودة', 'Action failed. Your draft is still here'));
    } finally {
      draftLock.current = false;
      setWorkingDraftId(null);
    }
  };

  // The customer who has waited longest comes first; the queue is worked top-down.
  const visibleDrafts = drafts
    .filter(draft => draft.status === 'pending' && (view === 'drafts' || draft.chatId === selectedChatId))
    .toSorted((a, b) => a.createdAt - b.createdAt);
  const thought = latestThought?.chatId === selectedChatId ? latestThought?.decision : undefined;
  const showMemory = view === 'assistant' || view === 'memory';

  const queueContent = (
    <>
      {view !== 'memory' && (
          <section className="wa-agent-section">
            {view === 'drafts' && <div className="wa-agent-section-heading">
              <h3>{tr('بانتظار موافقتك', 'Needs your approval')}</h3>
              <span className="wa-count wa-count-subtle">{visibleDrafts.length}</span>
            </div>}

            {visibleDrafts.length === 0 ? (
              <div className="wa-agent-empty">
                <span><CheckCircle2 size={23} /></span>
                <strong>{tr('مافيش ردود محتاجة مراجعة', 'No replies need review')}</strong>
                <p>{tr('أي مسودة جديدة هتظهر هنا قبل إرسالها', 'New drafts appear here before they are sent')}</p>
              </div>
            ) : visibleDrafts.map((draft) => (
              <article className="wa-draft" key={draft.id}>
                {view === 'drafts' && (
                  <button type="button" className="wa-draft-contact" onClick={() => onSelectChat(draft.chatId)}>
                    {(() => {
                      const contact = contactLabel(draft.chatId, contacts);
                      return <span className="wa-draft-contact-name">
                        <bdi dir="auto">{contact?.name ?? tr('جهة اتصال غير محفوظة', 'Unsaved contact')}</bdi>
                        {contact?.phone && <bdi dir="ltr">{contact.phone}</bdi>}
                      </span>;
                    })()}
                    <ChevronLeft size={14} aria-hidden="true" />
                  </button>
                )}
                <p className="wa-draft-waited">
                  <time dateTime={new Date(draft.createdAt).toISOString()}>{waitedLabel(draft.createdAt, now, tr)}</time>
                </p>
                <div className="wa-incoming-context">
                  <span>{tr('الرسالة الواردة', 'Incoming message')}</span>
                  <p dir="auto">{draft.incomingText}</p>
                </div>
                <div className="wa-draft-meta">
                  <h3>{tr('الرد المقترح', 'Suggested reply')}</h3>
                  <span className="wa-draft-confidence">{tr('الثقة', 'Confidence')} <bdi dir="ltr">{confidenceLabel(draft.confidence)}</bdi></span>
                </div>
                {editingDraftId === draft.id ? (
                  <label className="wa-draft-edit">
                    <span>{tr('عدّل الرد قبل الإرسال', 'Edit before sending')}</span>
                    <textarea disabled={Boolean(workingDraftId)} dir="auto" value={editText} onChange={(event) => setEditText(event.target.value)} rows={4} />
                    <small>{tr('افصل بين الرسائل بـ ||| عشان تتبعت كذا رسالة ورا بعض.', 'Separate messages with ||| to send them as consecutive bubbles.')}</small>
                  </label>
                ) : (
                  <ReplyBubbles text={draft.proposedReply} />
                )}
                {draft.poll && (
                  <div className="wa-draft-poll">
                    <strong>{tr('استطلاع مقترح', 'Proposed poll')}</strong>
                    <p dir="auto">{draft.poll.question}</p>
                    <div className="wa-draft-poll-options">
                      {draft.poll.options.map((option) => <span key={option} dir="auto">{option}</span>)}
                    </div>
                    {draft.poll.selectableCount > 1 && (
                      <small>{tr(`اختر لحد ${draft.poll.selectableCount}`, `Choose up to ${draft.poll.selectableCount}`)}</small>
                    )}
                  </div>
                )}
                {draft.hold && (
                  <div className="wa-tool-approval-note">
                    <strong>{draft.hold.reason === 'automation_dispatch_unknown'
                      ? tr('محتجزة: تسليم رد الأتمتة غير مؤكد', 'Held: automation reply delivery unconfirmed')
                      : draft.hold.reason === 'autopilot_reply_cap'
                        ? tr('محتجزة: وصلت لحد ردود الأوتوبايلوت في المحادثة', 'Held: the autopilot reply cap was reached')
                        : draft.hold.reason === 'autopilot_reply_cap_unavailable'
                          ? tr('محتجزة: تعذر التحقق من عدد الردود', 'Held: could not verify the reply count')
                          : tr('محتجزة للمراجعة', 'Held for review')}</strong>
                    <span>{draft.hold.handoffNote}</span>
                    {draft.expiresAt && <span>{tr('تنتهي', 'Expires')} <bdi dir="ltr">{new Date(draft.expiresAt).toLocaleString()}</bdi></span>}
                  </div>
                )}
                {draft.toolCall && <div className="wa-tool-approval-note"><strong>{tr('يتضمن تنفيذ أداة', 'Includes a tool action')}</strong><code dir="ltr">{draft.toolCall.namespacedName}</code></div>}
                {draft.shareSelection && (
                  <div className="wa-tool-approval-note">
                    <strong>{draft.shareSelection.kind === 'location' ? tr('بيبعت موقع مظبط', 'Sends a configured location') : tr('بيبعت بطاقة تواصل مظبطة', 'Sends a configured contact card')}</strong>
                    <code dir="ltr">{draft.shareSelection.sourceId}</code>
                    <span>{tr('البيانات بتتقرأ من الإعدادات وقت الإرسال.', 'The payload is read from settings at send time.')}</span>
                  </div>
                )}
                {draft.claimGate && <ClaimGateNote trace={draft.claimGate} tr={tr} />}
                {draft.ruleTrace && <RuleTraceNote trace={draft.ruleTrace} tr={tr} />}
                <div className="wa-draft-actions">
                  <button type="button" className="wa-draft-approve" disabled={Boolean(workingDraftId) || (!draft.toolCall && !draft.shareSelection && !(editingDraftId === draft.id ? editText : draft.proposedReply).trim())}
                    onClick={() => void performDraftAction(draft, 'approve')}>
                    <Check size={16} aria-hidden="true" />{workingDraftId === draft.id ? tr('جارٍ التنفيذ…', 'Working…') : tr('اعتماد وإرسال', 'Approve & send')}
                  </button>
                </div>
                <div className="wa-draft-more-actions">
                  <button type="button" disabled={Boolean(workingDraftId)} onClick={() => {
                    if (editingDraftId === draft.id) setEditingDraftId(null);
                    else { setEditingDraftId(draft.id); setEditText(draft.proposedReply); }
                  }}>
                    {editingDraftId === draft.id ? <X size={14} aria-hidden="true" /> : <Edit3 size={14} aria-hidden="true" />}
                    {editingDraftId === draft.id ? tr('إلغاء', 'Cancel') : tr('تعديل', 'Edit')}
                  </button>
                  <button type="button" disabled={Boolean(workingDraftId) || Boolean(draft.shareSelection) || (!draft.toolCall && !(editingDraftId === draft.id ? editText : draft.proposedReply).trim())} onClick={() => void performDraftAction(draft, 'voice')}>
                    <Mic size={14} aria-hidden="true" />{tr('إرسال صوتي', 'Send as voice')}
                  </button>
                  <button type="button" className="wa-draft-reject" disabled={Boolean(workingDraftId)} onClick={() => void performDraftAction(draft, 'reject')}>
                    {tr('رفض', 'Reject')}
                  </button>
                </div>
                {draft.reasoning && (
                  <details className="wa-reason-details">
                    <summary><Lightbulb size={15} /> {tr('سبب الاقتراح', 'Why this reply?')}</summary>
                    <p dir="auto">{draft.reasoning}</p>
                  </details>
                )}
              </article>
            ))}
          </section>
        )}

        {thought && view === 'assistant' && (
          <section className="wa-agent-section wa-thought-section">
            <div className="wa-agent-section-heading"><h3><Lightbulb size={17} /> {tr('آخر قرار للمساعد', 'Latest AI decision')}</h3></div>
            <p dir="auto">{thought.reasoning}</p>
            {thought.automationStandDown && (
              <div className="wa-tool-approval-note">
                <strong>{thought.automationStandDown.outcome === 'draft'
                  ? tr('الرد محتجزة للمراجعة', 'Reply held for review')
                  : tr('تم كتم الرد', 'Reply suppressed')}</strong>
                <span>{thought.automationStandDown.handoffNote}</span>
              </div>
            )}
            {thought.modelRouting && (
              <div className="wa-thought-routing" >
                <Zap size={12} />
                <span>{tr('التوجيه', 'Routing')}:</span>
                <b dir="ltr">{thought.modelRouting.tier} &rarr; {thought.modelRouting.selectedModel}</b>
                <span>({Math.round(thought.modelRouting.confidence * 100)}%, {thought.modelRouting.routerLatencyMs}ms)</span>
              </div>
            )}
            <div className="wa-thought-footer">
              <span>{thought.intent}</span>
              <span>{tr('الثقة', 'Confidence')} <b dir="ltr">{confidenceLabel(thought.confidence)}</b></span>
            </div>
          </section>
        )}
    </>
  );
  const memoryContent = (
    <>
      {showMemory && (
          <section className="wa-agent-section wa-memory-section">
            <div className="wa-agent-section-heading"><h3>{tr('ذاكرة المحادثة', 'Chat memory')}</h3>{selectedChatId && <button type="button" className="wa-memory-refresh" disabled={memoryLoading || memoryBusy} onClick={() => setMemoryRevision(value => value + 1)}>{tr('تحديث', 'Refresh')}</button>}</div>
            {!selectedChatId ? (
              <p className="wa-agent-hint">{tr('اختار محادثة لعرض المعلومات المحفوظة', 'Select a chat to view saved details')}</p>
            ) : memoryLoading ? (
              <output className="wa-agent-hint">{tr('جارٍ تحميل الذاكرة والأسلوب…', 'Loading memory and style…')}</output>
            ) : memoryFailed ? (
              <div className="wa-memory-load-error" role="alert"><p>{tr('تعذّر تحميل بيانات جهة الاتصال', 'Could not load contact details')}</p><button type="button" className="wa-secondary-button" onClick={() => setMemoryRevision(value => value + 1)}>{tr('إعادة المحاولة', 'Retry')}</button></div>
            ) : (
              <>
                {dossier?.stage && <div className="wa-contact-stage-row"><span>{tr('مرحلة جهة الاتصال','Contact stage')}</span><span className="wa-contact-stage">{dossier.stage === 'lead' ? tr('جهة اتصال جديدة', 'New contact') : dossier.stage === 'customer' ? tr('عميل حالي', 'Customer') : dossier.stage === 'qualified' ? tr('عميل محتمل', 'Qualified lead') : dossier.stage === 'negotiation' ? tr('مرحلة تفاوض', 'Negotiation') : dossier.stage === 'vip' ? 'VIP' : dossier.stage}</span></div>}
                {/* Adaptive Conversation Style */}
                <div className="wa-memory-group">
                  <div className="wa-memory-group-heading">
                    <span><SlidersHorizontal size={15} /> {tr('نبرة وأسلوب المحادثة', 'Conversation style')}</span>
                  </div>
                  <fieldset className="wa-tone-options" style={{ minInlineSize: 0, border: 0, margin: 0, paddingInline: 0, paddingBottom: 0 }} aria-label={tr('نبرة وأسلوب المحادثة', 'Conversation style')}>
                    {(['casual', 'professional', 'playful', 'assertive', 'empathetic'] as const).map((st) => {
                      const active = chatStyle === st;
                      return (
                        <button
                          key={st}
                          type="button"
                          disabled={memoryBusy} onClick={() => handleStyleChange(st)}
                          aria-pressed={active}
                          className={'wa-tone-option'+(active?' is-active':'')}
                        >
                          {st === 'casual' ? tr('عادي / ودود', 'Casual') :
                           st === 'professional' ? tr('رسمي / مهني', 'Professional') :
                           st === 'playful' ? tr('مرح / فكاهي', 'Playful') :
                           st === 'assertive' ? tr('حاسم / مباشر', 'Assertive') :
                           tr('داعم / متعاطف', 'Empathetic')}
                        </button>
                      );
                    })}
                  </fieldset>
                </div>

                {/* Explicit Contact Memories (Privacy Protected) */}
                <div className="wa-memory-group">
                  <div className="wa-memory-group-heading">
                    <span title={tr('ذاكرة مؤمنة لا تقبل كلمات المرور أو الأسرار', 'Secured memory rejecting credentials')}>
                      <ShieldAlert size={15} className="wa-memory-icon" /> {tr('ذكريات مفضلة (مؤمنة)', 'Explicit memories')}
                    </span>
                    <button type="button" disabled={memoryBusy} aria-expanded={addingMemory} onClick={() => setAddingMemory(!addingMemory)} aria-label={tr('إضافة تفضيل', 'Add memory')}>
                      <Plus size={16} /> {tr('إضافة', 'Add')}
                    </button>
                  </div>
                  {memories.map((m) => (
                    <div key={m.id} className="wa-memory-item flex items-center justify-between group" dir="auto">
                      <span>{m.content}</span>
                      <button
                        type="button"
                        disabled={memoryBusy} aria-label={tr('حذف التفضيل', 'Delete memory')} onClick={() => deleteMemoryEntry(m.id)}
                        className="opacity-70 hover:opacity-100 p-1 text-[var(--fy-danger-text)] hover:text-[var(--fy-rose)] transition-colors"
                        title={tr('حذف', 'Delete')}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                  {!memories.length && <p className="wa-agent-hint">{tr('لا توجد تفضيلات مخصصة مسجلة', 'No custom preferences recorded')}</p>}
                  {addingMemory && (
                    <form className="wa-memory-form" onSubmit={addMemoryEntry}>
                      <input
                        aria-label={tr('تفضيل جديد', 'New memory')} disabled={memoryBusy} value={newMemory}
                        onChange={(e) => setNewMemory(e.target.value)}
                        placeholder={tr('اكتب تفضيل جديد (مثلاً: يفضل الشحن الصباحي)', 'e.g. Prefers morning delivery')}
                      />
                      <button type="submit" className="wa-primary-button" disabled={memoryBusy || !newMemory.trim()}>{tr('حفظ', 'Save')}</button>
                    </form>
                  )}
                </div>


                <div className="wa-memory-group">
                  <div className="wa-memory-group-heading">
                    <span><BookOpenText size={15} /> {tr('معلومات محفوظة', 'Saved facts')}</span>
                    <button type="button" disabled={memoryBusy} aria-expanded={addingFact} onClick={() => setAddingFact(!addingFact)} aria-label={tr('إضافة معلومة', 'Add fact')}><Plus size={16} /> {tr('إضافة', 'Add')}</button>
                  </div>
                  {[...(dossier?.factRecords ?? []), ...(dossier?.commitmentRecords ?? [])].some((record) => record.status === 'stale') && (
                    <button type="button" className="wa-memory-reextract" disabled={memoryBusy} onClick={reextractDossier}>
                      {tr('إعادة استخراج المعلومات من الرسائل المصححة', 'Re-extract facts from corrected messages')}
                    </button>
                  )}
                  {dossier?.factRecords?.length
                    ? dossier.factRecords.map((record) => <DossierRecordRow key={record.id} record={record} tr={tr} />)
                    : Array.from(new Set(dossier?.facts), (fact) => <p className="wa-memory-item" dir="auto" key={fact}>{fact}</p>)}
                  {!dossier?.facts?.length && !dossier?.factRecords?.some((record) => record.status === 'stale') && <p className="wa-agent-hint">{tr('مافيش معلومات محفوظة لسه', 'No saved facts yet')}</p>}
                  {addingFact && (
                    <form className="wa-memory-form" onSubmit={(event) => addEntry(event, 'fact')}>
                      <input disabled={memoryBusy} value={newFact} onChange={(event) => setNewFact(event.target.value)} placeholder={tr('اكتب معلومة جديدة', 'Add a new fact')} aria-label={tr('معلومة جديدة', 'New fact')} />
                      <button type="submit" className="wa-primary-button" disabled={memoryBusy || !newFact.trim()}>{tr('حفظ', 'Save')}</button>
                    </form>
                  )}
                </div>
                <div className="wa-memory-group">
                  <div className="wa-memory-group-heading">
                    <span><CalendarCheck size={15} /> {tr('الوعود والالتزامات', 'Commitments')}</span>
                    <button type="button" disabled={memoryBusy} aria-expanded={addingCommitment} onClick={() => setAddingCommitment(!addingCommitment)} aria-label={tr('إضافة التزام', 'Add commitment')}><Plus size={16} /> {tr('إضافة', 'Add')}</button>
                  </div>
                  {dossier?.commitmentRecords?.length
                    ? dossier.commitmentRecords.map((record) => <DossierRecordRow key={record.id} record={record} tr={tr} />)
                    : Array.from(new Set(dossier?.commitments), (item) => <p className="wa-memory-item" dir="auto" key={item}><CheckCircle2 size={15} />{item}</p>)}
                  {!dossier?.commitments?.length && !dossier?.commitmentRecords?.some((record) => record.status === 'stale') && <p className="wa-agent-hint">{tr('مافيش التزامات محفوظة لسه', 'No saved commitments yet')}</p>}
                  {addingCommitment && (
                    <form className="wa-memory-form" onSubmit={(event) => addEntry(event, 'commitment')}>
                      <input disabled={memoryBusy} value={newCommitment} onChange={(event) => setNewCommitment(event.target.value)} placeholder={tr('اكتب التزام جديد', 'Add a commitment')} aria-label={tr('التزام جديد', 'New commitment')} />
                      <button type="submit" className="wa-primary-button" disabled={memoryBusy || !newCommitment.trim()}>{tr('حفظ', 'Save')}</button>
                    </form>
                  )}
                </div>
              </>
            )}
          </section>
        )}
      {showMemory && (
          <section className="wa-agent-section wa-polls-section">
            <div className="wa-agent-section-heading">
              <h3><BarChart3 size={17} /> {tr('الاستطلاعات', 'Polls')}</h3>
              {selectedChatId && (
                <button type="button" className="wa-memory-refresh" disabled={pollsLoading} onClick={() => setPollRevision((value) => value + 1)}>
                  {tr('تحديث', 'Refresh')}
                </button>
              )}
            </div>
            {!selectedChatId ? (
              <p className="wa-agent-hint">{tr('اختار محادثة لعرض الاستطلاعات', 'Select a chat to view polls')}</p>
            ) : pollsLoading ? (
              <output className="wa-agent-hint">{tr('جارٍ تحميل الاستطلاعات…', 'Loading polls…')}</output>
            ) : pollsFailed ? (
              <div className="wa-memory-load-error" role="alert">
                <p>{tr('تعذّر تحميل الاستطلاعات', 'Could not load polls')}</p>
                <button type="button" className="wa-secondary-button" onClick={() => setPollRevision((value) => value + 1)}>{tr('إعادة المحاولة', 'Retry')}</button>
              </div>
            ) : polls.length === 0 ? (
              <p className="wa-agent-hint">{tr('مافيش استطلاعات في المحادثة دي', 'No polls in this conversation')}</p>
            ) : polls.map((poll) => (
              <article className="wa-contact-poll" key={poll.pollMessageId}>
                <div className="wa-poll-header">
                  <strong dir="auto">{poll.question}</strong>
                  <span className={'wa-poll-state is-' + poll.state}>
                    {poll.state === 'open' ? tr('مفتوح', 'Open') : poll.state === 'closed' ? tr('مقفول', 'Closed') : tr('منتهي', 'Expired')}
                  </span>
                </div>
                <div className="wa-poll-meta">
                  <span>{tr(`${poll.totalVoters} مصوّت`, `${poll.totalVoters} voters`)}</span>
                  {poll.selectableCount > 1 && <span>{tr(`اختر لحد ${poll.selectableCount}`, `Choose up to ${poll.selectableCount}`)}</span>}
                  {poll.undecryptableVotes + poll.invalidVotes > 0 && (
                    <span>{tr(`${poll.undecryptableVotes + poll.invalidVotes} صوت غير محسوب`, `${poll.undecryptableVotes + poll.invalidVotes} uncounted votes`)}</span>
                  )}
                </div>
                <div className="wa-poll-options">
                  {poll.options.map((option) => {
                    const percent = pollPercent(option.votes, poll.totalVoters);
                    return (
                      <div className="wa-poll-option" key={option.index}>
                        <span className="wa-poll-fill" style={{ width: `${percent}%` }} aria-hidden="true" />
                        <span className="wa-poll-option-name" dir="auto">{option.name}</span>
                        <span className="wa-poll-option-count"><bdi dir="ltr">{option.votes}</bdi> · <bdi dir="ltr">{percent}%</bdi></span>
                      </div>
                    );
                  })}
                </div>
                {poll.options.some((option) => option.voters.length > 0) && (
                  <div className="wa-contact-poll-voters">
                    {poll.options.filter((option) => option.voters.length > 0).map((option) => (
                      <p key={option.index} dir="auto">
                        <strong>{option.name}:</strong>{' '}
                        {option.voters.map((voter) => contactLabel(voter, contacts)?.name ?? tr('مصوّت', 'Voter')).join(' · ')}
                      </p>
                    ))}
                  </div>
                )}
                {poll.state === 'open' && (
                  <button
                    type="button"
                    className="wa-poll-close"
                    disabled={closingPollId === poll.pollMessageId}
                    onClick={() => void closePoll(poll)}
                  >
                    {closingPollId === poll.pollMessageId ? tr('جاري القفل', 'Closing') : tr('قفل الاستطلاع', 'Close poll')}
                  </button>
                )}
              </article>
            ))}
          </section>
        )}
    </>
  );

  return (
    <div className="wa-agent">
      <header className="wa-agent-header">
        <div className="wa-agent-heading">
          <span className="wa-agent-symbol" aria-hidden="true"><Bot size={20} /></span>
          <div>
            <h2>{view === 'drafts' ? tr('المسودات المعلقة', 'Pending drafts') : view === 'memory' ? tr('ذاكرة المحادثة', 'Chat memory') : tr('المساعد الذكي', 'AI assistant')}</h2>
            <p>{view === 'assistant' ? tr('المحادثة الحالية', 'Current conversation') : <><span className="wa-live-dot" /> {selectedChatMode === 'autopilot' ? tr('Auto-Pilot مفعّل', 'Auto-Pilot active') : selectedChatMode === 'copilot' ? tr('Co-Pilot مفعّل', 'Co-Pilot active') : selectedChatMode === 'human' ? tr('الوضع اليدوي', 'Human mode') : tr('جاهز للمتابعة', 'Ready')}</>}</p>
          </div>
        </div>
      </header>

      {error && <p className="wa-inline-error wa-agent-error" role="alert">{error}</p>}
      <div className="wa-agent-scroll">
        {view === 'assistant' ? (
          <Tabs value={activeTab} onValueChange={value => { if (!memoryLock.current && !draftLock.current) { setError(''); setLocalTab(value); onAssistantTabChange?.(value); } }} dir={direction} className="wa-inspector-tabs">
            <TabsList className="wa-inspector-tablist" aria-label={tr('أقسام المساعد', 'Assistant sections')}>
              <TabsTrigger value="review" disabled={memoryBusy || Boolean(workingDraftId)}>{tr('المراجعة', 'Review')}{visibleDrafts.length > 0 && <span className="wa-count wa-count-subtle">{visibleDrafts.length}</span>}</TabsTrigger>
              <TabsTrigger value="memory" disabled={memoryBusy || Boolean(workingDraftId)}>{tr('الذاكرة والأسلوب', 'Memory & style')}</TabsTrigger>
              <TabsTrigger value="proactive" disabled={memoryBusy || Boolean(workingDraftId)}>{tr('الاستباقية', 'Proactive')}</TabsTrigger>
            </TabsList>
            <TabsContent value="review" className="wa-inspector-tabpanel">{queueContent}</TabsContent>
            <TabsContent value="memory" className="wa-inspector-tabpanel">{memoryContent}</TabsContent>
            <TabsContent value="proactive" className="wa-inspector-tabpanel">
              <ProactiveIntelligencePanel onSelectChat={onSelectChat} />
            </TabsContent>
          </Tabs>
        ) : view === 'drafts' ? queueContent : memoryContent}
        {persona && (
          <footer className="wa-agent-footer">
            <span aria-hidden="true" style={{ display: 'contents' }}><ModelIcon model={persona.model} size={17} /></span>
            <span dir="ltr">{persona.model}</span>
            {persona.voiceName && <><span>·</span><span dir="ltr">{persona.voiceName}</span></>}
          </footer>
        )}
      </div>
    </div>
  );
}

/** Shows a suggested reply the way WhatsApp will: one bubble per "|||"-separated part. */
function ReplyBubbles({ text }: { text: string }) {
  const { tr } = useLocale();
  const parts = text.split('|||').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return <p className="wa-proposed-reply" dir="auto">{text}</p>;
  // A bubble's position plus its text is unique within one reply, even if two bubbles repeat.
  const keyed = parts.map((part, position) => ({ part, key: `${position + 1}:${part}` }));
  return (
    <ol className="wa-proposed-bubbles" aria-label={tr(`${parts.length} رسائل متتالية`, `${parts.length} consecutive messages`)}>
      {keyed.map(({ part, key }) => <li key={key} className="wa-proposed-reply" dir="auto">{part}</li>)}
    </ol>
  );
}
