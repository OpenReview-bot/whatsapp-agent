import type { BusinessHoursConfig } from '../api/types';

/** #906: mirrors DEFAULT_BUSINESS_HOURS_CONFIG (disabled until the owner opts in). */
export const DEFAULT_BUSINESS_HOURS_UI: BusinessHoursConfig = {
  enabled: false, timeZone: 'Africa/Cairo', startHour: 9, endHour: 17, days: [0, 1, 2, 3, 4],
  outOfHoursText: '', greetingEnabled: true, greetingText: '',
  greetingButtons: [
    { id: 'prices', title: 'الأسعار والمنتجات', intent: 'general_faq' },
    { id: 'booking', title: 'حجز موعد', intent: 'booking_request' },
    { id: 'human', title: 'التحدث مع الفريق', intent: 'human_handoff' },
  ],
  sessionWindowMinutes: 1440,
};
