import type { InteractiveTap } from '../domain/interactive-message';
import type { MetaFlowSubmission } from '../domain/meta-flow';
import type { ContactCardPayload, LocationPayload } from '../domain/location-contact-message';
import type { CtwaAttribution } from '../crm/compliance-guard';
import type { MetaErrorExplanation } from './meta-error';
import type { MetaProviderTemplate } from '../domain/meta-template-lifecycle';

/** Request, event and page shapes for the Meta Cloud API transport. */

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
  | { kind: 'flow_reply'; chatId: string; nativeMessageId: string; timestampMs: number;
    quotedMessageId?: string; submission: MetaFlowSubmission }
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
