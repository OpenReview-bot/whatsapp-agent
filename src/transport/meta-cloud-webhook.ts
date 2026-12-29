import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseMetaInteractiveTap } from '../domain/interactive-message';
import { parseMetaFlowReply } from '../domain/meta-flow';
import { parseMetaShareable } from '../domain/shareable-sources';
import { isMetaTemplateName } from '../domain/meta-template-name';
import { canonicalizePhoneDigits } from '../crm/phone';
import { checkOutboundUrl } from '../security/ssrf-guard';
import { metaClickEvidence } from '../attribution/capture';
import {
  explainMetaStatusErrors,
} from './meta-error';
import type { MetaProviderTemplate } from '../domain/meta-template-lifecycle';
import type {
  MetaCloudInboundMedia,
  MetaCloudInboundMediaKind,
  MetaCloudMediaSource,
  MetaCloudTemplateComponent,
  MetaCloudTemplateParameter,
  MetaCloudWebhookEvent,
} from './meta-cloud-types';
import { MetaCloudTemplateSyncError } from './meta-cloud-errors';

/** Webhook verification and parsing, plus the bounded validators the Meta Cloud API transport shares with it. */

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_WEBHOOK_BYTES = 1_048_576;
export const MAX_WEBHOOK_EVENTS = 500;
export const MAX_RECENT_EVENTS = 10_000;
// Meta IDs may use either Base64 (including padding) or URL-safe characters.
export const META_MESSAGE_ID = /^wamid[.][A-Za-z0-9_+\-./:]{1,510}={0,2}$/;
export const PHONE_NUMBER = /^\d{6,15}$/;
export const CLOUD_JID = /^(\d{6,15})@s[.]whatsapp[.]net$/;
export const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
export const MEDIA_ID = /^\d{1,64}$/;
export const MIME_TYPE = /^[a-z]+\/[a-z0-9.+-]{1,100}(?:;\s?[a-z0-9=.\-; ]{1,100})?$/i;
export const INBOUND_MEDIA_KINDS: readonly MetaCloudInboundMediaKind[] = ['audio', 'image', 'video', 'document', 'sticker'];
export const MEDIA_REQUEST_TIMEOUT_MS = 20_000;
// Meta accepts audio messages up to 16 MB.
export const MAX_AUDIO_UPLOAD_BYTES = 16 * 1024 * 1024;
export const UPLOAD_AUDIO_TYPES: Record<string, string> = {
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr'
};
// #584: per-kind upload ceilings and the mimetypes Meta accepts per kind.
export const UPLOAD_MEDIA_LIMITS: Record<'document' | 'image' | 'audio' | 'video', { maxBytes: number; types: Record<string, string> }> = {
  image: {
    maxBytes: 5 * 1024 * 1024,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
  },
  audio: { maxBytes: MAX_AUDIO_UPLOAD_BYTES, types: UPLOAD_AUDIO_TYPES },
  // #504 final: Meta's video upload contract accepts mp4/3gpp up to
  // 16 MB; other containers (quicktime/webm) refuse before any send.
  video: {
    maxBytes: 16 * 1024 * 1024,
    types: { 'video/mp4': 'mp4', 'video/3gpp': '3gp' },
  },
  document: {
    maxBytes: 100 * 1024 * 1024,
    types: {
      'application/pdf': 'pdf',
      'application/zip': 'zip',
      'application/msword': 'doc',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.ms-powerpoint': 'ppt',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
      'text/plain': 'txt',
      'text/markdown': 'md',
      'text/csv': 'csv',
      'application/json': 'json',
    },
  },
};
// A reaction is one emoji; allow multi-code-point sequences (skin tones, ZWJ) but nothing long.
export const MAX_REACTION_LENGTH = 32;

/**
 * Meta serves media from its own CDN. The access token is sent only to these hosts,
 * so a forged or tampered media URL can never receive it.
 */
export function isMetaMediaHost(hostname: string): boolean {
  return ['fbsbx.com', 'facebook.com', 'whatsapp.net', 'fbcdn.net'].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
  );
}

export function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined;
}

export function parseInboundMedia(messageType: string, message: Record<string, unknown>): MetaCloudInboundMedia | null {
  const kind = INBOUND_MEDIA_KINDS.find((entry) => entry === messageType);
  const body = record(message[messageType]);
  const mediaId = body?.id;
  if (!kind || !body || typeof mediaId !== 'string' || !MEDIA_ID.test(mediaId)) return null;
  const mimeType = typeof body.mime_type === 'string' && MIME_TYPE.test(body.mime_type) ? body.mime_type : undefined;
  const caption = kind === 'audio' || kind === 'sticker' ? undefined : boundedText(body.caption, 4096);
  const fileName = kind === 'document' ? boundedText(body.filename, 240) : undefined;
  const sha256 = typeof body.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(body.sha256) ? body.sha256.toLowerCase() : undefined;
  return {
    kind, mediaId,
    ...(mimeType ? { mimeType } : {}),
    ...(caption ? { caption } : {}),
    ...(fileName ? { fileName } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(kind === 'audio' && body.voice === true ? { voice: true } : {})
  };
}

export function recipientNumber(value: string): string {
  const fromJid = value.match(CLOUD_JID);
  const phone = fromJid?.[1] ?? value;
  if (!PHONE_NUMBER.test(phone)) throw new TypeError('Meta recipient must be a verified direct phone number');
  // A legacy variant chat id must still route to the canonical number.
  return canonicalizePhoneDigits(phone) ?? phone;
}

export function validTimestamp(value: number, now: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= now;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

export function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export function safeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function secureTokenEqual(actual: string, expected: string): boolean {
  const provided = createHmac('sha256', 'meta-webhook-verification').update(actual).digest();
  const configured = createHmac('sha256', 'meta-webhook-verification').update(expected).digest();
  return timingSafeEqual(provided, configured);
}

/**
 * The Meta webhook subscribe handshake, shared by every Meta webhook surface
 * (WhatsApp Cloud, Lead Ads): the challenge is echoed only when the verify
 * token matches in constant time.
 */
export function metaWebhookChallengeResponse(requestUrl: string, verifyToken: string): Response {
  const params = new URL(requestUrl).searchParams;
  const mode = params.get('hub.mode');
  const token = params.get('hub.verify_token');
  const challenge = params.get('hub.challenge');
  if (mode !== 'subscribe' || !token || !challenge || challenge.length > 1024 ||
      !secureTokenEqual(token, verifyToken)) {
    return new Response('Forbidden', { status: 403 });
  }
  return new Response(challenge, {
    status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

/**
 * Verifies Meta's `x-hub-signature-256` HMAC over the exact request bytes.
 * Shared so no Meta webhook surface grows its own weaker copy of the check.
 */
export function verifyMetaWebhookSignature(
  bytes: Buffer, provided: string | null, appSecret: string
): 'ok' | 'missing' | 'invalid' {
  if (!provided || !/^sha256=[0-9a-fA-F]{64}$/.test(provided)) return 'missing';
  const digest = createHmac('sha256', appSecret).update(bytes).digest();
  const submitted = Buffer.from(provided.slice('sha256='.length), 'hex');
  return timingSafeEqual(digest, submitted) ? 'ok' : 'invalid';
}

export function signedEventKey(event: MetaCloudWebhookEvent): string {
  if (event.kind === 'template_status_update') {
    return [event.kind, event.templateName, event.languageCode, event.providerStatus, event.providerTemplateId ?? ''].join(':');
  }
  if (event.kind === 'template_quality_update') {
    return [event.kind, event.templateName, event.languageCode, event.qualityScore, event.providerTemplateId ?? ''].join(':');
  }
  return [event.kind, event.chatId, event.nativeMessageId,
    event.kind === 'receipt' ? event.status : ''].join(':');
}

/** One inbound item the parser could not turn into an event, with a stable reason code. */
export interface MetaWebhookDrop {
  code: string;
  detail?: string;
}

export type MetaWebhookParseResult =
  | { ok: true; events: MetaCloudWebhookEvent[]; drops: MetaWebhookDrop[]; ignoredChanges: number }
  | { ok: false; httpStatus: number; reasonCode: string; message: string };

export function parseMessage(rawMessage: unknown, events: MetaCloudWebhookEvent[], drops: MetaWebhookDrop[]): void {
  const message = record(rawMessage);
  if (!message) {
    drops.push({ code: 'invalid_message' });
    return;
  }
  const text = record(message.text);
  const messageId = message.id;
  const messageFrom = message.from;
  const messageType = message.type;
  const timestamp = message.timestamp;
  const timestampMs = Number(timestamp) * 1000;
  // Structurally invalid envelopes become reason-coded drops; a valid envelope
  // with an unsupported content type is surfaced as an event, never faked as text.
  if (typeof messageId !== 'string' || !META_MESSAGE_ID.test(messageId)) {
    drops.push({ code: 'invalid_message_id' });
    return;
  }
  if (typeof messageFrom !== 'string' || !PHONE_NUMBER.test(messageFrom)) {
    drops.push({ code: 'invalid_sender' });
    return;
  }
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) ||
      !Number.isSafeInteger(timestampMs) || timestampMs <= 0) {
    drops.push({ code: 'invalid_timestamp' });
    return;
  }
  if (typeof messageType !== 'string') {
    drops.push({ code: 'invalid_message_type' });
    return;
  }
  const context = record(message.context);
  const replyContext = Object.hasOwn(message, 'context')
    ? typeof context?.id === 'string' && META_MESSAGE_ID.test(context.id) ? 'quoted' : 'unknown'
    : undefined;
  // #333: the id of the message the customer replied to, so a quoted answer is read as one.
  const quoted = replyContext === 'quoted' && typeof context?.id === 'string' ? { quotedMessageId: context.id } : {};
  const media = parseInboundMedia(messageType, message);
  // #463: a click-to-WhatsApp message carries the ad referral on the message itself.
  // Capture is perishable, so it is read here, where the evidence first exists, and
  // travels on the event; dropping it here loses it forever.
  const ctwa = metaClickEvidence(message.referral);
  const attribution = ctwa ? { attribution: ctwa } : {};
  const tap = messageType === 'interactive' && quoted.quotedMessageId
    ? parseMetaInteractiveTap(message) : null;
  const interactiveObj = messageType === 'interactive' ? record(message.interactive) : null;
  const flowSubmission = interactiveObj?.type === 'nfm_reply' ? parseMetaFlowReply(message) : null;
  const shareable = parseMetaShareable(messageType, message);
  const messageChatId = `${canonicalizePhoneDigits(messageFrom) ?? messageFrom}@s.whatsapp.net`;
  const reactionBody = messageType === 'reaction' ? record(message.reaction) : null;
  if (reactionBody && typeof reactionBody.message_id === 'string' && META_MESSAGE_ID.test(reactionBody.message_id)
    && typeof reactionBody.emoji === 'string' && reactionBody.emoji.length <= MAX_REACTION_LENGTH) {
    events.push({
      kind: 'inbound_reaction', chatId: messageChatId,
      nativeMessageId: messageId, timestampMs,
      targetMessageId: reactionBody.message_id, emoji: reactionBody.emoji,
    });
  } else if (shareable) {
    events.push({
      kind: 'inbound_shareable', chatId: messageChatId,
      nativeMessageId: messageId, timestampMs,
      ...(shareable.kind === 'location' && shareable.location ? { location: shareable.location } : {}),
      ...(shareable.kind === 'contact' ? { contacts: shareable.contacts } : {}),
      ...(shareable.kind === 'contact' && shareable.droppedCount > 0 ? { droppedContactCards: shareable.droppedCount } : {}),
      ...(replyContext ? { replyContext } : {}), ...quoted, ...attribution
    });
  } else if (flowSubmission) {
    events.push({
      kind: 'flow_reply', chatId: messageChatId,
      nativeMessageId: messageId, timestampMs,
      ...(quoted.quotedMessageId ? { quotedMessageId: quoted.quotedMessageId } : {}),
      submission: flowSubmission,
    });
  } else if (tap && quoted.quotedMessageId) {
    events.push({
      kind: 'interactive_reply', chatId: messageChatId,
      nativeMessageId: messageId, timestampMs, quotedMessageId: quoted.quotedMessageId, tap
    });
  } else if (media) {
    events.push({
      kind: 'inbound_media', chatId: messageChatId,
      nativeMessageId: messageId, timestampMs, media,
      ...(replyContext ? { replyContext } : {}), ...quoted, ...attribution
    });
  } else if (messageType === 'text' && typeof text?.body === 'string' && text.body) {
    events.push({
      kind: 'inbound_text', chatId: messageChatId,
      nativeMessageId: messageId, text: text.body, timestampMs,
      ...(replyContext ? { replyContext } : {}), ...quoted, ...attribution
    });
  } else {
    events.push({
      kind: 'unsupported_content', chatId: messageChatId,
      nativeMessageId: messageId, messageType
    });
  }
}

export function parseStatus(rawStatus: unknown, events: MetaCloudWebhookEvent[], drops: MetaWebhookDrop[]): void {
  const status = record(rawStatus);
  if (typeof status?.id !== 'string' || !META_MESSAGE_ID.test(status.id) ||
      typeof status.recipient_id !== 'string' || !PHONE_NUMBER.test(status.recipient_id)) {
    drops.push({ code: 'invalid_status' });
    return;
  }
  const chatId = `${canonicalizePhoneDigits(status.recipient_id) ?? status.recipient_id}@s.whatsapp.net`;
  if (status.status === 'sent' || status.status === 'delivered' || status.status === 'read') {
    events.push({ kind: 'receipt', chatId, nativeMessageId: status.id, status: status.status });
  } else if (status.status === 'failed') {
    // Failure carries no S01 delivery success transition and must be handled separately.
    // #413: Meta's status errors explain the failure (window closed, undeliverable,
    // template problem) — carry the bounded, scrubbed classification, never raw text.
    const metaError = explainMetaStatusErrors(status.errors);
    events.push({
      kind: 'delivery_failed', chatId, nativeMessageId: status.id,
      ...(metaError ? { metaError } : {})
    });
  } else {
    drops.push({
      code: 'unsupported_status_type',
      detail: typeof status.status === 'string' ? status.status : 'unknown',
    });
  }
}

/**
 * Pure webhook parser shared by live intake and archive replay, so a row
 * replays through exactly the code that first received it. Structural
 * failures are fatal (with the HTTP status live intake returns); per-item
 * failures become reason-coded drops instead of silent `continue`s.
 */
export function parseMetaWebhookEvents(
  payload: unknown,
  identity: { businessAccountId: string; phoneNumberId: string },
): MetaWebhookParseResult {
  const root = record(payload);
  if (root?.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) {
    return { ok: false, httpStatus: 400, reasonCode: 'invalid_envelope', message: 'Invalid webhook envelope' };
  }
  const events: MetaCloudWebhookEvent[] = [];
  const drops: MetaWebhookDrop[] = [];
  let ignoredChanges = 0;
  for (const rawEntry of root.entry) {
    const entry = record(rawEntry);
    if (!entry || !Array.isArray(entry.changes)) {
      return { ok: false, httpStatus: 400, reasonCode: 'invalid_entry', message: 'Invalid webhook entry' };
    }
    if (entry.id !== identity.businessAccountId) {
      return { ok: false, httpStatus: 403, reasonCode: 'identity_mismatch', message: 'Webhook identity mismatch' };
    }
    for (const rawChange of entry.changes) {
      const change = record(rawChange);
      if (!change) {
        return { ok: false, httpStatus: 400, reasonCode: 'invalid_change', message: 'Invalid webhook change' };
      }
      // #417: template lifecycle changes carry no phone metadata; the WABA
      // identity check above is their routing proof.
      if (change.field === 'message_template_status_update' || change.field === 'message_template_quality_update') {
        const templateEvent = parseTemplateWebhookEvent(change.field, record(change.value));
        if (templateEvent) events.push(templateEvent);
        else drops.push({ code: 'invalid_template_event', detail: change.field });
        if (events.length > MAX_WEBHOOK_EVENTS) {
          return { ok: false, httpStatus: 413, reasonCode: 'too_many_events', message: 'Too many webhook events' };
        }
        continue;
      }
      if (change.field !== 'messages') {
        ignoredChanges++;
        continue;
      }
      const value = record(change.value);
      const metadata = record(value?.metadata);
      if (metadata?.phone_number_id !== identity.phoneNumberId) {
        return { ok: false, httpStatus: 403, reasonCode: 'identity_mismatch', message: 'Webhook identity mismatch' };
      }
      for (const rawMessage of safeArray(value?.messages)) parseMessage(rawMessage, events, drops);
      for (const rawStatus of safeArray(value?.statuses)) parseStatus(rawStatus, events, drops);
      if (events.length > MAX_WEBHOOK_EVENTS) {
        return { ok: false, httpStatus: 413, reasonCode: 'too_many_events', message: 'Too many webhook events' };
      }
    }
  }
  return { ok: true, events, drops, ignoredChanges };
}

export function validateMediaSource(source: unknown): MetaCloudMediaSource {
  if (!isRecord(source)) {
    throw new TypeError('Unsupported template parameter');
  }
  const { link, id, filename } = source;
  const hasLink = typeof link === 'string' && link.length <= 2048 &&
    checkOutboundUrl(link, { allowPrivate: false }).ok;
  const hasId = typeof id === 'string' && id.trim().length > 0 && id.length <= 256;
  if (!hasLink && !hasId) {
    throw new TypeError('Unsupported template parameter');
  }
  return {
    ...(hasLink ? { link } : {}),
    ...(hasId ? { id } : {}),
    ...(typeof filename === 'string' && filename.trim() ? { filename: filename.slice(0, 240) } : {})
  };
}

export function textParameter(component: MetaCloudTemplateComponent): MetaCloudTemplateComponent {
  if (!['header', 'body', 'button'].includes(component.type) ||
      !Array.isArray(component.parameters) || component.parameters.length > 16) {
    throw new TypeError('Unsupported template component');
  }
  if (component.type === 'button') {
    if (!component.sub_type || !['url', 'quick_reply'].includes(component.sub_type) ||
        typeof component.index !== 'number' || !Number.isSafeInteger(component.index) || component.index < 0 || component.index > 10) {
      throw new TypeError('Unsupported template component');
    }
  }
  return {
    type: component.type,
    ...(component.sub_type ? { sub_type: component.sub_type } : {}),
    ...(component.index !== undefined ? { index: component.index } : {}),
    parameters: component.parameters.map((parameter): MetaCloudTemplateParameter => {
      if (parameter?.type === 'text') {
        if (typeof parameter.text !== 'string' || !parameter.text.trim() || parameter.text.length > 1024) {
          throw new TypeError('Unsupported template parameter');
        }
        return { type: 'text', text: parameter.text };
      }
      if (component.type === 'header') {
        switch (parameter?.type) {
          case 'image': return { type: 'image', image: validateMediaSource(parameter.image) };
          case 'video': return { type: 'video', video: validateMediaSource(parameter.video) };
          case 'document': return { type: 'document', document: validateMediaSource(parameter.document) };
        }
      }
      if (component.type === 'button' && parameter?.type === 'payload') {
        if (typeof parameter.payload !== 'string' || !parameter.payload.trim() || parameter.payload.length > 256) {
          throw new TypeError('Unsupported template parameter');
        }
        return { type: 'payload', payload: parameter.payload };
      }
      throw new TypeError('Unsupported template parameter');
    })
  };
}

export function parseTemplateWebhookEvent(field: string, value: Record<string, unknown> | null): MetaCloudWebhookEvent | null {
  const name = value?.message_template_name;
  const language = value?.message_template_language;
  if (typeof name !== 'string' || !isMetaTemplateName(name) ||
      typeof language !== 'string' || !TEMPLATE_LANGUAGE.test(language)) return null;
  const rawId = value?.message_template_id;
  const providerTemplateId = typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 64)
    : typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : undefined;
  if (field === 'message_template_status_update') {
    const providerStatus = boundedText(value?.event, 64);
    if (!providerStatus) return null;
    const reason = boundedText(value?.reason, 500);
    return {
      kind: 'template_status_update', templateName: name, languageCode: language,
      providerStatus: providerStatus.toUpperCase(),
      ...(providerTemplateId ? { providerTemplateId } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  const qualityScore = boundedText(value?.new_quality_score, 32)?.toUpperCase();
  if (!qualityScore) return null;
  const previousQualityScore = boundedText(value?.previous_quality_score, 32)?.toUpperCase();
  return {
    kind: 'template_quality_update', templateName: name, languageCode: language,
    ...(providerTemplateId ? { providerTemplateId } : {}),
    qualityScore,
    ...(previousQualityScore ? { previousQualityScore } : {}),
  };
}

export function parseProviderTemplate(entry: unknown): MetaProviderTemplate {
  const row = record(entry);
  const name = row?.name;
  const language = row?.language;
  const status = row?.status;
  if (!row || typeof name !== 'string' || !isMetaTemplateName(name) ||
      typeof language !== 'string' || !TEMPLATE_LANGUAGE.test(language) ||
      typeof status !== 'string' || !status.trim() || status.length > 64) {
    throw new MetaCloudTemplateSyncError('Meta template list contained a malformed template entry');
  }
  const id = row.id;
  const providerId = typeof id === 'string' && id.trim() ? id.trim().slice(0, 64)
    : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : undefined;
  const quality = record(row.quality_score);
  const qualityScore = boundedText(quality?.score ?? row.quality_score, 32)?.toUpperCase();
  return {
    ...(providerId ? { providerId } : {}),
    name,
    language,
    providerStatus: status.trim(),
    ...(boundedText(row.category, 64) ? { category: boundedText(row.category, 64) } : {}),
    ...(qualityScore ? { qualityScore } : {}),
    ...(boundedText(row.rejected_reason, 500) ? { rejectedReason: boundedText(row.rejected_reason, 500) } : {}),
    ...(row.components !== undefined ? { components: row.components } : {}),
  };
}
