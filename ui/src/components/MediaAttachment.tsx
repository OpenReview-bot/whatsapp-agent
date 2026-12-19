import { useState } from 'react';
import { FileText, Image, Video } from 'lucide-react';
import { api } from '../api/client';
import type { ChatMessage } from '../api/types';
import { useLocale } from '../locale-context';

function mediaSizeLabel(sizeBytes?: number): string | undefined {
  if (sizeBytes === undefined) return undefined;
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${Math.round(sizeBytes / 1024)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * #579: lazy media viewer. The affordance rides on the message; bytes load
 * on demand through the same retrieval service MCP uses. Expired, revoked
 * and oversize media say so honestly instead of spinning forever.
 */
export function MediaAttachment({ message }: { message: ChatMessage }) {
  const { language, tr } = useLocale();
  const affordance = message.mediaAffordance;
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [errorStatus, setErrorStatus] = useState<number | undefined>(undefined);
  if (!affordance) return null;
  const kind = affordance.kind;
  const kindLabel = kind === 'image' ? tr('صورة', 'Image') : kind === 'video' ? tr('فيديو', 'Video')
    : kind === 'audio' ? tr('رسالة صوتية', 'Voice message') : kind === 'sticker' ? tr('ملصق', 'Sticker')
    : tr('مستند مرفق', 'Attached document');
  const unavailableLabel = affordance.state === 'expired' ? tr('الوسائط لم تعد متاحة على واتساب', 'Media is no longer available on WhatsApp')
    : affordance.state === 'revoked' ? tr('اتحذفت الرسالة، فالوسائط غير متاحة', 'Message deleted; media unavailable')
    : affordance.state === 'too_large' ? tr('حجم الوسائط أكبر من الحد المسموح', 'Media exceeds the size limit')
    : tr('المعاينة غير متاحة', 'Preview unavailable');
  const load = async () => {
    setPhase('loading');
    try {
      const result = await api.loadMessageMedia(message.chatId, message.id);
      setUrl(result.download.path);
      setPhase('ready');
    } catch (loadError) {
      setErrorStatus(loadError instanceof Error && 'status' in loadError ? Number((loadError as { status?: unknown }).status) : undefined);
      setPhase('error');
    }
  };
  if (phase === 'ready' && url) {
    if (kind === 'image' || kind === 'sticker') {
      return <img className="wa-media-image" src={url} alt={tr('صورة مرفقة', 'Attached image')} loading="lazy" />;
    }
    if (kind === 'video') {
      return <>
        <video className="wa-media-image" src={url} controls preload="metadata" aria-label={tr('فيديو مرفق', 'Attached video')}>
          <track kind="captions" srcLang={language} label={tr('الترجمة النصية غير متوفرة', 'Captions unavailable')} src="data:text/vtt;charset=utf-8,WEBVTT%0A%0A" />
        </video>
        <a href={url} target="_blank" rel="noreferrer">{tr('فتح الفيديو المرفق', 'Open attached video')}</a>
      </>;
    }
    if (kind === 'audio') {
      return (
        <audio className="wa-media-audio" src={url} controls preload="metadata" aria-label={tr('رسالة صوتية مرفقة', 'Attached voice message')}>
          <track kind="captions" srcLang={language} label={tr('الترجمة النصية غير متوفرة', 'Captions unavailable')} src="data:text/vtt;charset=utf-8,WEBVTT%0A%0A" />
        </audio>
      );
    }
    return <div className="wa-document-note"><FileText size={20} /><a href={url} target="_blank" rel="noreferrer">{affordance.fileName || tr('تنزيل المستند', 'Download document')}</a></div>;
  }
  const sizeLabel = mediaSizeLabel(affordance.sizeBytes);
  const detail = phase === 'error'
    ? (errorStatus === 410 ? unavailableLabel : errorStatus === 413 ? tr('حجم الوسائط أكبر من الحد المسموح', 'Media exceeds the size limit') : tr('تعذر تحميل الوسائط، حاول تاني', 'Could not load media; try again'))
    : !affordance.available ? unavailableLabel
    : [sizeLabel, affordance.fileName].filter(Boolean).join(' · ') || tr('اضغط للتحميل', 'Tap to load');
  return (
    <div className="wa-media-placeholder">
      {affordance.hasThumbnail && (kind === 'image' || kind === 'video')
        ? <img className="wa-media-thumb" src={api.messageMediaThumbnailUrl(message.chatId, message.id)} alt="" loading="lazy" />
        : kind === 'video' ? <Video size={24} /> : kind === 'document' ? <FileText size={24} /> : <Image size={24} />}
      <div>
        <strong>{kindLabel}</strong>
        <small>{detail}</small>
      </div>
      {affordance.available && (
        <button type="button" className="wa-media-load" onClick={() => void load()} disabled={phase === 'loading'}
          aria-label={`${tr('تحميل الوسائط', 'Load media')}: ${kindLabel}`}>
          {phase === 'loading' ? tr('بيتحمل…', 'Loading…') : tr('تحميل', 'Load')}
        </button>
      )}
    </div>
  );
}
