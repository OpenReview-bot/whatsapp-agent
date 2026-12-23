import { bookingSelectionId, type BookingSlot } from '../domain/booking-lane';
import type { InteractivePayload } from '../domain/interactive-message';

export { bookingSelectionId, parseBookingSelectionId } from '../domain/booking-lane';

/**
 * #461 remainder: deterministic booking-intent detection and the interactive
 * payloads the moderator offers. Detection is bounded phrase matching over
 * normalized text — linear scans only, no backtracking regex over customer
 * input (FL-086). Payloads carry ids only; the agenda re-verifies every
 * slot at hold time, so an offer can never promise an unverified time.
 */

export type BookingIntentKind = 'book' | 'cancel' | 'reschedule' | 'manage';

export interface BookingIntent {
  kind: BookingIntentKind;
  serviceId?: string;
  providerId?: string;
}

export type BookingLocale = 'ar' | 'en';

export function bookingLocale(language: string | undefined): BookingLocale {
  return language?.toLowerCase().startsWith('en') ? 'en' : 'ar';
}

/** Lowercase, strip Arabic diacritics/tatweel, unify alef forms, collapse space. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

const has = (text: string, phrases: readonly string[]): boolean =>
  phrases.some(phrase => text.includes(phrase));

const CANCEL_PHRASES = [
  'الغي الحجز', 'الغي الموعد', 'الغاء الحجز', 'الغاء الموعد', 'الغي حجزي', 'الغي موعدي',
  'cancel my booking', 'cancel my appointment', 'cancel the booking', 'cancel the appointment',
  'cancel booking', 'cancel appointment',
] as const;

const RESCHEDULE_PHRASES = [
  'ناجل الموعد', 'اجل الموعد', 'تاجيل الموعد', 'اغير الموعد', 'غير الموعد', 'نغير الموعد',
  'reschedule', 'move my appointment', 'move my booking', 'change my appointment',
] as const;

const MANAGE_PHRASES = [
  'الحجز بتاعي', 'موعدي', 'حجزي', 'الحجز بتاعتي', 'موعد الحجز',
  'my appointment', 'my booking',
] as const;

const PAST_PHRASES = [
  'حجزت', 'كنت حاجز', 'حجزنا', 'i booked', 'booked yesterday', 'already booked',
] as const;

const NEGATION_PHRASES = [
  'مش عايز', 'مش عاوز', 'مش عايزة', 'لا مش', 'مش هحجز', 'مش ناوي احجز',
  "don't want", 'do not want', "don't book", 'not booking', 'no booking',
] as const;

const STRONG_BOOK_PHRASES = [
  'احجز', 'حجز موعد', 'عايز حجز', 'عاوز حجز', 'اريد حجز', 'عايزة احجز', 'حجز استشارة', 'حجز كشف',
  'book an appointment', 'book a', 'book an', 'schedule an appointment', 'make an appointment',
  'book me', 'i want to book', 'want to book', 'booking please',
] as const;

const APPOINTMENT_WORDS = ['موعد', 'مواعيد', 'appointment', 'appointments'] as const;

const REQUEST_SIGNALS = [
  'عايز', 'عاوز', 'عايزة', 'ممكن', 'امتي', 'امتى', 'متاح', 'متاحة', 'عندك', 'فيه', 'متوفر',
  'available', 'when', 'can i', 'could i', 'any slots', 'free slots',
] as const;

const ORDER_CONTEXT = [
  'الطلب', 'طلبك', 'شحن', 'توصيل', 'اوردر', 'order', 'delivery', 'shipped', 'shipping',
] as const;

function serviceHint(text: string, services: ReadonlyArray<{ serviceId: string; providerId: string }>):
  { serviceId: string; providerId: string } | undefined {
  const tokens = new Set(text.split(/[^a-z0-9:_-]+/).filter(Boolean));
  for (const service of services) {
    if (tokens.has(service.serviceId.toLowerCase()) || tokens.has(service.providerId.toLowerCase())) {
      return { serviceId: service.serviceId, providerId: service.providerId };
    }
  }
  return undefined;
}

/**
 * Reads booking intent from one customer message. Cancel, reschedule and
 * manage phrasing wins over a bare booking word; a past booking, a negation
 * or an order/shipping context reads as no intent at all. Weak appointment
 * words need a request signal beside them.
 */
export function detectBookingIntent(
  rawText: string,
  services: ReadonlyArray<{ serviceId: string; providerId: string }> = [],
): BookingIntent | null {
  if (typeof rawText !== 'string') return null;
  const text = normalize(rawText.slice(0, 2000));
  if (!text) return null;
  const hint = serviceHint(text, services);
  const withHint = (kind: BookingIntentKind): BookingIntent =>
    hint ? { kind, serviceId: hint.serviceId, providerId: hint.providerId } : { kind };

  if (has(text, CANCEL_PHRASES)) return withHint('cancel');
  if (has(text, RESCHEDULE_PHRASES)) return withHint('reschedule');
  if (has(text, MANAGE_PHRASES)) return withHint('manage');
  if (has(text, PAST_PHRASES) || has(text, NEGATION_PHRASES)) return null;
  if (has(text, STRONG_BOOK_PHRASES)) return withHint('book');
  if (has(text, APPOINTMENT_WORDS) && has(text, REQUEST_SIGNALS) && !has(text, ORDER_CONTEXT)) {
    return withHint('book');
  }
  return null;
}

/** Appointment start in the schedule zone, for offer text and confirmations. */
export function formatBookingStart(startMs: number, timeZone: string, locale: BookingLocale): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, weekday: 'long', day: 'numeric', month: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(startMs));
}

function slotTitle(startMs: number, timeZone: string, locale: BookingLocale): string {
  const parts = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(startMs));
  const weekday = parts.find(part => part.type === 'weekday')?.value ?? '';
  const hour = parts.find(part => part.type === 'hour')?.value ?? '';
  const minute = parts.find(part => part.type === 'minute')?.value ?? '';
  return `${weekday} ${hour}:${minute}`.trim().slice(0, 24);
}

function dayKey(startMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(startMs));
}

function dayTitle(startMs: number, timeZone: string, locale: BookingLocale): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date(startMs)).slice(0, 24);
}

function slotDescription(startMs: number, timeZone: string, locale: BookingLocale): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone, day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(startMs)).slice(0, 72);
}

export const MAX_OFFER_SLOTS = 10;

/**
 * The slot-offer prompt: reply buttons for three or fewer slots, a
 * day-grouped list above that. Row titles carry weekday + time so they stay
 * unique across days (the payload validator requires unique titles).
 */
export function buildSlotOfferPayload(input: {
  offerId: string; slots: BookingSlot[]; timeZone: string; locale: BookingLocale; body?: string;
}): InteractivePayload {
  const slots = input.slots.slice(0, MAX_OFFER_SLOTS);
  const body = input.body ?? (input.locale === 'ar'
    ? 'دي المواعيد المتاحة، اختار اللي يناسبك:'
    : 'Here are the available times — pick the one that suits you:');
  if (slots.length <= 3) {
    return {
      kind: 'buttons', body,
      buttons: slots.map(slot => ({
        id: bookingSelectionId.slot(input.offerId, slot.startMs),
        title: slotTitle(slot.startMs, input.timeZone, input.locale).slice(0, 20),
      })),
    };
  }
  const sections: Array<{ title: string; rows: Array<{ id: string; title: string; description: string }> }> = [];
  const byDay = new Map<string, typeof sections[number]>();
  for (const slot of slots) {
    const key = dayKey(slot.startMs, input.timeZone);
    let section = byDay.get(key);
    if (!section) {
      section = { title: dayTitle(slot.startMs, input.timeZone, input.locale), rows: [] };
      byDay.set(key, section);
      sections.push(section);
    }
    section.rows.push({
      id: bookingSelectionId.slot(input.offerId, slot.startMs),
      title: slotTitle(slot.startMs, input.timeZone, input.locale),
      description: slotDescription(slot.startMs, input.timeZone, input.locale),
    });
  }
  return {
    kind: 'list', body,
    buttonLabel: input.locale === 'ar' ? 'اختر موعد' : 'Pick a time',
    sections: sections.slice(0, 10),
  };
}

/** The hold-confirmation prompt: confirm or release the held slot. */
export function buildConfirmHoldPayload(input: {
  offerId: string; startMs: number; timeZone: string; locale: BookingLocale; holdMinutes: number;
}): InteractivePayload {
  const start = formatBookingStart(input.startMs, input.timeZone, input.locale);
  return {
    kind: 'buttons',
    body: input.locale === 'ar'
      ? `حجزتلك ${start} مؤقتاً لمدة ${input.holdMinutes} دقيقة. أكد الحجز؟`
      : `I've held ${start} for you for ${input.holdMinutes} minutes. Confirm the booking?`,
    buttons: [
      { id: bookingSelectionId.confirm(input.offerId), title: input.locale === 'ar' ? 'تأكيد الحجز' : 'Confirm booking' },
      { id: bookingSelectionId.release(input.offerId), title: input.locale === 'ar' ? 'إلغاء' : 'Cancel' },
    ],
  };
}

/** Service picker when several services are bookable and none was named. */
export function buildServicePickerPayload(input: {
  services: Array<{ serviceId: string; providerId: string }>; locale: BookingLocale;
}): InteractivePayload {
  const body = input.locale === 'ar' ? 'تحب تحجز أنهي خدمة؟' : 'Which service would you like to book?';
  const seen = new Set<string>();
  const choices = input.services.slice(0, 10).map(service => {
    let title = service.serviceId.slice(0, 24);
    if (seen.has(title.toLowerCase())) {
      title = `${service.serviceId.slice(0, 16)} ${service.providerId.slice(0, 7)}`.slice(0, 24);
    }
    seen.add(title.toLowerCase());
    return { id: bookingSelectionId.service(service.serviceId, service.providerId), title };
  });
  if (choices.length <= 3) {
    return { kind: 'buttons', body, buttons: choices.map(c => ({ ...c, title: c.title.slice(0, 20) })) };
  }
  return {
    kind: 'list', body,
    buttonLabel: input.locale === 'ar' ? 'اختر خدمة' : 'Pick a service',
    sections: [{ rows: choices }],
  };
}

/** Offered when no verified slot is free: join the waitlist or decline. */
export function buildWaitlistOfferPayload(input: {
  serviceId: string; providerId: string; locale: BookingLocale;
}): InteractivePayload {
  return {
    kind: 'buttons',
    body: input.locale === 'ar'
      ? 'مفيش مواعيد متاحة دلوقتي. تحب تنضم لقائمة الانتظار ونبعتلك أول ما يفضى موعد؟'
      : 'No times are free right now. Join the waitlist and we will message you when one opens?',
    buttons: [
      { id: bookingSelectionId.waitlist(input.serviceId, input.providerId), title: input.locale === 'ar' ? 'انضم للانتظار' : 'Join waitlist' },
      { id: bookingSelectionId.decline(input.serviceId, input.providerId), title: input.locale === 'ar' ? 'لا شكراً' : 'No thanks' },
    ],
  };
}

/** Manage prompt for an existing booking: reschedule or cancel it. */
export function buildManageAppointmentPayload(input: {
  appointmentId: string; startMs: number; timeZone: string; locale: BookingLocale;
}): InteractivePayload {
  const start = formatBookingStart(input.startMs, input.timeZone, input.locale);
  return {
    kind: 'buttons',
    body: input.locale === 'ar' ? `حجزك يوم ${start}. تحب تعمل ايه؟` : `Your booking is on ${start}. What would you like to do?`,
    buttons: [
      { id: bookingSelectionId.rescheduleAppointment(input.appointmentId), title: input.locale === 'ar' ? 'تأجيل الموعد' : 'Reschedule' },
      { id: bookingSelectionId.cancelAppointment(input.appointmentId), title: input.locale === 'ar' ? 'إلغاء الحجز' : 'Cancel booking' },
    ],
  };
}

/** Cancel confirmation: cancel for real, or keep the booking. */
export function buildCancelAppointmentPayload(input: {
  appointmentId: string; startMs: number; timeZone: string; locale: BookingLocale;
}): InteractivePayload {
  const start = formatBookingStart(input.startMs, input.timeZone, input.locale);
  return {
    kind: 'buttons',
    body: input.locale === 'ar'
      ? `متأكد إنك عايز تلغي حجز ${start}؟`
      : `Are you sure you want to cancel your ${start} booking?`,
    buttons: [
      { id: bookingSelectionId.cancelAppointment(input.appointmentId), title: input.locale === 'ar' ? 'أيوه، إلغاء' : 'Yes, cancel' },
      { id: bookingSelectionId.keepAppointment(input.appointmentId), title: input.locale === 'ar' ? 'خليه زي ما هو' : 'Keep it' },
    ],
  };
}

/** Customer-facing booking copy, localized like generated replies (FL-089). */
export function bookingCopy(locale: BookingLocale) {
  if (locale === 'en') {
    return {
      slotTaken: 'That time was just taken — here are the latest available times:',
      staleOffer: 'That offer expired — here are the latest available times:',
      unverified: 'I could not verify the calendar just now, so I will not promise a time. The owner will confirm with you directly.',
      noHours: 'Booking is not open yet — the owner will confirm with you directly.',
      confirmed: (start: string, meetingUrl?: string) =>
        `Your booking is confirmed for ${start}.${meetingUrl ? ` Join here: ${meetingUrl}` : ''} We will remind you before it.`,
      rescheduled: (start: string) => `Done — your booking moved to ${start}. We will remind you before it.`,
      released: 'No problem — the held time was released. Message us whenever you want to book.',
      releaseStale: 'That held time had already ended, so there was nothing to release. Message us whenever you want to book.',
      cancelled: 'Your booking was cancelled. Message us whenever you want to book again.',
      kept: (start: string) => `Your booking on ${start} stays as it is.`,
      noAppointment: 'I could not find an upcoming booking for this chat. Tell me if you would like to book one.',
      waitlistJoined: 'You are on the waitlist — we will message you as soon as a time opens.',
      declined: 'No problem at all. Message us whenever you need anything.',
      holdExpired: 'The held time expired before confirmation — here are the latest available times:',
    };
  }
  return {
    slotTaken: 'الموعد ده اتاخد من شوية — دي أحدث المواعيد المتاحة:',
    staleOffer: 'العرض ده انتهى — دي أحدث المواعيد المتاحة:',
    unverified: 'مش قادر أتحقق من التقويم دلوقتي فمش هوعدك بموعد. صاحب المكان هيأكد معاك بنفسه.',
    noHours: 'الحجز مش مفتوح لسه — صاحب المكان هيأكد معاك بنفسه.',
    confirmed: (start: string, meetingUrl?: string) =>
      `تم تأكيد حجزك يوم ${start}.${meetingUrl ? ` لينك الاجتماع: ${meetingUrl}` : ''} هنبعتلك تذكير قبلها.`,
    rescheduled: (start: string) => `تمام — حجزك اتأجل ليوم ${start}. هنبعتلك تذكير قبلها.`,
    released: 'تمام، الموعد المحجوز مؤقتاً اتلغى. ابعتلنا في أي وقت تحب تحجز.',
    releaseStale: 'الموعد المحجوز مؤقتاً كان خلص قبل كده، فمفيش حاجة تتلغى. ابعتلنا في أي وقت تحب تحجز.',
    cancelled: 'حجزك اتلغى. ابعتلنا في أي وقت تحب تحجز تاني.',
    kept: (start: string) => `حجزك يوم ${start} زي ما هو.`,
    noAppointment: 'مش لاقي حجز جاي للشات ده. قولي لو تحب تحجز موعد.',
    waitlistJoined: 'انت دلوقتي في قائمة الانتظار — هنبعتلك أول ما يفضى موعد.',
    declined: 'تمام خالص. ابعتلنا في أي وقت تحتاج حاجة.',
    holdExpired: 'الموعد المحجوز مؤقتاً انتهى قبل التأكيد — دي أحدث المواعيد المتاحة:',
  };
}
