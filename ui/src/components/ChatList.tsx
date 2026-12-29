import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { MessageCircle, Search, Users } from 'lucide-react';
import { ChatAvatar } from './ChatAvatar';
import { api, ApiError } from '../api/client';
import { MessageSearchPanel } from './MessageSearchPanel';
import { AssignmentQueuePanel } from './AssignmentQueuePanel';
import type { ChatSummary } from '../api/types';
import { useLocale } from '../locale-context';

interface ChatListProps {
  chats: ChatSummary[];
  selectedChatId?: string;
  pendingDraftChatIds: string[];
  onSelectChat: (chatId: string, chat?: ChatSummary) => void;
}

type ChatFilter = 'all' | 'unread' | 'review' | 'attention' | 'sla' | 'resolved';

function isSlaBreached(chat: ChatSummary): boolean {
  return chat.sla !== undefined && chat.sla.stage !== 'ok' && chat.sla.resolvedAt === undefined;
}

export const ChatList = memo(function ChatList({ chats, selectedChatId, pendingDraftChatIds, onSelectChat }: ChatListProps) {
  const { tr } = useLocale();
  // #578: the inbox column hosts both the chat list and global message search.
  const [mode, setMode] = useState<'chats' | 'messages' | 'queue'>('chats');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ChatFilter>('all');
  // #501 slice 2: create-group form state.
  const [createOpen, setCreateOpen] = useState(false);
  const [createSubject, setCreateSubject] = useState('');
  const [createParticipants, setCreateParticipants] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createNote, setCreateNote] = useState<string | null>(null);

  const submitCreateGroup = async () => {
    const participants = createParticipants.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
    if (!createSubject.trim() || participants.length === 0) return;
    setCreateBusy(true);
    setCreateNote(null);
    try {
      const result = await api.createGroup(createSubject.trim(), participants);
      const refusedCount = result.refused?.length ?? 0;
      setCreateNote(refusedCount > 0
        ? tr(`اتعملت المجموعة، و${refusedCount} مشارك اترفض.`, `Group created; ${refusedCount} participant(s) refused.`)
        : tr('اتعملت المجموعة.', 'Group created.'));
      setCreateSubject('');
      setCreateParticipants('');
      if (result.group) onSelectChat(result.group.groupId);
    } catch (error) {
      setCreateNote(error instanceof ApiError ? error.message : tr('تعذّر إنشاء المجموعة.', 'Could not create the group.'));
    } finally {
      setCreateBusy(false);
    }
  };
  const query = search.trim().toLocaleLowerCase();
  const pendingDraftSet = useMemo(() => new Set(pendingDraftChatIds), [pendingDraftChatIds]);
  // #419: open/pending conversations still need handling; resolved ones are done.
  const attentionCount = useMemo(
    () => chats.filter((chat) => (chat.conversationStatus ?? 'open') !== 'resolved').length,
    [chats],
  );
  const slaBreachCount = useMemo(() => chats.filter(isSlaBreached).length, [chats]);

  // #585: dashboard search reuses the server discovery query (Arabic-normalized
  // name/contact/phone/JID matching) instead of a lowercase substring scan.
  // The local scan stays as the instant fallback while the request is in
  // flight or if it fails; stale responses never overwrite a newer query.
  const [serverResults, setServerResults] = useState<{ query: string; chats: ChatSummary[] } | null>(null);
  const searchSeq = useRef(0);
  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setServerResults(null);
      return () => undefined;
    }
    const seq = ++searchSeq.current;
    const timer = setTimeout(() => {
      api.listChats({ query: trimmed, limit: 100 })
        .then((response) => {
          if (searchSeq.current === seq) setServerResults({ query: trimmed, chats: response.chats });
          return undefined;
        })
        .catch(() => {
          if (searchSeq.current === seq) setServerResults(null);
          return undefined;
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const searching = search.trim().length > 0;
  const serverChats = searching && serverResults?.query === search.trim() ? serverResults.chats : null;
  const visibleChats = serverChats ?? chats;

  const filtered = visibleChats.filter((chat) => {
    const matchesQuery = serverChats !== null || !query || [chat.name, chat.id, chat.lastMessage ?? '']
      .some((value) => value.toLocaleLowerCase().includes(query));
    if (!matchesQuery) return false;
    if (filter === 'unread') return chat.unreadCount > 0;
    if (filter === 'review') return pendingDraftSet.has(chat.id);
    if (filter === 'attention') return (chat.conversationStatus ?? 'open') !== 'resolved';
    if (filter === 'sla') return isSlaBreached(chat);
    if (filter === 'resolved') return chat.conversationStatus === 'resolved';
    return true;
  });

  return (
    <section className="wa-inbox" aria-label={tr('قائمة الدردشات', 'Chat list')}>
      <div className="wa-inbox-header">
        <div className="wa-section-heading">
          <h1>{tr('الدردشات', 'Chats')}</h1>
          <span className="wa-inbox-total" aria-label={tr('عدد المحادثات', 'Number of chats')}>{chats.length}</span>
          <button
            type="button"
            className="wa-filter"
            aria-expanded={createOpen}
            onClick={() => setCreateOpen((open) => !open)}
          >
            <Users size={14} aria-hidden="true" /> {tr('مجموعة جديدة', 'New group')}
          </button>
        </div>
        {createOpen && (
          <form
            className="wa-group-create"
            onSubmit={(event) => { event.preventDefault(); void submitCreateGroup(); }}
          >
            <input
              value={createSubject}
              maxLength={100}
              placeholder={tr('اسم المجموعة', 'Group subject')}
              aria-label={tr('اسم المجموعة', 'Group subject')}
              onChange={(event) => setCreateSubject(event.target.value)}
              disabled={createBusy}
            />
            <textarea
              value={createParticipants}
              placeholder={tr('أرقام المشاركين، كل رقم في سطر', 'Participant numbers, one per line')}
              aria-label={tr('أرقام المشاركين', 'Participant numbers')}
              rows={3}
              onChange={(event) => setCreateParticipants(event.target.value)}
              disabled={createBusy}
            />
            <div className="wa-group-create-actions">
              <button type="submit" disabled={createBusy || !createSubject.trim() || !createParticipants.trim()}>
                {tr('إنشاء', 'Create')}
              </button>
              {createNote && <output>{createNote}</output>}
            </div>
          </form>
        )}
        <fieldset className="wa-inbox-modes" style={{ minInlineSize: 0, border: 0, marginInline: 0, paddingInline: 0 }}>
          <legend className="sr-only">{tr('وضع العرض', 'View mode')}</legend>
          <button
            type="button"
            className={'wa-filter ' + (mode === 'chats' ? 'is-active' : '')}
            aria-pressed={mode === 'chats'}
            onClick={() => setMode('chats')}
          >
            {tr('المحادثات', 'Chats')}
          </button>
          <button
            type="button"
            className={'wa-filter ' + (mode === 'messages' ? 'is-active' : '')}
            aria-pressed={mode === 'messages'}
            onClick={() => setMode('messages')}
          >
            {tr('بحث الرسائل', 'Message search')}
          </button>
          <button
            type="button"
            className={'wa-filter ' + (mode === 'queue' ? 'is-active' : '')}
            aria-pressed={mode === 'queue'}
            onClick={() => setMode('queue')}
          >
            {tr('الطابور', 'Queue')}
          </button>
        </fieldset>
        {mode === 'messages' ? (
          <MessageSearchPanel chats={chats} onSelectChat={onSelectChat} />
        ) : mode === 'queue' ? null : (
          <>
        <label className="wa-search">
          <Search size={19} aria-hidden="true" />
          <span className="sr-only">{tr('ابحث عن محادثة', 'Search chats')}</span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={tr('ابحث عن محادثة', 'Search chats')}
          />
        </label>
        <fieldset className="wa-filters" style={{ minInlineSize: 0, border: 0, marginInline: 0, paddingInline: 0, paddingTop: 0 }} aria-label={tr('تصفية المحادثات', 'Chat filters')}>
          {([
            ['all', tr('الكل', 'All')],
            ['attention', tr('محتاجة متابعة', 'Needs attention')],
            ['sla', tr('تجاوز SLA', 'SLA breach')],
            ['unread', tr('غير المقروءة', 'Unread')],
            ['review', tr('تحتاج مراجعة', 'Needs review')],
            ['resolved', tr('اتقفلت', 'Resolved')]
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={'wa-filter ' + (filter === key ? 'is-active' : '')}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
              {key === 'review' && pendingDraftSet.size > 0 && (
                <span className="wa-filter-count">{pendingDraftSet.size}</span>
              )}
              {key === 'attention' && attentionCount > 0 && (
                <span className="wa-filter-count">{attentionCount}</span>
              )}
              {key === 'sla' && slaBreachCount > 0 && (
                <span className="wa-filter-count">{slaBreachCount}</span>
              )}
            </button>
          ))}
        </fieldset>
          </>
        )}
      </div>

      {mode === 'queue' && (
        <div className="wa-chat-list">
          <AssignmentQueuePanel onClaimed={(chatId, claimedChat) => { setMode('chats'); onSelectChat(chatId, claimedChat); }} />
        </div>
      )}

      {mode === 'chats' && (
      <div className="wa-chat-list">
        {filtered.length === 0 ? (
          <div className="wa-inbox-empty">
            <MessageCircle size={30} strokeWidth={1.5} />
            <strong>{search ? tr('مفيش نتائج للبحث', 'No matching chats') : filter === 'review' ? tr('كل الردود اتراجعت', 'All caught up') : filter === 'unread' ? tr('لا توجد محادثات غير مقروءة', 'No unread chats') : tr('لسه مفيش محادثات', 'No chats yet')}</strong>
            <p>{search ? tr('جرّب اسم أو كلمة تانية', 'Try a different name or keyword') : filter === 'review' ? tr('أي رد محتاج موافقتك هيظهر هنا', 'Drafts that need your approval appear here') : filter === 'unread' ? tr('ستظهر الرسائل الجديدة هنا', 'New unread conversations appear here') : tr('اربط واتساب علشان تظهر محادثاتك هنا', 'Link WhatsApp to see your conversations')}</p>
          </div>
        ) : filtered.map((chat) => {
          const selected = chat.id === selectedChatId;
          const hasDraft = pendingDraftSet.has(chat.id);
          return (
            <button
              type="button"
              key={chat.id}
              className={'wa-chat-item ' + (selected ? 'is-selected' : '')}
              onClick={() => onSelectChat(chat.id)}
              aria-current={selected ? 'true' : undefined}
            >
              <ChatAvatar chat={chat} variant="chat" />
              <span className="wa-chat-content">
                <span className="wa-chat-primary">
                  <strong title={chat.name}><bdi dir="auto">{chat.name}</bdi></strong>

                  {chat.unreadCount > 0 && <span className="wa-count" aria-label={chat.unreadCount+' '+tr('غير مقروءة','unread')}>{chat.unreadCount}</span>}
                </span>
                {(chat.agentMode !== 'autopilot' || hasDraft || chat.predictiveClassification === 'hot_lead' || chat.predictiveClassification === 'churn_risk' || chat.conversationStatus === 'pending' || chat.conversationStatus === 'resolved' || chat.assignee || isSlaBreached(chat)) && <span className="wa-chat-bottom">
                  {chat.agentMode !== 'autopilot' && <span className={'wa-mode-chip wa-mode-' + chat.agentMode}>{chat.agentMode === 'copilot' ? tr('بالموافقة', 'Co-Pilot') : tr('يدوي', 'Human')}</span>}
                  {chat.conversationStatus === 'pending' && <span className="wa-mode-chip wa-status-pending">{tr('معلّقة', 'Pending')}</span>}
                  {chat.conversationStatus === 'resolved' && <span className="wa-mode-chip wa-status-resolved">{tr('اتقفلت', 'Resolved')}</span>}
                  {chat.sla && isSlaBreached(chat) && (
                    <span className={'wa-mode-chip wa-sla-' + (chat.sla.stage === 'expired' ? 'expired' : chat.sla.stage === 'escalated' ? 'escalated' : 'breached')}>
                      {chat.sla.stage === 'expired'
                        ? tr('انتهت مهلة SLA', 'SLA expired')
                        : chat.sla.stage === 'escalated'
                          ? tr(`تصعيد #${chat.sla.escalationCount}`, `Escalated #${chat.sla.escalationCount}`)
                          : tr('تجاوز SLA', 'SLA breach')}
                    </span>
                  )}
                  {chat.assignee === 'owner' && <span className="wa-mode-chip wa-assignee">{tr('مسندة ليك', 'Assigned to you')}</span>}
                  {chat.assignee && chat.assignee !== 'owner' && <span className="wa-mode-chip wa-assignee">{tr('مسندة', 'Assigned')}</span>}
                  {hasDraft && <span className="wa-needs-review">{tr('بانتظار موافقة', 'Awaiting approval')}</span>}
                  {chat.predictiveClassification === 'hot_lead' && <span className="wa-mode-chip wa-predictive-hot">{tr('عميل جاهز', 'Hot Lead')}</span>}
                  {chat.predictiveClassification === 'churn_risk' && <span className="wa-mode-chip wa-predictive-churn">{tr('خطر اختفاء', 'Churn Risk')}</span>}
                </span>}
              </span>
            </button>
          );
        })}
      </div>
      )}
    </section>
  );
});

