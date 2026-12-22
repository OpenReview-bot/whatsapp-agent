import { decodeImageBase64, decodeStickerBase64 } from '../agent/media-bounds';
import { isRecord } from './sqlite-values';
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import { MUTE_EVIDENCE_HORIZON_MS, isTransportClassFailureCode } from '../transport/mute-signal';
import type { RecipientBinding } from '../identity/contact-directory';
import { isTeamSendProvenance, isTeamTextInput, teamApprovalDigest,
  type TeamDeliveryVerifier, type TeamSendProvenance } from '../agent/team-coordinator/delivery';
import { resolveInteractiveTap, validateInteractivePayload, type InteractivePayload, type InteractiveSelection, type InteractiveTap } from './interactive-message';
import { validatePollPayload, type PollPayload } from './poll-message';
import {
  renderContactSummary, renderLiveLocationSummary, renderLocationSummary, validateContactCardPayload,
  validateLiveLocationUpdate, validateLocationPayload,
  type ContactCardPayload, type LiveLocationUpdate, type LocationPayload,
} from './location-contact-message';
import { checkOutboundUrl } from '../security/ssrf-guard';
import { isValidMediaDescriptor, type MediaDescriptor } from '../media/media-store';
import { DraftOutcomeStore, autoDecisionKey, computeEditRatio } from './draft-outcomes';
import { logEvent } from '../observability/safe-log';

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

const isPacingInt = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** A SQL AVG over zero rows is NULL; the summary reports 0 instead. */
const roundedAverage = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;

const isPacingRecord = (value: unknown): value is PacingRecord => {
  if (!isRecord(value) || value.v !== 1) return false;
  return isPacingInt(value.sampledDelayMs, 0) && isPacingInt(value.burstCloseAt, 1) && isPacingInt(value.deadlineAt, 1) &&
    isPacingInt(value.thinkMs, 0) && isPacingInt(value.presenceCapMs, 0) && isPacingInt(value.deferralUsedMs, 0) &&
    (value.readMarkedAt === undefined || isPacingInt(value.readMarkedAt, 1)) &&
    (value.actualLatencyMs === undefined || isPacingInt(value.actualLatencyMs, 0)) &&
    Array.isArray(value.bubbles) && value.bubbles.length <= 32 &&
    value.bubbles.every((bubble: unknown) => isRecord(bubble) && isPacingInt(bubble.typingMs, 0) && isPacingInt(bubble.gapMs, 0));
};
export type SendActionKind = 'text' | 'voice' | 'template' | 'sticker' | 'reaction' | 'image' | 'interactive' | 'document' | 'status' | 'poll' | 'location' | 'contact' | 'live-location';
const SEND_ACTION_KINDS: readonly SendActionKind[] = ['text', 'voice', 'template', 'sticker', 'reaction', 'image', 'interactive', 'document', 'status', 'poll', 'location', 'contact', 'live-location'];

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
const isSendActionKind = (value: unknown): value is SendActionKind => SEND_ACTION_KINDS.some((kind) => kind === value);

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

interface InteractiveReplyInput {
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
type BufferedReceiptStatus = 'delivered' | 'read' | 'failed';

const RECEIPT_RANK: Partial<Record<SendIntentState, number>> = {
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
function draftPromptStamp(value: unknown): { hash: string; versionIds: string[] } | undefined {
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

const MAX_TEMPLATE_TTL_MS = 60 * 60_000;
const MAX_TEMPLATE_EVIDENCE_AGE_MS = 5 * 60_000;

function validateTemplateIntent(input: SendIntentInput, now: number): void {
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

const payloadHash = (input: SendIntentInput): string => {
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



function readRow(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Invalid send ledger row');
  return value;
}

function readText(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`Invalid send ledger column ${column}`);
  return value;
}

function readNumber(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new Error(`Invalid send ledger column ${column}`);
  return value;
}

const isSendState = (value: unknown): value is SendIntentState => {
  return value === 'queued' || value === 'attempting' || value === 'accepted' ||
    value === 'delivered' || value === 'read' || value === 'uncertain' || value === 'failed' || value === 'superseded';
};

function readState(value: unknown): SendIntentState {
  if (!isSendState(value)) throw new Error('Invalid send ledger state');
  return value;
}

function isRecipientBinding(value: unknown): value is RecipientBinding {
  return isRecord(value) && typeof value.brandId === 'string' && typeof value.jid === 'string' &&
    typeof value.aliasId === 'string' && typeof value.rawContactId === 'string' &&
    typeof value.contactId === 'string' && typeof value.identityVersion === 'number';
}

function isTemplateComponent(value: unknown): value is SendTemplateComponent {
  return isRecord(value) && (value.type === 'header' || value.type === 'body') &&
    Array.isArray(value.parameters) && value.parameters.every((param: unknown) =>
      isRecord(param) && param.type === 'text' && typeof param.text === 'string');
}

function isInteractiveFallback(value: unknown): value is { kind: 'buttons' | 'list'; choiceCount: number } {
  return isRecord(value) && (value.kind === 'buttons' || value.kind === 'list') &&
    typeof value.choiceCount === 'number' && Number.isSafeInteger(value.choiceCount) &&
    value.choiceCount >= 1 && value.choiceCount <= 100;
}

function isTemplate(value: unknown): value is SendTemplatePayload {
  return isRecord(value) && typeof value.name === 'string' && typeof value.languageCode === 'string' &&
    (value.components === undefined || (Array.isArray(value.components) && value.components.every(isTemplateComponent)));
}

/** #584: media rides 'document' intents (file kinds) and media-backed 'voice' intents only. */
function mediaPayloadInvalid(actionKind: SendActionKind, media: unknown, redacted: boolean): boolean {
  if (redacted) return media !== undefined;
  if (actionKind === 'document') return !isValidMediaDescriptor(media) || media.kind === 'voice';
  if (actionKind === 'voice') return media !== undefined && (!isValidMediaDescriptor(media) || media.kind !== 'voice');
  return media !== undefined;
}

function isTemplateEligibility(value: unknown): value is SendTemplateEligibility {
  return isRecord(value) && typeof value.consentRef === 'string' && typeof value.optedInAtMs === 'number' &&
    typeof value.sourceWorkflowId === 'string' && typeof value.relevanceVerifiedAtMs === 'number' &&
    isRecord(value.quietHours) && typeof value.quietHours.from === 'number' &&
    typeof value.quietHours.to === 'number' && typeof value.quietHours.timeZone === 'string';
}

export class SendLedger {
  private readonly draftOutcomes: DraftOutcomeStore;

  constructor(private readonly db: Database) {
    this.draftOutcomes = new DraftOutcomeStore(db);
    runMigrations(db, 'memory.send_ledger', [
      { version: 1, name: 'baseline', up: () => this.createBaselineSchema() },
      { version: 2, name: 'interactive-consumption', up: () =>
        addColumnIfMissing(db, 'send_intents', 'interactive_consumed_at', 'interactive_consumed_at INTEGER') },
      // #210: receipts that arrive before the acceptance that names their native id wait here.
      { version: 3, name: 'receipt-buffer', up: () => db.run(`
        CREATE TABLE IF NOT EXISTS send_receipt_buffer (
          chat_id TEXT NOT NULL,
          native_message_id TEXT NOT NULL,
          status TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, native_message_id, status)
        )
      `) }
    ]);
  }

  /** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
  private createBaselineSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS send_intents (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        parent_intent_id TEXT,
        action_kind TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        policy_revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        native_message_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        UNIQUE(source_kind, source_id, source_revision, action_kind)
      )
    `);
    addColumnIfMissing(this.db, 'send_intents', 'parent_intent_id', 'parent_intent_id TEXT');
    addColumnIfMissing(this.db, 'send_intents', 'batch_id', 'batch_id TEXT');
    addColumnIfMissing(this.db, 'send_intents', 'batch_ordinal', 'batch_ordinal INTEGER');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_due ON send_intents(state, next_attempt_at)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_batch ON send_intents(batch_id, batch_ordinal)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_native ON send_intents(chat_id, native_message_id)');
    this.db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_send_intents_retry_parent ON send_intents(parent_intent_id) WHERE parent_intent_id IS NOT NULL');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_lease ON send_intents(state, lease_expires_at)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_intents_uncertain ON send_intents(state, updated_at)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS send_attempts (
        id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL REFERENCES send_intents(id),
        lease_owner TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        network_started_at INTEGER,
        finished_at INTEGER,
        outcome TEXT NOT NULL,
        failure_code TEXT,
        trace_id TEXT NOT NULL
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_attempts_intent ON send_attempts(intent_id, started_at)');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS send_intent_events (
        id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL REFERENCES send_intents(id),
        from_state TEXT,
        to_state TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_send_events_intent ON send_intent_events(intent_id, created_at)');
  }

  private atomic<T>(work: () => T, mode: 'immediate' | 'deferred' = 'immediate'): T {
    // The installed Bun declarations type both transaction variants as void.
    let result: { value: T } | undefined;
    this.db.transaction(() => { result = { value: work() }; })[mode]();
    if (!result) throw new Error('SQLite transaction callback did not run');
    return result.value;
  }

  private event(id: string, from: SendIntentState | undefined, to: SendIntentState, reason: string, at: number) {
    this.db.prepare(`
      INSERT INTO send_intent_events (id, intent_id, from_state, to_state, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), id, from ?? null, to, reason, at);
  }

  private rowToIntent(value: unknown): SendIntent {
    const row = readRow(value);
    const { source_kind: sourceKind, action_kind: actionKind } = row;
    if (sourceKind !== 'ui' && sourceKind !== 'mcp' && sourceKind !== 'autopilot' && sourceKind !== 'draft' && sourceKind !== 'team') {
      throw new Error('Invalid send intent source kind');
    }
    if (!isSendActionKind(actionKind)) throw new Error('Invalid send intent action kind');
    const data: unknown = JSON.parse(readText(row, 'payload_json'));
    if (!isRecord(data)) throw new Error('Invalid send intent payload');
    const { text, stickerBase64, mediaUrl, media, replyToMessageId, simulatedDelayMs, recipientBinding, template, templateEligibility, team, answeredIngress, interactive, interactiveFallback, transportAccountId, promptHash, promptVersionIds, pacing, afterIntentId, sendClass, status, poll, imageBase64, location, contact, live, transactional } = data;
    // #459: the prompt stamp is audit metadata; a malformed one invalidates the payload
    // rather than silently dropping the audit trail.
    const promptStampInvalid =
      (promptHash !== undefined && (typeof promptHash !== 'string' || !/^[0-9a-f]{64}$/.test(promptHash))) ||
      (promptVersionIds !== undefined && (!Array.isArray(promptVersionIds) || promptVersionIds.length > 8 ||
        !promptVersionIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128)));
    // #452: a retention-emptied terminal intent keeps its row, hash and state
    // but loses text/sticker/template content. The marker is the only thing
    // that relaxes payload validation, and only in the emptying direction:
    // a redacted sticker must have no bytes, a redacted reaction empty text.
    // An erased payload ({"erased":true}) has no text at all and still fails.
    const payloadRedactedAt = typeof data.retentionEmptiedAt === 'number' && Number.isFinite(data.retentionEmptiedAt)
      ? data.retentionEmptiedAt
      : undefined;
    const validatedInteractive = actionKind === 'interactive' && payloadRedactedAt === undefined
      ? validateInteractivePayload(interactive) : undefined;
    const invalidInteractive = actionKind === 'interactive'
      ? (sourceKind !== 'ui' || (payloadRedactedAt === undefined
        ? !validatedInteractive?.ok || validatedInteractive.value.body !== text || !isRecipientBinding(recipientBinding) ||
          typeof transportAccountId !== 'string' || !/^\d{5,20}$/.test(transportAccountId)
        : interactive !== undefined || transportAccountId !== undefined))
      : interactive !== undefined || transportAccountId !== undefined;
    const validatedPoll = actionKind === 'poll' && payloadRedactedAt === undefined
      ? validatePollPayload(poll) : undefined;
    const invalidPoll = actionKind === 'poll'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedPoll?.ok || validatedPoll.value.question !== text
        : poll !== undefined))
      : poll !== undefined;
    const validatedLocation = actionKind === 'location' && payloadRedactedAt === undefined
      ? validateLocationPayload(location) : undefined;
    const invalidLocation = actionKind === 'location'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedLocation?.ok || renderLocationSummary(validatedLocation.value) !== text
        : location !== undefined))
      : location !== undefined;
    const validatedContact = actionKind === 'contact' && payloadRedactedAt === undefined
      ? validateContactCardPayload(contact) : undefined;
    const invalidContact = actionKind === 'contact'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedContact?.ok || renderContactSummary(validatedContact.value) !== text
        : contact !== undefined))
      : contact !== undefined;
    const validatedLive = actionKind === 'live-location' && payloadRedactedAt === undefined
      ? validateLiveLocationUpdate(live) : undefined;
    const invalidLive = actionKind === 'live-location'
      ? (sourceKind === 'team' || sourceKind === 'autopilot' || sourceKind === 'draft' || (payloadRedactedAt === undefined
        ? !validatedLive?.ok || renderLiveLocationSummary(validatedLive.value) !== text
        : live !== undefined))
      : live !== undefined;
    const stickerInvalid = actionKind === 'sticker'
      ? sourceKind !== 'ui' || (payloadRedactedAt === undefined ? !decodeStickerBase64(stickerBase64) : stickerBase64 !== undefined)
      : stickerBase64 !== undefined;
    const reactionInvalid = actionKind === 'reaction' && payloadRedactedAt === undefined
      && (typeof text !== 'string' || !isValidReaction(text, typeof replyToMessageId === 'string' ? replyToMessageId : undefined));
    // #499: a status intent addresses status@broadcast only, carries a valid
    // status payload, and never a recipient binding (the audience resolves
    // fresh at dispatch; there is no single recipient to bind).
    const chatIdValue = row.chat_id;
    const statusInvalid = actionKind === 'status'
      ? chatIdValue !== STATUS_BROADCAST_JID || recipientBinding !== undefined ||
        (payloadRedactedAt === undefined
          ? !isValidStatusPayload(status) ||
            (status.kind === 'text' && (typeof text !== 'string' || !text.trim()))
          : status !== undefined)
      : status !== undefined;
    if (typeof text !== 'string' ||
        (stickerBase64 !== undefined && typeof stickerBase64 !== 'string') ||
        mediaPayloadInvalid(actionKind, media, payloadRedactedAt !== undefined) ||
        stickerInvalid || invalidInteractive || invalidPoll || invalidLocation || invalidContact || invalidLive ||
        reactionInvalid || statusInvalid ||
        (actionKind === 'image'
          ? (payloadRedactedAt === undefined
            ? !((isValidImageMediaUrl(mediaUrl) && imageBase64 === undefined) || (mediaUrl === undefined && decodeImageBase64(imageBase64) !== null))
            : mediaUrl !== undefined || imageBase64 !== undefined)
          : mediaUrl !== undefined || imageBase64 !== undefined) ||
        (answeredIngress !== undefined && (sourceKind !== 'autopilot' ||
          (actionKind !== 'text' && actionKind !== 'voice' && actionKind !== 'image' && actionKind !== 'interactive') ||
          typeof answeredIngress !== 'number' || !Number.isSafeInteger(answeredIngress) || answeredIngress < 1)) ||
        (pacing !== undefined && (sourceKind !== 'autopilot' || !isPacingRecord(pacing))) ||
        (afterIntentId !== undefined && (sourceKind !== 'autopilot' ||
          typeof afterIntentId !== 'string' || afterIntentId.length === 0 || afterIntentId.length > 120)) ||
        (transactional !== undefined && (transactional !== true || sourceKind !== 'autopilot' || actionKind !== 'text')) ||
        (replyToMessageId !== undefined && typeof replyToMessageId !== 'string') ||
        (simulatedDelayMs !== undefined && typeof simulatedDelayMs !== 'number') ||
        (recipientBinding !== undefined && !isRecipientBinding(recipientBinding)) ||
        (interactiveFallback !== undefined && (actionKind !== 'text' || !isInteractiveFallback(interactiveFallback))) ||
        promptStampInvalid ||
        (sendClass !== undefined && sendClass !== 'reply' && sendClass !== 'initiated') ||
        (template !== undefined && !isTemplate(template)) ||
        (templateEligibility !== undefined && !isTemplateEligibility(templateEligibility)) ||
        (sourceKind === 'team' ? !isTeamSendProvenance(team) : team !== undefined)) {
      throw new Error('Invalid send intent payload');
    }
    const intent: SendIntent = {
      id: readText(row, 'id'),
      sourceKind,
      sourceId: readText(row, 'source_id'),
      sourceRevision: readNumber(row, 'source_revision'),
      parentIntentId: row.parent_intent_id === null ? undefined : readText(row, 'parent_intent_id'),
      batchId: row.batch_id === null ? undefined : readText(row, 'batch_id'),
      batchOrdinal: row.batch_ordinal === null ? undefined : readNumber(row, 'batch_ordinal'),
      actionKind,
      chatId: readText(row, 'chat_id'),
      text, stickerBase64, mediaUrl: typeof mediaUrl === 'string' ? mediaUrl : undefined,
      imageBase64: typeof imageBase64 === 'string' ? imageBase64 : undefined,
      ...(isValidMediaDescriptor(media) ? { media } : {}),
      replyToMessageId, simulatedDelayMs, recipientBinding, template, templateEligibility,
      ...(validatedInteractive?.ok && typeof transportAccountId === 'string'
        ? { interactive: validatedInteractive.value, transportAccountId } : {}),
      ...(validatedPoll?.ok ? { poll: validatedPoll.value } : {}),
      ...(validatedLocation?.ok ? { location: validatedLocation.value } : {}),
      ...(validatedContact?.ok ? { contact: validatedContact.value } : {}),
      ...(validatedLive?.ok ? { live: validatedLive.value } : {}),
      ...(isInteractiveFallback(interactiveFallback) ? { interactiveFallback } : {}),
      ...(sendClass === 'reply' || sendClass === 'initiated' ? { sendClass } : {}),
      ...(isValidStatusPayload(status) ? { status } : {}),
      ...(typeof answeredIngress === 'number' ? { answeredIngress } : {}),
      ...(isPacingRecord(pacing) ? { pacing } : {}),
      ...(typeof afterIntentId === 'string' ? { afterIntentId } : {}),
      ...(transactional === true ? { transactional } : {}),
      ...(isTeamSendProvenance(team) ? { team } : {}),
      ...(typeof promptHash === 'string' ? { promptHash } : {}),
      ...(Array.isArray(promptVersionIds) ? { promptVersionIds: promptVersionIds.filter((id): id is string => typeof id === 'string') } : {}),
      policyRevision: readNumber(row, 'policy_revision'),
      expiresAt: row.expires_at === null ? undefined : readNumber(row, 'expires_at'),
      payloadHash: readText(row, 'payload_hash'),
      state: readState(row.state),
      nativeMessageId: row.native_message_id === null ? undefined : readText(row, 'native_message_id'),
      attemptCount: readNumber(row, 'attempt_count'),
      nextAttemptAt: readNumber(row, 'next_attempt_at'),
      leaseExpiresAt: row.lease_expires_at === null ? undefined : readNumber(row, 'lease_expires_at'),
      createdAt: readNumber(row, 'created_at'),
      updatedAt: readNumber(row, 'updated_at'),
      ...(payloadRedactedAt === undefined ? {} : { payloadRedactedAt })
    };
    if (sourceKind === 'team' && (!isTeamTextInput(intent) || teamApprovalDigest(intent) !== intent.payloadHash)) {
      throw new Error('Invalid persisted team intent');
    }
    return intent;
  }

  getIntent(id: string): SendIntent | undefined {
    const row = this.db.prepare('SELECT * FROM send_intents WHERE id = ? LIMIT 1').get(id);
    return row ? this.rowToIntent(row) : undefined;
  }

  /**
   * Consume only a currently bound, accepted native prompt. Caller supplies the
   * current verified recipient from signed ingress, never a user-provided binding.
   */
  consumeInteractiveReply(
    input: InteractiveReplyInput,
    record?: (selection: InteractiveSelection) => void,
    /**
     * #492: observes the resolved selection once a prompt candidate was
     * found — matched (after the claim + record persist) or rejected with
     * its resolver status (stale/expired/unknown). Binding mismatches and
     * malformed inputs never reach it.
     */
    onSelection?: (selection: InteractiveSelection) => void,
  ): InteractiveSelection | undefined {
    const { recipient, nativePromptId, transportAccountId, providerTimestamp, receivedAt, tap } = input;
    if (!nativePromptId || !/^\d{5,20}$/.test(transportAccountId) ||
        !Number.isSafeInteger(providerTimestamp) || !Number.isSafeInteger(receivedAt) ||
        providerTimestamp <= 0 || providerTimestamp > receivedAt) return undefined;
    return this.atomic(() => {
      const candidates = this.db.prepare(`
        SELECT i.*, (SELECT MIN(a.finished_at) FROM send_attempts a WHERE a.intent_id=i.id
          AND a.outcome='accepted' AND a.network_started_at IS NOT NULL
          AND a.finished_at >= a.network_started_at) AS accepted_at
        FROM send_intents i
        WHERE i.chat_id=? AND i.action_kind='interactive'
          AND i.state IN ('accepted', 'delivered', 'read')
          AND json_extract(i.payload_json,'$.transportAccountId')=?
          AND json_extract(i.payload_json,'$.recipientBinding.brandId')=?
          AND i.native_message_id=?
        LIMIT 2
      `).all(recipient.jid, transportAccountId, recipient.brandId, nativePromptId).map(readRow);
      const row = candidates[0];
      if (!row || candidates.length !== 1) return undefined;
      if (row.interactive_consumed_at !== null) {
        // The prompt already produced its one deterministic intent.
        onSelection?.({
          status: 'stale_prompt', tapKind: tap.tapKind, selectedId: tap.selectedId,
          selectedTitle: tap.selectedTitle, promptMessageId: nativePromptId,
          promptIntentId: readText(row, 'id'),
        });
        return undefined;
      }
      const intent = this.rowToIntent(row);
      const bound = intent.recipientBinding;
      const acceptedAt = row.accepted_at;
      if (!bound || !intent.interactive || bound.jid !== recipient.jid || bound.aliasId !== recipient.aliasId ||
          bound.contactId !== recipient.contactId || bound.rawContactId !== recipient.rawContactId ||
          bound.identityVersion !== recipient.identityVersion || typeof acceptedAt !== 'number' ||
          providerTimestamp < Math.floor(acceptedAt / 1000) * 1000) return undefined;
      const newer = this.db.prepare(`
        SELECT 1 FROM send_intents i JOIN send_attempts a ON a.intent_id=i.id
        WHERE i.chat_id=? AND i.id<>? AND i.action_kind='interactive'
          AND i.state IN ('accepted','delivered','read') AND i.native_message_id IS NOT NULL
          AND json_extract(i.payload_json,'$.transportAccountId')=?
          AND json_extract(i.payload_json,'$.recipientBinding.brandId')=?
          AND a.outcome='accepted' AND a.network_started_at IS NOT NULL AND a.finished_at >= ?
        LIMIT 1
      `).get(recipient.jid, intent.id, transportAccountId, recipient.brandId, acceptedAt);
      if (newer) {
        onSelection?.({
          status: 'stale_prompt', tapKind: tap.tapKind, selectedId: tap.selectedId,
          selectedTitle: tap.selectedTitle, promptMessageId: nativePromptId,
          promptIntentId: intent.id,
        });
        return undefined;
      }
      const selection = resolveInteractiveTap({
        tap, prompt: { intentId: intent.id, nativeMessageId: nativePromptId, payload: intent.interactive,
          sentAtMs: acceptedAt, isLatest: true }, contextMessageId: nativePromptId, nowMs: receivedAt
      });
      if (selection.status !== 'matched') {
        onSelection?.(selection);
        return undefined;
      }
      const claim = this.db.prepare('UPDATE send_intents SET interactive_consumed_at=? WHERE id=? AND interactive_consumed_at IS NULL')
        .run(receivedAt, intent.id);
      if (claim.changes !== 1) return undefined;
      record?.(selection);
      onSelection?.(selection);
      return selection;
    });
  }

  /**
   * #622: recent moderator/operator share sends for the settings audit. The
   * configured source id rides in the intent source id (`…:share:<id>…`);
   * rows carry metadata only, never coordinates or card fields.
   */
  listShareSends(limit = 50): Array<{
    intentId: string; kind: 'location' | 'contact'; sourceId: string;
    chatId: string; state: string; createdAt: number;
  }> {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = this.db.prepare(`
      SELECT id, action_kind, source_id, chat_id, state, created_at FROM send_intents
      WHERE action_kind IN ('location', 'contact') AND source_id LIKE '%:share:%'
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(bounded).map(readRow);
    return rows.map((row) => {
      const sourceId = readText(row, 'source_id');
      const marker = sourceId.indexOf(':share:');
      const tail = marker === -1 ? '' : sourceId.slice(marker + ':share:'.length);
      return {
        intentId: readText(row, 'id'),
        kind: row.action_kind === 'contact' ? 'contact' as const : 'location' as const,
        sourceId: tail.split(':')[0] ?? '',
        chatId: readText(row, 'chat_id'),
        state: readText(row, 'state'),
        createdAt: readNumber(row, 'created_at'),
      };
    });
  }

  /**
   * #622: atomically claims a pending share draft and creates its location/
   * contact intent (source id = draft id) plus the accompanying text intent
   * when the owner kept one. Mirrors approveDraft's claim semantics.
   */
  approveShareDraft(
    draftId: string,
    share: {
      actionKind: 'location' | 'contact';
      location?: LocationPayload;
      contact?: ContactCardPayload;
      summaryText: string;
      accompanyingText?: string;
    },
    policyRevision: number, now = Date.now(), recipientBinding?: RecipientBinding,
  ): { created: boolean; intent?: SendIntent; intents?: SendIntent[] } {
    return this.atomic(() => {
      const result = this.db.prepare('SELECT id, chat_id, incoming_message_id, status, expires_at FROM drafts WHERE id=?').get(draftId);
      if (result === null) return { created: false };
      const row = readRow(result);
      const expiresAt = row.expires_at;
      if (readText(row, 'status') === 'pending' && typeof expiresAt === 'number' && expiresAt <= now) {
        this.db.prepare(`UPDATE drafts SET status='expired' WHERE id=? AND status='pending'`).run(draftId);
        return { created: false };
      }
      const identity: SendIntentInput = {
        sourceKind: 'draft', sourceId: draftId, sourceRevision: 1,
        actionKind: share.actionKind, chatId: readText(row, 'chat_id'),
        text: share.summaryText, replyToMessageId: readText(row, 'incoming_message_id'), policyRevision,
        recipientBinding,
        ...(share.location ? { location: share.location } : {}),
        ...(share.contact ? { contact: share.contact } : {}),
      };
      if (readText(row, 'status') !== 'pending') {
        return { created: false, intent: this.getBySource(identity) };
      }
      const updated = this.db.prepare(`
        UPDATE drafts SET status='approved' WHERE id=? AND status='pending'
      `).run(draftId);
      if (updated.changes !== 1) return { created: false, intent: this.getBySource(identity) };
      const accompanying = share.accompanyingText?.trim();
      if (!accompanying) {
        const intent = this.insertIntent(identity, now);
        return { created: true, intent, intents: [intent] };
      }
      const batchId = randomUUID();
      const shareIntent = this.insertIntent(identity, now, { batchId, batchOrdinal: 0 });
      const textIntent = this.insertIntent({
        sourceKind: 'draft', sourceId: `${draftId}:share-text`, sourceRevision: 1,
        actionKind: 'text', chatId: identity.chatId, text: accompanying, policyRevision, recipientBinding,
      }, now, { batchId, batchOrdinal: 1 });
      return { created: true, intent: shareIntent, intents: [shareIntent, textIntent] };
    });
  }

  getBySource(input: Pick<SendIntentInput, 'sourceKind' | 'sourceId' | 'sourceRevision' | 'actionKind'>): SendIntent | undefined {
    const row = this.db.prepare(`
      SELECT * FROM send_intents WHERE source_kind=? AND source_id=? AND source_revision=? AND action_kind=? LIMIT 1
    `).get(input.sourceKind, input.sourceId, input.sourceRevision, input.actionKind);
    return row ? this.rowToIntent(row) : undefined;
  }

  private insertIntent(input: SendIntentInput, now: number, batch?: { batchId: string; batchOrdinal: number }): SendIntent {
    const existing = this.getBySource(input);
    if (existing) {
      if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
      return existing;
    }
    const validJid = /^[0-9A-Za-z._:-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(input.chatId)
      || input.chatId === STATUS_BROADCAST_JID;
    // Captions may be empty (image, document, media-backed voice, media status posts);
    // every other kind needs its text.
    const textOptional = input.actionKind === 'template' || input.actionKind === 'image' ||
      input.actionKind === 'document' || (input.actionKind === 'voice' && input.media !== undefined) ||
      (input.actionKind === 'status' && input.status?.kind !== 'text');
    if (!input.sourceId.trim() || (!textOptional && !input.text.trim()) || !validJid) {
      throw new Error('Invalid send intent identity, recipient, or text');
    }
    if (mediaPayloadInvalid(input.actionKind, input.media, false)) {
      throw new Error('Invalid media intent payload');
    }
    if (input.actionKind === 'status'
      ? input.chatId !== STATUS_BROADCAST_JID || !isValidStatusPayload(input.status) || input.recipientBinding !== undefined
      : input.status !== undefined || input.chatId === STATUS_BROADCAST_JID) {
      throw new Error('Invalid status intent payload');
    }
    if (!isSendActionKind(input.actionKind)) throw new Error('Unsupported send action');
    if (input.actionKind === 'reaction' && !isValidReaction(input.text, input.replyToMessageId)) {
      throw new Error('Invalid reaction intent payload');
    }
    if (input.actionKind === 'sticker' ? (input.sourceKind !== 'ui' || !decodeStickerBase64(input.stickerBase64)) : input.stickerBase64 !== undefined) {
      throw new Error('Invalid sticker intent payload');
    }
    if (input.actionKind === 'image'
      ? !((isValidImageMediaUrl(input.mediaUrl) && input.imageBase64 === undefined)
        || (input.mediaUrl === undefined && decodeImageBase64(input.imageBase64) !== null))
      : input.mediaUrl !== undefined || input.imageBase64 !== undefined) {
      throw new Error('Invalid image intent payload');
    }
    if (input.recipientBinding && (input.recipientBinding.jid !== input.chatId ||
        !input.recipientBinding.brandId || !input.recipientBinding.contactId ||
        !input.recipientBinding.aliasId || !Number.isSafeInteger(input.recipientBinding.identityVersion) ||
        input.recipientBinding.identityVersion < 1)) throw new Error('Invalid recipient binding');
    if (input.actionKind === 'template') {
      validateTemplateIntent(input, now);
    } else if (input.template || input.templateEligibility) {
      throw new Error('Template data requires a template intent');
    }
    const interactiveResult = input.actionKind === 'interactive' ? validateInteractivePayload(input.interactive) : undefined;
    if (input.actionKind === 'interactive') {
      if (input.sourceKind !== 'ui' || !input.recipientBinding || !/^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId) ||
          !interactiveResult?.ok || interactiveResult.value.body !== input.text ||
          typeof input.transportAccountId !== 'string' || !/^\d{5,20}$/.test(input.transportAccountId)) {
        throw new Error('Interactive prompt requires a verified direct recipient, provider account and validated UI payload');
      }
    } else if (input.interactive !== undefined || input.transportAccountId !== undefined) {
      throw new Error('Interactive data requires an interactive intent');
    }
    const pollResult = input.actionKind === 'poll' ? validatePollPayload(input.poll) : undefined;
    if (input.actionKind === 'poll') {
      if (input.sourceKind === 'team' || !pollResult?.ok || pollResult.value.question !== input.text ||
          !/^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId) && !/^[0-9A-Za-z._:-]+@g\.us$/.test(input.chatId)) {
        throw new Error('Poll requires a validated payload and a direct or group chat');
      }
    } else if (input.poll !== undefined) {
      throw new Error('Poll data requires a poll intent');
    }
    const locationResult = input.actionKind === 'location' ? validateLocationPayload(input.location) : undefined;
    if (input.actionKind === 'location') {
      if (input.sourceKind === 'team' || !locationResult?.ok ||
          renderLocationSummary(locationResult.value) !== input.text) {
        throw new Error('Location intent requires a validated location payload and its summary text');
      }
    } else if (input.location !== undefined) {
      throw new Error('Location data requires a location intent');
    }
    const contactResult = input.actionKind === 'contact' ? validateContactCardPayload(input.contact) : undefined;
    if (input.actionKind === 'contact') {
      if (input.sourceKind === 'team' || !contactResult?.ok ||
          renderContactSummary(contactResult.value) !== input.text) {
        throw new Error('Contact intent requires a validated contact card and its summary text');
      }
    } else if (input.contact !== undefined) {
      throw new Error('Contact data requires a contact intent');
    }
    const liveResult = input.actionKind === 'live-location' ? validateLiveLocationUpdate(input.live) : undefined;
    if (input.actionKind === 'live-location') {
      // A live share broadcasts the owner's own position: only an owner
      // surface (dashboard UI, MCP) may start one — never autopilot,
      // a draft approval, or a team send.
      if (input.sourceKind !== 'ui' && input.sourceKind !== 'mcp') {
        throw new Error('Live-location sends are owner-initiated only');
      }
      if (!liveResult?.ok || renderLiveLocationSummary(liveResult.value) !== input.text) {
        throw new Error('Live-location intent requires a validated live update and its summary text');
      }
    } else if (input.live !== undefined) {
      throw new Error('Live-location data requires a live-location intent');
    }
    if (input.interactiveFallback !== undefined &&
        (input.actionKind !== 'text' || !isInteractiveFallback(input.interactiveFallback))) {
      throw new Error('Interactive fallback marker requires a text intent with a valid prompt shape');
    }
    if (input.notBeforeAt !== undefined &&
        (input.sourceKind !== 'autopilot' || !Number.isSafeInteger(input.notBeforeAt) || input.notBeforeAt < 0)) {
      throw new Error('A durable not-before instant requires an autopilot intent');
    }
    if (input.pacing !== undefined && (input.sourceKind !== 'autopilot' || !isPacingRecord(input.pacing))) {
      throw new Error('A pacing record requires an autopilot intent with a valid timeline');
    }
    if (input.afterIntentId !== undefined &&
        (input.sourceKind !== 'autopilot' || !input.afterIntentId.trim() || input.afterIntentId.length > 120)) {
      throw new Error('A chained intent requires an autopilot intent and a predecessor id');
    }
    if (input.sendClass !== undefined && input.sendClass !== 'reply' && input.sendClass !== 'initiated') {
      throw new Error('Invalid outbound send class');
    }
    if (input.transactional && (input.sourceKind !== 'autopilot' || input.actionKind !== 'text')) {
      throw new Error('Transactional marker requires an autopilot text intent');
    }
    if (!Number.isSafeInteger(input.sourceRevision) || !Number.isSafeInteger(input.policyRevision)) {
      throw new Error('Invalid send intent revision');
    }
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO send_intents (
        id, source_kind, source_id, source_revision, parent_intent_id, action_kind, chat_id,
        payload_hash, payload_json, policy_revision, state, next_attempt_at,
        created_at, updated_at, expires_at, batch_id, batch_ordinal
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.sourceKind, input.sourceId, input.sourceRevision, input.parentIntentId ?? null, input.actionKind,
      input.chatId, payloadHash(input),
      JSON.stringify({
        text: input.text, stickerBase64: input.stickerBase64, mediaUrl: input.mediaUrl, imageBase64: input.imageBase64, media: input.media, replyToMessageId: input.replyToMessageId,
        simulatedDelayMs: input.simulatedDelayMs,
        answeredIngress: input.answeredIngress,
        ...(input.pacing ? { pacing: input.pacing } : {}),
        ...(input.afterIntentId ? { afterIntentId: input.afterIntentId } : {}),
        ...(input.transactional ? { transactional: true } : {}),
        recipientBinding: input.recipientBinding,
        ...(interactiveResult?.ok ? { interactive: interactiveResult.value, transportAccountId: input.transportAccountId } : {}),
        ...(input.actionKind === 'status' ? { status: input.status } : {}),
        ...(pollResult?.ok ? { poll: pollResult.value } : {}),
        ...(locationResult?.ok ? { location: locationResult.value } : {}),
        ...(contactResult?.ok ? { contact: contactResult.value } : {}),
        ...(liveResult?.ok ? { live: liveResult.value } : {}),
        ...(input.interactiveFallback ? { interactiveFallback: input.interactiveFallback } : {}),
        ...(input.promptHash ? { promptHash: input.promptHash } : {}),
        ...(input.promptVersionIds ? { promptVersionIds: input.promptVersionIds } : {}),
        ...(input.sendClass ? { sendClass: input.sendClass } : {}),
        template: input.template,
        templateEligibility: input.templateEligibility,
        team: input.team
      }),
      input.policyRevision, input.notBeforeAt ?? 0, now, now, input.expiresAt ?? null, batch?.batchId ?? null, batch?.batchOrdinal ?? null
    );
    this.event(id, undefined, 'queued', 'intent_created', now);
    const created = this.getIntent(id);
    if (!created) throw new Error(`Failed to load created send intent ${id}`);
    return created;
  }

  createIntent(input: SendIntentInput, now = Date.now()): SendIntent {
    return this.createIntentWithStatus(input, now).intent;
  }

  /** Reports genuine first insertion inside the same SQLite transaction as idempotency. */
  createIntentWithStatus(input: SendIntentInput, now = Date.now()): { intent: SendIntent; created: boolean } {
    return this.atomic(() => {
      const existing = this.getBySource(input);
      if (existing) {
        if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
        return { intent: existing, created: false };
      }
      return { intent: this.insertIntent(input, now), created: true };
    });
  }

  createRetryIntent(input: SendIntentInput, now = Date.now()): SendIntent {
    return this.createRetryIntentWithStatus(input, now).intent;
  }

  createRetryIntentWithStatus(input: SendIntentInput, now = Date.now()): { intent: SendIntent; created: boolean } {
    const parentIntentId = input.parentIntentId;
    if (!parentIntentId) throw new Error('Retry must reference its original send intent');
    return this.atomic(() => {
      const parent = this.getIntent(parentIntentId);
      if (!parent || parent.state !== 'uncertain') throw new Error('Retry parent is not uncertain');
      if (parent.sourceKind === 'team' || input.sourceKind === 'team') {
        throw new Error('Ambiguous team intent cannot be manually replayed');
      }
      const existing = this.db.prepare('SELECT * FROM send_intents WHERE parent_intent_id=? LIMIT 1')
        .get(parentIntentId);
      if (existing) return { intent: this.rowToIntent(existing), created: false };
      return { intent: this.insertIntent(input, now), created: true };
    });
  }

  /**
   * WA-015: every part of a multipart reply commits in one transaction before the first
   * part dispatches, so a crash mid-reply never leaves later parts without durable identity.
   * Idempotent per part: a crash between commit and dispatch replays to the same intents.
   */
  createTextBatch(inputs: SendIntentInput[], now = Date.now()): Array<{ intent: SendIntent; created: boolean }> {
    if (!inputs.length) throw new Error('A reply batch requires at least one part');
    if (inputs.some((input) => input.actionKind !== 'text' || input.sourceKind === 'team')) {
      throw new Error('Reply batches carry text parts only');
    }
    return this.atomic(() => {
      // Resolve idempotency for every part before inserting anything: a conflicting
      // part must fail the whole batch, not half of it.
      const resolved = inputs.map((input) => {
        const existing = this.getBySource(input);
        if (existing) {
          if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
          return { intent: existing, created: false };
        }
        return undefined;
      });
      const batchId = resolved.find((item) => item?.intent.batchId)?.intent.batchId ?? randomUUID();
      return inputs.map((input, ordinal) =>
        resolved[ordinal] ?? { intent: this.insertIntent(input, now, { batchId, batchOrdinal: ordinal }), created: true }
      );
    });
  }

  /** The durable first bubble anchors the inbound message answered by this batch. */
  batchFirst(id: string): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.batchId) return undefined;
    const row = this.db.prepare('SELECT * FROM send_intents WHERE batch_id=? AND batch_ordinal=0 LIMIT 1')
      .get(intent.batchId);
    return row ? this.rowToIntent(row) : undefined;
  }

  supersedePreparing(id: string, attemptId: string, now = Date.now(), reason = 'superseded_by_newer_inbound'): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'superseded', 'pre_send_failed', reason, now);
  }

  /**
   * #495: withdraw every queued intent whose answered message was edited
   * or deleted. An intent answers its replyToMessageId, or its batch's
   * first bubble's. Only queued intents can be withdrawn — nothing
   * already on the wire is ever claimed to have been stopped.
   */
  supersedeQueuedForAnsweredMessage(chatId: string, messageIds: readonly string[], reason: string, now = Date.now()): SendIntent[] {
    const answered = new Set(messageIds);
    const rows = this.db.prepare(
      "SELECT * FROM send_intents WHERE chat_id=? AND state='queued' ORDER BY created_at ASC, batch_ordinal ASC"
    ).all(chatId);
    const superseded: SendIntent[] = [];
    for (const row of rows) {
      const intent = this.rowToIntent(row);
      const answeredId = intent.replyToMessageId ?? this.batchFirst(intent.id)?.replyToMessageId;
      if (!answeredId || !answered.has(answeredId)) continue;
      const stopped = this.supersede(intent.id, reason, now);
      if (stopped) superseded.push(stopped);
    }
    return superseded;
  }

  /**
   * #624: every intent recorded against an answered message (any state,
   * any source), newest 200 in the chat. The correction policy filters to
   * agent-written replies the customer has received.
   */
  intentsForAnsweredMessage(chatId: string, messageId: string): SendIntent[] {
    const rows = this.db.prepare(
      'SELECT * FROM send_intents WHERE chat_id=? ORDER BY created_at DESC LIMIT 200'
    ).all(chatId);
    const matched: SendIntent[] = [];
    for (const row of rows) {
      const intent = this.rowToIntent(row);
      const answeredId = intent.replyToMessageId ?? this.batchFirst(intent.id)?.replyToMessageId;
      if (answeredId === messageId) matched.push(intent);
    }
    return matched;
  }

  /** WA-015: the batch part that must finish before this one may dispatch. */
  batchPredecessor(id: string): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.batchId || intent.batchOrdinal === undefined || intent.batchOrdinal === 0) return undefined;
    const row = this.db.prepare('SELECT * FROM send_intents WHERE batch_id=? AND batch_ordinal=? LIMIT 1')
      .get(intent.batchId, intent.batchOrdinal - 1);
    return row ? this.rowToIntent(row) : undefined;
  }

  /**
   * #332: a bubble the customer's next message made pointless. Only a queued bubble can be withdrawn,
   * so nothing already on the wire is ever claimed to have been stopped.
   */
  supersede(id: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`UPDATE send_intents SET state='superseded', updated_at=? WHERE id=? AND state='queued'`).run(now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'superseded', reason, now);
      return this.getIntent(id);
    });
  }

  /** Unsent text remains useful until a later reply is accepted, within a short prompt window. */
  recentSuperseded(chatId: string, sinceMs: number, limit = 10): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT cancelled.* FROM send_intents cancelled
      WHERE cancelled.chat_id = ? AND cancelled.state = 'superseded' AND cancelled.updated_at >= ?
        AND NOT EXISTS (
          SELECT 1 FROM send_intents next
          JOIN send_attempts accepted ON accepted.intent_id = next.id AND accepted.outcome = 'accepted'
          WHERE next.chat_id = cancelled.chat_id AND next.action_kind IN ('text', 'voice', 'reaction')
            AND accepted.finished_at > cancelled.updated_at
        )
      ORDER BY cancelled.updated_at DESC, cancelled.batch_ordinal ASC LIMIT ?
    `).all(chatId, sinceMs, limit);
    return rows.map((r) => this.rowToIntent(r));
  }

  /**
   * #257: hold a queued intent until `retryAt` without burning an attempt.
   * The hold reason lands in the event log, so a budget/pause hold is never
   * a silent drop; `due()` picks the intent up again when the hold expires.
   */
  holdQueued(id: string, reason: string, retryAt: number, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`
        UPDATE send_intents SET next_attempt_at=?, updated_at=? WHERE id=? AND state='queued'
      `).run(retryAt, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'queued', reason, now);
      return this.getIntent(id);
    });
  }

  failQueued(id: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued') return undefined;
      const changed = this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'failed', reason, now);
      return this.getIntent(id);
    });
  }

  /** Read-modify-write of the durable pacing record; callers hold the transaction. */
  private updatePacingLocked(id: string, mutate: (pacing: PacingRecord) => PacingRecord | undefined): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent?.pacing) return undefined;
    const next = mutate(intent.pacing);
    if (!next) return intent;
    const row = readRow(this.db.prepare('SELECT payload_json FROM send_intents WHERE id=? LIMIT 1').get(id));
    const payload: unknown = JSON.parse(readText(row, 'payload_json'));
    if (!isRecord(payload)) throw new Error('Invalid send intent payload');
    payload.pacing = next;
    this.db.prepare('UPDATE send_intents SET payload_json=? WHERE id=?').run(JSON.stringify(payload), id);
    return this.getIntent(id);
  }

  /** #331: record that the inbound was marked read; the first instant wins. */
  markPacingRead(id: string, atMs: number): SendIntent | undefined {
    return this.atomic(() => this.updatePacingLocked(id, (pacing) =>
      pacing.readMarkedAt === undefined ? { ...pacing, readMarkedAt: atMs } : undefined));
  }

  /** #508: record the measured receipt-to-send latency; the first measurement wins. */
  recordPacingActual(id: string, actualLatencyMs: number): SendIntent | undefined {
    return this.atomic(() => this.updatePacingLocked(id, (pacing) =>
      pacing.actualLatencyMs === undefined ? { ...pacing, actualLatencyMs: Math.max(0, Math.floor(actualLatencyMs)) } : undefined));
  }

  /**
   * #496: hold a queued reply while the customer types. Only a queued intent
   * can be deferred, the new due instant never moves backwards, and the spent
   * deferral is persisted so the cap holds across restarts.
   */
  deferQueued(id: string, untilMs: number, deferralUsedMs: number, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued' || untilMs <= intent.nextAttemptAt) return undefined;
      const changed = this.db.prepare(
        `UPDATE send_intents SET next_attempt_at=?, updated_at=? WHERE id=? AND state='queued'`
      ).run(untilMs, now, id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'queued', 'queued', 'presence_deferred', now);
      // The timeline lives on the batch's first intent; later bubbles spend
      // from the same persisted deferral budget.
      const pacingOwnerId = intent.pacing ? id : this.batchFirst(id)?.id;
      if (pacingOwnerId) this.updatePacingLocked(pacingOwnerId, (pacing) => ({ ...pacing, deferralUsedMs }));
      return this.getIntent(id);
    });
  }

  /**
   * #331: the persisted inter-bubble gap becomes the successor's durable due
   * instant, so a crash resume keeps the timeline's rhythm instead of
   * firing the remaining bubbles back to back.
   */
  scheduleBatchSuccessor(id: string, atMs: number, now = Date.now()): void {
    const intent = this.getIntent(id);
    if (!intent?.batchId || intent.batchOrdinal === undefined) return;
    this.db.prepare(`
      UPDATE send_intents SET next_attempt_at=MAX(next_attempt_at, ?), updated_at=?
      WHERE batch_id=? AND batch_ordinal=? AND state='queued'
    `).run(atMs, now, intent.batchId, intent.batchOrdinal + 1);
  }

  /**
   * #508: an owner manual send answers the chat, so every still-queued
   * autopilot reply for it is stale. Claimed intents are already on the wire
   * and are never claimed to have been stopped.
   */
  supersedeQueuedAutopilotForChat(chatId: string, reason: string, now = Date.now()): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT id FROM send_intents WHERE chat_id=? AND source_kind='autopilot' AND state='queued'
      ORDER BY created_at ASC, batch_ordinal ASC
    `).all(chatId).map(readRow);
    const superseded: SendIntent[] = [];
    for (const row of rows) {
      const stopped = this.supersede(readText(row, 'id'), reason, now);
      if (stopped) superseded.push(stopped);
    }
    return superseded;
  }

  claim(id: string, owner: string, now = Date.now(), leaseMs = 30_000): { intent: SendIntent; attempt: SendAttempt } | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'queued' || intent.nextAttemptAt > now) return undefined;
      if (intent.expiresAt && intent.expiresAt <= now) {
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=?`).run(now, id);
        this.event(id, 'queued', 'failed', 'expired', now);
        return undefined;
      }
      const changed = this.db.prepare(`
        UPDATE send_intents SET state='attempting', attempt_count=attempt_count+1,
        lease_expires_at=?, updated_at=? WHERE id=? AND state='queued'
      `).run(now + leaseMs, now, id);
      if (changed.changes !== 1) return undefined;
      const attempt: SendAttempt = {
        id: randomUUID(), intentId: id, leaseOwner: owner, startedAt: now,
        outcome: 'attempting', traceId: id
      };
      this.db.prepare(`
        INSERT INTO send_attempts (id, intent_id, lease_owner, started_at, outcome, trace_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(attempt.id, id, owner, now, attempt.outcome, id);
      this.event(id, 'queued', 'attempting', 'claimed', now);
      const claimedIntent = this.getIntent(id);
      if (!claimedIntent) throw new Error(`Failed to load claimed send intent ${id}`);
      return { intent: claimedIntent, attempt };
    });
  }

  /**
   * WA-004: the only path that may mark network start. Fails closed unless this attempt still
   * owns an unexpired lease on an intent that is still attempting: an expired or recovered
   * claim must never reach the transport, because a retry may already own the intent.
   */
  tryMarkNetworkStarted(id: string, attemptId: string, now = Date.now(), verifyTeam?: TeamDeliveryVerifier): boolean {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'attempting' ||
          !intent.leaseExpiresAt || intent.leaseExpiresAt <= now) return false;
      if (intent.sourceKind === 'team') {
        const currentAttempt = this.db.prepare(`SELECT 1 FROM send_attempts WHERE id=? AND intent_id=?
          AND outcome='attempting' AND network_started_at IS NULL`).get(attemptId, id);
        if (!currentAttempt || !isTeamTextInput(intent) || intent.expiresAt <= now
          || verifyTeam?.(intent, this.db, now) !== true) return false;
      }
      const changed = this.db.prepare(`
        UPDATE send_attempts SET network_started_at=?
        WHERE id=? AND intent_id=? AND outcome='attempting' AND network_started_at IS NULL
      `).run(now, attemptId, id);
      return changed.changes === 1;
    });
  }

  /**
   * WA-004: a fenced attempt provably never reached the network (network_started_at is NULL),
   * so it is safe to requeue without reconciliation. If the sweeper already recovered the
   * intent, return the current state instead of touching it.
   */
  requeueFencedPreNetwork(id: string, attemptId: string, retryAt: number, maxAttempts: number, now = Date.now()): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent) return undefined;
    if (intent.state !== 'attempting') return intent;
    const terminal = intent.attemptCount >= maxAttempts;
    return this.transitionAttempt(
      id, attemptId, terminal ? 'failed' : 'queued', 'pre_send_failed',
      'lease_fenced_pre_network', now, undefined, terminal ? 0 : retryAt
    ) ?? this.getIntent(id);
  }

  private transitionAttempt(
    id: string, attemptId: string, state: SendIntentState,
    outcome: SendAttempt['outcome'], reason: string, now: number,
    nativeMessageId?: string, retryAt = 0
  ): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'attempting') return undefined;
      const updated = this.db.prepare(`
        UPDATE send_attempts SET outcome=?, finished_at=?, failure_code=?,
          network_started_at=CASE WHEN ?='pre_send_failed' THEN NULL ELSE network_started_at END
        WHERE id=? AND intent_id=? AND outcome='attempting' AND (? != 'superseded' OR network_started_at IS NULL)
      `).run(outcome, now, reason, outcome, attemptId, id, state);
      if (updated.changes !== 1) return undefined;
      this.db.prepare(`
        UPDATE send_intents SET state=?, native_message_id=COALESCE(?, native_message_id),
        next_attempt_at=?, lease_expires_at=NULL, updated_at=? WHERE id=?
      `).run(state, nativeMessageId ?? null, retryAt, now, id);
      this.event(id, 'attempting', state, reason, now);
      return this.getIntent(id);
    });
  }

  accepted(id: string, attemptId: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    if (!nativeMessageId.trim()) throw new Error('Native message ID required');
    const intent = this.transitionAttempt(id, attemptId, 'accepted', 'accepted', 'transport_accepted', now, nativeMessageId)
      ?? this.lateAcceptance(id, attemptId, nativeMessageId, now);
    // #297: a confirmed autopilot dispatch is the auto_sent outcome of the
    // decision that produced it; unconfirmed sends never count as sent.
    if (intent?.state === 'accepted' && intent.sourceKind === 'autopilot' && intent.replyToMessageId) {
      try {
        this.draftOutcomes.recordOwnerOutcome({
          decisionKey: autoDecisionKey(intent.chatId, intent.replyToMessageId),
          outcome: 'auto_sent',
          sendIntentId: intent.id,
          nativeMessageId,
          source: 'send_ledger_accepted',
          decidedAt: now
        });
      } catch (err: unknown) {
        logEvent('warn', 'draft_outcome_record_failed', { intent: intent.id, error: err instanceof Error ? err.message : 'unknown' });
      }
    }
    if (intent?.state !== 'accepted') return intent;
    // #210: a receipt may have arrived before this acceptance named the native id.
    this.atomic(() => this.applyBufferedReceipts(intent.id, now));
    return this.getIntent(intent.id);
  }

  /**
   * A sweeper can mark a slow in-flight attempt `uncertain` (lease expired) before the transport
   * answers. If that same attempt then returns a native ID, the send is no longer uncertain:
   * record the ID so receipts correlate and nobody retries a message that was delivered.
   * Only the interrupted attempt itself qualifies, and only while the intent is still uncertain.
   */
  /**
   * #215 (AC-20): an uncertain send that evidence shows did land (its own message seen in the chat)
   * becomes accepted with that native id, so receipts correlate and nobody resends it. A retry child
   * that has not started is withdrawn, as with a late transport acceptance.
   */
  reconcileFromEvidence(id: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'uncertain' || !nativeMessageId) return undefined;
      const changed = this.db.prepare(`
        UPDATE send_intents SET state='accepted', native_message_id=?, updated_at=? WHERE id=? AND state='uncertain'
      `).run(nativeMessageId, Math.max(now, intent.updatedAt), id);
      if (changed.changes !== 1) return undefined;
      this.event(id, 'uncertain', 'accepted', 'reconciled_from_evidence', Math.max(now, intent.updatedAt));
      const retry = this.db.prepare('SELECT id, state FROM send_intents WHERE parent_intent_id=? LIMIT 1').get(id);
      const child = retry === null ? null : readRow(retry);
      if (child?.state === 'queued') {
        const childId = readText(child, 'id');
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, childId);
        this.event(childId, 'queued', 'failed', 'superseded_by_reconciliation', now);
      }
      return this.getIntent(id);
    });
  }

  /** Records that an evidence check ran on an uncertain send, with its verdict, without changing state. */
  recordReconcileCheck(id: string, verdict: string, now = Date.now()): void {
    const intent = this.getIntent(id);
    if (!intent || intent.state !== 'uncertain') return;
    this.event(id, 'uncertain', 'uncertain', `reconcile_${verdict}`, now);
  }

  /** True when a native message id already belongs to some intent in this chat. */
  nativeIdClaimed(chatId: string, nativeMessageId: string): boolean {
    return this.db.prepare('SELECT 1 FROM send_intents WHERE chat_id=? AND native_message_id=? LIMIT 1').get(chatId, nativeMessageId) !== null;
  }

  private lateAcceptance(id: string, attemptId: string, nativeMessageId: string, now: number): SendIntent | undefined {
    return this.atomic(() => {
      const intent = this.getIntent(id);
      if (!intent || intent.state !== 'uncertain') return undefined;
      // Never record acceptance before the interruption it follows, even if the clock moved backwards.
      const result = this.db.prepare('SELECT finished_at FROM send_attempts WHERE id=? AND intent_id=?').get(attemptId, id);
      const interrupted = result === null ? null : readRow(result);
      const finishedAt = interrupted === null || interrupted.finished_at === null
        ? null : readNumber(interrupted, 'finished_at');
      const effectiveNow = Math.max(now, finishedAt ?? 0, intent.updatedAt);
      const changed = this.db.prepare(`
        UPDATE send_attempts SET outcome='accepted', failure_code='late_transport_acceptance', finished_at=?
        WHERE id=? AND intent_id=? AND outcome='uncertain' AND failure_code='process_interrupted'
      `).run(effectiveNow, attemptId, id);
      if (changed.changes !== 1) return undefined;
      this.db.prepare(`
        UPDATE send_intents SET state='accepted', native_message_id=?, updated_at=? WHERE id=? AND state='uncertain'
      `).run(nativeMessageId, effectiveNow, id);
      this.event(id, 'uncertain', 'accepted', 'late_transport_acceptance', effectiveNow);
      // The message exists, so a retry child that has not started must not send a second copy.
      const retry = this.db.prepare('SELECT id, state FROM send_intents WHERE parent_intent_id=? LIMIT 1').get(id);
      const child = retry === null ? null : readRow(retry);
      if (child?.state === 'queued') {
        const childId = readText(child, 'id');
        this.db.prepare(`UPDATE send_intents SET state='failed', updated_at=? WHERE id=? AND state='queued'`).run(now, childId);
        this.event(childId, 'queued', 'failed', 'superseded_by_late_acceptance', now);
      } else if (child) {
        // The retry already started or finished: a duplicate may have reached the customer. Make that visible.
        this.event(id, 'accepted', 'accepted', 'late_acceptance_after_retry_started', now);
      }
      return this.getIntent(id);
    });
  }

  uncertain(id: string, attemptId: string, reason = 'ambiguous_failure', now = Date.now()): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'uncertain', 'uncertain', reason, now);
  }

  /** Terminal pre-network policy refusal; a stale recipient must never be retried. */
  failAttempt(id: string, attemptId: string, reason: string, now = Date.now()): SendIntent | undefined {
    return this.transitionAttempt(id, attemptId, 'failed', 'pre_send_failed', reason, now);
  }

  preSendFailure(id: string, attemptId: string, retryAt: number, maxAttempts: number, now = Date.now()): SendIntent | undefined {
    const intent = this.getIntent(id);
    if (!intent || intent.state !== 'attempting') return undefined;
    const willRetry = intent.attemptCount < maxAttempts;
    return this.transitionAttempt(
      id, attemptId, willRetry ? 'queued' : 'failed', 'pre_send_failed',
      willRetry ? 'pre_network_retry' : 'pre_network_attempts_exhausted',
      now, undefined, willRetry ? retryAt : 0
    );
  }

  recoverInterrupted(now = Date.now()): number {
    return this.atomic(() => {
      const rows = this.db.prepare(`
        SELECT id FROM send_intents WHERE state='attempting' AND lease_expires_at <= ? LIMIT 1000
      `).all(now);
      for (const row of rows) {
        const id = readText(readRow(row), 'id');
        this.db.prepare(`
          UPDATE send_attempts SET outcome='uncertain', finished_at=?, failure_code='process_interrupted'
          WHERE intent_id=? AND outcome='attempting'
        `).run(now, id);
        this.db.prepare(`
          UPDATE send_intents SET state='uncertain', lease_expires_at=NULL, updated_at=?
          WHERE id=?
        `).run(now, id);
        this.event(id, 'attempting', 'uncertain', 'process_interrupted', now);
      }
      return rows.length;
    });
  }

  /**
   * WA-AUDIT-06: intents for one chat whose WhatsApp call started at or after `sinceMs`,
   * newest first. Bounded, because the outbound gate only needs the last minute.
   */
  recentNetworkStarts(chatId: string, sinceMs: number, limit = 200): Array<{ intent: SendIntent; networkStartedAt: number }> {
    const rows = this.db.prepare(`
      SELECT i.*, MAX(a.network_started_at) AS gate_network_started_at
      FROM send_intents i JOIN send_attempts a ON a.intent_id = i.id
      WHERE i.chat_id = ? AND a.network_started_at IS NOT NULL AND a.network_started_at >= ?
      GROUP BY i.id ORDER BY gate_network_started_at DESC LIMIT ?
    `).all(chatId, sinceMs, limit);
    return rows.map((row) => {
      const startedAt = readRow(row).gate_network_started_at;
      return { intent: this.rowToIntent(row), networkStartedAt: typeof startedAt === 'number' ? startedAt : 0 };
    });
  }

  /** Count distinct reply turns in retained ledger evidence. The current turn is a replay, not a new slot. */
  countAutopilotReplyTurns(chatId: string, currentMessageId: string, stopAt: number): number {
    const rows = this.db.query<{ source_id: string }, [string, string]>(`
      SELECT source_id FROM send_intents
      WHERE chat_id = ? AND source_kind = 'autopilot' AND state != 'failed'
        AND action_kind IN ('text', 'voice', 'reaction')
        AND created_at >= coalesce((
          SELECT MAX(a.network_started_at)
          FROM send_intents owner JOIN send_attempts a ON a.intent_id = owner.id
          WHERE owner.chat_id = ? AND owner.source_kind IN ('ui', 'draft')
            AND owner.action_kind IN ('text', 'voice')
            AND owner.state IN ('accepted', 'delivered', 'read')
        ), 0)
    `).iterate(chatId, chatId);
    const prefix = `${chatId}:`;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.source_id.startsWith(prefix)) continue;
      const turn = /^(.*):(?:part-\d+-of-\d+|voice|reaction)$/.exec(row.source_id.slice(prefix.length))?.[1];
      if (!turn || turn === currentMessageId) continue;
      seen.add(turn);
      if (seen.size >= stopAt) break;
    }
    return seen.size;
  }

  /**
   * #211: one sweep's bounded, fair share of due work. Looks at the oldest
   * `window` due intents and takes them round-robin across chats (each chat
   * keeps its own order), so one chat's backlog cannot starve the others.
   * What does not fit stays queued for the next sweep and is counted.
   */
  dueFair(now = Date.now(), limit = 20, window = 500): { intents: SendIntent[]; deferred: number; windowFull: boolean } {
    // Select on ids and chats only; full payloads (which can carry media) load for the picked few.
    const span = Math.max(limit, window);
    const candidates = this.db.prepare(`
      SELECT id, chat_id FROM send_intents WHERE state='queued' AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT ?
    `).all(now, span).flatMap((row) => {
      if (!isRecord(row) || typeof row.id !== 'string' || typeof row.chat_id !== 'string') return [];
      return [{ id: row.id, chatId: row.chat_id }];
    });
    const intents = fairSelect(candidates, limit).flatMap((picked) => {
      const intent = this.getIntent(picked.id);
      return intent ? [intent] : [];
    });
    return { intents, deferred: candidates.length - intents.length, windowFull: candidates.length >= span };
  }

  due(now = Date.now(), limit = 20): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT * FROM send_intents WHERE state='queued' AND next_attempt_at <= ?
      ORDER BY created_at ASC LIMIT ?
    `).all(now, limit);
    return rows.map((r) => this.rowToIntent(r));
  }

  /** Provider failure is terminal only for a correlated, not-yet-read native message. */
  deliveryFailed(chatId: string, nativeMessageId: string, now = Date.now()): SendIntent | undefined {
    if (!chatId || !nativeMessageId) return undefined;
    return this.atomic(() => {
      const row = this.db.prepare(`
        SELECT * FROM send_intents WHERE chat_id=? AND native_message_id=?
        ORDER BY created_at DESC LIMIT 1
      `).get(chatId, nativeMessageId);
      if (!row) {
        this.bufferReceipt(chatId, nativeMessageId, 'failed', now);
        return undefined;
      }
      const intent = this.rowToIntent(row);
      if (intent.state !== 'accepted' && intent.state !== 'delivered') return undefined;
      const updated = this.db.prepare(
        "UPDATE send_intents SET state='failed',updated_at=? WHERE id=? AND state IN ('accepted','delivered')"
      ).run(now, intent.id);
      if (updated.changes !== 1) return undefined;
      this.event(intent.id, intent.state, 'failed', 'provider_delivery_failed', now);
      return this.getIntent(intent.id);
    });
  }

  advanceReceipt(chatId: string, nativeMessageId: string, status: 'sent' | 'delivered' | 'read', now = Date.now()): SendIntent | undefined {
    if (!chatId || !nativeMessageId) return undefined;
    return this.atomic(() => {
      const row = this.db.prepare(`
        SELECT * FROM send_intents WHERE chat_id=? AND native_message_id=?
        ORDER BY created_at DESC LIMIT 1
      `).get(chatId, nativeMessageId);
      if (!row) {
        // #210: the receipt beat the acceptance that records this native id. Keep it until then.
        if (status !== 'sent') this.bufferReceipt(chatId, nativeMessageId, status, now);
        return undefined;
      }
      const intent = this.rowToIntent(row);
      const next = status === 'sent' ? 'accepted' : status;
      const beforeRank = RECEIPT_RANK[intent.state];
      const nextRank = RECEIPT_RANK[next];
      if (beforeRank === undefined || nextRank === undefined || nextRank <= beforeRank) return undefined;
      this.db.prepare('UPDATE send_intents SET state=?, updated_at=? WHERE id=?').run(next, now, intent.id);
      this.event(intent.id, intent.state, next, 'whatsapp_receipt', now);
      return this.getIntent(intent.id);
    });
  }

  /** #210: a receipt with no matching intent yet; the first copy of each status is kept. */
  private bufferReceipt(chatId: string, nativeMessageId: string, status: BufferedReceiptStatus, now: number): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO send_receipt_buffer (chat_id, native_message_id, status, received_at)
      VALUES (?, ?, ?, ?)
    `).run(chatId, nativeMessageId, status, now);
  }

  /**
   * #210: apply receipts that arrived before acceptance. Read outranks a provider failure (a read
   * message reached the customer), a failure outranks delivered, and nothing ever re-queues a send.
   * Runs inside the caller's transaction.
   */
  private applyBufferedReceipts(intentId: string, now: number): void {
    const intent = this.getIntent(intentId);
    if (!intent?.nativeMessageId) return;
    const rows = this.db.prepare(`
      SELECT status FROM send_receipt_buffer WHERE chat_id=? AND native_message_id=?
    `).all(intent.chatId, intent.nativeMessageId);
    if (rows.length === 0) return;
    const statuses = new Set(rows.map((row) => readText(readRow(row), 'status')));
    this.db.prepare('DELETE FROM send_receipt_buffer WHERE chat_id=? AND native_message_id=?')
      .run(intent.chatId, intent.nativeMessageId);
    const target: SendIntentState | undefined = statuses.has('read') ? 'read'
      : statuses.has('failed') ? 'failed'
      : statuses.has('delivered') ? 'delivered'
      : undefined;
    if (!target) return;
    const beforeRank = RECEIPT_RANK[intent.state];
    if (beforeRank === undefined) return;
    if (target !== 'failed' && (RECEIPT_RANK[target] ?? -1) <= beforeRank) return;
    if (target === 'failed' && intent.state === 'read') return;
    this.db.prepare('UPDATE send_intents SET state=?, updated_at=? WHERE id=?').run(target, now, intent.id);
    this.event(intent.id, intent.state, target, target === 'failed' ? 'provider_delivery_failed_buffered' : 'whatsapp_receipt_buffered', now);
  }

  /**
   * #210 repair sweep: buffered receipts whose intent has since recorded its native id are applied
   * (covers an acceptance written by a path that did not drain the buffer); receipts older than
   * `maxAgeMs` that still match nothing are dropped. Returns what it did.
   */
  repairReceiptBuffer(now = Date.now(), maxAgeMs = RECEIPT_BUFFER_MAX_AGE_MS): { applied: number; expired: number } {
    return this.atomic(() => {
      const pending = this.db.prepare(`
        SELECT DISTINCT b.chat_id, b.native_message_id, i.id AS intent_id
        FROM send_receipt_buffer b
        JOIN send_intents i ON i.chat_id = b.chat_id AND i.native_message_id = b.native_message_id
        LIMIT 500
      `).all();
      for (const row of pending) this.applyBufferedReceipts(readText(readRow(row), 'intent_id'), now);
      const expired = this.db.prepare('DELETE FROM send_receipt_buffer WHERE received_at < ?').run(now - maxAgeMs).changes;
      return { applied: pending.length, expired };
    });
  }

  /** #210: receipts still waiting for their acceptance, for the inspector and tests. */
  bufferedReceiptCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM send_receipt_buffer').get();
    return row === null ? 0 : readNumber(readRow(row), 'n');
  }

  /**
   * Claims a pending draft and records its send in one transaction. A text draft with several
   * `parts` becomes one ordered bubble batch: part 1 keeps the draft's source identity (so
   * outcome and retry lookups are unchanged) and only part 1 quotes the customer's message.
   */
  approveDraft(
    draftId: string, text: string, policyRevision: number, now = Date.now(),
    actionKind: SendActionKind = 'text', recipientBinding?: RecipientBinding, parts?: string[]
  ): { created: boolean; intent?: SendIntent; intents?: SendIntent[] } {
    return this.atomic(() => {
      const result = this.db.prepare('SELECT id, chat_id, incoming_message_id, status, expires_at, proposed_reply, tool_call, confidence, created_at, intent, gate_json, executive, prompt_stamp FROM drafts WHERE id=?').get(draftId);
      if (result === null) return { created: false };
      const row = readRow(result);
      // #415: a held draft past its expiry is terminal and can never become a send.
      const expiresAt = row.expires_at;
      if (readText(row, 'status') === 'pending' && typeof expiresAt === 'number' && expiresAt <= now) {
        this.db.prepare(`UPDATE drafts SET status='expired' WHERE id=? AND status='pending'`).run(draftId);
        this.recordDraftOutcome(row, draftId, 'expired', null, undefined, now);
        return { created: false };
      }
      // #459: an approved draft's send carries the prompt stamp that produced the draft.
      const stamp = draftPromptStamp(row.prompt_stamp);
      const identity: SendIntentInput = {
        sourceKind: 'draft', sourceId: draftId, sourceRevision: 1,
        actionKind, chatId: readText(row, 'chat_id'),
        text, replyToMessageId: readText(row, 'incoming_message_id'), policyRevision,
        recipientBinding,
        ...(stamp ? { promptHash: stamp.hash, promptVersionIds: stamp.versionIds } : {})
      };
      if (readText(row, 'status') !== 'pending') {
        return { created: false, intent: this.getBySource(identity) };
      }
      const updated = this.db.prepare(`
        UPDATE drafts SET status='approved', proposed_reply=? WHERE id=? AND status='pending'
      `).run(text, draftId);
      if (updated.changes !== 1) return { created: false, intent: this.getBySource(identity) };
      const bubbles = actionKind === 'text' ? (parts ?? []).filter((part) => part.trim()) : [];
      // #297: the claim is the owner's label — as-is when the sent text is the
      // proposed text, edited (with its ratio) otherwise. Tool drafts carry no
      // proposed reply to compare, so they record acceptance without a ratio.
      const proposed = readText(row, 'proposed_reply');
      const isToolDraft = row.tool_call !== null && row.tool_call !== undefined;
      const editRatio = isToolDraft ? null : computeEditRatio(proposed, text);
      const outcome = editRatio !== null && editRatio > 0 ? 'accepted_edited' : 'accepted_as_is';
      if (bubbles.length < 2) {
        const intent = this.insertIntent(identity, now);
        this.recordDraftOutcome(row, draftId, outcome, editRatio, intent.id, now);
        return { created: true, intent, intents: [intent] };
      }
      const batchId = randomUUID();
      const intents = bubbles.map((part, ordinal) => this.insertIntent({
        ...identity,
        sourceId: ordinal === 0 ? draftId : `${draftId}:part-${ordinal + 1}-of-${bubbles.length}`,
        text: part,
        replyToMessageId: ordinal === 0 ? identity.replyToMessageId : undefined,
      }, now, { batchId, batchOrdinal: ordinal }));
      this.recordDraftOutcome(row, draftId, outcome, editRatio, intents[0]?.id, now);
      return { created: true, intent: intents[0], intents };
    });
  }

  /**
   * #297: appends the owner's outcome for a draft claim or expiry. A draft saved
   * before outcome recording has no decision row; one is backfilled from the
   * draft row so its label is not lost. Executive drafts never record.
   */
  private recordDraftOutcome(
    row: ReturnType<typeof readRow>, draftId: string,
    outcome: 'accepted_as_is' | 'accepted_edited' | 'expired',
    editRatio: number | null, sendIntentId: string | undefined, now: number
  ): void {
    if (row.executive !== null && row.executive !== undefined) return;
    try {
      const gateParsed: unknown = typeof row.gate_json === 'string' ? JSON.parse(row.gate_json) : null;
      const gate = isRecord(gateParsed) ? gateParsed : null;
      this.draftOutcomes.recordDecision({
        decisionKey: draftId,
        draftId,
        brandId: 'default',
        chatId: readText(row, 'chat_id'),
        inboundMessageId: readText(row, 'incoming_message_id'),
        intent: typeof row.intent === 'string' && row.intent ? row.intent : 'unknown',
        modelConfidence: typeof row.confidence === 'number' ? row.confidence : 0,
        gateAction: typeof gate?.action === 'string' ? gate.action : 'draft',
        gateReason: typeof gate?.reason === 'string' ? gate.reason : 'legacy_draft_backfill',
        matchedRuleId: typeof gate?.matchedRuleId === 'string' ? gate.matchedRuleId : null,
        minConfidence: typeof gate?.minConfidence === 'number' ? gate.minConfidence : undefined,
        agentMode: typeof gate?.agentMode === 'string' ? gate.agentMode : undefined,
        features: { toolDraft: row.tool_call !== null && row.tool_call !== undefined },
        decidedAt: typeof row.created_at === 'number' ? row.created_at : now
      });
      this.draftOutcomes.recordOwnerOutcome({
        decisionKey: draftId, outcome, editRatio, sendIntentId,
        source: 'send_ledger_approve', decidedAt: now
      });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draftId, error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  draftOutcome(draftId: string): DraftOutcome {
    const draft = this.db.prepare('SELECT status FROM drafts WHERE id=?').get(draftId);
    if (draft === null) return 'dropped';
    const status = readText(readRow(draft), 'status');
    if (status === 'pending') return 'waiting';
    if (status === 'rejected' || status === 'expired') return 'dropped';
    // A send in the draft's retry chain that went out decides, wherever it ran.
    // Otherwise the newest retry decides, because an older send it replaced is no longer offered.
    const states = this.db.prepare(`
      WITH RECURSIVE chain(id, state, depth) AS (
        SELECT id, state, 0 FROM send_intents WHERE source_kind='draft' AND source_id=?
        UNION ALL
        SELECT retry.id, retry.state, chain.depth + 1 FROM send_intents AS retry JOIN chain ON retry.parent_intent_id = chain.id
      )
      SELECT state FROM chain ORDER BY depth DESC
    `).all(draftId).map((row) => readText(readRow(row), 'state'));
    const [newest] = states;
    if (newest === undefined) return status === 'sent' ? 'sent' : 'waiting';
    if (states.some((state) => isSendState(state) && SENT_STATES.has(state))) return 'sent';
    return newest === 'failed' ? 'dropped' : 'waiting';
  }

  getOutstanding(chatId: string): SendIntent[] {
    const rows = this.db.prepare(`
      SELECT parent.* FROM send_intents AS parent
      WHERE parent.chat_id=? AND parent.source_kind!='team' AND parent.state IN ('queued', 'attempting', 'uncertain', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM send_intents AS retry WHERE retry.parent_intent_id=parent.id
        )
      ORDER BY parent.created_at DESC LIMIT 100
    `).all(chatId);
    return rows.map((row) => this.rowToIntent(row));
  }

  /** Read-only aggregate with no message, recipient, source or native IDs. */
  getDiagnosticsSummary(now = Date.now()): PersistedSendSummary {
    // BEGIN DEFERRED shares one read snapshot across both aggregates while
    // allowing WAL writers on other connections to continue independently.
    return this.atomic<PersistedSendSummary>(() => {
      const states: PersistedSendSummary['states'] = {
        queued: 0, attempting: 0, accepted: 0, delivered: 0,
        read: 0, uncertain: 0, failed: 0, superseded: 0
      };
      const rows = this.db.prepare('SELECT state, COUNT(*) AS count FROM send_intents GROUP BY state')
        .all().map(readRow);
      for (const row of rows) {
        if (isSendState(row.state)) {
          states[row.state] = readNumber(row, 'count');
        }
      }
      const oldest = readRow(this.db.prepare("SELECT MIN(updated_at) AS at FROM send_intents WHERE state='uncertain'")
        .get());
      const delay = readRow(this.db.prepare(`
        SELECT COUNT(*) AS samples,
          AVG(CAST(json_extract(payload_json, '$.pacing.sampledDelayMs') AS REAL)) AS avg_sampled,
          AVG(CAST(json_extract(payload_json, '$.pacing.actualLatencyMs') AS REAL)) AS avg_actual
        FROM send_intents
        WHERE json_extract(payload_json, '$.pacing.actualLatencyMs') IS NOT NULL
      `).get());
      return {
        source: 'sqlite_send_ledger',
        totalIntents: Object.values(states).reduce((total, count) => total + count, 0),
        states,
        oldestUncertainAgeMs: oldest.at === null ? 0 : Math.max(0, now - readNumber(oldest, 'at')),
        replyDelay: {
          samples: readNumber(delay, 'samples'),
          avgSampledMs: roundedAverage(delay.avg_sampled),
          avgActualMs: roundedAverage(delay.avg_actual)
        }
      };
    }, 'deferred');
  }

  /**
   * #451: mute-watchdog evidence. Unacked sends are intents whose latest
   * attempt reached the transport (network started) but never produced an
   * acceptance — still `attempting` past their lease, or `uncertain`. An
   * `accepted` intent got a native message id from the transport (server
   * acknowledgement), so it never counts: a recipient phone that is off
   * leaves sends accepted-but-undelivered, which is not a dead socket.
   * Transport failures are uncertain attempts whose failure code classifies
   * as transport/meta-side (the Meta mute variant's evidence).
   */
  getMuteEvidence(now = Date.now()): {
    sends: { sentAt: number; ackLevel: 0 }[];
    transportFailures: { failedAt: number }[];
  } {
    const since = now - MUTE_EVIDENCE_HORIZON_MS;
    const unacked = this.db.prepare(`
      SELECT MAX(a.network_started_at) AS sent_at
      FROM send_intents AS i
      JOIN send_attempts AS a ON a.intent_id = i.id
      WHERE i.state IN ('attempting', 'uncertain')
        AND a.network_started_at IS NOT NULL
        AND a.network_started_at >= ?
      GROUP BY i.id
      ORDER BY sent_at ASC
      LIMIT 200
    `).all(since).map(readRow);
    const failures = this.db.prepare(`
      SELECT failure_code, finished_at FROM send_attempts
      WHERE outcome = 'uncertain' AND network_started_at IS NOT NULL
        AND finished_at IS NOT NULL AND finished_at >= ?
      ORDER BY finished_at ASC
      LIMIT 500
    `).all(since).map(readRow);
    return {
      sends: unacked.map((row) => ({ sentAt: readNumber(row, 'sent_at'), ackLevel: 0 as const })),
      transportFailures: failures
        .filter((row) => isTransportClassFailureCode(typeof row.failure_code === 'string' ? row.failure_code : undefined))
        .map((row) => ({ failedAt: readNumber(row, 'finished_at') })),
    };
  }

  getAttempts(id: string): SendAttempt[] {
    const rows = this.db.prepare('SELECT * FROM (SELECT * FROM send_attempts WHERE intent_id=? ORDER BY started_at DESC, id DESC LIMIT 100) ORDER BY started_at ASC, id ASC').all(id);
    return rows.map(value => {
      const row = readRow(value);
      const { outcome } = row;
      if (outcome !== 'attempting' && outcome !== 'accepted' &&
          outcome !== 'pre_send_failed' && outcome !== 'uncertain') throw new Error('Invalid send attempt outcome');
      return {
        id: readText(row, 'id'), intentId: readText(row, 'intent_id'), leaseOwner: readText(row, 'lease_owner'),
        startedAt: readNumber(row, 'started_at'),
        networkStartedAt: row.network_started_at === null ? undefined : readNumber(row, 'network_started_at'),
        finishedAt: row.finished_at === null ? undefined : readNumber(row, 'finished_at'),
        outcome, failureCode: row.failure_code === null ? undefined : readText(row, 'failure_code'),
        traceId: readText(row, 'trace_id')
      };
    });
  }

  getLastAttempts(intentIds: string[]): Map<string, number> {
    const map = new Map<string, number>();
    if (intentIds.length === 0) return map;
    const placeholders = intentIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT intent_id, MAX(started_at) as last_started
      FROM send_attempts
      WHERE intent_id IN (${placeholders})
      GROUP BY intent_id
    `).all(...intentIds).map(readRow);
    for (const row of rows) {
      map.set(readText(row, 'intent_id'), readNumber(row, 'last_started'));
    }
    return map;
  }

  getEvents(id: string): SendEvent[] {
    const rows = this.db.prepare('SELECT * FROM (SELECT *, rowid AS event_order FROM send_intent_events WHERE intent_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100) ORDER BY created_at ASC, event_order ASC').all(id).map(readRow);
    return rows.map(row => ({
      id: readText(row, 'id'), intentId: readText(row, 'intent_id'),
      fromState: row.from_state === null ? undefined : readState(row.from_state),
      toState: readState(row.to_state), reason: readText(row, 'reason'), createdAt: readNumber(row, 'created_at')
    }));
  }

  closeForTesting(): void {
    this.db.close();
  }
}

/**
 * #211: round-robin over chats in order of each chat's oldest intent, one
 * intent per chat per round, keeping each chat's own order. Input must be
 * oldest first.
 */
export function fairSelect<T extends { chatId: string }>(intents: readonly T[], limit: number): T[] {
  const byChat = new Map<string, T[]>();
  for (const intent of intents) {
    const queue = byChat.get(intent.chatId);
    if (queue) queue.push(intent);
    else byChat.set(intent.chatId, [intent]);
  }
  const queues = [...byChat.values()];
  const picked: T[] = [];
  for (let round = 0; picked.length < limit; round++) {
    let progressed = false;
    for (const queue of queues) {
      const next = queue[round];
      if (next === undefined) continue;
      progressed = true;
      picked.push(next);
      if (picked.length >= limit) break;
    }
    if (!progressed) break;
  }
  return picked;
}
