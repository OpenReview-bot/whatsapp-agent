import { zonedSlot } from '../domain/zoned-time';
import type { FreeSlot } from './slot-engine';

/**
 * Customer-facing slot offers: an interactive-list payload (taps arrive as
 * deterministic `slot:<startMs>` ids, matching the #431 transport contract)
 * plus a plain-text fallback for channels without lists. Presentation is
 * always in the rule zone; the instant is what travels back.
 */

export interface SlotOffer {
  list: {
    buttonText: string;
    headerText: string;
    rows: Array<{ id: string; title: string; description: string }>;
  };
  text: string;
}

const MAX_ROWS = 10;

export function formatSlotLabel(startMs: number, timeZone: string, locale: 'en' | 'ar' = 'en'): string {
  const slot = zonedSlot(startMs, timeZone);
  const day = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-US', {
    timeZone, weekday: 'short', day: 'numeric', month: 'short',
  }).format(new Date(startMs));
  return `${day} ${slot.hhmm}`;
}

export function buildSlotOffer(input: {
  slots: FreeSlot[];
  timeZone: string;
  serviceName: string;
  locale?: 'en' | 'ar';
}): SlotOffer {
  const locale = input.locale ?? 'en';
  const rows = input.slots.slice(0, MAX_ROWS).map((slot) => {
    const zoned = zonedSlot(slot.startMs, input.timeZone);
    return {
      id: `slot:${slot.startMs}`,
      title: zoned.hhmm,
      description: formatSlotLabel(slot.startMs, input.timeZone, locale),
    };
  });
  const header = locale === 'ar'
    ? `المواعيد المتاحة لخدمة ${input.serviceName}:`
    : `Available times for ${input.serviceName}:`;
  const lines = rows.map((r, i) => `${i + 1}. ${r.description} (${r.title})`);
  const footer = locale === 'ar'
    ? 'رد برقم الموعد أو اكتب الوقت اللي يناسبك.'
    : 'Reply with the number or the time that suits you.';
  return {
    list: {
      buttonText: locale === 'ar' ? 'اختر موعد' : 'Pick a time',
      headerText: header,
      rows,
    },
    text: [header, ...lines, footer].join('\n'),
  };
}

/** Parse a tapped row id back into the slot instant. */
export function parseSlotTap(id: string): number | null {
  const match = /^slot:(\d{10,16})$/.exec(id.trim());
  return match ? Number(match[1]) : null;
}

const BOOKING_PATTERNS: RegExp[] = [
  /\b(book|booking|appointment|schedule|reschedule|reserve|slot|available times?)\b/i,
  /(احجز|حجز|معاد|موعد|مواعيد|أحجز)/,
];

/** Deterministic booking-intent signal for the moderator; ambiguous text stays with the model. */
export function detectBookingIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return BOOKING_PATTERNS.some((p) => p.test(trimmed));
}
