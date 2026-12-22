import { Fragment, memo, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { AlertCircle, ArrowRight, Bot, CalendarPlus, Check, CheckCheck, ChevronDown, Clock3, ContactRound, FileText, Image, Layers, MapPin, MessageCircle, Mic, MoreHorizontal, MousePointerClick, Phone, PhoneMissed, Reply, Send, ShieldCheck, Trash2, UserRound, Users, Video, X, Zap } from 'lucide-react';
import { Gemini } from '@lobehub/icons';
import { ChatAvatar } from './ChatAvatar';
import { MediaAttachment } from './MediaAttachment';
import { RuleTraceNote } from './RuleTraceNote';
import { ClaimGateNote } from './ClaimGateNote';
import { InteractiveComposer } from './InteractiveComposer';
import { GroupMetadataCard } from './GroupMetadataCard';
import { PollComposer } from './PollComposer';
import { canComposeInteractive } from '../lib/interactive-composer';
import { canComposePoll, leadingPollIndexes, pollMessageIdForMessage, pollPercent, snapshotFromResults } from '../lib/poll-composer';
import { LocationContactComposer } from './LocationContactComposer';
import { canComposeLocationContact } from '../lib/location-contact-composer';
import { LiveShareControl } from './LiveShareControl';
import { canShareLiveLocation } from '../lib/live-share';
import { mapsLink } from '../lib/shareable-sources';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu';
import type { AgentMode, ChatMessage, ChatSummary, ContextBudgetStatus, ConversationStatus, GroupPolicy, RuleWindowView, PollSnapshot } from '../api/types';
import { api } from '../api/client';
import { crmApi, type QuickReplyDto } from '../api/crm';
import { useLocale, type Language } from '../locale-context';
import { ContextCompressionModal } from './ContextCompressionModal';
import { useModalDismiss } from '../hooks/useModalDismiss';

/**
 * #504: live-share status with honest staleness — a share past its
 * window reads as ended even when the final update never arrived.
 */
function liveLocationStatus(
  live: NonNullable<ChatMessage['liveLocation']>,
  tr: (ar: string, en: string) => string,
): string {
  const now = Date.now();
  const ended = live.endedAt !== undefined
    || (live.durationSeconds !== undefined && now > live.startedAt + live.durationSeconds * 1000);
  const ageMin = Math.max(0, Math.round((now - live.updatedAt) / 60_000));
  const age = ageMin < 1 ? tr('الآن', 'just now') : tr(`قبل ${ageMin} دقيقة`, `${ageMin} min ago`);
  return ended
    ? tr(`انتهى · آخر موقع معروف ${age}`, `Ended · last known position ${age}`)
    : tr(`مباشر · آخر تحديث ${age}`, `Live · updated ${age}`);
}

interface ChatThreadProps {
  chat?: ChatSummary;
  messages: ChatMessage[];
  pendingDraftCount?: number;
  onSendMessage: (text: string, replyToMessageId?: string, clientMutationId?: string) => Promise<void>;
  onRetrySendIntent: (intentId: string, clientMutationId: string) => Promise<void>;
  onSendReaction: (messageId: string, emoji: string) => Promise<void>;
  /** WA-024: false when the active transport cannot send reactions. */
  reactionsEnabled?: boolean;
  interactiveEnabled?: boolean;
  /** #497: owner native-poll sending (Baileys transport capability). */
  pollEnabled?: boolean;
  /** #498: owner location/contact sends enabled by the capability row. */
  locationContactEnabled?: boolean;
  /** #504: owner live-location shares enabled by the capability row (Baileys only). */
  liveLocationEnabled?: boolean;
  onChangeMode: (mode: AgentMode) => Promise<void>;
  /** #292: sets when the assistant may speak in a group chat. */
  onChangeGroupPolicy?: (policy: GroupPolicy) => Promise<void>;
  /** #419: sets the conversation lifecycle status (open/pending/resolved). */
  onChangeStatus?: (status: ConversationStatus) => Promise<void>;
  /** #419: assigns the conversation to the owner or a roster member; null unassigns. */
  onChangeAssignee?: (assignee: string | null) => Promise<void>;
  onBack: () => void;
  onOpenInspector: () => void;
  onDeleteChat?: (chatId: string) => Promise<void>;
  onClearMessages?: (chatId: string) => Promise<void>;
  /** #461: opens the agenda booking surface prefilled with this contact. */
  onBookAppointment?: (chatId: string) => void;
}

const modeOptions = [
  { value: 'autopilot', ar: 'تلقائي', en: 'Auto-Pilot', descriptionAr: 'المساعد يرد تلقائيًا', descriptionEn: 'AI replies automatically', icon: Bot },
  { value: 'copilot', ar: 'بالموافقة', en: 'Co-Pilot', descriptionAr: 'تراجع الرد قبل الإرسال', descriptionEn: 'Review replies before sending', icon: ShieldCheck },
  { value: 'human', ar: 'يدوي', en: 'Human', descriptionAr: 'أنت تتولى الردود', descriptionEn: 'You handle replies', icon: UserRound },
] as const;

const statusOptions = [
  { value: 'open', ar: 'مفتوحة', en: 'Open', descriptionAr: 'محتاجة متابعة', descriptionEn: 'Needs handling', icon: MessageCircle },
  { value: 'pending', ar: 'معلّقة', en: 'Pending', descriptionAr: 'متوقفة مؤقتًا ولسه بتتابع', descriptionEn: 'Parked, still handled', icon: Clock3 },
  { value: 'resolved', ar: 'اتقفلت', en: 'Resolved', descriptionAr: 'خلصت؛ رسالة جديدة هتفتحها تاني', descriptionEn: 'Done; a new message reopens it', icon: CheckCheck },
] as const;

const groupPolicyOptions = [
  { value: 'mentions_only', ar: 'لما حد يذكرني بس', en: 'Only when mentioned', descriptionAr: 'يرد لو حد عمله منشن أو رد على رسالته', descriptionEn: 'Replies to a mention or a reply to its message' },
  { value: 'assist', ar: 'الأسئلة والمنشن', en: 'Questions and mentions', descriptionAr: 'يرد كمان على سؤال مفتوح محدش رد عليه', descriptionEn: 'Also answers an open question nobody answered' },
  { value: 'all', ar: 'كل رسالة', en: 'Every message', descriptionAr: 'زي الأول: كل رسالة توصل للمساعد', descriptionEn: 'As before: every message reaches the assistant' },
  { value: 'off', ar: 'مايردش خالص', en: 'Never', descriptionAr: 'الرسايل تتحفظ من غير رد', descriptionEn: 'Messages are kept without a reply' },
] as const;

function localDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  if (!Number.isFinite(d.getTime())) return '';
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function messageDate(timestamp: number, language: Language): string {
  return new Date(timestamp).toLocaleDateString(language === 'ar' ? 'ar-EG' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function messageTime(timestamp: number, language: Language): string {
  return new Date(timestamp).toLocaleTimeString(language === 'ar' ? 'ar-EG' : 'en-US', { hour: 'numeric', minute: '2-digit' });
}

function isolatePhoneNumbers(text: string) {
  const parts: Array<string | ReactElement> = [];
  let offset = 0;
  for (const match of text.matchAll(/\+[0-9]{7,20}/g)) {
    parts.push(text.slice(offset, match.index));
    parts.push(<bdi dir="ltr" key={match.index + ':' + match[0]}>{match[0]}</bdi>);
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  return parts;
}

function isMediaMarker(text:string,type:ChatMessage['type']) {
  return type==='image'?/^(?:📷\s*)?\[(?:صورة|image)\]$/i.test(text.trim()):
    type==='video'?/^(?:🎥\s*)?\[(?:فيديو|video)\]$/i.test(text.trim()):false;
}

export const ChatThread = memo(function ChatThread({ chat, messages, pendingDraftCount = 0, onSendMessage, onRetrySendIntent, onSendReaction, onChangeMode, onChangeGroupPolicy, onChangeStatus, onChangeAssignee, onBack, onOpenInspector, onDeleteChat, onClearMessages, onBookAppointment, reactionsEnabled = true, interactiveEnabled = false, pollEnabled = false, locationContactEnabled = false, liveLocationEnabled = false }: ChatThreadProps) {
  const { language, tr, direction } = useLocale();
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [changingMode, setChangingMode] = useState(false);
  const [changingGroupPolicy, setChangingGroupPolicy] = useState(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [error, setError] = useState('');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [confirmRetryId, setConfirmRetryId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [showManageModal, setShowManageModal] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [contextStatus, setContextStatus] = useState<ContextBudgetStatus | null>(null);
  const [ruleWindows, setRuleWindows] = useState<RuleWindowView[]>([]);
  const [showContextModal, setShowContextModal] = useState(false);
  const [showQuickReplies, setShowQuickReplies] = useState(false);
  const [quickReplies, setQuickReplies] = useState<QuickReplyDto[]>([]);
  const [loadingQuickReplies, setLoadingQuickReplies] = useState(false);
  const [quickReplyError, setQuickReplyError] = useState(false);
  const [pollOverrides, setPollOverrides] = useState<Record<string, PollSnapshot>>({});
  const [closingPollId, setClosingPollId] = useState<string | null>(null);
  const sendMutationId = useRef(crypto.randomUUID());
  const retryMutationIds = useRef(new Map<string, string>());
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const field = composerInputRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = Math.min(field.scrollHeight, 144) + 'px';
  }, [inputText, chat?.id]);

  const manageDialogRef = useModalDismiss(showManageModal, () => setShowManageModal(false));

  useEffect(() => {
    if (!chat?.id) {
      setContextStatus(null);
      return undefined;
    }
    let cancelled = false;
    const loadContext = async (chatId: string) => {
      try {
        const res = await api.getContextStatus(chatId);
        if (!cancelled) setContextStatus(res.status);
      } catch (err) {
        if (!cancelled) console.warn('[ChatThread] Failed to fetch context status:', err);
      }
    };
    void loadContext(chat.id);
    return () => { cancelled = true; };
  }, [chat?.id, messages.length]);

  // #321: the continuous-rule windows governing this chat right now, refreshed with the thread.
  useEffect(() => {
    if (!chat?.id) {
      setRuleWindows([]);
      return undefined;
    }
    let cancelled = false;
    const loadWindows = async (chatId: string) => {
      try {
        const res = await api.getRuleWindows(chatId);
        if (!cancelled) setRuleWindows(res.windows);
      } catch (err) {
        if (!cancelled) console.warn('[ChatThread] Failed to fetch rule windows:', err);
      }
    };
    void loadWindows(chat.id);
    return () => { cancelled = true; };
  }, [chat?.id, messages.length]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end', behavior: 'auto' });
  }, [messages, chat?.id]);

  const openQuickReplies = async () => {
    const nextOpen = !showQuickReplies;
    setShowQuickReplies(nextOpen);
    if (nextOpen && quickReplies.length === 0) {
      setLoadingQuickReplies(true);
      setQuickReplyError(false);
      try {
        const res = await crmApi.listQuickReplies();
        setQuickReplies(res.quickReplies ?? []);
      } catch {
        setQuickReplyError(true);
      } finally {
        setLoadingQuickReplies(false);
      }
    }
  };

  const insertQuickReply = async (qr: QuickReplyDto) => {
    setShowQuickReplies(false);
    try {
      const res = await crmApi.renderQuickReply(qr.id, chat?.id);
      setInputText(res.rendered);
    } catch {
      setInputText(qr.contentText);
    }
    sendMutationId.current = crypto.randomUUID();
    composerInputRef.current?.focus();
  };

  const handleSend = async (event: FormEvent) => {
    event.preventDefault();
    if (!inputText.trim() || sending || (showQuickReplies && inputText.startsWith('/'))) return;
    setSending(true);
    setError('');
    try {
      await onSendMessage(inputText.trim(), replyingTo?.id, sendMutationId.current);
      sendMutationId.current = crypto.randomUUID();
      setInputText('');
      setReplyingTo(null);
    } catch {
      setError(tr('تعذّر إرسال الرسالة. حاول مرة تانية', 'Could not send the message. Try again'));
    } finally {
      setSending(false);
    }
  };

  const retryIntent = async (intentId: string) => {
    if (confirmRetryId !== intentId) {
      retryMutationIds.current.set(intentId, crypto.randomUUID());
      setConfirmRetryId(intentId);
      return;
    }
    const mutationId = retryMutationIds.current.get(intentId);
    if (!mutationId) return;
    setRetryingId(intentId);
    setError('');
    try {
      await onRetrySendIntent(intentId, mutationId);
      setConfirmRetryId(null);
    } catch {
      setError(tr('تعذّرت إعادة الإرسال. راجع حالة الرسالة قبل المحاولة مرة تانية', 'Retry failed. Check the message status before trying again'));
    } finally {
      setRetryingId(null);
    }
  };

  const closePoll = async (message: ChatMessage) => {
    if (!chat) return;
    const pollMessageId = pollMessageIdForMessage(message);
    if (closingPollId === pollMessageId) return;
    setClosingPollId(pollMessageId);
    setError('');
    try {
      const response = await api.closePoll(chat.id, pollMessageId);
      setPollOverrides((previous) => ({ ...previous, [message.id]: snapshotFromResults(response.poll) }));
    } catch {
      setError(tr('تعذّر قفل الاستطلاع. حاول مرة تانية', 'Could not close the poll. Try again'));
    } finally {
      setClosingPollId(null);
    }
  };

  const changeMode = async (mode: AgentMode) => {
    if (!chat || chat.agentMode === mode || changingMode) return;
    setChangingMode(true);
    try {
      await onChangeMode(mode);
      setError('');
    } catch (err) {
      // WA-AUDIT-09: autopilot stays off until the assistant persona has been saved once.
      setError(err instanceof Error && err.message === 'persona_not_configured'
        ? tr('احفظ إعدادات شخصية المساعد أولًا قبل تشغيل الوضع التلقائي', 'Save the assistant persona in Settings before turning on autopilot')
        : tr('تعذّر تغيير وضع المحادثة', 'Could not change the chat mode'));
    } finally {
      setChangingMode(false);
    }
  };

  const changeStatus = async (status: ConversationStatus) => {
    if (!chat || !onChangeStatus || changingStatus || (chat.conversationStatus ?? 'open') === status) return;
    setChangingStatus(true);
    try {
      await onChangeStatus(status);
      setError('');
    } catch {
      setError(tr('تعذّر تغيير حالة المحادثة', 'Could not change the conversation status'));
    } finally {
      setChangingStatus(false);
    }
  };

  const changeAssignee = async (assignee: string | null) => {
    if (!chat || !onChangeAssignee || changingStatus || (chat.assignee ?? null) === assignee) return;
    setChangingStatus(true);
    try {
      await onChangeAssignee(assignee);
      setError('');
    } catch {
      setError(tr('تعذّر تغيير المسؤول عن المحادثة', 'Could not change the conversation assignee'));
    } finally {
      setChangingStatus(false);
    }
  };

  const changeGroupPolicy = async (policy: GroupPolicy) => {
    if (!chat || !onChangeGroupPolicy || changingGroupPolicy || (chat.groupPolicy ?? 'all') === policy) return;
    setChangingGroupPolicy(true);
    try {
      await onChangeGroupPolicy(policy);
      setError('');
    } catch {
      setError(tr('تعذّر تغيير طريقة الرد في المجموعة', 'Could not change when to reply in this group'));
    } finally {
      setChangingGroupPolicy(false);
    }
  };

  const scrollToMessage = (messageId: string) => {
    const element = document.getElementById('msg-' + messageId);
    if (!element) return;
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedId(messageId);
    window.setTimeout(() => setHighlightedId(null), 1800);
  };

  if (!chat) {
    return (
      <main className="wa-thread wa-thread-empty">
        <div className="wa-welcome-icon"><MessageCircle size={34} /></div>
        <h2>{tr('اختار محادثة علشان تبدأ', 'Select a conversation')}</h2>
        <p>{tr('تابع الرسائل، راجع ردود المساعد، أو رد بنفسك في أي وقت', 'Read messages, review AI drafts, or reply yourself at any time')}</p>
      </main>
    );
  }

  const visibleMessages = messages.filter((message) =>
    message.deletedAt !== undefined ||
    (Boolean(message.text?.trim()) && message.text !== '[رسالة]') ||
    ['audio', 'image', 'video', 'document'].includes(message.type)
  );

  const currentMode = modeOptions.find((mode) => mode.value === chat.agentMode) ?? modeOptions[0];
  const currentStatus = statusOptions.find((option) => option.value === (chat.conversationStatus ?? 'open')) ?? statusOptions[0];
  // #419: a resolved conversation reopens to open before it can be parked as pending.
  const availableStatuses = statusOptions.filter(
    (option) => !(currentStatus.value === 'resolved' && option.value === 'pending'),
  );
  const statusLabel = tr('حالة المحادثة', 'Conversation status') + ': ' + tr(currentStatus.ar, currentStatus.en)
    + (chat.assignee === 'owner' ? ' · ' + tr('مسندة ليك', 'Assigned to you') : chat.assignee ? ' · ' + tr('مسندة', 'Assigned') : '');
  // A group stored before the reply rule existed keeps the old behaviour: every message.
  const currentGroupPolicy = groupPolicyOptions.find((option) => option.value === (chat.groupPolicy ?? 'all')) ?? groupPolicyOptions[0];
  const groupPolicyLabel = tr('الرد في المجموعة', 'When to reply in this group') + ': ' + tr(currentGroupPolicy.ar, currentGroupPolicy.en);
  const filteredQuickReplies = quickReplies.filter((qr) => {
    const query = inputText.startsWith('/') ? inputText.slice(1).toLocaleLowerCase() : '';
    return !query || qr.title.toLocaleLowerCase().includes(query) || (qr.shortcut?.toLocaleLowerCase().includes(query) ?? false);
  });

  return (
    <main className="wa-thread" aria-label={tr('محادثة ', 'Conversation with ') + chat.name}>
      <header className="wa-thread-header">
        <button type="button" className="wa-thread-back wa-icon-button" onClick={onBack} aria-label={tr('العودة للمحادثات', 'Back to chats')}><ArrowRight size={21} /></button>
        <ChatAvatar chat={chat} variant="thread" />
        <div className="wa-thread-contact">
          <h2><bdi dir="auto">{chat.name}</bdi> {chat.isGroup && <span className="wa-group-label">{tr('مجموعة', 'Group')}</span>}</h2>
          {chat.phoneNumber && (!/^[+\d\s().-]+$/.test(chat.name.trim()) || chat.name.replace(/[^0-9]/g,'') !== chat.phoneNumber.replace(/[^0-9]/g,'')) && <p><bdi dir="ltr">{chat.phoneNumber}</bdi></p>}
        </div>
        {pendingDraftCount > 0 && (
          <button type="button" className="wa-review-trigger" onClick={onOpenInspector} aria-controls="wa-agent-panel"
            aria-label={tr('مراجعة ' + pendingDraftCount + ' ردود معلقة', 'Review ' + pendingDraftCount + (pendingDraftCount === 1 ? ' pending reply' : ' pending replies'))}>
            <ShieldCheck size={16} aria-hidden="true" /><span>{tr('مراجعة', 'Review')}</span><span className="wa-review-count">{pendingDraftCount}</span>
          </button>
        )}
        <div className="wa-thread-mode">
          <DropdownMenu dir={direction} modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" className={'wa-mode-trigger is-' + currentMode.value} disabled={changingMode} aria-label={tr('وضع المحادثة', 'Chat mode') + ': ' + (changingMode ? tr('جارٍ التغيير', 'Changing…') : tr(currentMode.ar, currentMode.en))}>
                <currentMode.icon size={16} aria-hidden="true" />
                <span>{changingMode ? tr('جارٍ التغيير', 'Changing…') : tr(currentMode.ar, currentMode.en)}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="wa-mode-menu" sideOffset={8}>
              <DropdownMenuLabel>{tr('وضع المحادثة', 'Chat mode')}</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={chat.agentMode} onValueChange={(value) => {
                const option = modeOptions.find((mode) => mode.value === value);
                if (option) void changeMode(option.value);
              }}>
                {modeOptions.map((mode) => (
                  <DropdownMenuRadioItem key={mode.value} value={mode.value} className="wa-mode-option">
                    <mode.icon size={17} aria-hidden="true" />
                    <span><strong>{tr(mode.ar, mode.en)}</strong><small>{tr(mode.descriptionAr, mode.descriptionEn)}</small></span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {onChangeStatus && (
          <div className="wa-thread-mode">
            <DropdownMenu dir={direction} modal={false}>
              <DropdownMenuTrigger asChild>
                <button type="button" className={'wa-mode-trigger wa-status-trigger is-' + currentStatus.value} disabled={changingStatus} aria-label={statusLabel} title={statusLabel}>
                  <currentStatus.icon size={16} aria-hidden="true" />
                  <span>{changingStatus ? tr('جارٍ التغيير', 'Changing…') : tr(currentStatus.ar, currentStatus.en)}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="wa-mode-menu" sideOffset={8}>
                <DropdownMenuLabel>{tr('حالة المحادثة', 'Conversation status')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={currentStatus.value} onValueChange={(value) => {
                  const option = availableStatuses.find((candidate) => candidate.value === value);
                  if (option) void changeStatus(option.value);
                }}>
                  {availableStatuses.map((option) => (
                    <DropdownMenuRadioItem key={option.value} value={option.value} className="wa-mode-option">
                      <option.icon size={17} aria-hidden="true" />
                      <span><strong>{tr(option.ar, option.en)}</strong><small>{tr(option.descriptionAr, option.descriptionEn)}</small></span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {onChangeAssignee && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>{tr('المسؤول عنها', 'Assigned to')}</DropdownMenuLabel>
                    {chat.assignee !== 'owner' ? (
                      <DropdownMenuItem className="wa-mode-option" onSelect={() => void changeAssignee('owner')}>
                        <UserRound size={17} aria-hidden="true" />
                        <span><strong>{tr('اسندها ليا', 'Assign to me')}</strong></span>
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem className="wa-mode-option" onSelect={() => void changeAssignee(null)}>
                        <X size={17} aria-hidden="true" />
                        <span><strong>{tr('شيل الإسناد', 'Unassign')}</strong></span>
                      </DropdownMenuItem>
                    )}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        {chat.isGroup && onChangeGroupPolicy && (
          <div className="wa-thread-mode">
            <DropdownMenu dir={direction} modal={false}>
              <DropdownMenuTrigger asChild>
                <button type="button" className="wa-mode-trigger" disabled={changingGroupPolicy} aria-label={groupPolicyLabel} title={groupPolicyLabel}>
                  <Users size={16} aria-hidden="true" />
                  <span>{changingGroupPolicy ? tr('جارٍ التغيير', 'Changing…') : tr(currentGroupPolicy.ar, currentGroupPolicy.en)}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="wa-mode-menu" sideOffset={8}>
                <DropdownMenuLabel>{tr('الرد في المجموعة', 'When to reply in this group')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={currentGroupPolicy.value} onValueChange={(value) => {
                  const option = groupPolicyOptions.find((candidate) => candidate.value === value);
                  if (option) void changeGroupPolicy(option.value);
                }}>
                  {groupPolicyOptions.map((option) => (
                    <DropdownMenuRadioItem key={option.value} value={option.value} className="wa-mode-option">
                      <span><strong>{tr(option.ar, option.en)}</strong><small>{tr(option.descriptionAr, option.descriptionEn)}</small></span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        <div className="wa-thread-actions">
          {contextStatus && (
            <button
              type="button"
              className="wa-context-trigger"
              onClick={() => setShowContextModal(true)}
              aria-label={tr('السياق','Context')+' '+Math.round(contextStatus.currentTokens / Math.max(1,contextStatus.targetContextBudget)*100)+'% '+tr('استهلاك السياق','context usage')}
              title={tr('استهلاك السياق', 'Context usage')+' '+Math.round(contextStatus.currentTokens / Math.max(1,contextStatus.targetContextBudget)*100)+'%'}
            >
              <Layers size={16} />
              <span>{tr('السياق','Context')} <bdi dir="ltr">{Math.round(contextStatus.currentTokens / Math.max(1,contextStatus.targetContextBudget) * 100)}%</bdi></span>
            </button>
          )}
          <button
            type="button"
            className="wa-icon-button"
            onClick={() => setShowManageModal(true)}
            aria-label={tr('إدارة بيانات المحادثة', 'Manage chat data')}
            title={tr('إدارة بيانات المحادثة', 'Manage chat data')}
          >
            <MoreHorizontal size={20} />
          </button>
          {onBookAppointment && chat && !chat.isGroup && (
            <button type="button" className="wa-icon-button" onClick={() => onBookAppointment(chat.id)} aria-label={tr('حجز موعد', 'Book appointment')} title={tr('حجز موعد', 'Book appointment')}><CalendarPlus size={20} /></button>
          )}
          <button type="button" className="wa-thread-agent wa-icon-button" onClick={onOpenInspector} aria-label={tr('عرض المساعد الذكي', 'Show AI assistant')} title={tr('عرض المساعد الذكي', 'Show AI assistant')}><Gemini.Color size={21} /></button>
        </div>
      </header>

      {chat.isGroup && <GroupMetadataCard key={chat.id} groupId={chat.id} />}
      {ruleWindows.length > 0 && (
        <div className="wa-rule-windows" role="note" aria-label={tr('قواعد مكملة شغالة في المحادثة دي', 'Continuous rules active in this chat')}>
          <strong>{tr('قواعد مكملة شغالة', 'Active continuous rules')}</strong>
          {ruleWindows.map((window) => (
            <span key={window.ruleId} className="wa-rule-windows-item">
              <span dir="ltr">{window.ruleId}</span>
              <span dir="auto">{window.action}</span>
              <span>{tr(`فاضل ${window.turnsRemaining} من ${window.continuousTurns} ردود`, `${window.turnsRemaining} of ${window.continuousTurns} turns left`)}</span>
            </span>
          ))}
        </div>
      )}

      <div className="wa-message-canvas">
        <div className="wa-message-stream">
          {visibleMessages.length === 0 ? (
            <p className="wa-thread-empty-message">{tr('لسه مفيش رسائل في المحادثة دي', 'No messages in this conversation yet')}</p>
          ) : visibleMessages.map((message, index) => {
            const quotedFallback = message.replyToId ? messages.find((item) => item.id === message.replyToId) : undefined;
            const quoted = quotedFallback ? {
              id: quotedFallback.id,
              sender: quotedFallback.sender,
              senderName: quotedFallback.isFromMe ? tr('أنت', 'You') : (quotedFallback.senderName || tr('جهة الاتصال', 'Contact')),
              text: quotedFallback.deletedAt !== undefined
                ? tr('رسالة محذوفة', 'Deleted message')
                : (quotedFallback.text || quotedFallback.transcription || '[' + quotedFallback.type + ']'),
              edited: quotedFallback.editedAt !== undefined,
              deleted: quotedFallback.deletedAt !== undefined
            } : message.quotedMessage;
            const { sendIntentId } = message;
            const isOutbound = message.isFromMe;
            const day = localDateKey(message.timestamp);
            const previous = visibleMessages[index - 1];
            const startsDay = Boolean(day && (!previous || localDateKey(previous.timestamp) !== day));
            const pollSnapshot = message.poll ? (pollOverrides[message.id] ?? message.poll) : undefined;
            const pollLeading = pollSnapshot ? leadingPollIndexes(pollSnapshot) : [];
            const pollMessageId = pollSnapshot ? pollMessageIdForMessage(message) : undefined;
            // #500: call entries are timeline markers, not bubbles: centered,
            // icon + outcome text + time, with no reply/react affordances.
            if (message.type === 'call') {
              const missed = message.text.includes('فائتة') || message.text.includes('مرفوضة');
              return (
                <Fragment key={message.id}>
                  {startsDay && <div className="wa-message-date"><time dateTime={day}>{messageDate(message.timestamp, language)}</time></div>}
                  <div className="wa-call-marker" role="note" aria-label={message.text}>
                    {missed ? <PhoneMissed size={14} aria-hidden="true" /> : <Phone size={14} aria-hidden="true" />}
                    <span dir="auto">{message.text}</span>
                    <time dir="auto">{messageTime(message.timestamp, language)}</time>
                  </div>
                </Fragment>
              );
            }
            return (
              <Fragment key={message.id}>
                {startsDay && <div className="wa-message-date"><time dateTime={day}>{messageDate(message.timestamp, language)}</time></div>}
              <article id={'msg-' + message.id} className={'wa-message ' + (isOutbound ? 'is-outbound' : 'is-inbound') + (message.reactions?.length ? ' has-reactions' : '')}>
                <div className={'wa-bubble ' + (highlightedId === message.id ? 'is-highlighted' : '')}>
                  {quoted && (
                    <button type="button" className="wa-quoted-message" onClick={() => scrollToMessage(quoted.id)} title={tr('الانتقال للرسالة الأصلية', 'Jump to quoted message')}>
                      <strong>{quoted.senderName || tr('رسالة سابقة', 'Earlier message')}</strong>
                      <span>{quoted.deleted ? tr('رسالة محذوفة', 'Deleted message') : quoted.text}{quoted.edited && !quoted.deleted ? ' · ' + tr('معدّلة', 'edited') : ''}</span>
                    </button>
                  )}
                  {message.deletedAt !== undefined && (
                    <p className="wa-deleted-message" role="note">{tr('تم حذف هذه الرسالة', 'This message was deleted')}</p>
                  )}
                  {message.nativeChoice && !isOutbound && message.replyToId && (
                    <small className="wa-native-choice-label">{tr('اختيار من رسالة واتساب', 'WhatsApp choice selected')}</small>
                  )}
                  {message.deletedAt === undefined && message.type === 'audio' && (
                    <div className="wa-audio-note">
                      <span className="wa-audio-icon"><Mic size={17} /></span>
                      <div>
                        <strong>{tr('رسالة صوتية', 'Voice message')}{message.transcription && <span className="wa-transcript-label">{tr('النص المفرغ', 'Transcript')}</span>}</strong>
                        <span dir="auto">{message.transcription || message.text || tr('رسالة صوتية', 'Voice message')}</span>
                      </div>
                    </div>
                  )}
                  {message.deletedAt === undefined && message.type === 'image' && message.mediaUrl && <img className="wa-media-image" src={message.mediaUrl} alt={tr('صورة مرفقة', 'Attached image')} loading="lazy" />}
                  {message.deletedAt === undefined && message.type === 'video' && message.mediaUrl && <>
                    <video className="wa-media-image" src={message.mediaUrl} controls preload="metadata" aria-label={tr('فيديو مرفق', 'Attached video')}>
                      <track kind="captions" srcLang={language} label={tr('الترجمة النصية غير متوفرة', 'Captions unavailable')} src="data:text/vtt;charset=utf-8,WEBVTT%0A%0A" />
                    </video>
                    <a href={message.mediaUrl} target="_blank" rel="noreferrer">
                      {tr('فتح الفيديو المرفق', 'Open attached video')}
                    </a>
                  </>}
                  {message.deletedAt === undefined && !message.mediaUrl && message.mediaAffordance && <MediaAttachment message={message} />}
                  {message.deletedAt === undefined && message.type === 'document' && !message.mediaAffordance && <div className="wa-document-note"><FileText size={20} /><span>{tr('مستند مرفق', 'Attached document')}</span></div>}
                  {message.deletedAt === undefined && (message.type==='image'||message.type==='video')&&!message.mediaUrl&&!message.mediaAffordance&&<div className="wa-media-placeholder">{message.type==='image'?<Image size={24}/>:<Video size={24}/>}<div><strong>{message.type==='image'?tr('صورة','Image'):tr('فيديو','Video')}</strong><small>{tr('المعاينة غير متاحة','Preview unavailable')}</small></div></div>}
                  {message.deletedAt === undefined && message.type !== 'audio' && !pollSnapshot && !(message.type === 'location' && message.location) && !(message.type === 'contact' && message.contact) && !(message.type === 'live-location' && message.liveLocation) && message.text && message.text !== '[رسالة]' && !isMediaMarker(message.text,message.type) && <p className="wa-message-text" dir="auto">{isolatePhoneNumbers(message.interactive ? message.interactive.body : message.text)}</p>}
                  {message.deletedAt === undefined && message.type === 'location' && (
                    <div className="wa-location-note">
                      <MapPin size={17} aria-hidden="true" />
                      <div>
                        <strong dir="auto">{message.location?.name || tr('موقع', 'Location')}</strong>
                        {message.location?.address && <span dir="auto">{message.location.address}</span>}
                        {message.location && <small dir="ltr">{message.location.latitude}, {message.location.longitude}</small>}
                        {message.location && (
                          <a href={mapsLink(message.location.latitude, message.location.longitude)} target="_blank" rel="noreferrer">
                            {tr('فتح في الخرائط', 'Open in Maps')}
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                  {message.deletedAt === undefined && message.type === 'live-location' && (
                    <div className="wa-location-note">
                      <MapPin size={17} aria-hidden="true" />
                      <div>
                        <strong dir="auto">{tr('موقع مباشر', 'Live location')}</strong>
                        {message.liveLocation?.caption && <span dir="auto">{message.liveLocation.caption}</span>}
                        {message.liveLocation && <small dir="ltr">{message.liveLocation.latitude}, {message.liveLocation.longitude}</small>}
                        {message.liveLocation && (
                          <span dir="auto">{liveLocationStatus(message.liveLocation, tr)}</span>
                        )}
                        {message.liveLocation && (
                          <a href={mapsLink(message.liveLocation.latitude, message.liveLocation.longitude)} target="_blank" rel="noreferrer">
                            {tr('فتح في الخرائط', 'Open in Maps')}
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                  {message.deletedAt === undefined && message.type === 'contact' && (message.sharedContacts ?? (message.contact ? [message.contact] : [undefined])).map((card, cardIndex) => (
                    <div className="wa-contact-note" key={card ? `${card.displayName}-${cardIndex}` : 'card'}>
                      <ContactRound size={17} aria-hidden="true" />
                      <div>
                        <strong dir="auto">{card?.displayName || tr('بطاقة تواصل', 'Contact card')}</strong>
                        {card?.organization && <span dir="auto">{card.organization}</span>}
                        {card?.phones.map((phone) => (
                          <small key={phone.waId} dir="ltr">{phone.phone}</small>
                        ))}
                        {card?.emails?.map((email) => (
                          <small key={email} dir="ltr">{email}</small>
                        ))}
                      </div>
                    </div>
                  ))}
                  {message.interactive && (
                    <div className="wa-interactive-choices" aria-label={tr('الاختيارات المعروضة', 'Offered choices')}>
                      {message.interactive.kind === 'buttons'
                        ? message.interactive.buttons.map((button) => (
                          <span key={button.id} className="wa-choice-chip" dir="auto">{button.title}</span>
                        ))
                        : message.interactive.sections.map((section) => (
                          <div key={section.rows.map((row) => row.id).join(',')} className="wa-choice-section">
                            {section.title && <strong dir="auto">{section.title}</strong>}
                            {section.rows.map((row) => (
                              <span key={row.id} className="wa-choice-chip" dir="auto">
                                {row.title}{row.description ? <small>{row.description}</small> : null}
                              </span>
                            ))}
                          </div>
                        ))}
                    </div>
                  )}
                  {message.interactiveSelection && (
                    <div className="wa-selection-chip" dir="auto">
                      <MousePointerClick size={13} aria-hidden="true" />
                      <span>{tr('اختيار العميل', 'Customer choice')}: {message.interactiveSelection.selectedTitle}</span>
                      {message.interactiveSelection.status !== 'matched' && (
                        <small>{tr('اختيار قديم أو غير معروف، لم يُنفذ تلقائياً', 'Stale or unknown choice, not acted on automatically')}</small>
                      )}
                    </div>
                  )}
                  {pollSnapshot && (
                    <section className="wa-poll" aria-label={tr('استطلاع', 'Poll')}>
                      <div className="wa-poll-header">
                        <strong dir="auto">{pollSnapshot.question}</strong>
                        <span className={'wa-poll-state is-' + pollSnapshot.state}>
                          {pollSnapshot.state === 'open' ? tr('مفتوح', 'Open') : pollSnapshot.state === 'closed' ? tr('مقفول', 'Closed') : tr('منتهي', 'Expired')}
                        </span>
                      </div>
                      <div className="wa-poll-meta">
                        <span>{tr(`${pollSnapshot.totalVoters} مصوّت`, `${pollSnapshot.totalVoters} voters`)}</span>
                        {pollSnapshot.selectableCount > 1 && <span>{tr(`اختر لحد ${pollSnapshot.selectableCount}`, `Choose up to ${pollSnapshot.selectableCount}`)}</span>}
                        {pollSnapshot.state === 'open' && pollSnapshot.expiresAt && (
                          <span>{tr('ينتهي', 'Ends')} {messageTime(pollSnapshot.expiresAt, language)}</span>
                        )}
                      </div>
                      <div className="wa-poll-options">
                        {pollSnapshot.tallies.map((tally) => {
                          const percent = pollPercent(tally.votes, pollSnapshot.totalVoters);
                          const leading = pollLeading.includes(tally.index);
                          return (
                            <div key={tally.index} className={'wa-poll-option' + (leading ? ' is-leading' : '')}>
                              <span className="wa-poll-fill" style={{ width: `${percent}%` }} aria-hidden="true" />
                              <span className="wa-poll-option-name" dir="auto">{tally.name}</span>
                              <span className="wa-poll-option-count"><bdi dir="ltr">{tally.votes}</bdi> · <bdi dir="ltr">{percent}%</bdi></span>
                            </div>
                          );
                        })}
                      </div>
                      {isOutbound && pollSnapshot.state === 'open' && pollMessageId && (
                        <button
                          type="button"
                          className="wa-poll-close"
                          disabled={closingPollId === pollMessageId}
                          onClick={() => void closePoll(message)}
                        >
                          {closingPollId === pollMessageId ? tr('جاري القفل', 'Closing') : tr('قفل الاستطلاع', 'Close poll')}
                        </button>
                      )}
                    </section>
                  )}
                  {isOutbound && message.deliveryState && (
                    <div className={'wa-delivery-status is-' + message.deliveryState} role={message.deliveryState === 'uncertain' ? 'alert' : 'status'}>
                      {message.deliveryState === 'uncertain' || message.deliveryState === 'failed' ? <AlertCircle size={15} aria-hidden="true" /> : <Clock3 size={15} aria-hidden="true" />}
                      <div className="wa-delivery-details">
                        <strong>{message.deliveryState === 'queued' ? tr('بانتظار الإرسال', 'Queued for sending') : message.deliveryState === 'attempting' ? tr('جارٍ الإرسال', 'Sending') : message.deliveryState === 'uncertain' ? tr('الإرسال غير مؤكد، راجع واتساب قبل إعادة المحاولة', 'Send unconfirmed. Check WhatsApp before retrying') : tr('تعذّر الإرسال', 'Send failed')}</strong>
                        {message.lastAttemptAt && <small>{tr('آخر محاولة', 'Last attempt')}: {messageTime(message.lastAttemptAt, language)}</small>}
                        {message.nativeMessageId && <small dir="auto">ID: {message.nativeMessageId}</small>}
                        {message.deliveryState === 'uncertain' && sendIntentId && (
                          <div className="wa-delivery-actions">
                            <button type="button" disabled={retryingId === sendIntentId} onClick={() => void retryIntent(sendIntentId)}>
                              {retryingId === sendIntentId ? tr('جارٍ التحقق', 'Processing') : confirmRetryId === sendIntentId ? tr('تأكيد إعادة الإرسال', 'Confirm retry') : tr('إعادة الإرسال بعد المراجعة', 'Retry after checking')}
                            </button>
                            {confirmRetryId === sendIntentId && <button type="button" onClick={() => setConfirmRetryId(null)}>{tr('إلغاء', 'Cancel')}</button>}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                  {isOutbound && message.ruleTrace && <RuleTraceNote trace={message.ruleTrace} tr={tr} />}
                  {isOutbound && message.claimGate && <ClaimGateNote trace={message.claimGate} tr={tr} />}
                  <div className="wa-message-meta">
                    {message.editedAt !== undefined && message.deletedAt === undefined && (
                      <span className="wa-edited-marker">{tr('معدّلة', 'edited')}</span>
                    )}
                    <time dir="auto">{messageTime(message.timestamp, language)}</time>
                    {isOutbound && (message.status === 'pending'
                      ? <Clock3 size={13} aria-label={tr('قيد الإرسال', 'Pending')} />
                      : message.status === 'sent'
                        ? <Check size={14} aria-label={tr('أُرسلت إلى واتساب', 'Sent to WhatsApp')} />
                        : message.status === 'delivered'
                          ? <CheckCheck size={15} aria-label={tr('تم التسليم', 'Delivered')} />
                          : message.status === 'read'
                            ? <CheckCheck size={15} className="is-read" aria-label={tr('تمت القراءة', 'Read')} />
                            : null)}
                  </div>
                  {message.deletedAt === undefined && Boolean(message.reactions?.length) && (
                    <div className="wa-message-reactions">
                      {Array.from(new Set(message.reactions), (emoji) => <span key={emoji}>{emoji}</span>)}
                    </div>
                  )}
                </div>
                {message.deletedAt === undefined && <div className="wa-message-actions" aria-label={tr('إجراءات الرسالة', 'Message actions')}>
                  {reactionsEnabled && ['👍', '❤️', '🙏'].map((emoji) => (
                    <button key={emoji} type="button" onClick={() => void onSendReaction(message.id, emoji).catch(() => setError(tr('تعذّر إرسال التفاعل', 'Could not send reaction')))} aria-label={tr('التفاعل ', 'React ') + emoji}>{emoji}</button>
                  ))}
                  <button type="button" onClick={() => { setReplyingTo(message); composerInputRef.current?.focus(); }} aria-label={tr('الرد على الرسالة', 'Reply to message')} title={tr('الرد', 'Reply')}><Reply size={15} /></button>
                </div>}
              </article>
              </Fragment>
            );
          })}
          <div ref={messagesEndRef} />
        </div>
      </div>

      <form className="wa-composer" onSubmit={handleSend} style={{ position: 'relative' }}>
        {replyingTo && (
          <div className="wa-replying-to">
            <div>
              <strong><Reply size={14} /> {tr('الرد على', 'Reply to')} {replyingTo.isFromMe ? tr('نفسك', 'yourself') : (replyingTo.senderName || chat.name)}</strong>
              <p dir="auto">{replyingTo.text || replyingTo.transcription || tr('رسالة مرفقة', 'Attachment')}</p>
            </div>
            <button type="button" className="wa-icon-button" onClick={() => setReplyingTo(null)} aria-label={tr('إلغاء الرد', 'Cancel reply')}><X size={16} /></button>
          </div>
        )}
        {error && <p className="wa-inline-error" role="alert">{error}</p>}
        <div className="wa-composer-row">
          <button
            type="button"
            className="wa-icon-button"
            onClick={() => void openQuickReplies()}
            aria-label={tr('الردود السريعة', 'Quick replies')}
            title={tr('الردود السريعة (/)', 'Quick replies (/)')}
            aria-expanded={showQuickReplies}
            aria-controls={showQuickReplies ? "wa-quick-replies" : undefined}
          >
            <Zap size={18} />
          </button>
          <textarea
            ref={composerInputRef}
            rows={1}
            value={inputText}
            onChange={(event) => {
              const nextVal = event.target.value;
              setInputText(nextVal);
              sendMutationId.current = crypto.randomUUID();
              if (nextVal.startsWith('/') && !showQuickReplies) {
                void openQuickReplies();
              } else if (!nextVal.startsWith('/') && showQuickReplies && nextVal.length > 0) {
                setShowQuickReplies(false);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && showQuickReplies) {
                setShowQuickReplies(false);
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!showQuickReplies) event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={tr('اكتب رسالة...', 'Type a message...')}
            aria-describedby="wa-composer-hint"
            disabled={sending}
            aria-label={tr('نص الرسالة', 'Message text')}
            dir="auto"
          />
          <button type="submit" className="wa-send-button" disabled={sending || !inputText.trim() || (showQuickReplies && inputText.startsWith('/'))} aria-label={tr('إرسال الرسالة', 'Send message')} title={tr('إرسال الرسالة', 'Send message')}>
            <Send size={18} /><span className="wa-send-label">{tr('إرسال', 'Send')}</span>
          </button>
        </div>
        {showQuickReplies && (
          <section id="wa-quick-replies" className="wa-quick-replies" aria-label={tr('الردود السريعة', 'Quick replies')}>
            <header className="wa-quick-replies-header">
              <strong>{tr('الردود السريعة', 'Quick replies')}</strong>
              <button type="button" className="wa-icon-button" onClick={() => { setShowQuickReplies(false); composerInputRef.current?.focus(); }} aria-label={tr('إغلاق', 'Close')}><X size={16} /></button>
            </header>
            {loadingQuickReplies ? (
              <output>{tr('جارٍ التحميل...', 'Loading...')}</output>
            ) : quickReplyError ? (
              <p role="alert">{tr('تعذر تحميل الردود السريعة. أغلق القائمة وافتحها للمحاولة مرة أخرى.', 'Could not load quick replies. Close and reopen to retry.')}</p>
            ) : quickReplies.length === 0 ? (
              <p>{tr('لا توجد ردود سريعة بعد. أضفها من مركز CRM.', 'No quick replies yet. Add them in CRM Hub.')}</p>
            ) : filteredQuickReplies.length === 0 ? (
              <p>{tr('لا توجد ردود مطابقة', 'No matching quick replies')}</p>
            ) : filteredQuickReplies.map((qr) => (
              <button key={qr.id} type="button" className="wa-quick-reply-item" onClick={() => void insertQuickReply(qr)}>
                <span><strong>{qr.title}</strong>{qr.shortcut && <code>{qr.shortcut}</code>}</span>
                <small>{qr.contentText}</small>
              </button>
            ))}
          </section>
        )}
        <div className="wa-composer-hint" id="wa-composer-hint"><span>{tr('/ للردود السريعة', '/ for quick replies')}</span><span className="wa-composer-key-hint">{tr('Enter للإرسال · Shift + Enter لسطر جديد', 'Enter to send · Shift + Enter for a new line')}</span></div>
      </form>
      {canComposeInteractive(chat.id, chat.isGroup, interactiveEnabled) && (
        <InteractiveComposer key={chat.id} chatId={chat.id} />
      )}
      {canComposePoll(chat.id, chat.isGroup, pollEnabled) && (
        <PollComposer key={'poll-' + chat.id} chatId={chat.id} />
        )}
      {canComposeLocationContact(locationContactEnabled) && (
        <LocationContactComposer key={`lc-${chat.id}`} chatId={chat.id} />
      )}
      {canShareLiveLocation(liveLocationEnabled) && (
        <LiveShareControl key={`live-${chat.id}`} chatId={chat.id} />
      )}
      {showManageModal && (
        <div
          className="wa-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowManageModal(false);
          }}
        >
          <dialog
            className="wa-modal"
            ref={manageDialogRef}
            open
            tabIndex={-1}
            aria-modal="true"
            aria-labelledby="chat-manage-title"
            style={{ position: 'relative', margin: 0, maxHeight: 'min(90dvh, 720px)', overflowY: 'auto' }}
          >
            <div className="wa-modal-header">
              <div className="wa-modal-heading">
                <span className="wa-modal-icon" style={{ background: 'var(--fy-rose-bg)', color: 'var(--fy-danger-text)' }}>
                  <Trash2 size={20} />
                </span>
                <div>
                  <h2 id="chat-manage-title">{tr('إدارة بيانات المحادثة', 'Manage conversation data')}</h2>
                  <p dir="auto">{chat.name}</p>
                </div>
              </div>
              <button
                type="button"
                className="wa-icon-button"
                onClick={() => setShowManageModal(false)}
                aria-label={tr('إلغاء', 'Close')}
              >
                <X size={20} />
              </button>
            </div>
            <div className="wa-modal-content">
              <p style={{ fontSize: '12px', color: 'var(--wa-muted)', margin: '0 0 16px', lineHeight: '1.6' }}>
                {tr(
                  'يمكنك مسح سجل الرسائل فقط للبدء من جديد مع بقاء جهة الاتصال والذاكرة، أو حذف المحادثة بالكامل من قاعدة البيانات.',
                  'You can clear messages to start fresh while preserving the contact, or delete the conversation thread completely.'
                )}
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <button
                  type="button"
                  className="wa-ps-button wa-ps-button-quiet"
                  style={{ justifyContent: 'flex-start', padding: '12px 14px' }}
                  disabled={actionLoading}
                  onClick={async () => {
                    setActionLoading(true);
                    try {
                      if (onClearMessages) {
                        await onClearMessages(chat.id);
                      } else {
                        await api.clearChatMessages(chat.id);
                      }
                      setShowManageModal(false);
                    } catch {
                      setError(tr('فشل مسح الرسائل', 'Failed to clear messages'));
                    } finally {
                      setActionLoading(false);
                    }
                  }}
                >
                  <Trash2 size={16} />
                  <span>{tr('مسح الرسائل فقط', 'Clear messages only')}</span>
                </button>
                <button
                  type="button"
                  className="wa-ps-button wa-ps-button-danger"
                  style={{ justifyContent: 'flex-start', padding: '12px 14px' }}
                  disabled={actionLoading}
                  onClick={async () => {
                    setActionLoading(true);
                    try {
                      if (onDeleteChat) {
                        await onDeleteChat(chat.id);
                      } else {
                        await api.deleteChat(chat.id);
                      }
                      setShowManageModal(false);
                      onBack();
                    } catch {
                      setError(tr('فشل حذف المحادثة', 'Failed to delete chat'));
                    } finally {
                      setActionLoading(false);
                    }
                  }}
                >
                  <Trash2 size={16} />
                  <span>{tr('حذف المحادثة بالكامل', 'Delete conversation completely')}</span>
                </button>
              </div>
            </div>
          </dialog>
        </div>
      )}

      {showContextModal && contextStatus && <ContextCompressionModal chatId={chat.id} status={contextStatus} onStatusChange={setContextStatus} onClose={() => setShowContextModal(false)} onRefresh={async () => {
        const result = await api.getContextStatus(chat.id);
        if (!result.status) throw new Error('Context status unavailable');
        setContextStatus(result.status);
      }} />}
    </main>
  );
});

