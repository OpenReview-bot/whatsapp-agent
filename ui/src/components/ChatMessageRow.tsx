import { Fragment, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Clock3,
  ContactRound,
  FileText,
  Image,
  MapPin,
  Mic,
  MousePointerClick,
  Phone,
  PhoneMissed,
  Reply,
  Video,
} from 'lucide-react';
import { MediaAttachment } from './MediaAttachment';
import { RuleTraceNote } from './RuleTraceNote';
import { ClaimGateNote } from './ClaimGateNote';
import { leadingPollIndexes, pollMessageIdForMessage, pollPercent } from '../lib/poll-composer';
import { mapsLink } from '../lib/shareable-sources';
import type { ChatMessage, PollSnapshot } from '../api/types';
import { useLocale } from '../locale-context';
import {
  isMediaMarker,
  isolatePhoneNumbers,
  liveLocationStatus,
  localDateKey,
  messageDate,
  messageTime,
} from './chat-message-format';

export interface ChatMessageRowProps {
  message: ChatMessage;
  previous: ChatMessage | undefined;
  messages: ChatMessage[];
  reactionsEnabled?: boolean;
  onSendReaction: (messageId: string, emoji: string) => Promise<void>;
  setReplyingTo: Dispatch<SetStateAction<ChatMessage | null>>;
  setError: Dispatch<SetStateAction<string>>;
  highlightedId: string | null;
  confirmRetryId: string | null;
  setConfirmRetryId: Dispatch<SetStateAction<string | null>>;
  retryingId: string | null;
  pollOverrides: Record<string, PollSnapshot>;
  closingPollId: string | null;
  composerInputRef: RefObject<HTMLTextAreaElement | null>;
  retryIntent: (intentId: string) => Promise<void>;
  closePoll: (message: ChatMessage) => Promise<void>;
  scrollToMessage: (messageId: string) => void;
}

/** One message in the chat thread: date divider, bubble, quote, media, poll, reactions and retry. */
export function ChatMessageRow({
  message, previous, messages, reactionsEnabled, onSendReaction, setReplyingTo, setError,
  highlightedId, confirmRetryId, setConfirmRetryId, retryingId, pollOverrides, closingPollId,
  composerInputRef, retryIntent, closePoll, scrollToMessage,
}: ChatMessageRowProps) {
  const { language, tr } = useLocale();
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
          {message.deletedAt === undefined && message.interactive && (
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
          {message.deletedAt === undefined && message.interactiveSelection && (
            <div className="wa-selection-chip" dir="auto">
              <MousePointerClick size={13} aria-hidden="true" />
              <span>{tr('اختيار العميل', 'Customer choice')}: {message.interactiveSelection.selectedTitle}</span>
              {message.interactiveSelection.status !== 'matched' && (
                <small>{tr('اختيار قديم أو غير معروف، لم يُنفذ تلقائياً', 'Stale or unknown choice, not acted on automatically')}</small>
              )}
            </div>
          )}
          {message.deletedAt === undefined && pollSnapshot && (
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
}
