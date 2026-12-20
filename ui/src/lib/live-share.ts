import {
  validateLiveShareStart,
  validateLiveShareUpdate,
  type LiveShareStartValidationResult,
  type LiveShareUpdateValidationResult,
} from '../../../src/domain/location-contact-message';

/** #504: the live-share control shows when the owner capability row enables it; the server stays the authority. */
export function canShareLiveLocation(ownerEnabled: boolean | undefined): boolean {
  return ownerEnabled === true;
}

/** WhatsApp's own sharing windows. */
export const LIVE_SHARE_DURATION_OPTIONS = [
  { seconds: 900, labelAr: '١٥ دقيقة', labelEn: '15 min' },
  { seconds: 3600, labelAr: 'ساعة', labelEn: '1 hour' },
  { seconds: 28800, labelAr: '٨ ساعات', labelEn: '8 hours' },
] as const;

/** Client-side tick throttle: GPS fixes arrive faster than the server's wire bound needs. */
export const LIVE_SHARE_TICK_MIN_INTERVAL_MS = 5_000;

export function shouldSendLiveTick(lastSentAt: number | undefined, now: number): boolean {
  return lastSentAt === undefined || now - lastSentAt >= LIVE_SHARE_TICK_MIN_INTERVAL_MS;
}

export function draftLiveShareStart(
  latitude: number,
  longitude: number,
  durationSeconds: number,
  caption: string,
  accuracyInMeters?: number,
  speedInMps?: number,
): LiveShareStartValidationResult {
  return validateLiveShareStart({
    latitude, longitude, durationSeconds,
    ...(caption.trim() ? { caption } : {}),
    ...(accuracyInMeters !== undefined ? { accuracyInMeters } : {}),
    ...(speedInMps !== undefined ? { speedInMps } : {}),
  });
}

export function draftLiveShareUpdate(
  latitude: number,
  longitude: number,
  clientSequence: number,
  accuracyInMeters?: number,
  speedInMps?: number,
): LiveShareUpdateValidationResult {
  return validateLiveShareUpdate({
    latitude, longitude, clientSequence,
    ...(accuracyInMeters !== undefined ? { accuracyInMeters } : {}),
    ...(speedInMps !== undefined ? { speedInMps } : {}),
  });
}

export interface LiveShareSessionView {
  id: string;
  chatId: string;
  state: 'active' | 'ended';
  anchorMessageId?: string;
  caption?: string;
  durationSeconds: number;
  startedAt: number;
  expiresAt: number;
  endedAt?: number;
  endReason?: string;
  lastSequence: number;
  lastClientSequence: number;
  latitude: number;
  longitude: number;
  lastSentAt: number;
  lastUpdateAt: number;
}

/** Honest control status: an active session past its window reads ended. */
export function liveShareStatus(
  session: LiveShareSessionView | undefined,
  now: number,
  tr: (ar: string, en: string) => string,
): string {
  if (!session) return tr('لا توجد مشاركة موقع مباشر نشطة', 'No active live-location share');
  if (session.state === 'ended' || now >= session.expiresAt) {
    return tr('انتهت مشاركة الموقع المباشر', 'Live-location share ended');
  }
  const remainingMin = Math.max(1, Math.round((session.expiresAt - now) / 60_000));
  return tr(
    `مشاركة موقع مباشر نشطة — متبقٍ ${remainingMin} دقيقة تقريبًا`,
    `Live-location share active — about ${remainingMin} min left`,
  );
}

export function liveShareOutcomeLabel(
  outcome: string,
  tr: (ar: string, en: string) => string,
): string {
  switch (outcome) {
    case 'sent': return tr('تم إرسال الموقع', 'Position sent');
    case 'coalesced': return tr('الموقع محفوظ — لم يتحرك بما يكفي للإرسال بعد', 'Position noted — not moved enough to send yet');
    case 'stale': return tr('تم تجاهل تحديث قديم', 'Out-of-order update ignored');
    case 'uncertain': return tr('الإرسال غير مؤكد — ستتم إعادة المحاولة مع التحديث التالي', 'Send uncertain — will retry with the next update');
    case 'send_failed': return tr('تعذّر إرسال الموقع', 'Position send failed');
    case 'expired': return tr('انتهت مدة المشاركة', 'Share window elapsed');
    case 'ended': return tr('تم إيقاف المشاركة', 'Share stopped');
    default: return outcome;
  }
}
