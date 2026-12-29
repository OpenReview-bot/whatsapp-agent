import { isRecord } from './sqlite-values';
import { createHash } from 'node:crypto';
import type { RecipientBinding } from '../identity/contact-directory';
import {
  isTeamTextInput,
  teamApprovalDigest,
  type TeamSendProvenance,
} from '../agent/team-coordinator/delivery';
import {
  validateInteractivePayload,
  type InteractivePayload,
  type InteractiveTap,
} from './interactive-message';
import { validateFlowSendPayload, type FlowSendPayload } from './meta-flow';
import { validatePollPayload, type PollPayload } from './poll-message';
import {
  validateContactCardPayload,
  validateLiveLocationUpdate,
  validateLocationPayload,
  type ContactCardPayload,
  type LiveLocationUpdate,
  type LocationPayload,
} from './location-contact-message';
import { checkOutboundUrl } from '../security/ssrf-guard';
import { isValidMediaDescriptor, type MediaDescriptor } from '../media/media-store';

/** Intent, attempt and event shapes, payload validators and row readers of the send ledger. */

/** #464: an image intent carries one public https URL; the bytes are fetched under the SSRF guard at dispatch. */
export function isValidImageMediaUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2048 && checkOutboundUrl(value, { allowPrivate: false }).ok;
}

export type SendIntentState = 'queued' | 'attempting' | 'accepted' | 'delivered' | 'read' | 'uncertain' | 'failed' | 'superseded';
/** States in which the transport has taken the message. */
export const SENT_STATES: ReadonlySet<SendIntentState> = new Set(['accepted', 'delivered', 'read']);
/** Where a draft's message stands: it may still go out, it went out, or it never will. */
export type DraftOutcome = 'waiting' | 'sent' | 'dropped';

/** Persisted SQLite state counts; values are authoritative across process restarts. */
export interface PersistedSendSummary {
  source: 'sqlite_send_ledger';
  totalIntents: number;
  states: Record<SendIntentState, number>;
  oldestUncertainAgeMs: number;
  /** #508: sampled vs actual reply-delay latency over measured replies. */
  replyDelay: { samples: number; avgSampledMs: number; avgActualMs: number };
}

/**
 * #508/#331: the durable pacing timeline of one autopilot reply, stored with
 * its first intent (or the single intent of a voice/interactive reply) so a
 * crash resume neither re-marks read nor re-waits accepted bubbles, and the
 * sampled delay survives restarts next to the latency it produced.
 */
export interface PacingRecord {
  v: 1;
  /** The owner's sampled delay for this turn (#508); 0 when only presence deferral applies. */
  sampledDelayMs: number;
  /** When the answered burst closed; the delay clock starts here. */
  burstCloseAt: number;
  /** burstCloseAt + sampledDelayMs: the first bubble is due by then. */
  deadlineAt: number;
  thinkMs: number;
  bubbles: Array<{ typingMs: number; gapMs: number }>;
  /** Set once the inbound was marked read (admission or reply time); resume skips re-marking. */
  readMarkedAt?: number;
  /** #496: how far past deadlineAt customer typing may hold composition; 0 disables deferral. */
  presenceCapMs: number;
  /** Presence deferral already spent on this reply, across restarts. */
  deferralUsedMs: number;
  /** burstCloseAt → first acceptance, recorded once the reply lands. */
  actualLatencyMs?: number;
}

export const isPacingInt = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** A SQL AVG over zero rows is NULL; the summary reports 0 instead. */
export const roundedAverage = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;

export const isPacingRecord = (value: unknown): value is PacingRecord => {
  if (!isRecord(value) || value.v !== 1) return false;
  return isPacingInt(value.sampledDelayMs, 0) && isPacingInt(value.burstCloseAt, 1) && isPacingInt(value.deadlineAt, 1) &&
    isPacingInt(value.thinkMs, 0) && isPacingInt(value.presenceCapMs, 0) && isPacingInt(value.deferralUsedMs, 0) &&
    (value.readMarkedAt === undefined || isPacingInt(value.readMarkedAt, 1)) &&
    (value.actualLatencyMs === undefined || isPacingInt(value.actualLatencyMs, 0)) &&
    Array.isArray(value.bubbles) && value.bubbles.length <= 32 &&
    value.bubbles.every((bubble: unknown) => isRecord(bubble) && isPacingInt(bubble.typingMs, 0) && isPacingInt(bubble.gapMs, 0));
};
export type SendActionKind = 'text' | 'voice' | 'template' | 'sticker' | 'reaction' | 'image' | 'interactive' | 'document' | 'status' | 'poll' | 'location' | 'contact' | 'live-location' | 'flow';
export const SEND_ACTION_KINDS: readonly SendActionKind[] = ['text', 'voice', 'template', 'sticker', 'reaction', 'image', 'interactive', 'document', 'status', 'poll', 'location', 'contact', 'live-location', 'flow'];

/** #499: the one chat a status intent may address. */
export const STATUS_BROADCAST_JID = 'status@broadcast';

export interface SendStatusPayload {
  kind: 'text' | 'image' | 'video';
  /** Public https media URL for image/video posts; text carries the caption. */
  mediaUrl?: string;
  /** Text-status presentation (Baileys): #RRGGBB background and font 0-5. */
  backgroundColor?: string;
  font?: number;
}

export function isValidStatusPayload(value: unknown): value is SendStatusPayload {
  if (!isRecord(value)) return false;
  if (value.kind !== 'text' && value.kind !== 'image' && value.kind !== 'video') return false;
  if (value.kind === 'text') {
    if (value.mediaUrl !== undefined) return false;
    if (value.backgroundColor !== undefined &&
        (typeof value.backgroundColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value.backgroundColor))) return false;
    if (value.font !== undefined &&
        (typeof value.font !== 'number' || !Number.isInteger(value.font) || value.font < 0 || value.font > 5)) return false;
    return true;
  }
  return isValidImageMediaUrl(value.mediaUrl) && value.backgroundColor === undefined && value.font === undefined;
}
export const isSendActionKind = (value: unknown): value is SendActionKind => SEND_ACTION_KINDS.some((kind) => kind === value);

/** #329: a reaction carries one emoji (no spaces, Meta's 32-unit limit) and the message it reacts to. */
export const isValidReaction = (text: string, targetMessageId: string | undefined): boolean =>
  text.length > 0 && text.length <= 32 && !/\s/.test(text) && Boolean(targetMessageId?.trim());

export interface SendTemplateComponent {
  type: 'header' | 'body';
  parameters: Array<{ type: 'text'; text: string }>;
}

export interface SendTemplatePayload {
  name: string;
  languageCode: string;
  components?: SendTemplateComponent[];
}

export interface SendTemplateEligibility {
  consentRef: string;
  optedInAtMs: number;
  sourceWorkflowId: string;
  relevanceVerifiedAtMs: number;
  quietHours: { from: number; to: number; timeZone: string };
}

export interface SendIntentInput {
  sourceKind: 'ui' | 'mcp' | 'autopilot' | 'draft' | 'team';
  sourceId: string;
  sourceRevision: number;
  parentIntentId?: string;
  actionKind: SendActionKind;
  chatId: string;
  text: string;
  stickerBase64?: string;
  /** #464: public https image URL for 'image' intents; text carries the caption. */
  mediaUrl?: string;
  /** #504: pre-fetched image bytes (canonical base64) for 'image' intents; mutually exclusive with mediaUrl. */
  imageBase64?: string;
  /**
   * #584: allowlisted media descriptor for 'document' intents and for
   * media-backed 'voice' intents (kind 'voice'); text carries the caption
   * or, for synthesized voice, the spoken text.
   */
  media?: MediaDescriptor;
  replyToMessageId?: string;
  /** Internal admission boundary for an automated reply batch. Not supplied by API handlers. */
  answeredIngress?: number;
  /**
   * #257: explicit outbound-budget class. Callers that know a send is
   * agent-initiated (broadcasts, proactive outreach) mark it so the budget
   * gate applies even when the send carries a reply anchor; absent, the
   * gate derives the class from the intent shape.
   */
  sendClass?: 'reply' | 'initiated';
  /**
   * #461: owner-configured transactional text (agenda reminders). The
   * customer booked and the owner enabled the channel, so the per-chat
   * autopilot-mode gate for conversational replies does not apply.
   */
  transactional?: boolean;
  simulatedDelayMs?: number;
  /**
   * #508: durable earliest dispatch instant (the reply-delay deadline minus
   * the first typing window). Stored as next_attempt_at, so the wait
   * survives restarts and the retry scanner drives it when due.
   */
  notBeforeAt?: number;
  /** #508/#331: the reply's durable pacing timeline; autopilot replies only. */
  pacing?: PacingRecord;
  /**
   * #464/#508: this intent (product media) may dispatch only after the named
   * intent was accepted; if that intent is withdrawn or fails, this one is
   * withdrawn too instead of arriving without its text.
   */
  afterIntentId?: string;
  policyRevision: number;
  expiresAt?: number;
  recipientBinding?: RecipientBinding;
  interactive?: InteractivePayload;
  /** #900: validated Meta WhatsApp Flow send payload for 'flow' intents. */
  flow?: FlowSendPayload;
  /** #499: status post shape for 'status' intents (chatId status@broadcast). */
  status?: SendStatusPayload;
  /** #497: native poll carried by a 'poll' intent; text holds the question. */
  poll?: PollPayload;
  /** #498: validated location carried by a 'location' intent; text holds its summary. */
  location?: LocationPayload;
  /** #498: validated contact card carried by a 'contact' intent; text holds its summary. */
  contact?: ContactCardPayload;
  /** #504: one sequenced live update carried by a 'live-location' intent; text holds its summary. */
  live?: LiveLocationUpdate;
  /**
   * #492: marks a text intent that carries a numbered interactive prompt
   * (Baileys fallback), so prompt lifecycle events survive retries/restarts.
   */
  interactiveFallback?: { kind: 'buttons' | 'list'; choiceCount: number };
  transportAccountId?: string;
  /** #459: composed prompt hash of the turn that produced this send, when model-written. */
  promptHash?: string;
  /** #459: prompt version ids pinned at that turn's start. */
  promptVersionIds?: string[];
  template?: SendTemplatePayload;
  templateEligibility?: SendTemplateEligibility;
  team?: TeamSendProvenance;
}

export interface SendInteractiveIntentInput extends SendIntentInput {
  sourceKind: 'ui';
  actionKind: 'interactive';
  recipientBinding: RecipientBinding;
  interactive: InteractivePayload;
  transportAccountId: string;
}

export interface InteractiveReplyInput {
  recipient: RecipientBinding;
  transportAccountId: string;
  nativePromptId: string;
  providerTimestamp: number;
  receivedAt: number;
  tap: InteractiveTap;
}

export interface SendTemplateIntentInput extends SendIntentInput {
  actionKind: 'template';
  template: SendTemplatePayload;
  templateEligibility: SendTemplateEligibility;
  expiresAt: number;
}

export interface SendIntent extends SendIntentInput {
  id: string;
  payloadHash: string;
  batchId?: string;
  batchOrdinal?: number;
  state: SendIntentState;
  nativeMessageId?: string;
  attemptCount: number;
  nextAttemptAt: number;
  leaseExpiresAt?: number;
  createdAt: number;
  updatedAt: number;
  /**
   * #452: set when retention emptied this terminal intent's payload (text,
   * sticker bytes, template parameters). The row, its hash and its delivery
   * state survive; only the content is gone.
   */
  payloadRedactedAt?: number;
}

export interface SendAttempt {
  id: string;
  intentId: string;
  leaseOwner: string;
  startedAt: number;
  networkStartedAt?: number;
  finishedAt?: number;
  outcome: 'attempting' | 'accepted' | 'pre_send_failed' | 'uncertain';
  failureCode?: string;
  traceId: string;
}

export interface SendEvent {
  id: string;
  intentId: string;
  fromState?: SendIntentState;
  toState: SendIntentState;
  reason: string;
  createdAt: number;
}

/** #210: how long a receipt with no matching intent waits for its acceptance. */
export const RECEIPT_BUFFER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export type BufferedReceiptStatus = 'delivered' | 'read' | 'failed';

export const RECEIPT_RANK: Partial<Record<SendIntentState, number>> = {
  accepted: 0,
  delivered: 1,
  read: 2
};

export class SendIntentConflictError extends Error {
  constructor() {
    super('Send intent conflict: the same source revision has a different payload');
    this.name = 'SendIntentConflictError';
  }
}

/** #459: reads a draft's stored prompt stamp for its send; malformed stamps yield no stamp, never a guess. */
export function draftPromptStamp(value: unknown): { hash: string; versionIds: string[] } | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = Object.fromEntries(Object.entries(parsed));
  if (typeof record.hash !== 'string' || !/^[0-9a-f]{64}$/.test(record.hash)) return undefined;
  if (!Array.isArray(record.layers)) return undefined;
  const versionIds: string[] = [];
  for (const layer of record.layers) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return undefined;
    const entry = Object.fromEntries(Object.entries(layer));
    if (typeof entry.versionId !== 'string' || !entry.versionId) return undefined;
    versionIds.push(entry.versionId);
  }
  return { hash: record.hash, versionIds };
}

export const MAX_TEMPLATE_TTL_MS = 60 * 60_000;
export const MAX_TEMPLATE_EVIDENCE_AGE_MS = 5 * 60_000;

export function validateTemplateIntent(input: SendIntentInput, now: number): void {
  const template = input.template;
  const eligibility = input.templateEligibility;
  if (!input.recipientBinding || !/^[0-9]{5,20}@s\.whatsapp\.net$/.test(input.chatId)) {
    throw new Error('Template requires a captured direct-phone recipient binding');
  }
  if (!template || typeof template.name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(template.name) ||
      typeof template.languageCode !== 'string' || !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(template.languageCode) ||
      (template.components !== undefined && (!Array.isArray(template.components) ||
        !template.components.every((part) => part &&
          (part.type === 'header' || part.type === 'body') &&
          Array.isArray(part.parameters) && part.parameters.every((param) =>
            param && param.type === 'text' && typeof param.text === 'string'))))) {
    throw new Error('Invalid approved template payload');
  }
  if (!eligibility || !eligibility.consentRef?.trim() || !eligibility.sourceWorkflowId?.trim() ||
      !Number.isSafeInteger(eligibility.optedInAtMs) || eligibility.optedInAtMs < 1 || eligibility.optedInAtMs > now ||
      !Number.isSafeInteger(eligibility.relevanceVerifiedAtMs) ||
      eligibility.relevanceVerifiedAtMs > now ||
      eligibility.relevanceVerifiedAtMs < now - MAX_TEMPLATE_EVIDENCE_AGE_MS ||
      typeof input.expiresAt !== 'number' || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
      input.expiresAt > now + MAX_TEMPLATE_TTL_MS) {
    throw new Error('Invalid or stale template eligibility evidence');
  }
  const quiet = eligibility.quietHours;
  if (!quiet || !Number.isInteger(quiet.from) || !Number.isInteger(quiet.to) ||
      quiet.from < 0 || quiet.from > 23 || quiet.to < 0 || quiet.to > 24 ||
      typeof quiet.timeZone !== 'string') {
    throw new Error('Invalid template quiet hours');
  }
  try { new Intl.DateTimeFormat('en-GB', { timeZone: quiet.timeZone }).format(now); }
  catch { throw new Error('Invalid template timezone'); }
}

export const payloadHash = (input: SendIntentInput): string => {
  if (input.sourceKind === 'team') {
    if (!isTeamTextInput(input)) throw new TypeError('Invalid team text intent');
    return teamApprovalDigest(input);
  }
  if (input.team !== undefined) throw new TypeError('Team provenance requires a team intent');
  const parts: unknown[] = [
    input.chatId, input.actionKind, input.text, input.replyToMessageId ?? null,
    input.policyRevision, input.parentIntentId ?? null
  ];
  // Preserve the hash of historical text/voice intents created before recipient binding.
  if (input.recipientBinding || input.actionKind === 'template') {
    parts.push(input.recipientBinding ?? null, input.template ?? null,
      input.templateEligibility ?? null, input.expiresAt ?? null);
  }
  if (input.actionKind === 'sticker') parts.push(input.stickerBase64);
  if (input.actionKind === 'image') parts.push(input.mediaUrl ?? null);
  // #504: bytes-carrying image intents hash their content digest; URL intents keep the historical hash shape.
  if (input.actionKind === 'image' && input.imageBase64) parts.push(createHash('sha256').update(input.imageBase64).digest('hex'));
  if (input.media) parts.push(input.media);
  if (input.actionKind === 'status') parts.push(input.status ?? null);
  if (input.actionKind === 'interactive') {
    const validated = validateInteractivePayload(input.interactive);
    parts.push(validated.ok ? validated.value : null, input.transportAccountId ?? null);
  }
  if (input.actionKind === 'flow') {
    const validated = validateFlowSendPayload(input.flow);
    parts.push(validated.ok ? validated.value : null, input.transportAccountId ?? null);
  }
  if (input.actionKind === 'poll') {
    const validated = validatePollPayload(input.poll);
    parts.push(validated.ok ? validated.value : null);
  }
  if (input.actionKind === 'location') {
    const validated = validateLocationPayload(input.location);
    parts.push(validated.ok ? validated.value : null);
  }
  if (input.actionKind === 'contact') {
    const validated = validateContactCardPayload(input.contact);
    parts.push(validated.ok ? validated.value : null);
  }
  if (input.actionKind === 'live-location') {
    const validated = validateLiveLocationUpdate(input.live);
    parts.push(validated.ok ? validated.value : null);
  }
  if (input.interactiveFallback) parts.push(input.interactiveFallback);
  if (input.sendClass) parts.push(input.sendClass);
  if (input.transactional) parts.push('transactional');
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
};



export function readRow(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Invalid send ledger row');
  return value;
}

export function readText(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`Invalid send ledger column ${column}`);
  return value;
}

export function readNumber(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new Error(`Invalid send ledger column ${column}`);
  return value;
}

export const isSendState = (value: unknown): value is SendIntentState => {
  return value === 'queued' || value === 'attempting' || value === 'accepted' ||
    value === 'delivered' || value === 'read' || value === 'uncertain' || value === 'failed' || value === 'superseded';
};

export function readState(value: unknown): SendIntentState {
  if (!isSendState(value)) throw new Error('Invalid send ledger state');
  return value;
}

export function isRecipientBinding(value: unknown): value is RecipientBinding {
  return isRecord(value) && typeof value.brandId === 'string' && typeof value.jid === 'string' &&
    typeof value.aliasId === 'string' && typeof value.rawContactId === 'string' &&
    typeof value.contactId === 'string' && typeof value.identityVersion === 'number';
}

export function isTemplateComponent(value: unknown): value is SendTemplateComponent {
  return isRecord(value) && (value.type === 'header' || value.type === 'body') &&
    Array.isArray(value.parameters) && value.parameters.every((param: unknown) =>
      isRecord(param) && param.type === 'text' && typeof param.text === 'string');
}

export function isInteractiveFallback(value: unknown): value is { kind: 'buttons' | 'list'; choiceCount: number } {
  return isRecord(value) && (value.kind === 'buttons' || value.kind === 'list') &&
    typeof value.choiceCount === 'number' && Number.isSafeInteger(value.choiceCount) &&
    value.choiceCount >= 1 && value.choiceCount <= 100;
}

export function isTemplate(value: unknown): value is SendTemplatePayload {
  return isRecord(value) && typeof value.name === 'string' && typeof value.languageCode === 'string' &&
    (value.components === undefined || (Array.isArray(value.components) && value.components.every(isTemplateComponent)));
}

/** #584: media rides 'document' intents (file kinds) and media-backed 'voice' intents only. */
export function mediaPayloadInvalid(actionKind: SendActionKind, media: unknown, redacted: boolean): boolean {
  if (redacted) return media !== undefined;
  if (actionKind === 'document') return !isValidMediaDescriptor(media) || media.kind === 'voice';
  if (actionKind === 'voice') return media !== undefined && (!isValidMediaDescriptor(media) || media.kind !== 'voice');
  return media !== undefined;
}

export function isTemplateEligibility(value: unknown): value is SendTemplateEligibility {
  return isRecord(value) && typeof value.consentRef === 'string' && typeof value.optedInAtMs === 'number' &&
    typeof value.sourceWorkflowId === 'string' && typeof value.relevanceVerifiedAtMs === 'number' &&
    isRecord(value.quietHours) && typeof value.quietHours.from === 'number' &&
    typeof value.quietHours.to === 'number' && typeof value.quietHours.timeZone === 'string';
}
