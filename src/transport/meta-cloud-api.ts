import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { classifyFailure } from '../domain/failure-classification';
import type { WebhookArchiveStore } from '../domain/webhook-archive';
import { buildMetaInteractiveMessage, parseMetaInteractiveTap, validateInteractivePayload, type InteractiveTap } from '../domain/interactive-message';
import {
  buildMetaContactsMessage, buildMetaLocationMessage, validateContactCardPayload, validateLocationPayload,
  type ContactCardPayload, type LocationPayload,
} from '../domain/location-contact-message';
import { parseMetaShareable } from '../domain/shareable-sources';
import { isMetaTemplateName } from '../domain/meta-template-name';
import { canonicalizePhoneDigits } from '../crm/phone';
import { checkOutboundUrl } from '../security/ssrf-guard';
import type { CtwaAttribution } from '../crm/compliance-guard';
import { metaClickEvidence } from '../attribution/capture';
import {
  ambiguousAcceptanceExplanation,
  explainMetaError,
  explainMetaHttpFailure,
  explainMetaStatusErrors,
  parsePhoneHealth,
  type MetaErrorExplanation,
  type MetaPhoneHealth
} from './meta-error';

export type {
  MetaErrorExplanation, MetaHealthTransition, MetaNextAction, MetaPhoneHealth, MetaRetryDecision
} from './meta-error';
export { diffPhoneHealth, metaNextActionText, metaRetryDecision } from './meta-error';
import type { MetaProviderTemplate } from '../domain/meta-template-lifecycle';
import { ChatLaneScheduler } from './chat-lanes';

/**
 * Official Meta Cloud API transport. It does not own the S01 send ledger:
 * callers must persist/claim a durable intent before invoking sendText/sendTemplate.
 */
export interface MetaCloudApiConfig {
  graphVersion: string;
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  webhookVerifyToken: string;
  businessAccountId?: string;
}
export interface MetaCloudSendAccepted { messageId: string }
export interface MetaCloudMediaSource {
  link?: string;
  id?: string;
  filename?: string;
}
export type MetaCloudTemplateParameter =
  | { type: 'text'; text: string }
  | { type: 'image'; image: MetaCloudMediaSource }
  | { type: 'video'; video: MetaCloudMediaSource }
  | { type: 'document'; document: MetaCloudMediaSource }
  | { type: 'payload'; payload: string };
export interface MetaCloudTemplateComponent {
  type: 'header' | 'body' | 'button';
  sub_type?: 'url' | 'quick_reply';
  index?: number;
  parameters: MetaCloudTemplateParameter[];
}
export interface MetaCloudTemplateRequest {
  to: string;
  template: { name: string; languageCode: string; components?: MetaCloudTemplateComponent[] };
  eligibility: { optedInAtMs: number; approvedTemplate: boolean };
}
export interface MetaCloudTextRequest {
  to: string;
  text: string;
  lastInboundAtMs: number;
  /** #503: ask Meta to generate its server-side link preview for this text. */
  previewUrl?: boolean;
}
export interface MetaCloudRichMediaRequest {
  to: string;
  kind: 'image' | 'video' | 'document' | 'audio';
  mediaUrl: string;
  caption?: string;
  fileName?: string;
  lastInboundAtMs: number;
}
/** #259: a synthesized voice reply, uploaded to Meta and sent by media ID. */
export interface MetaCloudVoiceNoteRequest {
  to: string;
  audio: Buffer | Uint8Array;
  /** Defaults to audio/ogg, the Opus container the voice synthesizer produces. */
  mimeType?: string;
  replyToMessageId?: string;
  lastInboundAtMs: number;
}
/** #584: a file send by uploaded media ID (document/image/audio bytes, never a link). */
export interface MetaCloudMediaUploadRequest {
  to: string;
  kind: 'document' | 'image' | 'audio' | 'video';
  bytes: Buffer | Uint8Array;
  mimeType: string;
  fileName?: string;
  caption?: string;
  replyToMessageId?: string;
  lastInboundAtMs: number;
}
/** #259: a reaction on a customer's message, sent as Meta's reaction message type. */
export interface MetaCloudReactionRequest {
  to: string;
  messageId: string;
  emoji: string;
  lastInboundAtMs: number;
}
export type MetaCloudDeliverySource = 'live' | 'archive';

export type MetaCloudWebhookEvent =
  | { kind: 'receipt'; chatId: string; nativeMessageId: string; status: 'sent' | 'delivered' | 'read' }
  | { kind: 'delivery_failed'; chatId: string; nativeMessageId: string; metaError?: MetaErrorExplanation }
  | { kind: 'inbound_text'; chatId: string; nativeMessageId: string; text: string; timestampMs: number;
    replyContext?: 'quoted' | 'unknown'; quotedMessageId?: string; attribution?: CtwaAttribution }
  // #259: inbound audio, image, video and document messages. The media bytes stay
  // on Meta until the runtime downloads them with downloadMedia(mediaId).
  | { kind: 'inbound_media'; chatId: string; nativeMessageId: string; timestampMs: number;
    media: MetaCloudInboundMedia; replyContext?: 'quoted' | 'unknown'; quotedMessageId?: string;
    attribution?: CtwaAttribution }
  | { kind: 'interactive_reply'; chatId: string; nativeMessageId: string; timestampMs: number;
    quotedMessageId: string; tap: InteractiveTap }
  // #504 final: a customer reaction (empty emoji = reaction removed).
  | { kind: 'inbound_reaction'; chatId: string; nativeMessageId: string; timestampMs: number;
    targetMessageId: string; emoji: string }
  // #622: inbound location pins and contact cards, typed by the shared
  // validators; an invalid payload stays a shareable event without one.
  | { kind: 'inbound_shareable'; chatId: string; nativeMessageId: string; timestampMs: number;
    location?: LocationPayload; contacts?: ContactCardPayload[]; droppedContactCards?: number;
    replyContext?: 'quoted' | 'unknown'; quotedMessageId?: string; attribution?: CtwaAttribution }
  // WA-024: structurally valid content the transport does not support is surfaced
  // explicitly instead of being silently dropped.
  | { kind: 'unsupported_content'; chatId: string; nativeMessageId: string; messageType: string }
  // #417: Meta reports template approval lifecycle changes out of band.
  | { kind: 'template_status_update'; templateName: string; languageCode: string;
      providerStatus: string; providerTemplateId?: string; reason?: string }
  | { kind: 'template_quality_update'; templateName: string; languageCode: string;
      providerTemplateId?: string; qualityScore: string; previousQualityScore?: string };

/** One page of the provider template list; pagination follows cursors, never provider URLs. */
export interface MetaCloudTemplateListPage {
  templates: MetaProviderTemplate[];
  nextCursor?: string;
}

/** A template list/sync failure. The message never carries provider bodies or tokens. */
export class MetaCloudTemplateSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaCloudTemplateSyncError';
  }
}

export type MetaCloudInboundMediaKind = 'audio' | 'image' | 'video' | 'document' | 'sticker';
export interface MetaCloudInboundMedia {
  kind: MetaCloudInboundMediaKind;
  mediaId: string;
  mimeType?: string;
  caption?: string;
  fileName?: string;
  /** SHA-256 (hex) of the media bytes when Meta declares it. */
  sha256?: string;
  /** True when Meta marks an audio message as a recorded voice note. */
  voice?: boolean;
}
export interface MetaCloudDownloadedMedia { bytes: Buffer; mimeType?: string }

/** A media download failed. The message never carries URLs, tokens or provider bodies. */
export class MetaCloudMediaError extends Error {
  /** #413: classified Meta explanation when a Graph call (the media lookup) failed. */
  readonly metaError?: MetaErrorExplanation;
  constructor(message: string, readonly reason: 'too_large' | 'unavailable' | 'invalid', metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudMediaError';
    if (metaError) this.metaError = metaError;
  }
}

/**
 * #259: the transport proved that no customer-visible message was sent (for example
 * the media upload failed before the message call). The S01 ledger may retry it.
 */
export class MetaCloudNotSentError extends Error {
  readonly code = 'WHATSAPP_NOT_SENT';
  /** #413: classified Meta explanation when a Graph call failed before the message call. */
  readonly metaError?: MetaErrorExplanation;
  constructor(message: string, metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudNotSentError';
    if (metaError) this.metaError = metaError;
  }
}

export class MetaCloudTransportError extends Error {
  readonly code = 'WHATSAPP_ACCEPTANCE_AMBIGUOUS';
  /**
   * #413: bounded, scrubbed Meta error explanation (code/subcode/fbtrace_id,
   * classification, operator summary) when Meta returned an error envelope.
   * The message stays free of raw provider bodies, tokens and user data.
   */
  readonly metaError?: MetaErrorExplanation;
  constructor(message = 'Meta Cloud API acceptance could not be confirmed', metaError?: MetaErrorExplanation) {
    super(message);
    this.name = 'MetaCloudTransportError';
    if (metaError) this.metaError = metaError;
  }
}

/** #413: operator-facing suffix quoting Meta's identifiers for support, from scrubbed fields only. */
function metaErrorSuffix(explanation: MetaErrorExplanation): string {
  const code = explanation.code !== undefined
    ? `Meta code ${explanation.code}${explanation.subcode !== undefined ? `/${explanation.subcode}` : ''}`
    : '';
  const trace = explanation.fbtraceId ? `trace ${explanation.fbtraceId}` : '';
  const parts = [code, trace].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

const MAX_ERROR_BODY_BYTES = 65_536;

/** Read at most `maxBytes` from a Response body without materializing oversized payloads. */
async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | undefined> {
  const declaredLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation errors on oversized responses.
    }
    return undefined;
  }
  const stream = response.body;
  if (!stream) {
    const text = await response.text();
    return text.length <= maxBytes ? text : undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** #413: explain a failed Graph response from its bounded body; unreadable or oversized bodies fall back to the HTTP status. */
async function explainFailedResponse(response: Response): Promise<MetaErrorExplanation> {
  let bodyText: string | undefined;
  try {
    bodyText = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
  } catch {
    bodyText = undefined;
  }
  return explainMetaHttpFailure(response.status, bodyText);
}

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_WEBHOOK_BYTES = 1_048_576;
const MAX_WEBHOOK_EVENTS = 500;
const MAX_RECENT_EVENTS = 10_000;
// Meta IDs may use either Base64 (including padding) or URL-safe characters.
const META_MESSAGE_ID = /^wamid[.][A-Za-z0-9_+\-./:]{1,510}={0,2}$/;
const PHONE_NUMBER = /^\d{6,15}$/;
const CLOUD_JID = /^(\d{6,15})@s[.]whatsapp[.]net$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const MEDIA_ID = /^\d{1,64}$/;
const MIME_TYPE = /^[a-z]+\/[a-z0-9.+-]{1,100}(?:;\s?[a-z0-9=.\-; ]{1,100})?$/i;
const INBOUND_MEDIA_KINDS: readonly MetaCloudInboundMediaKind[] = ['audio', 'image', 'video', 'document', 'sticker'];
const MEDIA_REQUEST_TIMEOUT_MS = 20_000;
// Meta accepts audio messages up to 16 MB.
const MAX_AUDIO_UPLOAD_BYTES = 16 * 1024 * 1024;
const UPLOAD_AUDIO_TYPES: Record<string, string> = {
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr'
};
// #584: per-kind upload ceilings and the mimetypes Meta accepts per kind.
const UPLOAD_MEDIA_LIMITS: Record<'document' | 'image' | 'audio' | 'video', { maxBytes: number; types: Record<string, string> }> = {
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
const MAX_REACTION_LENGTH = 32;

/**
 * Meta serves media from its own CDN. The access token is sent only to these hosts,
 * so a forged or tampered media URL can never receive it.
 */
function isMetaMediaHost(hostname: string): boolean {
  return ['fbsbx.com', 'facebook.com', 'whatsapp.net', 'fbcdn.net'].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
  );
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined;
}

function parseInboundMedia(messageType: string, message: Record<string, unknown>): MetaCloudInboundMedia | null {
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

function recipientNumber(value: string): string {
  const fromJid = value.match(CLOUD_JID);
  const phone = fromJid?.[1] ?? value;
  if (!PHONE_NUMBER.test(phone)) throw new TypeError('Meta recipient must be a verified direct phone number');
  // A legacy variant chat id must still route to the canonical number.
  return canonicalizePhoneDigits(phone) ?? phone;
}

function validTimestamp(value: number, now: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= now;
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function safeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function secureTokenEqual(actual: string, expected: string): boolean {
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

function signedEventKey(event: MetaCloudWebhookEvent): string {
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

function parseMessage(rawMessage: unknown, events: MetaCloudWebhookEvent[], drops: MetaWebhookDrop[]): void {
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

function parseStatus(rawStatus: unknown, events: MetaCloudWebhookEvent[], drops: MetaWebhookDrop[]): void {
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

function validateMediaSource(source: unknown): MetaCloudMediaSource {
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

function textParameter(component: MetaCloudTemplateComponent): MetaCloudTemplateComponent {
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

function parseTemplateWebhookEvent(field: string, value: Record<string, unknown> | null): MetaCloudWebhookEvent | null {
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

function parseProviderTemplate(entry: unknown): MetaProviderTemplate {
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

export class MetaCloudApi {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly recentlyHandled = new Map<string, true>();
  private readonly dispatchLanes = new ChatLaneScheduler();

  constructor(private readonly options: {
    config: MetaCloudApiConfig;
    fetch?: typeof fetch;
    now?: () => number;
    onEvent?: (event: MetaCloudWebhookEvent, source: MetaCloudDeliverySource) => void | Promise<void>;
    /**
     * Durable raw archive. When present, intake is accept-before-ack: the
     * raw body is persisted and accepted before the 200, processing
     * failures climb the replay ladder instead of relying on provider
     * redelivery, and parser drops become reason-coded archive outcomes.
     * Without it, legacy synchronous behavior (503 on callback failure)
     * is preserved exactly.
     */
    archive?: WebhookArchiveStore;
  }) {
    const config = options.config;
    if (!/^v\d{1,2}[.]\d{1,2}$/.test(config.graphVersion) ||
        !/^\d{5,20}$/.test(config.phoneNumberId) ||
        typeof config.accessToken !== 'string' || !config.accessToken.trim() ||
        typeof config.appSecret !== 'string' || !config.appSecret.trim() ||
        typeof config.webhookVerifyToken !== 'string' || !config.webhookVerifyToken.trim()) {
      throw new TypeError('Invalid Meta Cloud API configuration');
    }
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async sendText(request: MetaCloudTextRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    const now = this.now();
    if (!validTimestamp(request.lastInboundAtMs, now) ||
        now - request.lastInboundAtMs >= SERVICE_WINDOW_MS) {
      throw new Error('A verified recent customer message is required for free-form text');
    }
    if (typeof request.text !== 'string' || !request.text.trim() || request.text.length > 4096) {
      throw new TypeError('Invalid Meta text message');
    }
    return this.send({
      messaging_product: 'whatsapp', to, type: 'text',
      text: { body: request.text, preview_url: request.previewUrl === true }
    });
  }

  async sendInteractive(request: { to: string; payload: unknown; lastInboundAtMs: number }): Promise<MetaCloudSendAccepted> {
    this.assertServiceWindow(request.lastInboundAtMs, 'interactive prompts');
    const result = validateInteractivePayload(request.payload);
    if (!result.ok) throw new MetaCloudNotSentError('Invalid interactive prompt');
    return this.send(buildMetaInteractiveMessage(recipientNumber(request.to), result.value));
  }

  /** #498: native location message; every pre-send failure is provably not sent. */
  async sendLocation(request: { to: string; payload: LocationPayload; lastInboundAtMs: number; replyToMessageId?: string }): Promise<MetaCloudSendAccepted> {
    this.assertServiceWindow(request.lastInboundAtMs, 'location messages');
    const result = validateLocationPayload(request.payload);
    if (!result.ok) throw new MetaCloudNotSentError('Invalid location payload');
    const replyTo = typeof request.replyToMessageId === 'string' && META_MESSAGE_ID.test(request.replyToMessageId)
      ? request.replyToMessageId : undefined;
    return this.send(buildMetaLocationMessage(recipientNumber(request.to), result.value, replyTo));
  }

  /** #498: native contacts message with only the owner-selected card fields. */
  async sendContacts(request: { to: string; payload: ContactCardPayload; lastInboundAtMs: number; replyToMessageId?: string }): Promise<MetaCloudSendAccepted> {
    this.assertServiceWindow(request.lastInboundAtMs, 'contact cards');
    const result = validateContactCardPayload(request.payload);
    if (!result.ok) throw new MetaCloudNotSentError('Invalid contact card payload');
    const replyTo = typeof request.replyToMessageId === 'string' && META_MESSAGE_ID.test(request.replyToMessageId)
      ? request.replyToMessageId : undefined;
    return this.send(buildMetaContactsMessage(recipientNumber(request.to), result.value, replyTo));
  }

  async sendRichMedia(request: MetaCloudRichMediaRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    const now = this.now();
    if (!validTimestamp(request.lastInboundAtMs, now) ||
        now - request.lastInboundAtMs >= SERVICE_WINDOW_MS) {
      throw new Error('A verified recent customer message is required for free-form media');
    }
    if (!['image', 'video', 'document', 'audio'].includes(request.kind)) {
      throw new TypeError('Unsupported Meta rich media kind');
    }
    // The link is fetched by Meta, not by this server, but it is still
    // caller-influenced outbound data: require a public HTTPS URL with
    // no credentials and no private/internal literal host.
    if (typeof request.mediaUrl !== 'string' || request.mediaUrl.length > 2048 ||
        !checkOutboundUrl(request.mediaUrl, { allowPrivate: false }).ok) {
      throw new TypeError('Meta rich media requires a public https:// URL');
    }
    const mediaBody: Record<string, unknown> = { link: request.mediaUrl };
    if (request.kind !== 'audio' && typeof request.caption === 'string' && request.caption.trim()) {
      mediaBody.caption = request.caption.slice(0, 1024);
    }
    if (request.kind === 'document' && typeof request.fileName === 'string' && request.fileName.trim()) {
      mediaBody.filename = request.fileName.slice(0, 240);
    }
    return this.send({
      messaging_product: 'whatsapp',
      to,
      type: request.kind,
      [request.kind]: mediaBody
    });
  }

  /**
   * #259: uploads the voice reply with the media endpoint, then sends it by media ID.
   * Every failure before the message call (service window, audio checks, upload)
   * throws MetaCloudNotSentError, because no customer-visible message was sent.
   */
  async sendVoiceNote(request: MetaCloudVoiceNoteRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    this.assertServiceWindow(request.lastInboundAtMs, 'free-form voice notes');
    // The reply bubble is cosmetic: a non-Meta ID (for example a fused message key)
    // sends the voice note without it instead of failing the send.
    const replyTo = typeof request.replyToMessageId === 'string' && META_MESSAGE_ID.test(request.replyToMessageId)
      ? request.replyToMessageId : undefined;
    const mediaId = await this.uploadAudio(request.audio, request.mimeType ?? 'audio/ogg');
    return this.send({
      messaging_product: 'whatsapp', to, type: 'audio',
      audio: { id: mediaId },
      ...(replyTo ? { context: { message_id: replyTo } } : {})
    });
  }

  /** #259: reacts to a customer message. An empty emoji removes an earlier reaction. */
  async sendReaction(request: MetaCloudReactionRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    this.assertServiceWindow(request.lastInboundAtMs, 'reactions');
    if (typeof request.messageId !== 'string' || !META_MESSAGE_ID.test(request.messageId)) {
      throw new MetaCloudNotSentError('Invalid Meta message ID for a reaction');
    }
    if (typeof request.emoji !== 'string' || request.emoji.length > MAX_REACTION_LENGTH || /\s/.test(request.emoji)) {
      throw new MetaCloudNotSentError('Invalid Meta reaction emoji');
    }
    return this.send({
      messaging_product: 'whatsapp', to, type: 'reaction',
      reaction: { message_id: request.messageId, emoji: request.emoji }
    });
  }

  private assertServiceWindow(lastInboundAtMs: number, what: string): void {
    const now = this.now();
    if (!validTimestamp(lastInboundAtMs, now) || now - lastInboundAtMs >= SERVICE_WINDOW_MS) {
      throw new MetaCloudNotSentError(`A verified recent customer message is required for ${what}`);
    }
  }

  /**
   * #584: uploads file bytes to the Meta media endpoint and sends by media
   * ID. Meta's audio message carries no PTT waveform/seconds on the wire —
   * voice fidelity metadata is a Baileys-side capability, stated honestly
   * in the transport capability rows rather than faked here.
   */
  async sendMediaByUpload(request: MetaCloudMediaUploadRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    this.assertServiceWindow(request.lastInboundAtMs, 'free-form media');
    const replyTo = typeof request.replyToMessageId === 'string' && META_MESSAGE_ID.test(request.replyToMessageId)
      ? request.replyToMessageId : undefined;
    const mediaId = await this.uploadMedia(request.kind, request.bytes, request.mimeType, request.fileName);
    const mediaBody: Record<string, unknown> = { id: mediaId };
    if (request.kind !== 'audio' && typeof request.caption === 'string' && request.caption.trim()) {
      mediaBody.caption = request.caption.slice(0, 1024);
    }
    if (request.kind === 'document' && typeof request.fileName === 'string' && request.fileName.trim()) {
      mediaBody.filename = request.fileName.slice(0, 240);
    }
    return this.send({
      messaging_product: 'whatsapp', to, type: request.kind,
      [request.kind]: mediaBody,
      ...(replyTo ? { context: { message_id: replyTo } } : {})
    });
  }

  private async uploadAudio(audio: Buffer | Uint8Array, mimeType: string): Promise<string> {
    return this.uploadMedia('audio', audio, mimeType, undefined, 'voice');
  }

  /**
   * #504 final: sticker parity on Meta — upload the WebP through the
   * image media contract, then send Meta's sticker message type by ID.
   * The 100 KB sticker cap is enforced upstream (decodeStickerBase64).
   */
  async sendSticker(request: {
    to: string;
    bytes: Buffer | Uint8Array;
    replyToMessageId?: string;
    lastInboundAtMs: number;
  }): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    this.assertServiceWindow(request.lastInboundAtMs, 'free-form stickers');
    const replyTo = typeof request.replyToMessageId === 'string' && META_MESSAGE_ID.test(request.replyToMessageId)
      ? request.replyToMessageId : undefined;
    const mediaId = await this.uploadMedia('image', request.bytes, 'image/webp', 'sticker.webp');
    return this.send({
      messaging_product: 'whatsapp', to, type: 'sticker',
      sticker: { id: mediaId },
      ...(replyTo ? { context: { message_id: replyTo } } : {})
    });
  }

  private async uploadMedia(
    kind: 'document' | 'image' | 'audio' | 'video',
    bytes: Buffer | Uint8Array,
    mimeType: string,
    fileName?: string,
    fallbackBase = 'media'
  ): Promise<string> {
    const limits = UPLOAD_MEDIA_LIMITS[kind];
    const baseType = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    const extension = limits.types[baseType];
    if (!extension || !MIME_TYPE.test(mimeType)) throw new MetaCloudNotSentError(`Unsupported Meta ${kind} type`);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > limits.maxBytes) {
      throw new MetaCloudNotSentError(`Meta ${kind} must be between 1 byte and ${limits.maxBytes} bytes`);
    }
    const { graphVersion, phoneNumberId, accessToken } = this.options.config;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', baseType);
    const uploadName = typeof fileName === 'string' && fileName.trim()
      ? fileName.replace(/[^\w.\- ]/g, '_').slice(0, 240) : `${fallbackBase}.${extension}`;
    form.append('file', new Blob([new Uint8Array(bytes)], { type: baseType }), uploadName);
    let response: Response;
    try {
      response = await this.fetcher(`https://graph.facebook.com/${graphVersion}/${phoneNumberId}/media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS)
      });
    } catch {
      // The upload precedes the message call, so non-acceptance is proven even
      // though Meta never answered; the explanation drives retry vs fail-fast.
      const explanation = explainMetaError({ httpStatus: 0 });
      throw new MetaCloudNotSentError(`Meta media upload failed: ${explanation.summary}`, explanation);
    }
    if (!response.ok) {
      // #413: the upload is a send path too — explain the failure the same scrubbed way.
      const explanation = await explainFailedResponse(response);
      throw new MetaCloudNotSentError(
        `Meta media upload returned HTTP ${response.status}: ${explanation.summary}${metaErrorSuffix(explanation)}`,
        explanation
      );
    }
    let id: unknown;
    try {
      id = record(await response.json())?.id;
    } catch {
      throw new MetaCloudNotSentError('Meta media upload returned an unreadable body');
    }
    if (typeof id !== 'string' || !MEDIA_ID.test(id)) {
      throw new MetaCloudNotSentError('Meta media upload returned no media ID');
    }
    return id;
  }

  async sendTemplate(request: MetaCloudTemplateRequest): Promise<MetaCloudSendAccepted> {
    const to = recipientNumber(request.to);
    if (!request.eligibility?.approvedTemplate ||
        !validTimestamp(request.eligibility.optedInAtMs, this.now())) {
      throw new Error('Approved template and prior customer opt-in evidence are required');
    }
    const { name, languageCode, components } = request.template ?? {};
    if (typeof name !== 'string' || !isMetaTemplateName(name) ||
        typeof languageCode !== 'string' || !TEMPLATE_LANGUAGE.test(languageCode)) {
      throw new TypeError('Invalid approved template identifier');
    }
    const sanitized = components?.map(textParameter);
    return this.send({
      messaging_product: 'whatsapp', to, type: 'template',
      template: {
        name, language: { code: languageCode },
        ...(sanitized?.length ? { components: sanitized } : {})
      }
    });
  }

  /**
   * #331: mark the customer's message read before the reply. Meta answers with a plain success body
   * rather than a message id, and a failure here must never hold the reply, so this reports a boolean.
   */
  async markRead(messageId: string): Promise<boolean> {
    if (typeof messageId !== 'string' || !META_MESSAGE_ID.test(messageId)) return false;
    return this.post({ messaging_product: 'whatsapp', status: 'read', message_id: messageId });
  }

  /**
   * #331: mark the inbound message read and show typing. Meta expires it after 25 seconds or when the
   * message is sent, so the caller asks for it per bubble rather than once per turn.
   */
  async sendTypingIndicator(messageId: string): Promise<boolean> {
    if (typeof messageId !== 'string' || !META_MESSAGE_ID.test(messageId)) return false;
    return this.post({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } });
  }

  /** A best-effort control call: the reply does not depend on it, so a failure is reported, not thrown. */
  private async post(body: unknown): Promise<boolean> {
    const { graphVersion, phoneNumberId, accessToken } = this.options.config;
    const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`;
    try {
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * #417: lists the WABA's message templates for lifecycle sync. Pagination
   * follows the opaque cursor on this same endpoint; the provider's
   * paging.next URL is never followed, so the access token only ever goes
   * to graph.facebook.com. A malformed entry fails the page instead of
   * being skipped, because a silently dropped template would look deleted
   * to a complete sync.
   */
  async listTemplates(options: { limit?: number; after?: string } = {}): Promise<MetaCloudTemplateListPage> {
    const { graphVersion, accessToken, businessAccountId } = this.options.config;
    if (!businessAccountId?.trim()) {
      throw new MetaCloudTemplateSyncError('Meta template sync requires META_CLOUD_BUSINESS_ACCOUNT_ID');
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 100)));
    const params = new URLSearchParams({
      fields: 'id,name,status,category,language,components,quality_score,rejected_reason',
      limit: String(limit),
    });
    if (options.after) {
      if (options.after.length > 512) throw new MetaCloudTemplateSyncError('Invalid Meta template pagination cursor');
      params.set('after', options.after);
    }
    let response: Response;
    try {
      response = await this.fetcher(
        `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(businessAccountId)}/message_templates?${params}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
          redirect: 'error',
          signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS),
        }
      );
    } catch {
      throw new MetaCloudTemplateSyncError('Meta template list request failed');
    }
    if (!response.ok) {
      throw new MetaCloudTemplateSyncError(`Meta template list returned HTTP ${response.status}`);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MetaCloudTemplateSyncError('Meta template list returned an unreadable body');
    }
    const root = record(data);
    if (!root || !Array.isArray(root.data)) {
      throw new MetaCloudTemplateSyncError('Meta template list returned an unreadable body');
    }
    const templates = root.data.map((entry) => parseProviderTemplate(entry));
    const cursor = record(record(root.paging)?.cursors)?.after;
    return {
      templates,
      ...(typeof cursor === 'string' && cursor && cursor.length <= 512 ? { nextCursor: cursor } : {}),
    };
  }

  private async send(body: unknown): Promise<MetaCloudSendAccepted> {
    const { graphVersion, phoneNumberId, accessToken } = this.options.config;
    const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        // The bearer token must never bounce to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(20_000)
      });
    } catch {
      // A network failure after issuing a request cannot establish non-acceptance.
      throw new MetaCloudTransportError(undefined, ambiguousAcceptanceExplanation(0));
    }
    if (!response.ok) {
      // Do not echo provider error bodies, tokens, arbitrary user data, or URL parameters.
      // #413: surface only the bounded, scrubbed envelope fields as a classified explanation.
      const explanation = await explainFailedResponse(response);
      throw new MetaCloudTransportError(
        `Meta Cloud API returned HTTP ${response.status}: ${explanation.summary}${metaErrorSuffix(explanation)}`,
        explanation
      );
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MetaCloudTransportError(undefined, ambiguousAcceptanceExplanation(response.status));
    }
    const firstMessage = safeArray(record(data)?.messages)[0];
    const id = record(firstMessage)?.id;
    if (typeof id !== 'string' || !META_MESSAGE_ID.test(id)) {
      throw new MetaCloudTransportError(undefined, ambiguousAcceptanceExplanation(response.status));
    }
    return { messageId: id };
  }

  /**
   * #259: downloads inbound media by its Meta media ID. Looks up the short-lived
   * CDN URL, then streams the bytes with a hard cap enforced during transfer.
   */
  async downloadMedia(mediaId: string, capBytes: number): Promise<MetaCloudDownloadedMedia> {
    if (!MEDIA_ID.test(mediaId) || !Number.isSafeInteger(capBytes) || capBytes <= 0) {
      throw new MetaCloudMediaError('Invalid media download request', 'invalid');
    }
    const { graphVersion, accessToken } = this.options.config;
    const headers = { Authorization: `Bearer ${accessToken}` };
    let lookup: Response;
    try {
      lookup = await this.fetcher(`https://graph.facebook.com/${graphVersion}/${mediaId}`, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS)
      });
    } catch {
      const explanation = explainMetaError({ httpStatus: 0 });
      throw new MetaCloudMediaError(`Meta media lookup failed: ${explanation.summary}`, 'unavailable', explanation);
    }
    if (!lookup.ok) {
      // The lookup is a Graph call: explain it like every other Meta surface.
      const explanation = await explainFailedResponse(lookup);
      throw new MetaCloudMediaError(
        `Meta media lookup returned HTTP ${lookup.status}: ${explanation.summary}${metaErrorSuffix(explanation)}`,
        'unavailable', explanation
      );
    }
    let info: Record<string, unknown> | null;
    try {
      info = record(await lookup.json());
    } catch {
      throw new MetaCloudMediaError('Meta media lookup returned an unreadable body', 'unavailable');
    }
    const declaredSize = Number(info?.file_size);
    if (Number.isFinite(declaredSize) && declaredSize > capBytes) {
      throw new MetaCloudMediaError('Meta media exceeds the size cap', 'too_large');
    }
    let mediaUrl: URL;
    try {
      mediaUrl = new URL(typeof info?.url === 'string' ? info.url : '');
    } catch {
      throw new MetaCloudMediaError('Meta media lookup returned no usable URL', 'invalid');
    }
    if (mediaUrl.protocol !== 'https:' || mediaUrl.username || mediaUrl.password ||
        !isMetaMediaHost(mediaUrl.hostname)) {
      throw new MetaCloudMediaError('Meta media URL is not on a Meta host', 'invalid');
    }
    let download: Response;
    try {
      download = await this.fetcher(mediaUrl.toString(), {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS)
      });
    } catch {
      throw new MetaCloudMediaError('Meta media download failed', 'unavailable');
    }
    if (!download.ok || !download.body) {
      throw new MetaCloudMediaError(`Meta media download returned HTTP ${download.status}`, 'unavailable');
    }
    const reader = download.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > capBytes) {
          await reader.cancel();
          throw new MetaCloudMediaError('Meta media exceeds the size cap', 'too_large');
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (error instanceof MetaCloudMediaError) throw error;
      throw new MetaCloudMediaError('Meta media download was interrupted', 'unavailable');
    } finally {
      reader.releaseLock();
    }
    const mimeType = typeof info?.mime_type === 'string' && MIME_TYPE.test(info.mime_type) ? info.mime_type : undefined;
    return { bytes: Buffer.concat(chunks, total), ...(mimeType ? { mimeType } : {}) };
  }

  /**
   * #413: read the phone number's quality rating and messaging-limit tier —
   * the health signal `doctor`, the status surface, and outbound budgeting
   * (#257) consume. The tier lookup is best-effort (the field is not readable
   * on every number); the quality lookup failing throws the classified
   * explanation so callers can show "token expired" instead of a bare status.
   */
  async fetchPhoneHealth(): Promise<MetaPhoneHealth> {
    const { graphVersion, phoneNumberId, accessToken } = this.options.config;
    const headers = { Authorization: `Bearer ${accessToken}` };
    const base = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}`;
    let response: Response;
    try {
      response = await this.fetcher(`${base}?fields=quality_rating,display_phone_number`, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS)
      });
    } catch {
      const explanation = explainMetaError({ httpStatus: 0 });
      throw new MetaCloudTransportError(`Meta phone health lookup failed: ${explanation.summary}`, explanation);
    }
    if (!response.ok) {
      const explanation = await explainFailedResponse(response);
      throw new MetaCloudTransportError(
        `Meta phone health lookup returned HTTP ${response.status}: ${explanation.summary}${metaErrorSuffix(explanation)}`,
        explanation
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      const explanation = explainMetaError({ httpStatus: response.status });
      throw new MetaCloudTransportError(
        `Meta phone health lookup returned an unreadable body: ${explanation.summary}`, explanation
      );
    }
    let limitBody: unknown;
    let limitError: MetaErrorExplanation | undefined;
    try {
      const limitResponse = await this.fetcher(`${base}?fields=whatsapp_business_manager_messaging_limit`, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS)
      });
      if (limitResponse.ok) {
        limitBody = await limitResponse.json();
      } else {
        // The tier is best-effort for availability, never for honesty: a failed
        // lookup is reported as unavailable, not as a silently unknown tier.
        limitError = await explainFailedResponse(limitResponse);
      }
    } catch {
      limitError = explainMetaError({ httpStatus: 0 });
    }
    return parsePhoneHealth(body, limitBody, limitError);
  }

  handleWebhookGet(request: Request): Response {
    return metaWebhookChallengeResponse(request.url, this.options.config.webhookVerifyToken);
  }

  private verifySignature(bytes: Buffer, provided: string | null): 'ok' | 'missing' | 'invalid' {
    return verifyMetaWebhookSignature(bytes, provided, this.options.config.appSecret);
  }

  /**
   * #448 L7: events for one chat run in order through that chat's lane, so a
   * redelivered event meets the dedupe set only after the first copy
   * finished; different chats run in parallel up to the lane cap. Account
   * events (templates) share one lane. After every lane settles, a transient
   * failure is rethrown in preference to a permanent one, so the archive
   * retry ladder keeps the row for the lane that can still recover.
   */
  private async dispatchEvents(events: MetaCloudWebhookEvent[], source: MetaCloudDeliverySource): Promise<void> {
    const lanes = new Map<string, MetaCloudWebhookEvent[]>();
    for (const event of events) {
      const lane = 'chatId' in event ? `chat:${event.chatId}` : 'account';
      const queued = lanes.get(lane);
      if (queued) queued.push(event);
      else lanes.set(lane, [event]);
    }
    const settled = await Promise.allSettled([...lanes].map(([lane, laneEvents]) =>
      this.dispatchLanes.run(lane, async () => {
        for (const event of laneEvents) {
          const key = signedEventKey(event);
          if (this.recentlyHandled.has(key)) continue;
          await this.options.onEvent?.(event, source);
          this.recentlyHandled.set(key, true);
          if (this.recentlyHandled.size > MAX_RECENT_EVENTS) {
            const oldestKey = this.recentlyHandled.keys().next().value;
            if (oldestKey) this.recentlyHandled.delete(oldestKey);
          }
        }
      })));
    // A transient failure in any lane wins over a permanent one elsewhere, so
    // the archive row stays on the retry ladder for the lane that can recover.
    // Pick the rejected outcome first, then read its reason: a lane that
    // rejects with null or undefined is still a (transient) failure.
    const rejected = settled.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    const chosen = rejected.find((outcome) => classifyFailure(outcome.reason) !== 'permanent') ?? rejected[0];
    if (chosen) throw chosen.reason;
  }

  private dropReasonCode(drops: MetaWebhookDrop[]): string {
    return `parser_drop:${[...new Set(drops.map(d => d.code))].join(',')}`.slice(0, 200);
  }

  /**
   * Process one archived row through the same parser + dispatch as live
   * intake. The stored signature is re-verified against the raw bytes
   * before anything is dispatched.
   */
  async replayArchived(id: string): Promise<'processed' | 'error' | 'dead' | 'skipped'> {
    const archive = this.options.archive;
    if (!archive) return 'skipped';
    const row = archive.get(id);
    if (!row || row.provider !== 'meta-cloud' || row.status === 'processed' || row.truncated || !row.rawBody) return 'skipped';
    const configuredWaba = this.options.config.businessAccountId;
    if (!configuredWaba) return 'skipped';
    const now = this.now();
    archive.noteReplay(id, now);
    const signature = this.verifySignature(
      Buffer.from(row.rawBody, 'utf8'),
      row.headers['x-hub-signature-256'] ?? null,
    );
    if (signature !== 'ok') {
      archive.markError(id, signature === 'missing' ? 'signature_missing' : 'signature_invalid', now, false);
      return 'error';
    }
    let payload: unknown;
    try {
      payload = JSON.parse(row.rawBody);
    } catch {
      archive.markError(id, 'malformed_json', now, true);
      return 'error';
    }
    const parsed = parseMetaWebhookEvents(payload, {
      businessAccountId: configuredWaba,
      phoneNumberId: this.options.config.phoneNumberId,
    });
    if (!parsed.ok) {
      archive.markError(id, parsed.reasonCode, now, true);
      return 'error';
    }
    archive.linkContacts(id, parsed.events.flatMap(event => 'chatId' in event ? [event.chatId] : []));
    if (parsed.events.length && !this.options.onEvent) {
      const updated = archive.markAttemptFailed(id, 'handler_unavailable', 'transient', now, 'handler_unavailable');
      return updated?.status === 'dead' ? 'dead' : 'error';
    }
    try {
      await this.dispatchEvents(parsed.events, 'archive');
    } catch (error) {
      const updated = archive.markAttemptFailed(
        id,
        error instanceof Error ? String(error) : 'processing_unavailable',
        classifyFailure(error),
        now,
      );
      return updated?.status === 'dead' ? 'dead' : 'error';
    }
    archive.markProcessed(id, now, {
      droppedCount: parsed.drops.length,
      reasonCode: parsed.drops.length ? this.dropReasonCode(parsed.drops) : undefined,
    });
    return parsed.drops.length ? 'error' : 'processed';
  }

  async handleWebhookPost(request: Request): Promise<Response> {
    const configuredWaba = this.options.config.businessAccountId;
    // The webhook may contain multiple phone numbers under one WABA.
    // Without both identifiers we cannot safely route a multi-brand event.
    if (!configuredWaba) return new Response('Webhook identity is not configured', { status: 503 });

    const length = request.headers.get('content-length');
    if (length !== null && /^\d+$/.test(length) && Number(length) > MAX_WEBHOOK_BYTES) {
      return new Response('Payload too large', { status: 413 });
    }
    if (!request.body) return new Response('Empty webhook', { status: 400 });
    const reader = request.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let oversize = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const remaining = MAX_WEBHOOK_BYTES - totalBytes;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_WEBHOOK_BYTES) {
          oversize = true;
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          await reader.cancel();
          break;
        }
        chunks.push(Buffer.from(value));
      }
    } catch {
      return new Response('Unable to read webhook', { status: 400 });
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks).subarray(0, MAX_WEBHOOK_BYTES);

    // Authenticate exact bytes before selecting a dedupe namespace. Invalid
    // or incomplete attempts must never mutate an authenticated archive row.
    const signature = oversize ? 'oversize' : this.verifySignature(bytes, request.headers.get('x-hub-signature-256'));
    const archive = this.options.archive;
    const now = this.now();
    let archiveId: string | undefined;
    if (archive) {
      try {
        const recorded = archive.record({
          provider: 'meta-cloud',
          rawBody: bytes.toString('utf8'),
          headers: Object.fromEntries(request.headers.entries()),
          receivedAt: now,
          signatureValid: oversize ? null : signature === 'ok',
          truncated: oversize,
          dedupeKey: `meta-cloud:${signature}:${createHash('sha256').update(bytes).digest('hex')}`,
        });
        archiveId = recorded.row.id;
        // Persist before processing, including rejected forensic attempts.
      } catch {
        // Accept-before-ack fails closed: without a durable record the
        // provider must redeliver.
        return new Response('Webhook archive unavailable', { status: 503 });
      }
    }
    if (oversize) {
      if (archive && archiveId) archive.markError(archiveId, 'payload_too_large', now);
      return new Response('Payload too large', { status: 413 });
    }

    if (signature !== 'ok') {
      if (archive && archiveId) {
        // A forged redelivery must not downgrade an already-processed row.
        const row = archive.get(archiveId);
        if (row && row.status !== 'processed') {
          archive.markError(archiveId, signature === 'missing' ? 'signature_missing' : 'signature_invalid', now, false);
        }
      }
      return new Response('Unauthorized', { status: 401 });
    }
    if (archive && archiveId) {
      // Durable dedupe: an identical, validly signed redelivery of a
      // processed body is already done, across restarts.
      const row = archive.get(archiveId);
      if (row?.status === 'processed') return new Response('OK', { status: 200 });
    }

    if (archive && archiveId) {
      try {
        const row = archive.get(archiveId);
        // Only a previously authenticated row can re-enter this namespace.
        if (row && (row.status === 'error' || row.status === 'dead')) archive.requeue(archiveId, now);
        archive.markAccepted(archiveId, true, now);
      } catch {
        return new Response('Webhook archive unavailable', { status: 503 });
      }
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bytes.toString('utf8'));
    } catch {
      if (archive && archiveId) archive.markError(archiveId, 'malformed_json', now, true);
      return new Response('Malformed JSON', { status: 400 });
    }
    const parsed = parseMetaWebhookEvents(payload, {
      businessAccountId: configuredWaba,
      phoneNumberId: this.options.config.phoneNumberId,
    });
    if (!parsed.ok) {
      if (archive && archiveId) archive.markError(archiveId, parsed.reasonCode, now, true);
      return new Response(parsed.message, { status: parsed.httpStatus });
    }

    if (archive && archiveId) {
      archive.linkContacts(archiveId, parsed.events.flatMap(event => 'chatId' in event ? [event.chatId] : []));
    }
    if (parsed.events.length && !this.options.onEvent) {
      // Do not ACK messages that nobody will persist: Meta should retry.
      if (archive && archiveId) {
        archive.markAttemptFailed(archiveId, 'handler_unavailable', 'transient', now, 'handler_unavailable');
      }
      return new Response('Webhook handler unavailable', { status: 503 });
    }

    try {
      await this.dispatchEvents(parsed.events, 'live');
    } catch (error) {
      if (archive && archiveId) {
        // Accepted durably before the ACK: the replay ladder owns retries
        // now, so the provider is ACKed instead of asked to redeliver.
        archive.markAttemptFailed(
          archiveId,
          error instanceof Error ? String(error) : 'processing_unavailable',
          classifyFailure(error),
          now,
        );
        return new Response('OK', { status: 200 });
      }
      // Callback failure must not mark the event handled.
      return new Response('Webhook processing unavailable', { status: 503 });
    }
    if (archive && archiveId) {
      archive.markProcessed(archiveId, now, {
        droppedCount: parsed.drops.length,
        reasonCode: parsed.drops.length ? this.dropReasonCode(parsed.drops) : undefined,
      });
    }
    return new Response('OK', { status: 200 });
  }
}
