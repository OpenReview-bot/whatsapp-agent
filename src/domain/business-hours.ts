import { isValidTimeZone, zonedSlot } from './zoned-time';
import { isRecord } from './sqlite-values';

/**
 * #906: business-hours customer lane. Working hours existed only for
 * employee mediation/follow-ups; the customer autopilot had no hours
 * concept and no session greeting. This module is the pure core: the
 * owner config, hours evaluation in the owner's IANA zone (DST-safe via
 * zoned-time), the session-window rule, and deterministic greeting-button
 * routing. Sending lives in agent/business-hours-lane.ts, through the
 * send ledger, and the #415 stand-down keeps it from double-texting.
 *
 * Idea inspired by whatomate's chatbot business hours (AGPL-3.0):
 * reimplemented from scratch for this stack, no copied code or structure.
 */

/** Intents a greeting button may route to; the tap id, never a model guess, decides. */
export const GREETING_BUTTON_INTENTS = ['general_faq', 'booking_request', 'human_handoff'] as const;
export type GreetingButtonIntent = typeof GREETING_BUTTON_INTENTS[number];

export interface GreetingButton {
  /** Owner-chosen slug; the wire id is `greeting:<id>`. */
  id: string;
  /** Button title, at most 20 characters (Meta reply-button cap). */
  title: string;
  intent: GreetingButtonIntent;
}

export interface BusinessHoursConfig {
  /** Master switch and kill switch: false (the default) is today's behavior. */
  enabled: boolean;
  /** IANA zone the hours are read in, e.g. Africa/Cairo. */
  timeZone: string;
  /** Open interval [startHour, endHour) in local hours; wraps past midnight when start > end; equal means all day. */
  startHour: number;
  endHour: number;
  /** Local weekdays the business opens, 0 = Sunday .. 6 = Saturday. Overnight shifts belong to their start day. */
  days: number[];
  /** Owner text for the out-of-hours notice; empty uses a short default naming the hours. */
  outOfHoursText: string;
  /** Send the session greeting (with reply buttons) when a session starts inside hours. */
  greetingEnabled: boolean;
  /** Owner greeting text; empty uses a short default. */
  greetingText: string;
  /** Up to 3 reply buttons (Meta cap); empty sends the greeting as plain text. */
  greetingButtons: GreetingButton[];
  /** Gap after which a new customer message starts a new session, in minutes. */
  sessionWindowMinutes: number;
}

export const BUSINESS_HOURS_TEXT_MAX_LENGTH = 500;
export const BUSINESS_HOURS_SESSION_WINDOW_MIN_MINUTES = 30;
export const BUSINESS_HOURS_SESSION_WINDOW_MAX_MINUTES = 7 * 24 * 60;

export const DEFAULT_GREETING_BUTTONS: GreetingButton[] = [
  { id: 'prices', title: 'الأسعار والمنتجات', intent: 'general_faq' },
  { id: 'booking', title: 'حجز موعد', intent: 'booking_request' },
  { id: 'human', title: 'التحدث مع الفريق', intent: 'human_handoff' },
];

export const DEFAULT_BUSINESS_HOURS_CONFIG: BusinessHoursConfig = {
  enabled: false,
  timeZone: 'Africa/Cairo',
  startHour: 9,
  endHour: 17,
  days: [0, 1, 2, 3, 4],
  outOfHoursText: '',
  greetingEnabled: true,
  greetingText: '',
  greetingButtons: DEFAULT_GREETING_BUTTONS,
  sessionWindowMinutes: 24 * 60,
};

const hour = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23;

function isGreetingButton(value: unknown): value is GreetingButton {
  return isRecord(value) &&
    Object.keys(value).every((key) => ['id', 'title', 'intent'].includes(key)) &&
    typeof value.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(value.id) &&
    typeof value.title === 'string' && value.title.trim().length > 0 &&
    Array.from(value.title.trim()).length <= 20 &&
    typeof value.intent === 'string' &&
    (GREETING_BUTTON_INTENTS as readonly string[]).includes(value.intent);
}

/** Fail-closed shape check shared by every settings boundary. */
export function isBusinessHoursConfig(value: unknown): value is BusinessHoursConfig {
  if (!isRecord(value)) return false;
  const keys = new Set([
    'enabled', 'timeZone', 'startHour', 'endHour', 'days', 'outOfHoursText',
    'greetingEnabled', 'greetingText', 'greetingButtons', 'sessionWindowMinutes',
  ]);
  if (!Object.keys(value).every((key) => keys.has(key))) return false;
  if (typeof value.enabled !== 'boolean' || typeof value.greetingEnabled !== 'boolean') return false;
  if (typeof value.timeZone !== 'string' || !isValidTimeZone(value.timeZone)) return false;
  if (!hour(value.startHour) || !hour(value.endHour)) return false;
  if (!Array.isArray(value.days) || value.days.length < 1 || value.days.length > 7) return false;
  if (!value.days.every((day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6)) return false;
  if (new Set(value.days).size !== value.days.length) return false;
  if (typeof value.outOfHoursText !== 'string' || value.outOfHoursText.length > BUSINESS_HOURS_TEXT_MAX_LENGTH) return false;
  if (typeof value.greetingText !== 'string' || value.greetingText.length > BUSINESS_HOURS_TEXT_MAX_LENGTH) return false;
  if (!Array.isArray(value.greetingButtons) || value.greetingButtons.length > 3) return false;
  if (!value.greetingButtons.every(isGreetingButton)) return false;
  const buttons: GreetingButton[] = value.greetingButtons;
  if (new Set(buttons.map((button) => button.id)).size !== buttons.length) return false;
  if (new Set(buttons.map((button) => button.title.trim().toLowerCase())).size !== buttons.length) return false;
  return typeof value.sessionWindowMinutes === 'number' &&
    Number.isInteger(value.sessionWindowMinutes) &&
    value.sessionWindowMinutes >= BUSINESS_HOURS_SESSION_WINDOW_MIN_MINUTES &&
    value.sessionWindowMinutes <= BUSINESS_HOURS_SESSION_WINDOW_MAX_MINUTES;
}

/** The owner's config, or the disabled default when the persona never set one. */
export function resolveBusinessHoursConfig(persona: { businessHours?: BusinessHoursConfig }): BusinessHoursConfig {
  return persona.businessHours ?? DEFAULT_BUSINESS_HOURS_CONFIG;
}

export interface BusinessHoursEvaluation {
  open: boolean;
  /** Local weekday, 0 = Sunday .. 6 = Saturday. */
  weekday: number;
  dateKey: string;
  hhmm: string;
}

/**
 * Whether the business is open at `nowMs`, read on the owner's wall clock.
 * zonedSlot resolves the instant through Intl, so DST spring-forward and
 * fall-back days evaluate by local time, never by a fixed UTC offset.
 */
export function evaluateBusinessHours(config: BusinessHoursConfig, nowMs: number): BusinessHoursEvaluation {
  const slot = zonedSlot(nowMs, config.timeZone);
  const [year = 1970, month = 1, day = 1] = slot.dateKey.split('-').map(Number);
  // The weekday of the local calendar date; UTC noon-free arithmetic is exact here.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const { startHour: start, endHour: end, days } = config;
  let open: boolean;
  if (start === end) {
    open = days.includes(weekday);
  } else if (start < end) {
    open = days.includes(weekday) && slot.hour >= start && slot.hour < end;
  } else {
    // Overnight: the evening part belongs to today, the small hours to yesterday's shift.
    open = (slot.hour >= start && days.includes(weekday)) ||
      (slot.hour < end && days.includes((weekday + 6) % 7));
  }
  return { open, weekday, dateKey: slot.dateKey, hhmm: slot.hhmm };
}

/** A session starts on first contact, or when the gap since the last inbound reaches the window. */
export function isSessionStart(lastInboundAt: number | undefined, nowMs: number, sessionWindowMinutes: number): boolean {
  if (lastInboundAt === undefined) return true;
  return nowMs - lastInboundAt >= sessionWindowMinutes * 60_000;
}

function padHour(value: number): string {
  return `${String(value).padStart(2, '0')}:00`;
}

export function defaultOutOfHoursText(config: BusinessHoursConfig): string {
  return `أهلاً بيك! إحنا حالياً خارج مواعيد العمل (${padHour(config.startHour)}–${padHour(config.endHour)}). سيب رسالتك وهنرد عليك أول ما نرجع.`;
}

export const DEFAULT_GREETING_TEXT = 'أهلاً بيك! أقدر أساعدك في إيه النهاردة؟';

export type BusinessHoursPlan =
  | { kind: 'none'; reason: 'disabled' | 'not_session_start' | 'open_greeting_off' }
  | { kind: 'out_of_hours_notice'; text: string }
  | { kind: 'greeting'; text: string; buttons: GreetingButton[] };

/** Pure lane decision for one inbound message; sending and dedup live in the executor. */
export function planBusinessHours(input: {
  config: BusinessHoursConfig;
  nowMs: number;
  lastInboundAt: number | undefined;
}): BusinessHoursPlan {
  const { config, nowMs, lastInboundAt } = input;
  if (!config.enabled) return { kind: 'none', reason: 'disabled' };
  if (!isSessionStart(lastInboundAt, nowMs, config.sessionWindowMinutes)) {
    return { kind: 'none', reason: 'not_session_start' };
  }
  if (!evaluateBusinessHours(config, nowMs).open) {
    return { kind: 'out_of_hours_notice', text: config.outOfHoursText.trim() || defaultOutOfHoursText(config) };
  }
  if (!config.greetingEnabled) return { kind: 'none', reason: 'open_greeting_off' };
  return {
    kind: 'greeting',
    text: config.greetingText.trim() || DEFAULT_GREETING_TEXT,
    buttons: config.greetingButtons,
  };
}

/** The interactive wire id for a greeting button. */
export function greetingWireId(buttonId: string): string {
  return `greeting:${buttonId}`;
}

/**
 * Deterministic routing for a greeting tap: the wire id names the button,
 * the button names the intent. No model call is needed to route; unknown
 * or foreign ids route nowhere and keep the ordinary tap path.
 */
export function greetingButtonRoute(
  selectedId: string | undefined,
  config: BusinessHoursConfig,
): GreetingButton | undefined {
  if (!selectedId?.startsWith('greeting:')) return undefined;
  const id = selectedId.slice('greeting:'.length);
  return config.greetingButtons.find((button) => button.id === id);
}
