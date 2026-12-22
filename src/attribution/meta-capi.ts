import type { PlannedConversion } from './conversions';
import type { ConversionSender } from './outbox';

/**
 * #463: the Meta Conversions API sender for click-to-WhatsApp conversions.
 *
 * The request shape below is not from memory. It follows Meta's own onboarding guide,
 * "Conversions API for Business Messaging", section "Ads That Click to WhatsApp" ->
 * "Send Events via the Conversions API":
 *   POST https://graph.facebook.com/v27.0/{DATASET_ID}/events?access_token={TOKEN}
 *   { data: [{ event_name, event_time, action_source: 'business_messaging',
 *              messaging_channel: 'whatsapp',
 *              user_data: { whatsapp_business_account_id, ctwa_clid },
 *              custom_data: { currency, value } }], partner_agent }
 * Source: https://developers.facebook.com/docs/marketing-api/conversions-api/business-messaging
 *
 * Two details the doc fixes and this client follows: `event_time` is Unix seconds, and
 * `custom_data.value` is a decimal money amount, so a ledger stored in cents is divided by 100.
 * The guide's other path - no click id, hashed customer identifiers instead - is not
 * implemented here: this app refuses to plan a conversion without a click id, so that path
 * is unreachable rather than half-built.
 *
 * The live send is unverified. No token, dataset or WABA id from the owner's ad account was
 * available when this was written, so the request is proven against a fake transport only.
 */
export interface MetaConversionsConfig {
  /** The dataset id for the owner's WhatsApp Business Account. */
  datasetId: string;
  accessToken: string;
  /** whatsapp_business_account_id, required in user_data on the click-id path. */
  whatsappBusinessAccountId: string;
  /** Optional partner attribution, sent as partner_agent when set. */
  partnerAgent?: string;
  /** Graph API version, pinned so a version bump is a deliberate change. */
  apiVersion?: string;
  /** Overridable for tests; defaults to the global fetch. */
  fetchImpl?: (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  }>;
  graphBaseUrl?: string;
}

export interface MetaEventPayload {
  data: {
    event_name: string;
    event_time: number;
    action_source: 'business_messaging' | 'system_generated';
    messaging_channel?: 'whatsapp';
    user_data:
      | { whatsapp_business_account_id: string; ctwa_clid: string }
      | { lead_id: string };
    custom_data?: { currency: string; value: number };
  }[];
  partner_agent?: string;
}

/**
 * The documented body for one Meta conversion. A click-to-WhatsApp conversion
 * follows the business-messaging shape above; a Lead Ads (leadgen) conversion
 * is a page-origin CRM event instead — Meta matches it on `lead_id` with
 * action_source `system_generated`, and there is no WhatsApp click to name.
 * The leadgen shape is proven against a fake transport only, like the rest of
 * this client: no owner ad account was available to verify it live.
 */
export function buildMetaEventPayload(
  conversion: PlannedConversion,
  config: Pick<MetaConversionsConfig, 'whatsappBusinessAccountId' | 'partnerAgent'>,
  eventTimeSeconds: number
): MetaEventPayload {
  const customData = typeof conversion.valueCents === 'number' && conversion.valueCents > 0
    ? { currency: conversion.currency ?? 'USD', value: conversion.valueCents / 100 }
    : undefined;
  if (conversion.clickIdKind === 'leadgen') {
    return {
      data: [{
        event_name: conversion.eventName,
        event_time: Math.floor(eventTimeSeconds),
        action_source: 'system_generated',
        user_data: { lead_id: conversion.clickId },
        ...(customData ? { custom_data: customData } : {}),
      }],
      ...(config.partnerAgent ? { partner_agent: config.partnerAgent } : {}),
    };
  }
  return {
    data: [{
      event_name: conversion.eventName,
      event_time: Math.floor(eventTimeSeconds),
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: {
        whatsapp_business_account_id: config.whatsappBusinessAccountId,
        ctwa_clid: conversion.clickId,
      },
      ...(customData ? { custom_data: customData } : {}),
    }],
    ...(config.partnerAgent ? { partner_agent: config.partnerAgent } : {}),
  };
}

/**
 * A 4xx is the platform rejecting this payload: retrying it spends the retry budget on
 * something that will be rejected again, so it is permanent. A 429 or a 5xx is the platform
 * asking us to come back, so it is retryable. A network throw is retryable for the same reason.
 */
export function classifyMetaResponse(status: number): { ok: boolean; retryable: boolean; error: string } {
  if (status >= 200 && status < 300) return { ok: true, retryable: false, error: '' };
  if (status === 429 || status >= 500) return { ok: false, retryable: true, error: `graph ${status}` };
  return { ok: false, retryable: false, error: `graph ${status}` };
}

export function createMetaConversionsSender(config: MetaConversionsConfig): ConversionSender {
  const apiVersion = config.apiVersion ?? 'v27.0';
  const graphBaseUrl = config.graphBaseUrl ?? 'https://graph.facebook.com';
  const doFetch: NonNullable<MetaConversionsConfig['fetchImpl']> = config.fetchImpl
    ?? ((input, init) => fetch(input, init));
  const url = `${graphBaseUrl}/${apiVersion}/${encodeURIComponent(config.datasetId)}/events`;
  return {
    async send(conversion) {
      // This client speaks Meta. A Google conversion is refused rather than sent to Meta.
      if (conversion.platform !== 'meta') {
        return { ok: false, retryable: false, error: `${conversion.platform} conversions have no sender configured` };
      }
      // event_time is when the conversion was recorded, not when this attempt runs: a retry
      // an hour later must not move the conversion to a later day.
      const enqueuedAt = 'enqueuedAt' in conversion && typeof conversion.enqueuedAt === 'number' && conversion.enqueuedAt > 0
        ? conversion.enqueuedAt : Date.now();
      const payload = buildMetaEventPayload(conversion, config, enqueuedAt / 1000);
      try {
        const response = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.accessToken}` },
          body: JSON.stringify(payload),
        });
        const outcome = classifyMetaResponse(response.status);
        if (!outcome.ok) return { ok: false, retryable: outcome.retryable, error: outcome.error };
        return { ok: true };
      } catch {
        // The failure text can carry the URL, and the URL carries the token: never surface it.
        return { ok: false, retryable: true, error: 'graph request failed' };
      }
    },
  };
}
