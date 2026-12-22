import { createHash } from 'node:crypto';
import { canonicalizePhoneDigits } from '../crm/phone';
import type { PlannedConversion } from './conversions';
import type { ConversionSender } from './outbox';

/**
 * #463: the Google Ads offline conversion sender.
 *
 * The request shape follows the Google Ads API `UploadClickConversions`
 * reference: POST /v19/customers/{customerId}:uploadClickConversions with a
 * developer-token header and an OAuth2 bearer token, one ClickConversion per
 * ledger row. Three details the reference fixes and this client follows:
 * `conversionDateTime` is "yyyy-MM-dd HH:mm:ss+00:00" in UTC; `orderId` is
 * Google's deduplication key, so the ledger's idempotency key rides there and
 * a retried upload cannot double-count; user identifiers are SHA-256 hex of
 * the normalized value (email lowercased and trimmed, phone in E.164), never
 * the raw identifier — nothing this sender builds contains a phone number or
 * an email address (FL-087).
 *
 * The live send is unverified, like the Meta sender: no owner Google Ads
 * account was available when this was written, so the request is proven
 * against a fake transport only. The OAuth access token is owner-supplied
 * environment configuration; refreshing it through an OAuth consent flow is
 * a separate owner setup this sender does not perform.
 */
export interface GoogleConversionsConfig {
  /** Google Ads customer id, digits only (dashes are stripped by the env reader). */
  customerId: string;
  developerToken: string;
  /** OAuth2 access token for the Google Ads API. Never logged or echoed. */
  accessToken: string;
  /** Manager (MCC) customer id, sent as login-customer-id when set. */
  loginCustomerId?: string;
  /**
   * Conversion action per event name: either the numeric action id or the
   * full `customers/{id}/conversionActions/{id}` resource name. An event
   * with no action configured is refused, never guessed.
   */
  conversionActions: Readonly<Record<string, string>>;
  /**
   * Optional email source per chat. The dossier carries no email field, so
   * the runtime wires this only when a trusted source exists; the phone
   * identifier below needs no resolver because the chat id is the number.
   */
  resolveEmail?: (chatId: string) => string | undefined;
  /** Google Ads API version, pinned so a version bump is a deliberate change. */
  apiVersion?: string;
  fetchImpl?: (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  }>;
  apiBaseUrl?: string;
}

export interface GoogleClickConversion {
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  conversionAction: string;
  conversionDateTime: string;
  conversionValue?: number;
  currencyCode?: string;
  orderId: string;
  userIdentifiers?: ({ hashedEmail: string } | { hashedPhoneNumber: string })[];
}

export interface GoogleUploadPayload {
  conversions: GoogleClickConversion[];
  partialFailure: true;
}

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Google's email normalization: trim, lowercase, SHA-256 hex. Anything else is refused. */
export function hashEmailForGoogle(email: string): string | undefined {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254) return undefined;
  return sha256Hex(normalized);
}

/** Google's phone normalization: E.164 with the leading +, SHA-256 hex. */
export function hashPhoneForGoogle(phoneOrChatId: string): string | undefined {
  const digits = canonicalizePhoneDigits(phoneOrChatId);
  if (!digits) return undefined;
  return sha256Hex(`+${digits}`);
}

/** "yyyy-MM-dd HH:mm:ss+00:00" in UTC, the format the upload reference fixes. */
export function googleConversionDateTime(epochMs: number): string {
  const iso = new Date(epochMs).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}+00:00`;
}

function conversionActionResource(customerId: string, configured: string): string {
  return configured.startsWith('customers/')
    ? configured
    : `customers/${customerId}/conversionActions/${configured}`;
}

/**
 * The documented upload body for one conversion, or undefined when the event
 * has no conversion action configured — an unmapped event is refused rather
 * than uploaded against a guessed action.
 */
export function buildGoogleConversionPayload(
  conversion: PlannedConversion,
  config: Pick<GoogleConversionsConfig, 'customerId' | 'conversionActions' | 'resolveEmail'>,
  conversionTimeMs: number
): GoogleUploadPayload | undefined {
  const action = config.conversionActions[conversion.eventName]?.trim();
  if (!action) return undefined;
  const identifiers: NonNullable<GoogleClickConversion['userIdentifiers']> = [];
  const email = config.resolveEmail?.(conversion.chatId);
  const hashedEmail = email ? hashEmailForGoogle(email) : undefined;
  if (hashedEmail) identifiers.push({ hashedEmail });
  const hashedPhone = hashPhoneForGoogle(conversion.chatId);
  if (hashedPhone) identifiers.push({ hashedPhoneNumber: hashedPhone });
  const click: GoogleClickConversion = {
    ...(conversion.clickIdKind === 'gbraid' ? { gbraid: conversion.clickId }
      : conversion.clickIdKind === 'wbraid' ? { wbraid: conversion.clickId }
        : { gclid: conversion.clickId }),
    conversionAction: conversionActionResource(config.customerId, action),
    conversionDateTime: googleConversionDateTime(conversionTimeMs),
    ...(typeof conversion.valueCents === 'number' && conversion.valueCents > 0
      ? { conversionValue: conversion.valueCents / 100, currencyCode: conversion.currency ?? 'USD' }
      : {}),
    // The dedup key embeds the chat id; Google receives its digest instead,
    // so dedup stays stable without handing the platform a phone number.
    orderId: sha256Hex(conversion.idempotencyKey),
    ...(identifiers.length ? { userIdentifiers: identifiers } : {}),
  };
  return { conversions: [click], partialFailure: true };
}

/** Statuses Google itself names as worth retrying inside a partial failure. */
const RETRYABLE_GOOGLE_STATUSES = new Set(['RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED', 'ABORTED']);

/**
 * A 4xx rejects this payload for good; a 429 or 5xx asks us to come back. A
 * 200 can still carry a partialFailureError for the one conversion we sent:
 * its gRPC status decides, and only the status name — never the response
 * body, which can echo request material — reaches the ledger.
 */
export function classifyGoogleResponse(status: number, bodyText: string): { ok: boolean; retryable: boolean; error: string } {
  if (status >= 200 && status < 300) {
    let partialStatus: string | undefined;
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const partial = Object.fromEntries(Object.entries(parsed)).partialFailureError;
        if (partial && typeof partial === 'object' && !Array.isArray(partial)) {
          const named = Object.fromEntries(Object.entries(partial)).status;
          partialStatus = typeof named === 'string' && named ? named : 'UNKNOWN';
        }
      }
    } catch {
      partialStatus = undefined;
    }
    if (partialStatus === undefined) return { ok: true, retryable: false, error: '' };
    return {
      ok: false,
      retryable: RETRYABLE_GOOGLE_STATUSES.has(partialStatus),
      error: `google partial failure ${partialStatus}`,
    };
  }
  if (status === 429 || status >= 500) return { ok: false, retryable: true, error: `google ${status}` };
  return { ok: false, retryable: false, error: `google ${status}` };
}

export function createGoogleConversionsSender(config: GoogleConversionsConfig): ConversionSender {
  const apiVersion = config.apiVersion ?? 'v19';
  const apiBaseUrl = config.apiBaseUrl ?? 'https://googleads.googleapis.com';
  const doFetch: NonNullable<GoogleConversionsConfig['fetchImpl']> = config.fetchImpl
    ?? ((input, init) => fetch(input, init));
  const url = `${apiBaseUrl}/${apiVersion}/customers/${encodeURIComponent(config.customerId)}:uploadClickConversions`;
  return {
    async send(conversion) {
      // This client speaks Google. A Meta conversion is refused rather than sent to Google.
      if (conversion.platform !== 'google') {
        return { ok: false, retryable: false, error: `${conversion.platform} conversions have no sender configured` };
      }
      // conversionDateTime is when the conversion was recorded, not when this
      // attempt runs: a retry must not move the conversion to a later day.
      const enqueuedAt = 'enqueuedAt' in conversion && typeof conversion.enqueuedAt === 'number' && conversion.enqueuedAt > 0
        ? conversion.enqueuedAt : Date.now();
      const payload = buildGoogleConversionPayload(conversion, config, enqueuedAt);
      if (!payload) {
        return { ok: false, retryable: false, error: `no google conversion action configured for ${conversion.eventName}` };
      }
      try {
        const response = await doFetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.accessToken}`,
            'developer-token': config.developerToken,
            ...(config.loginCustomerId ? { 'login-customer-id': config.loginCustomerId } : {}),
          },
          body: JSON.stringify(payload),
        });
        const outcome = classifyGoogleResponse(response.status, await response.text().catch(() => ''));
        if (!outcome.ok) return { ok: false, retryable: outcome.retryable, error: outcome.error };
        return { ok: true };
      } catch {
        // The failure text can carry the URL and headers: never surface it.
        return { ok: false, retryable: true, error: 'google request failed' };
      }
    },
  };
}
