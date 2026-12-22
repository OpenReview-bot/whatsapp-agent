import { createGoogleConversionsSender } from './google-ads';
import { createMetaConversionsSender } from './meta-capi';
import type { ConversionSender } from './outbox';

const DAY_MS = 86_400_000;

/**
 * #463: how long a click stays reportable. Each platform fixes a maximum - Meta accepts a
 * click-to-WhatsApp conversion only while the click is inside its seven-day window, Google
 * imports an offline conversion up to ninety days after the click - and reporting past it
 * earns a rejection at best and a miscounted campaign at worst. Two bounds are kept apart:
 * the click window judges the conversion's own time (click to event), the send window judges
 * the moment of delivery (click to send), so a conversion recorded in time but retried past
 * the platform's patience still stops instead of going out stale.
 */
export interface PlatformWindows {
  /** Longest click-to-event age the platform will attribute, in milliseconds. */
  clickWindowMs: number;
  /** Longest click-to-send age the platform will still accept, in milliseconds. */
  sendWindowMs: number;
}

export type AttributionWindows = Record<'meta' | 'google', PlatformWindows>;

/** The platforms' own maxima; an owner's setting may shorten these, never stretch them. */
export const PLATFORM_WINDOW_MAXIMA: AttributionWindows = {
  meta: { clickWindowMs: 7 * DAY_MS, sendWindowMs: 7 * DAY_MS },
  google: { clickWindowMs: 90 * DAY_MS, sendWindowMs: 90 * DAY_MS },
};

export const ATTRIBUTION_WINDOW_ENV = {
  metaClickDays: 'WA_ATTRIBUTION_META_CLICK_WINDOW_DAYS',
  metaSendDays: 'WA_ATTRIBUTION_META_SEND_WINDOW_DAYS',
  googleClickDays: 'WA_ATTRIBUTION_GOOGLE_CLICK_WINDOW_DAYS',
  googleSendDays: 'WA_ATTRIBUTION_GOOGLE_SEND_WINDOW_DAYS',
} as const;

/** One window from its day count: absent, unreadable or non-positive keeps the maximum. */
function windowFromDays(raw: string | undefined, maximumMs: number): number {
  const days = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(days) || days <= 0) return maximumMs;
  return Math.min(days * DAY_MS, maximumMs);
}

export function platformWindowsFromEnv(env: MetaSenderEnv): AttributionWindows {
  return {
    meta: {
      clickWindowMs: windowFromDays(env[ATTRIBUTION_WINDOW_ENV.metaClickDays], PLATFORM_WINDOW_MAXIMA.meta.clickWindowMs),
      sendWindowMs: windowFromDays(env[ATTRIBUTION_WINDOW_ENV.metaSendDays], PLATFORM_WINDOW_MAXIMA.meta.sendWindowMs),
    },
    google: {
      clickWindowMs: windowFromDays(env[ATTRIBUTION_WINDOW_ENV.googleClickDays], PLATFORM_WINDOW_MAXIMA.google.clickWindowMs),
      sendWindowMs: windowFromDays(env[ATTRIBUTION_WINDOW_ENV.googleSendDays], PLATFORM_WINDOW_MAXIMA.google.sendWindowMs),
    },
  };
}

/**
 * #463: the sender is only built when the owner's ad-account values are configured.
 * Anything missing means no sender at all, so conversions wait in the outbox as pending
 * rather than being sent to an endpoint nobody configured. The values are read from the
 * environment because that is where this runtime already keeps provider credentials; the
 * access token is never logged, echoed or returned.
 */
export const META_SENDER_ENV = {
  datasetId: 'WA_META_CAPI_DATASET_ID',
  accessToken: 'WA_META_CAPI_ACCESS_TOKEN',
  whatsappBusinessAccountId: 'WA_META_CAPI_WABA_ID',
  partnerAgent: 'WA_META_CAPI_PARTNER_AGENT',
} as const;

/** Anything with environment-shaped string values, so process.env can be passed straight in. */
export interface MetaSenderEnv {
  readonly [key: string]: string | undefined;
}

export function metaSenderFromEnv(env: MetaSenderEnv): ConversionSender | undefined {
  const datasetId = env[META_SENDER_ENV.datasetId]?.trim();
  const accessToken = env[META_SENDER_ENV.accessToken]?.trim();
  const whatsappBusinessAccountId = env[META_SENDER_ENV.whatsappBusinessAccountId]?.trim();
  if (!datasetId || !accessToken || !whatsappBusinessAccountId) return undefined;
  const partnerAgent = env[META_SENDER_ENV.partnerAgent]?.trim();
  return createMetaConversionsSender({
    datasetId,
    accessToken,
    whatsappBusinessAccountId,
    ...(partnerAgent ? { partnerAgent } : {}),
  });
}

/**
 * #463: the Google sender's environment contract. The conversion-action map
 * is a JSON object from event name to action id (or full resource name);
 * anything malformed means no sender at all, so Google conversions wait in
 * the outbox instead of uploading against a guessed action.
 */
export const GOOGLE_SENDER_ENV = {
  customerId: 'WA_GOOGLE_ADS_CUSTOMER_ID',
  developerToken: 'WA_GOOGLE_ADS_DEVELOPER_TOKEN',
  accessToken: 'WA_GOOGLE_ADS_ACCESS_TOKEN',
  loginCustomerId: 'WA_GOOGLE_ADS_LOGIN_CUSTOMER_ID',
  conversionActions: 'WA_GOOGLE_ADS_CONVERSION_ACTIONS',
} as const;

function parseConversionActions(raw: string | undefined): Record<string, string> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const actions: Record<string, string> = {};
    for (const [event, action] of Object.entries(parsed)) {
      if (typeof action !== 'string' || !action.trim()) return undefined;
      actions[event] = action.trim();
    }
    return Object.keys(actions).length ? actions : undefined;
  } catch {
    return undefined;
  }
}

export function googleSenderFromEnv(env: MetaSenderEnv): ConversionSender | undefined {
  const customerId = env[GOOGLE_SENDER_ENV.customerId]?.replace(/-/g, '').trim();
  const developerToken = env[GOOGLE_SENDER_ENV.developerToken]?.trim();
  const accessToken = env[GOOGLE_SENDER_ENV.accessToken]?.trim();
  const conversionActions = parseConversionActions(env[GOOGLE_SENDER_ENV.conversionActions]);
  if (!customerId || !/^\d{1,20}$/.test(customerId) || !developerToken || !accessToken || !conversionActions) {
    return undefined;
  }
  const loginCustomerId = env[GOOGLE_SENDER_ENV.loginCustomerId]?.replace(/-/g, '').trim();
  return createGoogleConversionsSender({
    customerId,
    developerToken,
    accessToken,
    conversionActions,
    ...(loginCustomerId && /^\d{1,20}$/.test(loginCustomerId) ? { loginCustomerId } : {}),
  });
}

/**
 * Routes each conversion to its platform's sender. A platform with no sender
 * configured, or one the owner disabled in settings, defers its conversions
 * without spending a retry attempt: waiting for configuration is not a
 * delivery failure, and the ledger must not kill conversions for it.
 */
export function createConversionSenderRouter(deps: {
  meta?: ConversionSender;
  google?: ConversionSender;
  isEnabled?: (platform: 'meta' | 'google') => boolean;
}): ConversionSender {
  return {
    async send(conversion) {
      const sender = conversion.platform === 'meta' ? deps.meta : deps.google;
      if (!sender) {
        return { ok: false, retryable: true, defer: true, error: `${conversion.platform} sender is not configured` };
      }
      if (deps.isEnabled && !deps.isEnabled(conversion.platform)) {
        return { ok: false, retryable: true, defer: true, error: `${conversion.platform} sender is disabled in settings` };
      }
      return sender.send(conversion);
    },
  };
}
