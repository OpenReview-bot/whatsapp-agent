import type { WebhookArchiveStore } from '../domain/webhook-archive';
import {
  buildMetaInteractiveMessage,
  validateInteractivePayload,
} from '../domain/interactive-message';
import {
  buildMetaFlowMessage,
  MetaCloudFlowSyncError,
  parseProviderFlow,
  validateFlowSendPayload,
  type FlowSendPayload,
} from '../domain/meta-flow';
import type { MetaFlowListPage } from '../domain/meta-flow-store';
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
  MEDIA_ID,
  MEDIA_REQUEST_TIMEOUT_MS,
  META_MESSAGE_ID,
  MIME_TYPE,
  SERVICE_WINDOW_MS,
  TEMPLATE_LANGUAGE,
  UPLOAD_MEDIA_LIMITS,
  isMetaMediaHost,
  parseProviderTemplate,
  recipientNumber,
  record,
  safeArray,
  textParameter,
  validTimestamp,
} from './meta-cloud-webhook';

/**
 * The sending and Graph calls of the Meta Cloud API transport. MetaCloudApi
 * extends it with webhook intake.
 */
export class MetaCloudApiCore {
  protected readonly fetcher: typeof fetch;
  protected readonly now: () => number;

  constructor(protected readonly options: {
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

  /** #900: sends a validated WhatsApp Flow message inside the 24-hour service window. */
  async sendFlow(request: { to: string; payload: FlowSendPayload; lastInboundAtMs: number }): Promise<MetaCloudSendAccepted> {
    this.assertServiceWindow(request.lastInboundAtMs, 'flow messages');
    const result = validateFlowSendPayload(request.payload);
    if (!result.ok) throw new MetaCloudNotSentError('Invalid flow payload');
    return this.send(buildMetaFlowMessage(recipientNumber(request.to), result.value));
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

  /** #900: lists WABA Flows via cursor pagination only; never follows paging.next URLs. */
  async listFlows(options: { limit?: number; after?: string } = {}): Promise<MetaFlowListPage> {
    const { graphVersion, accessToken, businessAccountId } = this.options.config;
    if (!businessAccountId?.trim()) {
      throw new MetaCloudFlowSyncError('Meta flow sync requires META_CLOUD_BUSINESS_ACCOUNT_ID');
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 100)));
    const params = new URLSearchParams({
      fields: 'id,name,status,categories,validation_errors',
      limit: String(limit),
    });
    if (options.after) {
      if (options.after.length > 512) throw new MetaCloudFlowSyncError('Invalid Meta flow pagination cursor');
      params.set('after', options.after);
    }
    let response: Response;
    try {
      response = await this.fetcher(
        `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(businessAccountId)}/flows?${params}`,
        { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(MEDIA_REQUEST_TIMEOUT_MS) },
      );
    } catch {
      throw new MetaCloudFlowSyncError('Meta flow list request failed');
    }
    if (!response.ok) throw new MetaCloudFlowSyncError(`Meta flow list returned HTTP ${response.status}`);
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MetaCloudFlowSyncError('Meta flow list returned an unreadable body');
    }
    const root = record(data);
    if (!root || !Array.isArray(root.data)) throw new MetaCloudFlowSyncError('Meta flow list returned an unreadable body');
    const flows = root.data.map((entry) => parseProviderFlow(entry));
    const cursor = record(record(root.paging)?.cursors)?.after;
    return {
      flows,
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
}
