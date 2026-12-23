import { type ReactElement } from 'react';
import type { ChatMessage } from '../api/types';
import { type Language } from '../locale-context';

/** Date, time, phone-number and media-marker formatting shared by the chat thread and its message rows. */

/**
 * #504: live-share status with honest staleness — a share past its
 * window reads as ended even when the final update never arrived.
 */
export function liveLocationStatus(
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


export function localDateKey(timestamp: number): string {
  const d = new Date(timestamp);
  if (!Number.isFinite(d.getTime())) return '';
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

export function messageDate(timestamp: number, language: Language): string {
  return new Date(timestamp).toLocaleDateString(language === 'ar' ? 'ar-EG' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

export function messageTime(timestamp: number, language: Language): string {
  return new Date(timestamp).toLocaleTimeString(language === 'ar' ? 'ar-EG' : 'en-US', { hour: 'numeric', minute: '2-digit' });
}

export function isolatePhoneNumbers(text: string) {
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

export function isMediaMarker(text:string,type:ChatMessage['type']) {
  return type==='image'?/^(?:📷\s*)?\[(?:صورة|image)\]$/i.test(text.trim()):
    type==='video'?/^(?:🎥\s*)?\[(?:فيديو|video)\]$/i.test(text.trim()):false;
}
