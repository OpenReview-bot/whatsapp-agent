import type {
  ContactCardPayload,
  LiveLocationUpdate,
  LocationPayload,
} from './location-contact-message';
import type { PreparedMediaSend } from '../media/media-store';
import { oggOpusDurationSeconds } from '../media/ogg-opus';
import type { MemoryStore } from './memory-store';
import type { ChatMessage } from './types';
import type { SendAttempt, SendIntent, SendIntentState, SendTemplatePayload } from './send-ledger';
import { MessageSplitter } from './message-splitter';
import type { ResolvedLinkPreview } from '../agent/link-preview';
import type { MetaErrorExplanation } from '../transport/meta-error';
import { MetaCloudNotSentError, MetaCloudTransportError } from '../transport/meta-cloud-api';

/** Results, transport ports, limits and helpers shared by the send-intent service layers. */

/** #413: the classified Meta explanation a transport error carries, if any. */
export function metaExplanationOf(error: unknown): MetaErrorExplanation | undefined {
  return error instanceof MetaCloudTransportError || error instanceof MetaCloudNotSentError
    ? error.metaError
    : undefined;
}

export const draftSplitter = new MessageSplitter();
export const SENT_RESULT_STATES = new Set(['accepted', 'delivered', 'read']);
/** #211: how long a send waits when an opt-out record could not answer. */
export const CONSENT_UNKNOWN_RETRY_MS = 60_000;
/** #215: how far before the recorded attempt start a matching message still counts, for clock drift. */
export const RECONCILE_CLOCK_SKEW_MS = 5_000;

export type ReconcileVerdict =
  | { verdict: 'landed'; nativeMessageId: string; state: SendIntentState }
  | { verdict: 'unproven'; reason: 'no_evidence_source' | 'no_matching_message' }
  | { verdict: 'ambiguous'; matches: number }
  | { verdict: 'not_uncertain'; state?: SendIntentState };

/** #215: a retry refused because the evidence check did not leave the send unproven. */
export class ReconcileRefusal extends Error {
  constructor(readonly code: 'already_landed' | 'ambiguous_evidence', readonly evidence: ReconcileVerdict) {
    super(code === 'already_landed'
      ? 'The chat shows this message was delivered; it was reconciled and not resent'
      : 'More than one sent message matches; it was not resent');
    this.name = 'ReconcileRefusal';
  }
}
/** Later bubbles of a split draft carry `<draftId>:part-N-of-M`; the draft itself is the prefix. */
export const draftIdOf = (sourceId: string) => sourceId.replace(/:part-\d+-of-\d+$/, '');

export interface SendResult {
  intent: SendIntent;
  message?: ChatMessage;
  metaError?: MetaErrorExplanation;
  interactiveDelivery?: 'interactive' | 'text_fallback';
  /** #584: metadata of the media this send carried, when it carried any. */
  media?: SentMediaMetadata;
  /** #499: contacts the status branch resolved at network time (accepted status sends). */
  statusAudienceCount?: number;
  /** #497: poll delivery detail for accepted poll sends. */
  pollDelivery?: { deliveryMode: 'native'; pollMessageId?: string };
}

export interface SentMediaMetadata {
  mediaKind: 'voice' | 'audio' | 'image' | 'document' | 'video';
  mimetype: string;
  fileName?: string;
  sizeBytes: number;
  durationSeconds?: number;
  waveformPresent: boolean;
}

/** #499: fresh segment resolution for a status dispatch, at network time. */
export type StatusAudienceResolution =
  | { ok: true; jids: string[] }
  | { ok: false; reason: string };

/** #499: everything the transport needs for one status post. */
export interface StatusSendRequest {
  postId: string;
  kind: 'text' | 'image' | 'video';
  text: string;
  media?: PreparedImage;
  backgroundColor?: string;
  font?: number;
  statusJidList: string[];
}

/**
 * #499: the outbound-budget seam. Status posts classify as initiated
 * sends on the Baileys account; the runtime wires the #257 gate's
 * admission/record here so the check resolves at network time with the
 * audience and claim gate, and only a landed post is recorded.
 */
export interface StatusBudgetRequest {
  classification: 'initiated';
  accountId: string;
  postId: string;
  /** #497: present on poll sends — native delivery mode plus the durable poll id. */
  pollDelivery?: { deliveryMode: 'native'; pollMessageId?: string };
}

/** #497: structured refusal when no poll-capable transport is configured (Meta-only deployments). */
export class PollUnavailableError extends Error {
  readonly code = 'POLL_TRANSPORT_UNAVAILABLE';
  constructor(message = 'Native polls require the Baileys transport; Meta Cloud API has no poll message type') {
    super(message);
    this.name = 'PollUnavailableError';
  }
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

export type SendText = (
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

export type SendReaction = (chatId: string, targetMessageId: string, emoji: string) => Promise<{ messageId: string }>;

export type SendLocation = (
  chatId: string,
  payload: LocationPayload,
  options?: { replyToMessageId?: string }
) => Promise<{ messageId: string }>;

export type SendContact = (
  chatId: string,
  payload: ContactCardPayload,
  options?: { replyToMessageId?: string }
) => Promise<{ messageId: string }>;

/** #504: one sequenced owner live-location update on the wire (Baileys only). */
export type SendLiveLocation = (
  chatId: string,
  update: LiveLocationUpdate
) => Promise<{ messageId: string }>;

export type SendVoice = (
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

export type SendMediaFile = (
  chatId: string,
  prepared: PreparedMediaSend,
  options?: { caption?: string; replyToMessageId?: string }
) => Promise<{ messageId: string }>;

/** #464: product photo delivery — bytes are prepared (guarded fetch) before any WhatsApp call. */
export interface PreparedImage {
  bytes: Buffer | Uint8Array;
  mimetype: string;
}

export type SendImage = (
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

/** One claimed dispatch: its clock, ledger, intent and attempt, and what the send has done so far. */
export interface DispatchFlight {
  now: number;
  /** The caller's `now` advanced by the real time this dispatch has spent. */
  clockNow: () => number;
  ledger: ReturnType<MemoryStore['getSendLedger']>;
  intent: SendIntent;
  attempt: SendAttempt;
  /** True once a WhatsApp network call may have started; a later failure is then uncertain. */
  whatsappCallMayHaveStarted: boolean;
  sentMedia: SentMediaMetadata | undefined;
  statusAudienceCount: number | undefined;
  stagedMedia: Omit<StageSentMediaInput, 'chatId' | 'waMessageId'> | undefined;
}

/** Reads MAX_MESSAGES_PER_CHAT_PER_MINUTE (1-120); anything else keeps the default. */
export function outboundLimitsFromEnv(env: Record<string, string | undefined> = process.env): OutboundLimits {
  const raw = Number(env.MAX_MESSAGES_PER_CHAT_PER_MINUTE);
  const max = Number.isInteger(raw) && raw >= 1 && raw <= 120 ? raw : DEFAULT_OUTBOUND_LIMITS.maxPerChatPerMinute;
  return { ...DEFAULT_OUTBOUND_LIMITS, maxPerChatPerMinute: max };
}

export function normalizedOutboundText(intent: SendIntent): string | undefined {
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

export function normalizePreparedVoice(prepared: Buffer | Uint8Array | PreparedVoice): Required<Pick<PreparedVoice, 'bytes' | 'waveformPresent'>> & PreparedVoice {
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
