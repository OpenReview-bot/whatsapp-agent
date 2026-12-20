import { interactiveChoices, renderInteractiveFallbackText, renderInteractiveSummary, validateInteractivePayload, type InteractivePayload } from './interactive-message';
import {
  renderContactSummary, renderLiveLocationSummary, renderLocationSummary, validateContactCardPayload,
  validateLiveLocationUpdate, validateLocationPayload,
  type ContactCardPayload, type LiveLocationUpdate, type LocationPayload,
} from './location-contact-message';
import { mapContactSent, mapInteractivePromptSent, mapLiveLocationSent, mapLocationSent, mapMediaMessageSent, mapMessageSent, mapShareSent, type CatalogSource } from './event-catalog';
import type { ShareSelection } from './shareable-sources';
import type { MediaDescriptor, PreparedMediaSend } from '../media/media-store';
import { oggOpusDurationSeconds } from '../media/ogg-opus';
import { decodeImageBase64, decodeStickerBase64, sniffImageMime } from '../agent/media-bounds';
import { randomUUID } from 'node:crypto';
import type { TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import type { MemoryStore } from './memory-store';
import type { ChatMessage } from './types';
import type { SendIntent, SendIntentInput, SendTemplateIntentInput, SendTemplatePayload } from './send-ledger';
import { RecipientBindingChangedError } from '../identity/contact-directory';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { DiagnosticsCore, DiagnosticStage, DiagnosticOutcome, ReceiptState } from '../observability/diagnostics-core';
import { MessageSplitter } from './message-splitter';
import { canonicalizeParticipantJid, phoneVariantChatIds } from '../crm/phone';
import { describeError, logEvent } from '../observability/safe-log';
import type { LinkPreviewOutcome, ResolvedLinkPreview } from '../agent/link-preview';
import { metaRetryDecision, type MetaErrorExplanation } from '../transport/meta-error';
import { MetaCloudNotSentError, MetaCloudTransportError } from '../transport/meta-cloud-api';

/** #413: the classified Meta explanation a transport error carries, if any. */
function metaExplanationOf(error: unknown): MetaErrorExplanation | undefined {
  return error instanceof MetaCloudTransportError || error instanceof MetaCloudNotSentError
    ? error.metaError
    : undefined;
}

const draftSplitter = new MessageSplitter();
const SENT_RESULT_STATES = new Set(['accepted', 'delivered', 'read']);
/** Later bubbles of a split draft carry `<draftId>:part-N-of-M`; the draft itself is the prefix. */
const draftIdOf = (sourceId: string) => sourceId.replace(/:part-\d+-of-\d+$/, '');

export interface SendResult {
  intent: SendIntent;
  message?: ChatMessage;
  metaError?: MetaErrorExplanation;
  interactiveDelivery?: 'interactive' | 'text_fallback';
  /** #584: metadata of the media this send carried, when it carried any. */
  media?: SentMediaMetadata;
}

export interface SentMediaMetadata {
  mediaKind: 'voice' | 'audio' | 'image' | 'document' | 'video';
  mimetype: string;
  fileName?: string;
  sizeBytes: number;
  durationSeconds?: number;
  waveformPresent: boolean;
}

/**
 * #504 final: the exact bytes an accepted media send carried, handed to a
 * staging consumer (the Chatwoot mirror) at acceptance so outbound media
 * can mirror as real attachments. Staging is advisory: a staging failure
 * never un-accepts a delivered send.
 */
export interface StageSentMediaInput {
  chatId: string;
  waMessageId: string;
  mediaKind: 'voice' | 'audio' | 'image' | 'document' | 'video' | 'sticker';
  mimeType: string;
  fileName: string;
  bytes: Uint8Array;
}

type SendText = (
  chatId: string,
  text: string,
  options?: {
    replyToMessageId?: string;
    simulatedDelayMs?: number;
    /** #503: resolved preview, or explicit null so the transport never fetches its own. */
    linkPreview?: ResolvedLinkPreview | null;
    /** #503: Meta transport only — Meta generates the preview server-side. */
    previewUrl?: boolean;
  }
) => Promise<{ messageId: string }>;

type SendReaction = (chatId: string, targetMessageId: string, emoji: string) => Promise<{ messageId: string }>;

type SendLocation = (
  chatId: string,
  payload: LocationPayload,
  options?: { replyToMessageId?: string }
) => Promise<{ messageId: string }>;

type SendContact = (
  chatId: string,
  payload: ContactCardPayload,
  options?: { replyToMessageId?: string }
) => Promise<{ messageId: string }>;

/** #504: one sequenced owner live-location update on the wire (Baileys only). */
type SendLiveLocation = (
  chatId: string,
  update: LiveLocationUpdate
) => Promise<{ messageId: string }>;

type SendVoice = (
  chatId: string,
  preparedAudio: Buffer | Uint8Array,
  options?: { replyToMessageId?: string; seconds?: number; waveform?: Uint8Array }
) => Promise<{ messageId: string }>;

/** #584: a voice preparation carrying real duration/waveform metadata. */
export interface PreparedVoice {
  bytes: Buffer | Uint8Array;
  seconds?: number;
  durationSeconds?: number;
  waveform?: Uint8Array;
  waveformPresent?: boolean;
}

type SendMediaFile = (
  chatId: string,
  prepared: PreparedMediaSend,
  options?: { caption?: string; replyToMessageId?: string }
) => Promise<{ messageId: string }>;

/** #464: product photo delivery — bytes are prepared (guarded fetch) before any WhatsApp call. */
export interface PreparedImage {
  bytes: Buffer | Uint8Array;
  mimetype: string;
}

type SendImage = (
  chatId: string,
  bytes: Buffer | Uint8Array,
  options?: { caption?: string; mimetype?: string; replyToMessageId?: string; mediaUrl?: string }
) => Promise<{ messageId: string }>;

export interface VerifiedTemplateAuthorization {
  consentRef: string;
  optedInAtMs: number;
  approvedTemplate: { name: string; languageCode: string };
  sourceWorkflowId: string;
  relevant: boolean;
  relevanceVerifiedAtMs: number;
  relevanceExpiresAtMs: number;
  quietHours: { from: number; to: number; timeZone: string };
}

export interface MetaTemplateTransportRequest {
  to: string;
  template: SendTemplatePayload;
  eligibility: { optedInAtMs: number; approvedTemplate: boolean };
}

/**
 * WA-AUDIT-06: one outbound gate for every send that goes through the ledger.
 * The per-chat cap protects the WhatsApp number whatever the source; the long duplicate
 * window targets automated loops, and people get only a short double-click debounce.
 */
export interface OutboundLimits {
  /** Sends whose WhatsApp call started in the last minute, per chat, before the next is refused. */
  maxPerChatPerMinute: number;
  /** Same text to the same chat from an automated source (autopilot, MCP, team) is refused within this window. */
  automatedDuplicateWindowMs: number;
  /** Same text to the same chat sent by a person (UI send, approved draft) is refused within this window. */
  manualDuplicateWindowMs: number;
}

export const DEFAULT_OUTBOUND_LIMITS: OutboundLimits = {
  maxPerChatPerMinute: 20,
  automatedDuplicateWindowMs: 30_000,
  manualDuplicateWindowMs: 3_000,
};

/** Reads MAX_MESSAGES_PER_CHAT_PER_MINUTE (1-120); anything else keeps the default. */
export function outboundLimitsFromEnv(env: Record<string, string | undefined> = process.env): OutboundLimits {
  const raw = Number(env.MAX_MESSAGES_PER_CHAT_PER_MINUTE);
  const max = Number.isInteger(raw) && raw >= 1 && raw <= 120 ? raw : DEFAULT_OUTBOUND_LIMITS.maxPerChatPerMinute;
  return { ...DEFAULT_OUTBOUND_LIMITS, maxPerChatPerMinute: max };
}

function normalizedOutboundText(intent: SendIntent): string | undefined {
  // #584: media sends fingerprint on the admitted content hash (+ caption),
  // so an automated loop re-sending the same file is suppressed like text.
  if (intent.media) return `media:${intent.media.sha256}:${intent.text.trim().toLowerCase()}`;
  // Location/contact intents carry a deterministic summary as text, so the
  // same duplicate window that guards repeated text guards repeated cards.
  if (intent.actionKind !== 'text' && intent.actionKind !== 'voice' &&
      intent.actionKind !== 'location' && intent.actionKind !== 'contact') return undefined;
  const text = intent.text.trim().toLowerCase();
  return text || undefined;
}

function normalizePreparedVoice(prepared: Buffer | Uint8Array | PreparedVoice): Required<Pick<PreparedVoice, 'bytes' | 'waveformPresent'>> & PreparedVoice {
  if (prepared instanceof Uint8Array) {
    const durationSeconds = oggOpusDurationSeconds(prepared);
    return {
      bytes: prepared,
      durationSeconds,
      seconds: durationSeconds === undefined ? undefined : Math.min(300, Math.max(1, Math.round(durationSeconds))),
      waveformPresent: false,
    };
  }
  return { ...prepared, waveformPresent: prepared.waveformPresent ?? prepared.waveform !== undefined };
}

export class SendIntentService {
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly claimLeaseMs: number;
  private readonly random: () => number;
  private readonly workerId = randomUUID();
  private readonly limits: OutboundLimits;
  private readonly liveBatchIntents = new Set<string>();

  constructor(private readonly options: {
    memoryStore: MemoryStore;
    diagnostics?: DiagnosticsCore;
    sendText: SendText;
    prepareText?: (intent: SendIntent, inboundId: string) => Promise<void>;
    /** #503: bounded preview resolution; any failure degrades to a plain text send. */
    prepareLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>;
    prepareVoice?: (text: string, chatId: string) => Promise<Buffer | Uint8Array | PreparedVoice>;
    sendVoice?: SendVoice;
    prepareImage?: (mediaUrl: string, chatId: string) => Promise<PreparedImage>;
    sendImage?: SendImage;
    /** #584: re-resolves + hash-proves an admitted media descriptor before the network. */
    prepareMedia?: (media: MediaDescriptor, chatId: string) => Promise<PreparedMediaSend>;
    sendDocument?: SendMediaFile;
    sendAudioFile?: SendMediaFile;
    /** #504 final: video file sends (document intents whose media sniffed as video). */
    sendVideoFile?: SendMediaFile;
    /** #504 final: stage accepted media bytes for mirror consumers (Chatwoot). */
    stageSentMedia?: (input: StageSentMediaInput) => void;
    /** #504 remainder: hand an accepted location payload to mirror consumers (Chatwoot). Coordinates never ride the catalog. */
    stageSentLocation?: (input: { chatId: string; waMessageId: string; sourceId: string; location: LocationPayload }) => void;
    /** #504: hand an accepted owner live update to mirror consumers (Chatwoot). Coordinates never ride the catalog. */
    stageSentLiveLocation?: (input: { chatId: string; waMessageId: string; sourceId: string; live: LiveLocationUpdate; updatedAt: number }) => void;
    /** Catalog source for media emissions; defaults to the Baileys lane. */
    catalogSource?: 'baileys' | 'meta-cloud';
    sendSticker?: SendVoice;
    sendReaction?: SendReaction;
    sendLocation?: SendLocation;
    sendContact?: SendContact;
    sendLiveLocation?: SendLiveLocation;
    /** Transport family for catalog emissions; location/contact ride both. */
    locationContactSource?: 'baileys' | 'meta-cloud';
    interactiveTransport?: {
      accountId: string;
      send: (to: string, payload: InteractivePayload) => Promise<{ messageId: string }>;
    };
    sendTemplate?: (input: MetaTemplateTransportRequest) => Promise<{ messageId: string }>;
    verifyTemplateEligibility?: (intent: SendIntent, now: number) => Promise<VerifiedTemplateAuthorization>;
    verifyTeamDelivery?: TeamDeliveryVerifier;
    recipientDirectory?: Pick<ContactIdentityDirectory, 'bindRecipient' | 'revalidateRecipient'>;
    /** #622: reads a configured share payload from settings by selection id. */
    resolveSharePayload?: (selection: ShareSelection) => { location: LocationPayload } | { contact: ContactCardPayload } | undefined;
    brandId?: string;
    maxAttempts?: number;
    retryBaseMs?: number;
    claimLeaseMs?: number;
    random?: () => number;
    publish?: (event: 'new_message' | 'send_intent' | 'message_reaction' | 'message_updated', data: unknown) => void;
    outboundLimits?: OutboundLimits;
    cancelOnNewMessage?: () => 'remaining_bubbles' | 'never' | undefined;
  }) {
    this.limits = options.outboundLimits ?? outboundLimitsFromEnv();
    this.maxAttempts = Math.max(1, Math.min(10, options.maxAttempts ?? 3));
    this.retryBaseMs = Math.max(1, options.retryBaseMs ?? 1200);
    this.claimLeaseMs = Math.max(1, options.claimLeaseMs ?? 30_000);
    this.random = options.random ?? Math.random;
    if (options.recipientDirectory && !options.brandId) {
      throw new Error('Configured recipient directory requires a trusted brand ID');
    }
    options.memoryStore.getSendLedger().recoverInterrupted();
  }

  async sendText(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'text' || input.sourceKind === 'team') throw new Error('Text delivery requires a non-team text intent');
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendVoice(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'voice') throw new Error('Voice delivery requires a voice intent');
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendImage(input: SendIntentInput): Promise<SendResult> {
    // #504: bytes-carrying intents (imageBase64) skip the URL fetch entirely;
    // URL intents still require the guarded prepareImage fetch.
    const bytesCarried = input.imageBase64 !== undefined && decodeImageBase64(input.imageBase64) !== null;
    if (input.actionKind !== 'image' || input.sourceKind === 'team' || !this.options.sendImage || (!bytesCarried && !this.options.prepareImage)) {
      throw new Error('Image delivery requires an image intent and a transport that sends images');
    }
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  /** #584: file sends (document/image/audio by allowlisted ref) through the same ledger guards. */
  async sendDocument(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'document' || input.sourceKind === 'team' || !input.media || !this.options.prepareMedia) {
      throw new Error('File delivery requires a document intent with admitted media and a media preparer');
    }
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendSticker(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'sticker' || input.sourceKind !== 'ui' || !decodeStickerBase64(input.stickerBase64) || !this.options.sendSticker) {
      throw new Error('Invalid sticker payload or unsupported sticker transport');
    }
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendReaction(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'reaction' || input.sourceKind === 'team' || !this.options.sendReaction) {
      throw new Error('Reaction delivery requires a reaction intent and a transport that sends reactions');
    }
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  get locationContactAvailable(): boolean {
    return Boolean(this.options.sendLocation && this.options.sendContact);
  }

  async sendLocation(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'location' || input.sourceKind === 'team' || !this.options.sendLocation) {
      throw new Error('Location delivery requires a location intent and a transport that sends locations');
    }
    const validated = validateLocationPayload(input.location);
    if (!validated.ok) throw new Error('Invalid location payload');
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input, location: validated.value, text: renderLocationSummary(validated.value),
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendContact(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'contact' || input.sourceKind === 'team' || !this.options.sendContact) {
      throw new Error('Contact delivery requires a contact intent and a transport that sends contact cards');
    }
    const validated = validateContactCardPayload(input.contact);
    if (!validated.ok) throw new Error('Invalid contact card payload');
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input, contact: validated.value, text: renderContactSummary(validated.value),
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  get liveLocationAvailable(): boolean {
    return Boolean(this.options.sendLiveLocation);
  }

  /**
   * #504: one owner live-location update through the ledger. The ledger
   * itself refuses non-owner sources; dispatch still applies the
   * outbound budget (per-chat rate cap) while sequence discipline —
   * not text-duplicate suppression — dedupes replays, since every
   * update in a share legitimately carries the same summary text.
   */
  async sendLiveLocation(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'live-location' || !this.options.sendLiveLocation) {
      throw new Error('Live-location delivery requires a live-location intent and a transport that sends live locations');
    }
    const validated = validateLiveLocationUpdate(input.live);
    if (!validated.ok) throw new Error('Invalid live-location payload');
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input, live: validated.value, text: renderLiveLocationSummary(validated.value),
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  async sendTemplate(input: SendTemplateIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'template' || input.sourceKind !== 'autopilot') {
      throw new Error('Proactive template requires an autopilot template intent');
    }
    if (!this.options.recipientDirectory || !this.options.sendTemplate ||
        !this.options.verifyTemplateEligibility) {
      throw new Error('Template transport, trusted authorization and recipient directory required');
    }
    const { intent, created } = this.options.memoryStore.getSendLedger()
      .createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  get interactiveAvailable(): boolean {
    return Boolean(this.options.interactiveTransport && this.options.recipientDirectory && this.options.brandId);
  }

  async sendInteractive(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'interactive' || !input.interactive) {
      throw new Error('Interactive delivery requires an interactive payload');
    }
    const validated = validateInteractivePayload(input.interactive);
    if (!validated.ok) throw new Error('Invalid interactive payload');
    this.requireAutopilotMode(input);
    const transport = this.options.interactiveTransport;
    if (transport && this.interactiveAvailable) {
      const ledger = this.options.memoryStore.getSendLedger();
      const { intent, created } = ledger.createIntentWithStatus(this.captureRecipient({
        ...input,
        text: validated.value.body,
        interactive: validated.value,
        transportAccountId: input.transportAccountId ?? transport.accountId,
      }));
      if (created) this.observeCreated(intent);
      const res = await this.dispatch(intent.id);
      return { ...res, interactiveDelivery: 'interactive' };
    }
    const fallbackText = renderInteractiveFallbackText(validated.value);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input,
      actionKind: 'text',
      text: fallbackText,
      interactive: undefined,
      // #492: durable marker so the numbered prompt emits its lifecycle
      // event on acceptance, across retries and restarts.
      interactiveFallback: {
        kind: validated.value.kind,
        choiceCount: interactiveChoices(validated.value).length,
      },
    }));
    if (created) this.observeCreated(intent);
    const res = await this.dispatch(intent.id);
    return { ...res, interactiveDelivery: 'text_fallback' };
  }

  async sendOwnerInteractive(input: { chatId: string; sourceId: string; payload: InteractivePayload }): Promise<SendResult> {
    const transport = this.options.interactiveTransport;
    if (!transport || !this.interactiveAvailable) throw new Error('Interactive delivery unavailable');
    const validated = validateInteractivePayload(input.payload);
    if (!validated.ok) throw new Error('Invalid interactive payload');
    const ledger = this.options.memoryStore.getSendLedger();
    const { intent, created } = ledger.createIntentWithStatus(this.captureRecipient({
      sourceKind: 'ui', sourceId: input.sourceId, sourceRevision: 1, actionKind: 'interactive',
      text: validated.value.body, chatId: input.chatId, interactive: validated.value,
      transportAccountId: transport.accountId, policyRevision: 1
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  private emitPromptSent(
    accepted: SendIntent,
    deliveryMode: 'native' | 'numbered',
    promptKind: 'buttons' | 'list',
    choiceCount: number,
    source: 'meta-cloud' | 'baileys',
  ): void {
    try {
      const emission = mapInteractivePromptSent({
        chatId: accepted.chatId, promptIntentId: accepted.id,
        promptMessageId: accepted.nativeMessageId, deliveryMode, promptKind,
        choiceCount, state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'interactive.prompt_sent', error: describeError(err) });
    }
  }

  /**
   * #504: every accepted customer-facing dispatch is one `message.sent`
   * catalog emission at the outbox choke point — UI, autopilot, draft,
   * MCP, and bridge sends alike. Team sends stay internal (they are not
   * customer traffic). #504 final: stickers, reactions, and templates
   * emit too — a mirror that silently drops them misrepresents the
   * conversation; each carries the fields a mirror needs (sticker media
   * kind, reaction emoji + target, template name/language/parameters).
   * Emission failure never un-accepts a send. Media sends route through
   * emitMediaSent instead, which merges the #584 metadata-only media
   * fields into this same single emission.
   */
  private emitMessageSent(accepted: SendIntent): void {
    if (accepted.sourceKind === 'team') return;
    try {
      const source: CatalogSource = accepted.actionKind === 'interactive' && accepted.interactive
        ? 'meta-cloud'
        : accepted.actionKind === 'template' ? 'meta-cloud'
        : accepted.interactiveFallback ? 'baileys' : 'crm';
      const templateParams = accepted.template?.components
        ?.flatMap((component) => component.parameters.map((parameter) => parameter.text))
        .filter((text) => text.length > 0) ?? [];
      const text = accepted.actionKind === 'template' && accepted.template
        ? `📋 Template "${accepted.template.name}" (${accepted.template.languageCode})${templateParams.length > 0 ? `: ${templateParams.join(', ')}` : ''}`
        : accepted.text;
      const emission = mapMessageSent({
        chatId: accepted.chatId,
        text,
        status: accepted.state,
        messageId: accepted.nativeMessageId,
        sourceKind: accepted.sourceKind,
        sourceId: accepted.sourceId,
        actionKind: accepted.actionKind,
        ...(accepted.actionKind === 'image' && accepted.mediaUrl ? { mediaUrl: accepted.mediaUrl } : {}),
        ...(accepted.actionKind === 'sticker' ? { mediaKind: 'sticker' as const } : {}),
        ...(accepted.actionKind === 'reaction'
          ? {
            reactionEmoji: accepted.text, reactionTargetMessageId: accepted.replyToMessageId,
            // #504 remainder: an empty-emoji reaction send is a removal;
            // mirrors must see the retraction, not silence.
            ...(accepted.text === '' ? { reactionRemoved: true } : {}),
          }
          : {}),
        ...(accepted.actionKind === 'template' && accepted.template
          ? { templateName: accepted.template.name, templateLanguage: accepted.template.languageCode }
          : {}),
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'message.sent', error: describeError(err) });
    }
  }

  private emitLocationContactSent(accepted: SendIntent): void {
    try {
      const emission = accepted.actionKind === 'location' && accepted.location
        ? mapLocationSent({
          chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
          hasName: Boolean(accepted.location.name), hasAddress: Boolean(accepted.location.address),
          state: accepted.state,
        })
        : mapContactSent({
          chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
          phoneCount: accepted.contact?.phones.length ?? 0,
          emailCount: accepted.contact?.emails?.length ?? 0,
          hasOrganization: Boolean(accepted.contact?.organization),
          state: accepted.state,
        });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: this.options.locationContactSource ?? 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: accepted.actionKind, error: describeError(err) });
    }
  }

  /**
   * #584 + #504: an accepted media send is still exactly one
   * `message.sent` emission — the metadata-only media fields ride the
   * same emission as the origin fields integrators (the Chatwoot
   * mirror above all) need for loop prevention, never a second event.
   */
  private emitMediaSent(accepted: SendIntent, media: SentMediaMetadata): void {
    if (accepted.sourceKind === 'team') return;
    try {
      const mediaEmission = mapMediaMessageSent({
        chatId: accepted.chatId,
        messageId: accepted.nativeMessageId,
        mediaKind: media.mediaKind,
        mimetype: media.mimetype,
        sizeBytes: media.sizeBytes,
        durationSeconds: media.durationSeconds,
        waveformPresent: media.waveformPresent,
        fileName: media.fileName,
      });
      const base = mapMessageSent({
        chatId: accepted.chatId,
        text: accepted.text,
        status: accepted.state,
        messageId: accepted.nativeMessageId,
        sourceKind: accepted.sourceKind,
        sourceId: accepted.sourceId,
        actionKind: accepted.actionKind,
        ...(accepted.actionKind === 'image' && accepted.mediaUrl ? { mediaUrl: accepted.mediaUrl } : {}),
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        base.event, { ...mediaEmission.data, ...base.data }, { source: this.options.catalogSource ?? 'baileys' });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'message.sent', error: describeError(err) });
    }
  }

  /** #504: owner live sends emit phase/sequence metadata only — never coordinates. */
  private emitLiveLocationSent(accepted: SendIntent): void {
    try {
      const live = accepted.live;
      if (!live) return;
      const emission = mapLiveLocationSent({
        chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
        phase: live.final ? 'end' : live.sequenceNumber === 0 ? 'start' : 'update',
        sequenceNumber: live.sequenceNumber,
        ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
        hasCaption: Boolean(live.caption),
        state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'live-location.sent', error: describeError(err) });
    }
  }

  private emitShareSent(accepted: SendIntent): void {
    try {
      const marker = accepted.sourceId.indexOf(':share:');
      const sourceId = accepted.sourceId.slice(marker + ':share:'.length).split(':')[0] ?? '';
      const emission = mapShareSent({
        chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
        kind: accepted.actionKind === 'contact' ? 'contact' : 'location',
        sourceId, state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: this.options.locationContactSource ?? 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'share.sent', error: describeError(err) });
    }
  }

  private requireIntent(id: string): SendIntent {
    const intent = this.options.memoryStore.getSendLedger().getIntent(id);
    if (!intent) throw new Error(`Missing send intent ${id}`);
    return intent;
  }

  private captureRecipient(input: SendIntentInput): SendIntentInput {
    // One canonical identity at the send boundary (#414): phone-variant chat
    // ids route and record under the canonical id; group/LID/broadcast ids
    // pass through exactly.
    const canonicalChatId = canonicalizeParticipantJid(input.chatId);
    const canonicalInput = canonicalChatId === input.chatId ? input : { ...input, chatId: canonicalChatId };
    const directory = this.options.recipientDirectory;
    if (!directory) return canonicalInput;
    if (!this.options.brandId) {
      throw new Error('brandId is required when recipientDirectory is configured');
    }
    const binding = directory.bindRecipient({
      brandId: this.options.brandId,
      jid: canonicalInput.chatId
    });
    if (canonicalInput.recipientBinding &&
        JSON.stringify(canonicalInput.recipientBinding) !== JSON.stringify(binding)) {
      throw new RecipientBindingChangedError();
    }
    return { ...canonicalInput, recipientBinding: binding };
  }

  private destinationFor(intent: SendIntent): string {
    const directory = this.options.recipientDirectory;
    if (!directory) {
      if (intent.actionKind === 'template' || intent.sourceKind === 'team') throw new RecipientBindingChangedError();
      return intent.chatId;
    }
    if (!intent.recipientBinding || intent.recipientBinding.brandId !== this.options.brandId ||
        intent.recipientBinding.jid !== intent.chatId) throw new RecipientBindingChangedError();
    const jid = directory.revalidateRecipient(intent.recipientBinding);
    if (jid !== intent.chatId) throw new RecipientBindingChangedError();
    return jid;
  }

  private async verifyTemplate(intent: SendIntent, now: number): Promise<VerifiedTemplateAuthorization> {
    const verify = this.options.verifyTemplateEligibility;
    if (!verify || !this.options.sendTemplate || !intent.template || !intent.templateEligibility ||
        !intent.expiresAt || intent.expiresAt <= now) {
      throw new Error('Template policy or send deadline unavailable');
    }
    const proof = await verify(intent, now);
    // The authority callback is asynchronous; validate its evidence at completion time.
    const checkedAt = Date.now();
    const required = intent.templateEligibility;
    if (!proof || !Object.is(proof.relevant, true) ||
        proof.consentRef !== required.consentRef ||
        proof.optedInAtMs !== required.optedInAtMs ||
        !Number.isSafeInteger(proof.optedInAtMs) || proof.optedInAtMs <= 0 || proof.optedInAtMs > checkedAt ||
        proof.approvedTemplate?.name !== intent.template.name ||
        proof.approvedTemplate?.languageCode !== intent.template.languageCode ||
        proof.sourceWorkflowId !== required.sourceWorkflowId ||
        !Number.isSafeInteger(proof.relevanceVerifiedAtMs) ||
        proof.relevanceVerifiedAtMs > checkedAt || proof.relevanceVerifiedAtMs < checkedAt - 5 * 60_000 ||
        !Number.isSafeInteger(proof.relevanceExpiresAtMs) || proof.relevanceExpiresAtMs <= checkedAt ||
        intent.expiresAt <= checkedAt) {
      throw new Error('Trusted template authorization expired or revoked');
    }
    const quiet = proof.quietHours;
    if (!quiet || !Number.isInteger(quiet.from) || !Number.isInteger(quiet.to) ||
        quiet.from < 0 || quiet.from > 23 || quiet.to < 0 || quiet.to > 24) {
      throw new Error('Invalid live template quiet hours');
    }
    const hourParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: quiet.timeZone, hour: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(now));
    const hour = Number(hourParts.find((part) => part.type === 'hour')?.value);
    const blocked = quiet.from < quiet.to
      ? hour >= quiet.from && hour < quiet.to
      : quiet.from > quiet.to
        ? hour >= quiet.from || hour < quiet.to
        : false;
    if (blocked) throw new Error('Brand quiet hours prohibit proactive send');
    return proof;
  }

  private requireAutopilotMode(input: SendIntentInput): void {
    if (input.sourceKind !== 'autopilot') return;
    // A variant chat id (legacy trunk/00 form) holding a non-autopilot mode
    // blocks the send too: canonical routing must not bypass the owner's
    // manual handling of the same person under a variant id (#414).
    const chatIds = phoneVariantChatIds(input.chatId);
    const candidates = chatIds.length ? chatIds : [input.chatId];
    const blocked = candidates.some((chatId) => {
      const mode = this.options.memoryStore.getChat(chatId)?.agentMode;
      return mode !== undefined && mode !== 'autopilot';
    });
    const canonicalMode = this.options.memoryStore.getChat(canonicalizeParticipantJid(input.chatId))?.agentMode;
    if (blocked || canonicalMode !== 'autopilot') {
      throw new Error('Auto-Pilot send blocked because chat mode is not autopilot');
    }
  }

  /**
   * WA-015: persist every bubble of a split reply in one transaction before the first
   * dispatch. A crash after commit replays to the same intents (idempotent per source ID),
   * and the dispatcher's predecessor gate keeps the bubbles strictly ordered.
   */
  async createTextBatch(inputs: SendIntentInput[], now = Date.now()): Promise<Array<{ intent: SendIntent; created: boolean }>> {
    if (!inputs.length) throw new Error('A reply batch requires at least one part');
    for (const input of inputs) {
      if (input.actionKind !== 'text') throw new Error('Reply batches carry text parts only');
      this.requireAutopilotMode(input);
    }
    const captured = inputs.map((input) => this.captureRecipient(input));
    const batch = this.options.memoryStore.getSendLedger().createTextBatch(captured, now);
    for (const item of batch) {
      if (item.created) this.observeCreated(item.intent);
    }
    return batch;
  }

  /**
   * WA-004: fence between preparation and transport. The claim's lease must still be valid
   * at the exact moment network I/O starts; an expired lease means a retry or the sweeper
   * may own the intent, so this worker requeues it provably pre-network instead of sending
   * a possible duplicate.
   */
  /**
   * #495: the answered-message fence. A reply produced from text the
   * sender has since edited or deleted must never reach the network.
   * Owner-typed manual sends are exempt (the owner sees current state);
   * reactions fence only on deletion. Returns the supersede reason.
   */
  private answeredMessageFence(intent: SendIntent): 'answered_message_edited' | 'answered_message_deleted' | undefined {
    const ledger = this.options.memoryStore.getSendLedger();
    const answeredId = intent.replyToMessageId ?? ledger.batchFirst(intent.id)?.replyToMessageId;
    if (!answeredId) return undefined;
    if (intent.actionKind !== 'reaction' && intent.sourceKind !== 'autopilot' && intent.sourceKind !== 'draft') return undefined;
    const answered = this.options.memoryStore.getMessage(intent.chatId, answeredId);
    if (!answered) return undefined;
    if (answered.deletedAt !== undefined) return 'answered_message_deleted';
    if (intent.actionKind === 'reaction') return undefined;
    if (answered.editedAt !== undefined && answered.editedAt > intent.createdAt) return 'answered_message_edited';
    return undefined;
  }

  /** #495: withdraw queued replies to a corrected message and notify subscribers. */
  supersedeForAnsweredMessage(chatId: string, messageIds: readonly string[], reason: string): SendIntent[] {
    const superseded = this.options.memoryStore.getSendLedger()
      .supersedeQueuedForAnsweredMessage(chatId, messageIds, reason);
    for (const intent of superseded) this.notify(intent);
    return superseded;
  }

  private fenceNetworkStart(id: string, attemptId: string, now = Date.now()): boolean {
    const ledger = this.options.memoryStore.getSendLedger();
    // #495: an edit/delete that landed during preparation stops the send
    // provably pre-network; the intent is superseded, never requeued.
    const currentIntent = ledger.getIntent(id);
    const fenceReason = currentIntent ? this.answeredMessageFence(currentIntent) : undefined;
    if (fenceReason) {
      const stopped = ledger.supersedePreparing(id, attemptId, now, fenceReason);
      if (stopped) this.notify(stopped);
      return false;
    }
    let teamDenied = false;
    const verifyTeam: TeamDeliveryVerifier = (intent, db, at) => {
      try {
        teamDenied = this.options.verifyTeamDelivery?.(intent, db, at) !== true;
        // Independently verify the durable binding against the trusted directory at the fence.
        if (!teamDenied) this.destinationFor(intent);
      } catch {
        teamDenied = true;
      }
      return !teamDenied;
    };
    if (ledger.tryMarkNetworkStarted(id, attemptId, now, verifyTeam)) return true;
    if (teamDenied) {
      const failed = ledger.failAttempt(id, attemptId, 'team_policy_denied', now);
      if (failed) this.notify(failed);
      return false;
    }
    const current = ledger.getIntent(id);
    if (current?.state !== 'attempting') return false; // already recovered; leave it alone
    const retryDelay = Math.min(60_000, this.retryBaseMs * 2 ** Math.min(current.attemptCount - 1, 8));
    const jitter = 0.75 + Math.max(0, Math.min(1, this.random())) * 0.5;
    const retryAt = now + Math.ceil(retryDelay * jitter);
    const requeued = ledger.requeueFencedPreNetwork(id, attemptId, retryAt, this.maxAttempts, now);
    if (requeued && requeued.state !== current.state) this.notify(requeued);
    return false;
  }

  private hasNewerInbound(intent: SendIntent): boolean {
    if (intent.sourceKind !== 'autopilot' || !intent.batchOrdinal ||
        this.options.cancelOnNewMessage?.() === 'never') return false;
    const jobs = this.options.memoryStore.getInboundJobLedger();
    return intent.answeredIngress !== undefined && jobs.latestIngress(intent.chatId) > intent.answeredIngress;
  }

  async dispatch(id: string, now = Date.now()): Promise<SendResult> {
    const ledger = this.options.memoryStore.getSendLedger();
    const current = ledger.getIntent(id);
    if (!current) throw new Error('Send intent does not exist');
    if (current.state !== 'queued') return this.result(current);

    // #495: a queued reply to an edited/deleted message dies here, before
    // any claim churn; fenceNetworkStart re-checks after preparation.
    const fenceReason = this.answeredMessageFence(current);
    if (fenceReason) {
      const stopped = ledger.supersede(id, fenceReason, now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }

    // WA-015: a batch part may only dispatch after its predecessor reached the customer.
    // An unfinished predecessor keeps the part queued; a failed one cancels the remainder,
    // because a partial reply must not arrive out of order after a permanent gap.
    const predecessor = ledger.batchPredecessor(id);
    if (predecessor) {
      // #332: the retry scanner must obey the same cancellation rule as live delivery.
      // Use the persisted first bubble's inbound anchor, not a process-local timestamp.
      if (current.sourceKind === 'autopilot') {
        if (predecessor.state === 'superseded' || this.hasNewerInbound(current)) {
          const stopped = ledger.supersede(id, 'superseded_by_newer_inbound', now);
          if (stopped) this.notify(stopped);
          return this.result(stopped ?? this.requireIntent(id));
        }
      }
      if (predecessor.state === 'failed') {
        const stopped = ledger.failQueued(id, 'predecessor_failed', now);
        if (stopped) this.notify(stopped);
        return this.result(this.requireIntent(id));
      }
      if (!['accepted', 'delivered', 'read'].includes(predecessor.state)) {
        return this.result(current);
      }
    }

    if (current.actionKind !== 'template' && current.sourceKind === 'autopilot' && this.options.memoryStore.getChat(current.chatId)?.agentMode !== 'autopilot') {
      const stopped = ledger.failQueued(id, 'chat_mode_revoked', now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }
    const refusal = this.outboundRefusal(current, now);
    if (refusal) {
      const stopped = ledger.failQueued(id, refusal, now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }
    const claimed = ledger.claim(id, this.workerId, now, this.claimLeaseMs);
    if (!claimed) return this.result(this.requireIntent(id));
    const { intent, attempt } = claimed;
    this.notify(intent);
    let whatsappCallMayHaveStarted = false;
    let sentMedia: SentMediaMetadata | undefined;
    let stagedMedia: Omit<StageSentMediaInput, 'chatId' | 'waMessageId'> | undefined;
    try {
      // Voice synthesis is deliberately finished before a WhatsApp network attempt starts.
      let sent: { messageId: string };
      if (intent.actionKind === 'voice') {
        if (!this.options.sendVoice) {
          throw new Error('Voice adapter is not configured');
        }
        // #584: media-backed voice notes prepare (resolve, hash-proof,
        // transcode, duration/waveform) pre-network, like synthesis.
        let preparedVoice: PreparedVoice;
        if (intent.media) {
          if (!this.options.prepareMedia) throw new Error('Media preparer is not configured');
          const prepared = await this.options.prepareMedia(intent.media, intent.chatId);
          preparedVoice = {
            bytes: prepared.bytes, seconds: prepared.seconds,
            durationSeconds: prepared.durationSeconds, waveform: prepared.waveform,
            waveformPresent: prepared.waveformPresent,
          };
          sentMedia = {
            mediaKind: 'voice', mimetype: prepared.mimetype, fileName: prepared.fileName,
            sizeBytes: prepared.sizeBytes, durationSeconds: prepared.durationSeconds,
            waveformPresent: prepared.waveformPresent,
          };
        } else {
          if (!this.options.prepareVoice) throw new Error('Voice adapter is not configured');
          preparedVoice = normalizePreparedVoice(await this.options.prepareVoice(intent.text, intent.chatId));
          sentMedia = {
            mediaKind: 'voice', mimetype: 'audio/ogg; codecs=opus',
            sizeBytes: preparedVoice.bytes.byteLength, durationSeconds: preparedVoice.durationSeconds,
            waveformPresent: preparedVoice.waveformPresent ?? false,
          };
        }
        stagedMedia = {
          mediaKind: 'voice', mimeType: 'audio/ogg; codecs=opus', fileName: 'voice-note.ogg',
          bytes: preparedVoice.bytes,
        };
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendVoice(destination, preparedVoice.bytes, {
          replyToMessageId: intent.replyToMessageId,
          seconds: preparedVoice.seconds,
          waveform: preparedVoice.waveform
        });
      } else if (intent.actionKind === 'document') {
        // #584: file bytes are resolved + hash-proved before the WhatsApp call starts.
        if (!this.options.prepareMedia || !intent.media) {
          throw new Error('Media preparer is not configured');
        }
        const prepared = await this.options.prepareMedia(intent.media, intent.chatId);
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        const caption = intent.text || undefined;
        if (prepared.kind === 'image') {
          if (!this.options.sendImage) throw new Error('Image adapter is not configured');
          sent = await this.options.sendImage(destination, prepared.bytes, {
            caption, mimetype: prepared.mimetype, replyToMessageId: intent.replyToMessageId
          });
        } else if (prepared.kind === 'audio') {
          if (!this.options.sendAudioFile) throw new Error('Audio file adapter is not configured');
          sent = await this.options.sendAudioFile(destination, prepared, {
            caption, replyToMessageId: intent.replyToMessageId
          });
        } else if (prepared.kind === 'video') {
          if (!this.options.sendVideoFile) throw new Error('Video adapter is not configured');
          sent = await this.options.sendVideoFile(destination, prepared, {
            caption, replyToMessageId: intent.replyToMessageId
          });
        } else {
          if (!this.options.sendDocument) throw new Error('Document adapter is not configured');
          sent = await this.options.sendDocument(destination, prepared, {
            caption, replyToMessageId: intent.replyToMessageId
          });
        }
        sentMedia = {
          mediaKind: prepared.kind, mimetype: prepared.mimetype, fileName: prepared.fileName,
          sizeBytes: prepared.sizeBytes, durationSeconds: prepared.durationSeconds,
          waveformPresent: prepared.waveformPresent,
        };
        stagedMedia = {
          mediaKind: prepared.kind, mimeType: prepared.mimetype, fileName: prepared.fileName,
          bytes: prepared.bytes,
        };
      } else if (intent.actionKind === 'image') {
        // The guarded fetch finishes before the WhatsApp call starts, like voice synthesis.
        // #504: a bytes-carrying intent decodes its validated payload instead of fetching.
        if (!this.options.sendImage) {
          throw new Error('Image adapter is not configured');
        }
        const carried = intent.imageBase64 !== undefined ? decodeImageBase64(intent.imageBase64) : null;
        if (intent.imageBase64 !== undefined && !carried) throw new Error('Image payload failed validation');
        let prepared: PreparedImage;
        if (carried) {
          prepared = { bytes: carried, mimetype: `image/${sniffImageMime(carried) ?? 'png'}` };
        } else {
          const prepare = this.options.prepareImage;
          const mediaUrl = intent.mediaUrl;
          if (!prepare || !mediaUrl) throw new Error('Image adapter is not configured');
          prepared = await prepare(mediaUrl, intent.chatId);
        }
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendImage(destination, prepared.bytes, {
          caption: intent.text || undefined,
          mimetype: prepared.mimetype,
          replyToMessageId: intent.replyToMessageId,
          mediaUrl: intent.mediaUrl
        });
        // #504 final: image sends carry the same metadata + staged bytes as
        // every other media send, so mirrors upload the exact sent image
        // instead of re-fetching its URL.
        const imageExt = prepared.mimetype === 'image/jpeg' ? 'jpg' : prepared.mimetype === 'image/webp' ? 'webp' : 'png';
        sentMedia = {
          mediaKind: 'image', mimetype: prepared.mimetype, fileName: `image.${imageExt}`,
          sizeBytes: prepared.bytes.byteLength, waveformPresent: false,
        };
        stagedMedia = {
          mediaKind: 'image', mimeType: prepared.mimetype, fileName: `image.${imageExt}`,
          bytes: prepared.bytes,
        };
      } else if (intent.actionKind === 'sticker') {
        const bytes = decodeStickerBase64(intent.stickerBase64);
        if (!bytes || !this.options.sendSticker) throw new Error('Sticker adapter or payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendSticker(destination, bytes, { replyToMessageId: intent.replyToMessageId });
        stagedMedia = {
          mediaKind: 'sticker', mimeType: 'image/webp', fileName: 'sticker.webp', bytes,
        };
      } else if (intent.actionKind === 'reaction') {
        if (!this.options.sendReaction || !intent.replyToMessageId) throw new Error('Reaction adapter or target unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendReaction(destination, intent.replyToMessageId, intent.text);
      } else if (intent.actionKind === 'location') {
        if (!this.options.sendLocation || !intent.location) throw new Error('Location adapter or payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendLocation(destination, intent.location, { replyToMessageId: intent.replyToMessageId });
      } else if (intent.actionKind === 'contact') {
        if (!this.options.sendContact || !intent.contact) throw new Error('Contact adapter or payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendContact(destination, intent.contact, { replyToMessageId: intent.replyToMessageId });
      } else if (intent.actionKind === 'live-location') {
        if (!this.options.sendLiveLocation || !intent.live) throw new Error('Live-location adapter or payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendLiveLocation(destination, intent.live);
      } else if (intent.actionKind === 'interactive') {
        const transport = this.options.interactiveTransport;
        if (!this.interactiveAvailable || !transport || !intent.interactive || transport.accountId !== intent.transportAccountId) {
          const failed = ledger.failAttempt(intent.id, attempt.id, 'interactive_adapter_unavailable');
          if (failed) this.notify(failed);
          return this.result(failed ?? this.requireIntent(intent.id));
        }
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await transport.send(destination, intent.interactive);
      } else if (intent.actionKind === 'template') {
        const policy = await this.verifyTemplate(intent, Date.now());
        const destination = this.destinationFor(intent);
        if (!this.options.sendTemplate || !intent.template) throw new Error('Template adapter unavailable');
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendTemplate({
          to: destination.slice(0, destination.indexOf('@')),
          template: intent.template,
          eligibility: { optedInAtMs: policy.optedInAtMs, approvedTemplate: true }
        });
      } else {
        const inboundId = intent.sourceKind === 'autopilot' && intent.batchId
          ? ledger.batchFirst(intent.id)?.replyToMessageId : undefined;
        const preparedText = Boolean(inboundId && this.options.prepareText);
        // #503: start the bounded preview resolution now so it overlaps the
        // typing preparation below instead of adding its budget after it.
        const previewPromise = this.options.prepareLinkPreview
          ? this.options.prepareLinkPreview(intent.text)
            .catch((): LinkPreviewOutcome => ({ kind: 'skipped', reason: 'fetch_failed' }))
          : undefined;
        if (inboundId && this.options.prepareText) await this.options.prepareText(intent, inboundId);
        const previewOutcome = previewPromise ? await previewPromise : undefined;
        if (this.hasNewerInbound(intent)) {
          const stopped = ledger.supersedePreparing(intent.id, attempt.id);
          if (stopped) this.notify(stopped);
          return this.result(stopped ?? this.requireIntent(intent.id));
        }
        const destination = intent.sourceKind === 'team' ? intent.chatId : this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        if (intent.sourceKind !== 'team') this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendText(destination, intent.text, {
          replyToMessageId: intent.replyToMessageId,
          simulatedDelayMs: preparedText ? undefined : intent.simulatedDelayMs,
          linkPreview: previewOutcome?.kind === 'attached' ? previewOutcome.preview : null,
          previewUrl: previewOutcome?.kind === 'meta_preview' ? true : undefined
        });
      }
      if (!sent.messageId) throw new Error('Transport acceptance did not include a native message ID');
      const accepted = ledger.accepted(intent.id, attempt.id, sent.messageId);
      if (!accepted) throw new Error('Send attempt state changed before acceptance could be persisted');
      this.observeStage(accepted, 'accepted', 'ok');
      // #492: an accepted interactive prompt (native or numbered fallback)
      // is a catalog lifecycle event, emitted once at acceptance.
      if (accepted.actionKind === 'interactive' && accepted.interactive) {
        this.emitPromptSent(accepted, 'native', accepted.interactive.kind, interactiveChoices(accepted.interactive).length, 'meta-cloud');
      } else if (accepted.interactiveFallback) {
        this.emitPromptSent(accepted, 'numbered', accepted.interactiveFallback.kind, accepted.interactiveFallback.choiceCount, 'baileys');
      }
      // #504 final: stage the sent bytes before the emission enqueues any
      // mirror instruction, so a mirror drain can never race ahead of the
      // bytes it needs. Staging failure is logged, never fatal.
      if (stagedMedia && accepted.nativeMessageId && accepted.sourceKind !== 'team') {
        try {
          this.options.stageSentMedia?.({
            chatId: accepted.chatId, waMessageId: accepted.nativeMessageId, ...stagedMedia,
          });
        } catch (err) {
          logEvent('warn', 'sent_media_stage_failed', { error: describeError(err) });
        }
      }
      // #504 remainder: stage the location payload before the emission
      // enqueues any mirror instruction (same stage-before-emit order as
      // media bytes); the catalog event itself stays metadata-only.
      if (accepted.actionKind === 'location' && accepted.location && accepted.nativeMessageId && accepted.sourceKind !== 'team') {
        try {
          this.options.stageSentLocation?.({
            chatId: accepted.chatId, waMessageId: accepted.nativeMessageId,
            sourceId: accepted.sourceId, location: accepted.location,
          });
        } catch (err) {
          logEvent('warn', 'sent_location_stage_failed', { error: describeError(err) });
        }
      }
      // #504: stage the accepted owner live update before the emission,
      // same order as locations — the mirror session sequences from it.
      if (accepted.actionKind === 'live-location' && accepted.live && accepted.nativeMessageId) {
        try {
          this.options.stageSentLiveLocation?.({
            chatId: accepted.chatId, waMessageId: accepted.nativeMessageId,
            sourceId: accepted.sourceId, live: accepted.live, updatedAt: accepted.updatedAt,
          });
        } catch (err) {
          logEvent('warn', 'sent_live_location_stage_failed', { error: describeError(err) });
        }
      }
      // #584: accepted media sends emit message.sent with metadata-only fields.
      if (sentMedia) this.emitMediaSent(accepted, sentMedia);
      else this.emitMessageSent(accepted);
      // #498: accepted location/contact sends are catalog lifecycle events,
      // emitted once at acceptance with metadata only (no coordinates, no
      // phone numbers) — see the catalog descriptions.
      if (accepted.actionKind === 'location' && accepted.location) {
        this.emitLocationContactSent(accepted);
      } else if (accepted.actionKind === 'contact' && accepted.contact) {
        this.emitLocationContactSent(accepted);
      } else if (accepted.actionKind === 'live-location' && accepted.live) {
        this.emitLiveLocationSent(accepted);
      }
      // #622: a share send also names the configured source it came from.
      if ((accepted.actionKind === 'location' || accepted.actionKind === 'contact') && accepted.sourceId.includes(':share:')) {
        this.emitShareSent(accepted);
      }
      if (accepted.sourceKind === 'draft') this.options.memoryStore.updateDraftStatus(draftIdOf(accepted.sourceId), 'sent');
      if (accepted.actionKind === 'reaction' && accepted.replyToMessageId) {
        this.options.memoryStore.addReaction(accepted.chatId, accepted.replyToMessageId, accepted.text);
        this.options.publish?.('message_reaction', { chatId: accepted.chatId, messageId: accepted.replyToMessageId, emoji: accepted.text });
      }
      this.notify(accepted);
      return this.result(accepted, sentMedia);
    } catch (error) {
      // Only a failure before the WhatsApp call, or an explicit transport error that
      // proves nothing was sent (no socket, or a Meta media upload that failed before
      // the message call), is eligible for automatic retry. Every other failure is ambiguous.
      const bindingChanged = error instanceof RecipientBindingChangedError;
      if (!whatsappCallMayHaveStarted && (bindingChanged || intent.actionKind === 'template')) {
        const failed = ledger.failAttempt(intent.id, attempt.id,
          bindingChanged ? 'recipient_binding_changed' : 'template_policy_denied');
        if (failed) {
          this.notify(failed);
          return this.result(failed);
        }
      }
      const explicitPreNetwork = !whatsappCallMayHaveStarted ||
        (typeof error === 'object' && error !== null && 'code' in error &&
          (error.code === 'WHATSAPP_NOT_CONNECTED' || error.code === 'WHATSAPP_NOT_SENT'));
      if (intent.actionKind === 'interactive' && error instanceof MetaCloudNotSentError && !error.metaError) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'interactive_not_sent');
        if (failed) {
          this.notify(failed);
          return this.result(failed);
        }
      }
      // #413: a classified Meta explanation refines the outcome. A proven Meta
      // rejection is not ambiguous: permanent rejections (bad token, paused
      // template, unreachable recipient) fail terminally instead of sitting
      // uncertain, and transient rejections join the bounded pre-send retry
      // queue. An ambiguous outcome (no usable Meta answer) still holds as
      // uncertain below — resending it could duplicate the message.
      const metaError = metaExplanationOf(error);
      const metaDecision = metaError
        ? metaRetryDecision(metaError, explicitPreNetwork ? 'pre_send' : 'send')
        : undefined;
      if (metaDecision?.action === 'fail_fast' && metaError) {
        const failed = ledger.failAttempt(intent.id, attempt.id,
          `meta_${metaError.classification}${metaError.code !== undefined ? `_${metaError.code}` : ''}`);
        if (failed) {
          this.notify(failed);
          return { ...this.result(failed), metaError };
        }
      }
      if ((explicitPreNetwork || metaDecision?.action === 'retry') && intent.actionKind === 'reaction') {
        // A reaction that missed its moment is worse than none: never queue it for later.
        const failed = ledger.failAttempt(intent.id, attempt.id, 'reaction_not_sent');
        if (failed) {
          this.notify(failed);
          return { ...this.result(failed), ...(metaError ? { metaError } : {}) };
        }
      }
      if (explicitPreNetwork || metaDecision?.action === 'retry') {
        const retryDelay = Math.min(60_000, this.retryBaseMs * 2 ** Math.min(intent.attemptCount - 1, 8));
        const jitter = 0.75 + Math.max(0, Math.min(1, this.random())) * 0.5;
        const retryAt = Date.now() + Math.ceil(retryDelay * jitter);
        const retry = ledger.preSendFailure(intent.id, attempt.id, retryAt, this.maxAttempts);
        if (retry) {
          this.notify(retry);
          return { ...this.result(retry), ...(metaError ? { metaError } : {}) };
        }
      }
      const uncertain = ledger.uncertain(
        intent.id, attempt.id,
        error instanceof Error && error.message === 'Transport acceptance did not include a native message ID'
          ? 'missing_native_message_id' : 'ambiguous_transport_failure'
      );
      if (uncertain) {
        this.observeStage(uncertain, 'sending', 'uncertain');
        this.notify(uncertain);
        return { ...this.result(uncertain), ...(metaError ? { metaError } : {}) };
      }
      // The durable store failed after a possible network call. Never send again here.
      throw error;
    }
  }

  /** WA-AUDIT-06: the recorded reason this intent may not reach WhatsApp now, if any. */
  private outboundRefusal(intent: SendIntent, now: number): 'rate_limited' | 'duplicate_suppressed' | undefined {
    const ledger = this.options.memoryStore.getSendLedger();
    const recent = ledger.recentNetworkStarts(intent.chatId, now - 60_000)
      .filter((entry) => entry.intent.id !== intent.id);
    if (recent.length >= this.limits.maxPerChatPerMinute) return 'rate_limited';
    const text = normalizedOutboundText(intent);
    // An explicit retry of an uncertain send repeats its parent's text on purpose.
    if (!text || intent.parentIntentId) return undefined;
    const manual = intent.sourceKind === 'ui' || intent.sourceKind === 'draft';
    const windowMs = manual ? this.limits.manualDuplicateWindowMs : this.limits.automatedDuplicateWindowMs;
    const duplicate = recent.some((entry) => entry.networkStartedAt >= now - windowMs && normalizedOutboundText(entry.intent) === text);
    return duplicate ? 'duplicate_suppressed' : undefined;
  }

  /** While a live turn owns its pacing timeline, retry scanning must not jump its pauses. */
  async withLiveBatch<T>(batch: ReadonlyArray<{ intent: SendIntent }>, execute: () => Promise<T>): Promise<T> {
    const ids = batch.map(({ intent }) => intent.id);
    if (ids.some(id => this.liveBatchIntents.has(id))) throw new Error('Reply batch already has a live owner');
    for (const id of ids) this.liveBatchIntents.add(id);
    try {
      return await execute();
    } finally {
      for (const id of ids) this.liveBatchIntents.delete(id);
    }
  }

  async dispatchDue(now = Date.now(), limit = 20): Promise<SendResult[]> {
    const ledger = this.options.memoryStore.getSendLedger();
    ledger.recoverInterrupted(now);
    const pending = ledger.due(now, limit);
    const results: SendResult[] = [];
    for (const intent of pending) {
      if (this.liveBatchIntents.has(intent.id)) continue;
      results.push(await this.dispatch(intent.id, now));
    }
    return results;
  }

  async approveDraft(draftId: string, text?: string, policyRevision = 1, asVoice = false): Promise<{
    created: boolean; result?: SendResult;
    /** #495: approval refused because the answered message was edited or deleted after the draft. */
    fenced?: 'answered_message_edited' | 'answered_message_deleted';
  }> {
    const draft = this.options.memoryStore.getDraft(draftId);
    if (!draft) return { created: false };
    // #415: an expired held draft never becomes a send, even if approval raced the sweep.
    if (draft.status === 'expired' || (draft.status === 'pending' && draft.expiresAt !== undefined && draft.expiresAt <= Date.now())) {
      if (draft.status === 'pending') this.options.memoryStore.updateDraftStatus(draftId, 'expired');
      return { created: false };
    }
    // #495: a draft written against text the sender has since corrected
    // or retracted fails closed. The draft expires; the replan turn
    // produces a fresh draft against the corrected text.
    if (draft.status === 'pending') {
      const answered = this.options.memoryStore.getMessage(draft.chatId, draft.incomingMessageId);
      const fenced = answered?.deletedAt !== undefined
        ? 'answered_message_deleted' as const
        : answered?.editedAt !== undefined && answered.editedAt > draft.createdAt
          ? 'answered_message_edited' as const
          : undefined;
      if (fenced) {
        this.options.memoryStore.updateDraftStatus(draftId, 'expired');
        logEvent('info', 'draft_approve_fenced', { draft: draftId, reason: fenced });
        return { created: false, fenced };
      }
    }
    if (draft.status !== 'pending') {
      // Historical approvals are read-only acknowledgements, even if aliases changed.
      if (draft.shareSelection) {
        const existing = this.options.memoryStore.getSendLedger().getBySource({
          sourceKind: 'draft', sourceId: draftId, sourceRevision: 1, actionKind: draft.shareSelection.kind,
        });
        return { created: false, result: existing ? this.result(existing) : undefined };
      }
      const existing = this.options.memoryStore.getSendLedger().approveDraft(
        draftId, text?.trim() || draft.proposedReply, policyRevision, Date.now(),
        asVoice ? 'voice' : 'text'
      );
      return { created: false, result: existing.intent ? this.result(existing.intent) : undefined };
    }
    // Resolve the immutable recipient before the ledger's atomic draft-status claim.
    // A missing or changed alias must leave the draft pending and unsent.
    if (this.options.recipientDirectory && !this.options.brandId) {
      throw new Error('brandId is required when recipientDirectory is configured');
    }
    const recipientBinding = this.options.recipientDirectory?.bindRecipient({
      brandId: this.options.brandId ?? '',
      jid: draft.chatId
    });
    // #622: a share draft sends its configured source by id; the payload is
    // re-read from settings now, so a removed/disabled source refuses the
    // approval and the draft stays pending for the owner to reject or fix.
    if (draft.shareSelection) {
      const payload = this.options.resolveSharePayload?.(draft.shareSelection);
      if (!payload) throw new Error(`Configured share source ${draft.shareSelection.sourceId} is unavailable`);
      if (draft.shareSelection.kind === 'location' && !this.options.sendLocation) {
        throw new Error('Location delivery requires a transport that sends locations');
      }
      if (draft.shareSelection.kind === 'contact' && !this.options.sendContact) {
        throw new Error('Contact delivery requires a transport that sends contact cards');
      }
      const summaryText = 'location' in payload ? renderLocationSummary(payload.location) : renderContactSummary(payload.contact);
      const accompanying = (text?.trim() || draft.proposedReply).trim();
      const claim = this.options.memoryStore.getSendLedger().approveShareDraft(draftId, {
        actionKind: draft.shareSelection.kind,
        ...payload,
        summaryText,
        accompanyingText: accompanying && accompanying !== summaryText ? accompanying : undefined,
      }, policyRevision, Date.now(), recipientBinding);
      if (!claim.intent) return { created: false };
      if (!claim.created) return { created: false, result: this.result(claim.intent) };
      const intents = claim.intents ?? [claim.intent];
      for (const intent of intents) this.observeCreated(intent);
      let shareResult: SendResult | undefined;
      for (const intent of intents) {
        shareResult = await this.dispatch(intent.id);
        if (!SENT_RESULT_STATES.has(shareResult.intent.state)) break;
      }
      if (!shareResult) return { created: false };
      if (SENT_RESULT_STATES.has(shareResult.intent.state)) {
        this.options.memoryStore.updateDraftStatus(draftId, 'sent');
      }
      return { created: true, result: shareResult };
    }
    const replyText = text?.trim() || draft.proposedReply;
    const requiredBriefing = draft.executive?.requiredBriefing;
    if (requiredBriefing !== undefined &&
        (!requiredBriefing || asVoice || replyText.length > 4096 || !replyText.endsWith(`\n\n${requiredBriefing}`))) {
      return { created: false };
    }
    if (draft.hold?.kind === 'reply_cap' && !text?.trim()) {
      return { created: false };
    }
    // Text drafts go out as the same WhatsApp bubbles an autopilot reply would ("|||" markers,
    // paragraphs, long replies); a voice note carries the whole reply as one recording.
    const parts = asVoice || requiredBriefing !== undefined ? undefined : draftSplitter.split(replyText);
    const claim = this.options.memoryStore.getSendLedger().approveDraft(
      draftId, replyText, policyRevision, Date.now(),
      asVoice ? 'voice' : 'text', recipientBinding, parts
    );
    if (!claim.intent) return { created: false };
    if (!claim.created) return { created: false, result: this.result(claim.intent) };
    const intents = claim.intents ?? [claim.intent];
    for (const intent of intents) this.observeCreated(intent);
    let result: SendResult | undefined;
    for (const intent of intents) {
      result = await this.dispatch(intent.id);
      // A bubble that did not go out stops the rest, so the customer never sees later parts out of order.
      if (!SENT_RESULT_STATES.has(result.intent.state)) break;
    }
    if (!result) return { created: false };
    if (SENT_RESULT_STATES.has(result.intent.state)) this.options.memoryStore.updateDraftStatus(draftId, 'sent');
    return { created: true, result };
  }

  async retryUncertain(id: string, mutationId: string): Promise<SendResult> {
    const original = this.options.memoryStore.getSendLedger().getIntent(id);
    if (!original || original.sourceKind === 'team' || original.state !== 'uncertain') {
      throw new Error('Only uncertain intents can be retried explicitly');
    }
    if (original.actionKind === 'template') throw new Error('Ambiguous template intent cannot be manually replayed');
    if (!mutationId.trim()) throw new Error('Retry mutation ID required');
    const request: SendIntentInput = {
      sourceKind: 'ui',
      sourceId: `retry:${id}:${mutationId}`,
      sourceRevision: 1,
      parentIntentId: id,
      actionKind: original.actionKind,
      chatId: original.chatId,
      text: original.text,
      stickerBase64: original.stickerBase64,
      mediaUrl: original.mediaUrl,
      imageBase64: original.imageBase64,
      location: original.location,
      contact: original.contact,
      media: original.media,
      replyToMessageId: original.replyToMessageId,
      policyRevision: original.policyRevision,
      recipientBinding: original.recipientBinding
    };
    const { intent: retry, created } = this.options.memoryStore.getSendLedger().createRetryIntentWithStatus(request);
    if (created) this.observeCreated(retry);
    const result = await this.dispatch(retry.id);
    if (['accepted', 'delivered', 'read'].includes(result.intent.state) && original.sourceKind === 'draft') {
      this.options.memoryStore.updateDraftStatus(draftIdOf(original.sourceId), 'sent');
    }
    return result;
  }

  deliveryFailed(chatId: string, nativeMessageId: string): SendIntent | undefined {
    const failed = this.options.memoryStore.getSendLedger().deliveryFailed(chatId, nativeMessageId);
    if (failed) this.notify(failed);
    return failed;
  }

  receipt(chatId: string, nativeMessageId: string, status: 'sent' | 'delivered' | 'read'): SendIntent | undefined {
    const intent = this.options.memoryStore.getSendLedger().advanceReceipt(chatId, nativeMessageId, status);
    if (intent) {
      this.observeReceipt(intent, status === 'sent' ? 'accepted' : status);
      this.recordDeliveredResponse(intent, this.options.memoryStore.getMessage(chatId, nativeMessageId));
      this.notify(intent);
    }
    return intent;
  }

  private result(intent: SendIntent, sentMedia?: SentMediaMetadata): SendResult {
    if (!intent.nativeMessageId || intent.sourceKind === 'team' || intent.actionKind === 'reaction') {
      return { intent, ...(sentMedia ? { media: sentMedia } : {}) };
    }
    let message = this.options.memoryStore.getMessage(intent.chatId, intent.nativeMessageId);
    // #504: an owner live share is one anchor bubble. The start persists
    // the anchor with its sequenced payload; updates and the final fold
    // into it (sequence discipline drops out-of-order sends) and publish
    // a replacement instead of a new bubble per GPS tick.
    if (intent.actionKind === 'live-location' && intent.live) {
      const live = intent.live;
      const isStart = live.sequenceNumber === 0 && !live.final;
      if (!message && isStart) {
        message = this.options.memoryStore.addMessage({
          id: intent.nativeMessageId,
          chatId: intent.chatId,
          sender: 'me',
          text: intent.text,
          timestamp: intent.updatedAt,
          isFromMe: true,
          type: 'live-location',
          liveLocation: {
            latitude: live.latitude, longitude: live.longitude,
            ...(live.caption ? { caption: live.caption } : {}),
            ...(live.accuracyInMeters !== undefined ? { accuracyInMeters: live.accuracyInMeters } : {}),
            ...(live.speedInMps !== undefined ? { speedInMps: live.speedInMps } : {}),
            sequenceNumber: live.sequenceNumber,
            ...(live.timeOffsetSeconds !== undefined ? { timeOffsetSeconds: live.timeOffsetSeconds } : {}),
            ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
            startedAt: intent.updatedAt, updatedAt: intent.updatedAt,
          },
          status: intent.state === 'read' ? 'read' : intent.state === 'delivered' ? 'delivered' : 'sent',
        });
        this.options.publish?.('new_message', message);
      } else if (!isStart) {
        const folded = this.options.memoryStore.applyLiveLocationUpdate({
          id: intent.nativeMessageId,
          chatId: intent.chatId,
          sender: 'me',
          text: intent.text,
          timestamp: intent.updatedAt,
          isFromMe: true,
          type: 'live-location',
          liveLocation: {
            latitude: live.latitude, longitude: live.longitude,
            ...(live.caption ? { caption: live.caption } : {}),
            ...(live.accuracyInMeters !== undefined ? { accuracyInMeters: live.accuracyInMeters } : {}),
            ...(live.speedInMps !== undefined ? { speedInMps: live.speedInMps } : {}),
            sequenceNumber: live.sequenceNumber,
            ...(live.timeOffsetSeconds !== undefined ? { timeOffsetSeconds: live.timeOffsetSeconds } : {}),
            ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
            startedAt: intent.updatedAt, updatedAt: intent.updatedAt,
            ...(live.final ? { endedAt: intent.updatedAt } : {}),
          },
        });
        if (folded.message) {
          message = folded.message;
          this.options.publish?.('message_updated', folded.message);
        } else if (folded.anchorId) {
          message = this.options.memoryStore.getMessage(intent.chatId, folded.anchorId);
        } else if (folded.outcome === 'start') {
          // No anchor on record (its start echo was lost): this accepted
          // update becomes the anchor rather than a bare text bubble.
          message = this.options.memoryStore.addMessage({
            id: intent.nativeMessageId,
            chatId: intent.chatId,
            sender: 'me',
            text: intent.text,
            timestamp: intent.updatedAt,
            isFromMe: true,
            type: 'live-location',
            liveLocation: {
              latitude: live.latitude, longitude: live.longitude,
              ...(live.caption ? { caption: live.caption } : {}),
              ...(live.accuracyInMeters !== undefined ? { accuracyInMeters: live.accuracyInMeters } : {}),
              ...(live.speedInMps !== undefined ? { speedInMps: live.speedInMps } : {}),
              sequenceNumber: live.sequenceNumber,
              ...(live.timeOffsetSeconds !== undefined ? { timeOffsetSeconds: live.timeOffsetSeconds } : {}),
              ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
              startedAt: intent.updatedAt, updatedAt: intent.updatedAt,
              ...(live.final ? { endedAt: intent.updatedAt } : {}),
            },
            status: 'sent',
          });
          this.options.publish?.('new_message', message);
        }
      }
    }
    if (!message) {
      const mediaKind = sentMedia?.mediaKind ?? intent.media?.kind;
      message = this.options.memoryStore.addMessage({
        id: intent.nativeMessageId,
        chatId: intent.chatId,
        sender: 'me',
        text: intent.actionKind === 'voice'
          ? intent.media
            ? (intent.text ? `🎵 [رسالة صوتية صادرة: ${intent.text}]` : '🎵 [رسالة صوتية صادرة]')
            : `🎵 [رسالة صوتية صادرة: ${intent.text}]`
          : intent.actionKind === 'document'
              ? (intent.text || (mediaKind === 'video'
                ? `🎥 [فيديو: ${intent.media?.fileName ?? 'فيديو'}]`
                : `📄 [ملف: ${intent.media?.fileName ?? 'مستند'}]`))
              : intent.actionKind === 'template'
                ? `[Meta template: ${intent.template?.name ?? 'approved'}]`
                : intent.interactive ? renderInteractiveSummary(intent.interactive) : intent.text,
        transcription: intent.actionKind === 'voice' && !intent.media ? intent.text : undefined,
        mediaUrl: intent.actionKind === 'image' ? intent.mediaUrl : undefined,
        mediaKind: intent.actionKind === 'voice' ? 'voice' : intent.actionKind === 'sticker' ? 'sticker' : mediaKind,
        mediaMimetype: sentMedia?.mimetype ?? intent.media?.mimetype,
        mediaFileName: sentMedia?.fileName ?? intent.media?.fileName,
        mediaSizeBytes: sentMedia?.sizeBytes ?? intent.media?.sizeBytes,
        durationSeconds: sentMedia?.durationSeconds,
        waveformPresent: sentMedia?.waveformPresent,
        timestamp: intent.updatedAt,
        isFromMe: true,
        type: intent.actionKind === 'voice' || mediaKind === 'audio' ? 'audio'
          : intent.actionKind === 'sticker' ? 'sticker'
            : intent.actionKind === 'image' || mediaKind === 'image' ? 'image'
              : mediaKind === 'video' ? 'video'
                : intent.actionKind === 'location' ? 'location'
                  : intent.actionKind === 'contact' ? 'contact'
                : intent.actionKind === 'document' ? 'document' : 'text',
        replyToId: intent.replyToMessageId,
        status: intent.state === 'read' ? 'read' : intent.state === 'delivered' ? 'delivered' : 'sent'
      });
      // #498: the structured payload rides the live response/SSE copy; the
      // persisted row keeps the type + summary (same contract as interactive).
      if (intent.actionKind === 'location' && intent.location) message.location = intent.location;
      if (intent.actionKind === 'contact' && intent.contact) message.contact = intent.contact;
      this.options.publish?.('new_message', message);
    }
    const caughtUp = message.status === 'delivered' || message.status === 'read'
      ? this.options.memoryStore.getSendLedger().advanceReceipt(intent.chatId, intent.nativeMessageId, message.status)
      : undefined;
    if (caughtUp) {
      this.observeReceipt(caughtUp, caughtUp.state === 'read' ? 'read' : 'delivered');
      this.notify(caughtUp);
    }
    const deliveredIntent = caughtUp ?? intent;
    this.recordDeliveredResponse(deliveredIntent, message);
    // Stickers carry no SentMediaMetadata (their bytes ride the staging
    // hook instead), so the fallback never builds one for them.
    const media = sentMedia ?? (message.mediaKind && message.mediaKind !== 'sticker' ? {
      mediaKind: message.mediaKind,
      mimetype: message.mediaMimetype ?? '',
      fileName: message.mediaFileName,
      sizeBytes: message.mediaSizeBytes ?? 0,
      durationSeconds: message.durationSeconds,
      waveformPresent: message.waveformPresent ?? false,
    } : undefined);
    return { intent: deliveredIntent, message, ...(media ? { media } : {}) };
  }

  private recordDeliveredResponse(intent: SendIntent, message: ChatMessage | undefined): void {
    if ((intent.state !== 'delivered' && intent.state !== 'read') ||
        (intent.actionKind !== 'text' && intent.actionKind !== 'voice' && intent.actionKind !== 'document') ||
        intent.sourceKind === 'team' || !message?.isFromMe) return;
    try {
      const kind = intent.sourceKind === 'ui' || intent.sourceKind === 'draft' ? 'human' : 'agent';
      this.options.memoryStore.recordFirstResponse(intent.chatId, message.timestamp, kind);
    } catch (error) {
      logEvent('warn', 'conversation_response_metric_failed', { error: describeError(error) });
    }
  }

  /** Metrics are advisory and must never change the persisted send result. */
  private observe(intent: SendIntent, record: (diagnostics: DiagnosticsCore) => void): void {
    const diagnostics = this.options.diagnostics;
    if (!diagnostics || intent.sourceKind === 'team') return;
    try {
      diagnostics.startTrace({ traceId: intent.id, conversationId: intent.chatId });
      record(diagnostics);
    } catch {
      // Intent and receipt persistence are authoritative even when telemetry fails.
    }
  }

  private observeCreated(intent: SendIntent): void {
    if (intent.state !== 'queued' || intent.attemptCount !== 0) return;
    this.observe(intent, diagnostics => {
      if (!diagnostics.getTrace(intent.id).some(event => event.stage === 'intent_created')) {
        diagnostics.recordStage({ traceId: intent.id, stage: 'intent_created' });
      }
    });
  }

  private observeStage(intent: SendIntent, stage: DiagnosticStage, outcome: DiagnosticOutcome): void {
    this.observe(intent, diagnostics => diagnostics.recordStage({ traceId: intent.id, stage, outcome }));
  }

  private observeReceipt(intent: SendIntent, state: ReceiptState): void {
    this.observe(intent, diagnostics => diagnostics.recordReceipt({ traceId: intent.id, state }));
  }

  private notify(intent: SendIntent): void {
    if (intent.sourceKind === 'team') return;
    this.options.publish?.('send_intent', {
      id: intent.id,
      sourceKind: intent.sourceKind,
      sourceId: intent.sourceId,
      chatId: intent.chatId,
      state: intent.state,
      nativeMessageId: intent.nativeMessageId,
      attemptCount: intent.attemptCount,
      updatedAt: intent.updatedAt
    });
  }
}
