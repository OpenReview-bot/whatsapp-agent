import { memo, useRef, useState } from 'react';
import { ArrowUpLeft, ChevronDown, Search } from 'lucide-react';
import { api } from '../api/client';
import type { ChatSummary, MessageContextResult, MessageSearchHit, MessageSearchPage, MessageSearchQuery } from '../api/types';
import { useLocale } from '../locale-context';

/**
 * #578: global message search over every chat, with filters, cursor paging,
 * per-hit context expansion, and jump-to-chat. Read-only: searching never
 * marks a chat read; opening the chat is the owner's explicit action.
 */

interface MessageSearchPanelProps {
  chats: ChatSummary[];
  onSelectChat: (chatId: string) => void;
}

type Direction = 'all' | 'incoming' | 'outgoing';
type TypeFilter = 'all' | 'text' | 'audio' | 'image' | 'video' | 'document';

const PAGE_SIZE = 25;

function isDirection(value: string): value is Direction {
  return value === 'all' || value === 'incoming' || value === 'outgoing';
}

function isTypeFilter(value: string): value is TypeFilter {
  return value === 'all' || value === 'text' || value === 'audio' || value === 'image' || value === 'video' || value === 'document';
}

function highlightParts(text: string, query: string): Array<{ part: string; mark: boolean; offset: number }> {
  const tokens = [...new Set(query.toLowerCase().split(/\s+/).filter((token) => token.length >= 2))].slice(0, 8);
  if (tokens.length === 0) return [{ part: text, mark: false, offset: 0 }];
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi');
  const segments: Array<{ part: string; mark: boolean; offset: number }> = [];
  let offset = 0;
  for (const part of text.split(pattern)) {
    if (part.length === 0) continue;
    segments.push({ part, mark: tokens.some((token) => part.toLowerCase() === token), offset });
    offset += part.length;
  }
  return segments;
}

export const MessageSearchPanel = memo(function MessageSearchPanel({ chats, onSelectChat }: MessageSearchPanelProps) {
  const { tr, language } = useLocale();
  const [query, setQuery] = useState('');
  const [chatId, setChatId] = useState('all');
  const [direction, setDirection] = useState<Direction>('all');
  const [type, setType] = useState<TypeFilter>('all');
  const [hasMedia, setHasMedia] = useState(false);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState<MessageSearchPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contexts, setContexts] = useState<Record<string, MessageContextResult | 'loading' | 'error'>>({});
  const abortRef = useRef<AbortController | null>(null);

  const formatTime = (timestampMs: number) =>
    new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(timestampMs);

  const buildQuery = (cursor?: string): MessageSearchQuery => {
    const built: MessageSearchQuery = { limit: PAGE_SIZE };
    if (query.trim()) built.q = query.trim();
    if (chatId !== 'all') built.chatId = chatId;
    if (direction !== 'all') built.direction = direction;
    if (type !== 'all') built.type = type;
    if (hasMedia) built.hasMedia = true;
    if (dateFrom) built.after = new Date(`${dateFrom}T00:00:00`).getTime();
    if (dateTo) built.before = new Date(`${dateTo}T23:59:59.999`).getTime();
    if (cursor) built.cursor = cursor;
    return built;
  };

  const runSearch = async (cursor?: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await api.searchMessages(buildQuery(cursor), { signal: controller.signal });
      setPage((previous) => cursor && previous
        ? { ...result, hits: [...previous.hits, ...result.hits] }
        : result);
      if (!cursor) setContexts({});
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : tr('فشل البحث', 'Search failed'));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const toggleContext = async (hit: MessageSearchHit) => {
    if (contexts[hit.messageId]) {
      setContexts((previous) => {
        const next = { ...previous };
        delete next[hit.messageId];
        return next;
      });
      return;
    }
    setContexts((previous) => ({ ...previous, [hit.messageId]: 'loading' }));
    try {
      const result = await api.getMessageContext(hit.messageId, { chatId: hit.chatId, before: 5, after: 5 });
      setContexts((previous) => ({ ...previous, [hit.messageId]: result }));
    } catch {
      setContexts((previous) => ({ ...previous, [hit.messageId]: 'error' }));
    }
  };

  const typeLabel = (hit: MessageSearchHit): string => {
    if (hit.type === 'audio') return tr('صوتية', 'Audio');
    if (hit.type === 'image') return tr('صورة', 'Image');
    if (hit.type === 'video') return tr('فيديو', 'Video');
    if (hit.type === 'document') return tr('ملف', 'Document');
    if (hit.type === 'call') return tr('مكالمة', 'Call');
    return tr('نصية', 'Text');
  };

  return (
    <div className="wa-message-search">
      <form
        className="wa-message-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch();
        }}
      >
        <label className="wa-search">
          <Search size={19} aria-hidden="true" />
          <span className="sr-only">{tr('ابحث في كل الرسائل', 'Search all messages')}</span>
          <input
            type="search"
            value={query}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tr('ابحث في كل الرسائل…', 'Search all messages…')}
          />
        </label>
        <div className="wa-message-search-filters">
          <label>
            <span>{tr('المحادثة', 'Chat')}</span>
            <select value={chatId} onChange={(event) => setChatId(event.target.value)}>
              <option value="all">{tr('كل المحادثات', 'All chats')}</option>
              {chats.map((chat) => (
                <option key={chat.id} value={chat.id}>{chat.name}</option>
              ))}
            </select>
          </label>
          <label>
            <span>{tr('الاتجاه', 'Direction')}</span>
            <select value={direction} onChange={(event) => { if (isDirection(event.target.value)) setDirection(event.target.value); }}>
              <option value="all">{tr('الكل', 'All')}</option>
              <option value="incoming">{tr('واردة', 'Incoming')}</option>
              <option value="outgoing">{tr('صادرة', 'Outgoing')}</option>
            </select>
          </label>
          <label>
            <span>{tr('النوع', 'Type')}</span>
            <select value={type} onChange={(event) => { if (isTypeFilter(event.target.value)) setType(event.target.value); }}>
              <option value="all">{tr('الكل', 'All')}</option>
              <option value="text">{tr('نصية', 'Text')}</option>
              <option value="audio">{tr('صوتية', 'Audio')}</option>
              <option value="image">{tr('صورة', 'Image')}</option>
              <option value="video">{tr('فيديو', 'Video')}</option>
              <option value="document">{tr('ملف', 'Document')}</option>
            </select>
          </label>
          <label>
            <span>{tr('من تاريخ', 'From')}</span>
            <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
          </label>
          <label>
            <span>{tr('لحد تاريخ', 'To')}</span>
            <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
          </label>
          <label className="wa-message-search-media">
            <input type="checkbox" checked={hasMedia} onChange={(event) => setHasMedia(event.target.checked)} />
            <span>{tr('فيها ميديا بس', 'Media only')}</span>
          </label>
          <button type="submit" className="wa-message-search-submit" disabled={loading}>
            {loading ? tr('بيبحث…', 'Searching…') : tr('ابحث', 'Search')}
          </button>
        </div>
      </form>

      {error && (
        <p className="wa-message-search-error" role="alert">{error}</p>
      )}

      <div className="wa-message-search-results" aria-live="polite">
        {page === null && !loading && (
          <div className="wa-inbox-empty">
            <Search size={30} strokeWidth={1.5} />
            <strong>{tr('دوّر على أي رسالة في أي محادثة', 'Find any message in any chat')}</strong>
            <p>{tr('اكتب كلمة ودوّر، أو صفّي بالتاريخ والنوع والمحادثة', 'Type a keyword, or filter by date, type, and chat')}</p>
          </div>
        )}
        {page !== null && page.hits.length === 0 && !loading && (
          <div className="wa-inbox-empty">
            <Search size={30} strokeWidth={1.5} />
            <strong>{tr('مفيش رسائل مطابقة', 'No matching messages')}</strong>
            <p>{tr('جرّب كلمة تانية أو وسّع الفلاتر', 'Try another keyword or widen the filters')}</p>
          </div>
        )}
        {page?.hits.map((hit) => {
          const context = contexts[hit.messageId];
          return (
            <article key={hit.messageId} className="wa-message-hit">
              <header className="wa-message-hit-head">
                <strong><bdi dir="auto">{hit.senderName}</bdi></strong>
                <span className="wa-message-hit-chat"><bdi dir="auto">{hit.chatName ?? hit.chatId}</bdi></span>
                <time dateTime={hit.timestamp}>{formatTime(hit.timestampMs)}</time>
                <span className="wa-mode-chip">{typeLabel(hit)}</span>
                {hit.isFromMe && <span className="wa-mode-chip wa-assignee">{tr('منك', 'You')}</span>}
              </header>
              <p className="wa-message-hit-text" dir="auto">
                {highlightParts(hit.text || hit.transcription || '', query).map((segment) =>
                  segment.mark ? <mark key={segment.offset}>{segment.part}</mark> : <span key={segment.offset}>{segment.part}</span>)}
              </p>
              {hit.transcription && hit.text && (
                <p className="wa-message-hit-transcription" dir="auto">
                  <span>{tr('النص المفرّغ: ', 'Transcript: ')}</span>{hit.transcription}
                </p>
              )}
              <div className="wa-message-hit-actions">
                <button
                  type="button"
                  aria-expanded={Boolean(context)}
                  onClick={() => void toggleContext(hit)}
                >
                  <ChevronDown size={15} aria-hidden="true" />
                  {tr('السياق', 'Context')}
                </button>
                <button type="button" onClick={() => onSelectChat(hit.chatId)}>
                  <ArrowUpLeft size={15} aria-hidden="true" />
                  {tr('افتح المحادثة', 'Open chat')}
                </button>
              </div>
              {context === 'loading' && <p className="wa-message-hit-note">{tr('بيجيب السياق…', 'Loading context…')}</p>}
              {context === 'error' && <p className="wa-message-hit-note" role="alert">{tr('معرفناش نجيب السياق', 'Could not load context')}</p>}
              {context && context !== 'loading' && context !== 'error' && (
                <ol className="wa-message-context">
                  {context.hasMoreBefore && <li className="wa-message-context-more">{tr('… فيه رسائل قبل كده', '… earlier messages')}</li>}
                  {context.messages.map((message) => (
                    <li key={message.messageId} className={message.isAnchor ? 'is-anchor' : ''}>
                      <span className="wa-message-context-sender"><bdi dir="auto">{message.senderName}</bdi></span>
                      <time dateTime={message.timestamp}>{formatTime(message.timestampMs)}</time>
                      <span dir="auto">{message.text || message.transcription || ''}</span>
                    </li>
                  ))}
                  {context.hasMoreAfter && <li className="wa-message-context-more">{tr('فيه رسائل بعد كده …', 'Later messages …')}</li>}
                </ol>
              )}
            </article>
          );
        })}
        {page?.hasMore && (
          <button
            type="button"
            className="wa-message-search-more"
            disabled={loading}
            onClick={() => void runSearch(page.nextCursor ?? undefined)}
          >
            {loading ? tr('بيجيب…', 'Loading…') : tr('نتائج أكتر', 'More results')}
          </button>
        )}
      </div>
    </div>
  );
});
