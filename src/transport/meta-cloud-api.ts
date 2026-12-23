import { createHash } from 'node:crypto';
import { classifyFailure } from '../domain/failure-classification';
import type { WebhookArchiveStore } from '../domain/webhook-archive';
import {
  buildMetaInteractiveMessage,
  validateInteractivePayload,
} from '../domain/interactive-message';
import {
  buildMetaContactsMessage, buildMetaLocationMessage, validateContactCardPayload, validateLocationPayload,
  type ContactCardPayload, type LocationPayload,
} from '../domain/location-contact-message';
import { isMetaTemplateName } from '../domain/meta-template-name';
import { checkOutboundUrl } from '../security/ssrf-guard';
import {
  ambiguousAcceptanceExplanation,
  explainMetaError,
  parsePhoneHealth,
  type MetaErrorExplanation,
  type MetaPhoneHealth
} from './meta-error';

export type {
  MetaErrorExplanation, MetaHealthTransition, MetaNextAction, MetaPhoneHealth, MetaRetryDecision
} from './meta-error';
export { diffPhoneHealth, metaNextActionText, metaRetryDecision } from './meta-error';
import { ChatLaneScheduler } from './chat-lanes';
import type {
  MetaCloudApiConfig,
  MetaCloudDeliverySource,
  MetaCloudDownloadedMedia,
  MetaCloudMediaUploadRequest,
  MetaCloudReactionRequest,
  MetaCloudRichMediaRequest,
  MetaCloudSendAccepted,
  MetaCloudTemplateListPage,
  MetaCloudTemplateRequest,
  MetaCloudTextRequest,
  MetaCloudVoiceNoteRequest,
  MetaCloudWebhookEvent,
} from './meta-cloud-types';
import {
  MetaCloudMediaError,
  MetaCloudNotSentError,
  MetaCloudTemplateSyncError,
  MetaCloudTransportError,
  explainFailedResponse,
  metaErrorSuffix,
} from './meta-cloud-errors';
import {
  MAX_REACTION_LENGTH,
  MAX_RECENT_EVENTS,
  MAX_WEBHOOK_BYTES,
  MEDIA_ID,
  MEDIA_REQUEST_TIMEOUT_MS,
  META_MESSAGE_ID,
  MIME_TYPE,
  type MetaWebhookDrop,
  SERVICE_WINDOW_MS,
  TEMPLATE_LANGUAGE,
  UPLOAD_MEDIA_LIMITS,
  isMetaMediaHost,
  metaWebhookChallengeResponse,
  parseMetaWebhookEvents,
  parseProviderTemplate,
  recipientNumber,
  record,
  safeArray,
  signedEventKey,
  textParameter,
  validTimestamp,
  verifyMetaWebhookSignature,
} from './meta-cloud-webhook';
export {
  metaWebhookChallengeResponse,
  parseMetaWebhookEvents,
  verifyMetaWebhookSignature,
} from './meta-cloud-webhook';
export type { MetaWebhookDrop, MetaWebhookParseResult } from './meta-cloud-webhook';
export {
  MetaCloudMediaError,
  MetaCloudNotSentError,
  MetaCloudTemplateSyncError,
  MetaCloudTransportError,
} from './meta-cloud-errors';
export type {
  MetaCloudApiConfig,
  MetaCloudDeliverySource,
  MetaCloudDownloadedMedia,
  MetaCloudInboundMedia,
  MetaCloudInboundMediaKind,
  MetaCloudMediaSource,
  MetaCloudMediaUploadRequest,
  MetaCloudReactionRequest,
  MetaCloudRichMediaRequest,
  MetaCloudSendAccepted,
  MetaCloudTemplateComponent,
  MetaCloudTemplateListPage,
  MetaCloudTemplateParameter,
  MetaCloudTemplateRequest,
  MetaCloudTextRequest,
  MetaCloudVoiceNoteRequest,
  MetaCloudWebhookEvent,
} from './meta-cloud-types';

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
