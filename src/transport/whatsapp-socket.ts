import {
  makeWASocket,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  Browsers,
  WAMessageStatus,
  decryptPollVote,
  jidNormalizedUser,
  type AuthenticationState,
  type WASocket,
  proto,
  type WAMessage,
  type WAUrlInfo
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import type { Readable } from 'node:stream';
import { readStreamWithCap, MediaTooLargeError } from '../agent/media-bounds';
import type { LinkPreviewOutcome, ResolvedLinkPreview } from '../agent/link-preview';
import pino from 'pino';
import { SessionOwnership } from './session-ownership';
import { isRecord } from '../domain/sqlite-values';
import { isPairedCreds } from './paired-creds';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ChatMessage, PairingState, PresenceMode } from '../domain/types';
import { MediaRetrievalError, type MediaDescriptor, type MediaDescriptorInput, type MediaKind } from '../domain/media-descriptor';
import type { ContactPresence } from '../domain/presence-tracker';
import { renderPollSummary, validatePollPayload, type PollPayload } from '../domain/poll-message';
import { randomBytes } from 'node:crypto';
import {
  buildBaileysContactsContent, buildBaileysLiveLocationMessage, buildBaileysLocationContent,
  renderContactSummary, renderLiveLocationSummary, renderLocationSummary,
  type ContactCardPayload, type LiveLocationPayload, type LiveLocationUpdate, type LocationPayload,
} from '../domain/location-contact-message';
import { parseBaileysShareable } from '../domain/shareable-sources';
import { resolveDataPath } from '../domain/data-dir';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import { canonicalizeParticipantJid, samePhoneIdentity } from '../crm/phone';
import { callerPnJid, normalizeCallEvent, type NormalizedCallEvent } from './call-events';
import {
  normalizeGroupMetadata,
  normalizeJoinRequestEvent,
  normalizeJoinRequestList,
  requireGroupJid,
  stripDevice,
  type GroupJoinRequestAction,
  type GroupJoinRequestEventInfo,
  type GroupJoinRequestInfo,
  type GroupMetadataSnapshot,
} from './group-admin';
import {
  normalizeLabelAssociation,
  normalizeLabelEdit,
  type NormalizedLabelEvent,
} from './label-events';
import {
  hasBaileysLegacyTapShape, parseBaileysInteractiveTap, type InteractiveSelection
} from '../domain/interactive-message';
import {
  createEgressProxyAgent,
  egressProxyFetchOptions,
  egressProxyStatus,
  type EgressProxyAgent,
  type EgressProxyResolution,
  type EgressProxyStatus,
} from './egress-proxy';

const VALID_PINO_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

/** #496: one contact's presence in one chat, normalized to the canonical chat id. */
export interface WhatsAppPresenceEvent {
  chatId: string;
  presence: ContactPresence;
  /** Baileys reports last-seen in seconds; normalized to epoch milliseconds. */
  lastSeenAt?: number;
}

export interface TeamProviderMessage {
  readonly accountJid: string;
  readonly phoneJid: string;
  readonly lidJid: string | null;
  readonly messageId: string;
  readonly observedAt: number;
  readonly text: string;
}
const directPhoneJid = /^\d{8,15}@s\.whatsapp\.net$/;
const directLidJid = /^\d{5,20}@lid$/;
const teamCommand = /^TC-(?:ID|CONSENT|REVOKE)(?:\s|$)/;

export interface WhatsAppReactionEvent {
  chatId: string;
  messageId: string;
  emoji: string;
  fromMe: boolean;
}

/** #497: one decrypted poll vote as Baileys delivered it (option-name hashes, not indexes). */
export interface WhatsAppPollVoteEvent {
  chatId: string;
  pollMessageId: string;
  voterJid: string;
  selectedHashes: Uint8Array[];
  votedAtMs: number;
}

/** #497: an inbound (or echoed) poll creation, with its decryption secret when present. */
export interface WhatsAppPollMessageEvent {
  chatId: string;
  pollMessageId: string;
  creatorJid: string;
  payload: PollPayload;
  messageSecret?: Uint8Array;
  timestampMs: number;
}

/** #451: transport liveness facts consumed by mute detection and readiness. */
export interface TransportLiveness {
  state: PairingState['state'];
  stateChangedAt: number;
  connectedAt: number | null;
  lastInboundAt: number | null;
  lastReceiptAt: number | null;
}

/**
 * #495: a sender edited a message; `text` is the corrected text. Stored-history
 * correction, replan and dispatch fencing consume these events, and dossier
 * re-extraction (#625) consumes them for fact lifecycle transitions.
 */
export interface WhatsAppMessageEditEvent {
  chatId: string;
  messageId: string;
  text: string;
  editedAt: number;
  fromMe: boolean;
  /** Canonical sender (group participant when present); the store verifies authorship. */
  sender: string;
  /**
   * The corrected message in full, for materializing a history-only
   * original the store has never seen. Live edits of known messages
   * ignore it.
   */
  fallbackMessage?: ChatMessage;
}

/** #495: a sender deleted a message for everyone. Carries no retracted content. */
export interface WhatsAppMessageDeleteEvent {
  chatId: string;
  messageId: string;
  deletedAt: number;
  fromMe: boolean;
  sender: string;
}

export interface WhatsAppMessageStatusEvent {
  chatId: string;
  messageId: string;
  status: NonNullable<ChatMessage['status']>;
  /** #492: receipt granularity for the event catalog; `played` still persists as `read`. */
  receipt?: 'sent' | 'delivered' | 'read' | 'played';
}

export function mapWhatsAppReceiptKind(status: number | null | undefined): WhatsAppMessageStatusEvent['receipt'] {
  switch (status) {
    case WAMessageStatus.SERVER_ACK: return 'sent';
    case WAMessageStatus.DELIVERY_ACK: return 'delivered';
    case WAMessageStatus.READ: return 'read';
    case WAMessageStatus.PLAYED: return 'played';
    default: return undefined;
  }
}

/** #499: one viewer's receipt on our own Status post. */
export interface WhatsAppStatusReceiptEvent {
  messageId: string;
  viewerJid: string;
  kind: 'delivered' | 'viewed';
  at: number;
}

function receiptTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Baileys receipt timestamps are unix seconds; tolerate ms too.
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (isRecord(value) && typeof value.low === 'number' && typeof value.high === 'number') {
    const seconds = value.low + value.high * 4_294_967_296;
    return seconds > 0 ? seconds * 1000 : undefined;
  }
  return undefined;
}

/**
 * #499: fold a Baileys receipt on a status@broadcast key into a per-viewer
 * status receipt. The viewer is key.participant; readTimestamp (or played)
 * means viewed, receiptTimestamp means delivered. Anything else — a chat
 * receipt, a missing participant, an empty receipt — maps to undefined so
 * status stats can never be invented from unrelated traffic.
 */
export function mapStatusReceipt(
  key: { remoteJid?: string | null; participant?: string | null; id?: string | null },
  receipt: { receiptTimestamp?: unknown; readTimestamp?: unknown; playedTimestamp?: unknown },
): WhatsAppStatusReceiptEvent | undefined {
  if (key.remoteJid !== 'status@broadcast' || !key.id || !key.participant) return undefined;
  const viewedAt = receiptTimestampMs(receipt.readTimestamp) ?? receiptTimestampMs(receipt.playedTimestamp);
  if (viewedAt !== undefined) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'viewed', at: viewedAt };
  }
  const deliveredAt = receiptTimestampMs(receipt.receiptTimestamp);
  if (deliveredAt !== undefined) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'delivered', at: deliveredAt };
  }
  return undefined;
}

/** #499: messages.update on a status key carries no timestamps; map its status. */
export function mapStatusUpdateReceipt(
  key: { remoteJid?: string | null; participant?: string | null; id?: string | null },
  status: number | null | undefined,
  now = Date.now(),
): WhatsAppStatusReceiptEvent | undefined {
  if (key.remoteJid !== 'status@broadcast' || !key.id || !key.participant) return undefined;
  if (status === WAMessageStatus.READ || status === WAMessageStatus.PLAYED) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'viewed', at: now };
  }
  if (status === WAMessageStatus.DELIVERY_ACK) {
    return { messageId: key.id, viewerJid: key.participant, kind: 'delivered', at: now };
  }
  return undefined;
}

export function mapWhatsAppMessageStatus(status: number | null | undefined): ChatMessage['status'] | undefined {
  switch (status) {
    case WAMessageStatus.PENDING: return 'pending';
    case WAMessageStatus.SERVER_ACK: return 'sent';
    case WAMessageStatus.DELIVERY_ACK: return 'delivered';
    case WAMessageStatus.READ:
    case WAMessageStatus.PLAYED: return 'read';
    default: return undefined;
  }
}

/**
 * WA-014: every close reason lands in exactly one class. Terminal conditions (logged out,
 * forbidden, replaced session) stop the lifecycle and request owner action; QR cycling is an
 * expected pairing restart with its own budget; everything else is a transient network failure
 * eligible for bounded retry. Never evade provider restrictions by retrying terminal codes.
 */
export type DisconnectClass = 'terminal' | 'qr_cycle' | 'transient';

export function classifyDisconnect(statusCode: number | undefined): DisconnectClass {
  if (statusCode === DisconnectReason.loggedOut || // 401
      statusCode === DisconnectReason.forbidden || // 403
      statusCode === 440) {                        // connectionReplaced
    return 'terminal';
  }
  if (statusCode === DisconnectReason.timedOut ||     // 408
      statusCode === DisconnectReason.restartRequired || // 515
      statusCode === 500) {
    return 'qr_cycle';
  }
  return 'transient';
}

/** WA-014: bounded retry lifecycle budgets. */
export const MAX_RECONNECT_ATTEMPTS = 8;
export const MAX_QR_CYCLES = 20;

/** The provider operations used by this client, not the full Baileys API. */
export type WhatsAppSocketPort = Pick<WASocket, 'sendMessage' | 'sendPresenceUpdate' | 'requestPairingCode' | 'end'> & {
  /** #504: raw proto relay for live-location sends; optional like readMessages. */
  relayMessage?: WASocket['relayMessage'];
  /** #331: optional so a provider without read receipts (and a test fake) can leave it out. */
  readMessages?: (keys: Array<{ remoteJid: string; id: string; fromMe?: boolean }>) => Promise<void>;
  /** #579: optional; asks the sender's phone to re-upload expired media. */
  updateMediaMessage?: (message: WAMessage) => Promise<WAMessage>;
  /** #500: optional like readMessages; rejectCall fails honestly when a port leaves it out. */
  rejectCall?: (callId: string, callFrom: string) => Promise<void>;
  /** #501: optional like rejectCall; group operations fail honestly when a port leaves them out. */
  groupMetadata?: (jid: string) => Promise<unknown>;
  groupInviteCode?: (jid: string) => Promise<string | undefined>;
  groupRevokeInvite?: (jid: string) => Promise<string | undefined>;
  /** #501 slice 2: participant/settings management, same optional-port rule. */
  groupCreate?: (subject: string, participants: string[]) => Promise<unknown>;
  groupParticipantsUpdate?: (
    jid: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ) => Promise<Array<{ jid?: string; status?: string }>>;
  groupUpdateSubject?: (jid: string, subject: string) => Promise<void>;
  groupUpdateDescription?: (jid: string, description?: string) => Promise<void>;
  updateProfilePicture?: (jid: string, content: Buffer) => Promise<void>;
  groupSettingUpdate?: (jid: string, setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked') => Promise<void>;
  groupMemberAddMode?: (jid: string, mode: 'admin_add' | 'all_member_add') => Promise<void>;
  groupJoinApprovalMode?: (jid: string, mode: 'on' | 'off') => Promise<void>;
  groupToggleEphemeral?: (jid: string, ephemeralExpiration: number) => Promise<void>;
  groupLeave?: (jid: string) => Promise<void>;
  /** #501 slice 3: join-request queue, same optional-port rule. */
  groupRequestParticipantsList?: (jid: string) => Promise<Array<Record<string, string>>>;
  groupRequestParticipantsUpdate?: (
    jid: string,
    participants: string[],
    action: 'approve' | 'reject',
  ) => Promise<Array<{ jid?: string; status?: string }>>;
  /** #580: optional like readMessages; fetchOlderHistory fails honestly when a port leaves it out. */
  fetchMessageHistory?: (
    count: number,
    oldestMsgKey: { remoteJid: string; id: string; fromMe?: boolean; participant?: string },
    oldestMsgTimestampMs: number
  ) => Promise<string>;
  /** #496: optional like readMessages; presence updates need a subscription per chat. */
  presenceSubscribe?: (jid: string) => Promise<void>;
  /** #493: optional like readMessages; verifyOnWhatsApp fails honestly when a port leaves it out. */
  onWhatsApp?: (...phoneNumber: string[]) => Promise<Array<{ jid: string; exists: boolean }> | undefined>;
  /** #502: optional like rejectCall; label writers fail honestly when a port leaves them out. */
  addLabel?: WASocket['addLabel'];
  addChatLabel?: WASocket['addChatLabel'];
  removeChatLabel?: WASocket['removeChatLabel'];
  ev: Pick<WASocket['ev'], 'on' | 'removeAllListeners'>;
  authState: { creds: Pick<AuthenticationState['creds'], 'registered'> };
  user?: Pick<NonNullable<WASocket['user']>, 'id' | 'lid' | 'name'>;
  signalRepository?: {lidMapping: Pick<NonNullable<WASocket['signalRepository']>['lidMapping'],'getPNForLID'|'getLIDForPN'>};
};

type BaileysConfig = Parameters<typeof makeWASocket>[0];
type SocketConfig = Omit<BaileysConfig, 'auth'>;
type SocketAuthState = {
  keys?: {
    get?: (type: 'lid-mapping', ids: string[]) => Record<string, unknown> | Promise<Record<string, unknown>>;
    set?: AuthenticationState['keys']['set'];
    clear?: AuthenticationState['keys']['clear'];
  };
  creds: WhatsAppSocketPort['authState']['creds'];
};
type AuthStateFactory<State> = (sessionDir: string) => Promise<{ state: State; saveCreds: () => Promise<void> }>;
type PairingSnapshot = Omit<PairingState, 'qrDataUrl' | 'pairingCode' | 'error'> & {
  qrDataUrl: string | null;
  pairingCode: string | null;
  error: string | null;
};

/** #580: delivery metadata for one parsed inbound message. */
export interface WhatsAppDeliveryMetadata {
  historical: boolean;
  /** Set only for history-sync deliveries: 'fetch' when an on-demand older-history request produced them. */
  historySource?: 'history' | 'fetch';
  /** Chat name carried by the history sync (group subject / contact name), when present. */
  nameHint?: string;
}

export type WhatsAppSocketOptions = {
  sessionDir?: string;
  audioTranscriber?: AudioTranscriber;
  onStateChange?: (state: PairingSnapshot) => void;
  onMessage?: (message: ChatMessage, metadata?: WhatsAppDeliveryMetadata) => void;
  onTeamProviderMessage?: (event: TeamProviderMessage) => void;
  onReaction?: (reaction: WhatsAppReactionEvent) => void;
  onMessageStatus?: (event: WhatsAppMessageStatusEvent) => void;
  /** #495: sender edits (MESSAGE_EDIT) with corrected text. */
  onMessageEdit?: (event: WhatsAppMessageEditEvent, metadata?: { historical: boolean }) => void;
  /** #495: sender deletes (REVOKE); the event carries no retracted content. */
  onMessageDelete?: (event: WhatsAppMessageDeleteEvent, metadata?: { historical: boolean }) => void;
  /** #497: decrypted poll votes (Baileys messages.update or the socket's own fallback decryption). */
  onPollVote?: (event: WhatsAppPollVoteEvent) => void;
  /** #497: a vote arrived but could not be decrypted; counted, never tallied. */
  onPollVoteUndecryptable?: (event: { chatId: string; pollMessageId: string }) => void;
  /** #497: inbound poll creations, so the caller can register them durably before the message lands. */
  onPollMessage?: (event: WhatsAppPollMessageEvent) => void;
  /**
   * #497: durable poll decryption context (creator + secret) backing both
   * Baileys' getMessage lookup and the socket's fallback vote decryption.
   */
  pollDecryptionContext?: (chatId: string, pollMessageId: string) =>
    Promise<{ creatorJid: string; secret: Uint8Array } | null>;
  /** #500: normalized inbound call events with canonical chat ids. */
  onCall?: (event: NormalizedCallEvent) => void;
  /** #501 slice 3: normalized group join-request events (created/revoked/rejected). */
  onGroupJoinRequest?: (event: GroupJoinRequestEventInfo) => void;
  /** #496: normalized contact presence with canonical chat ids. */
  onPresence?: (event: WhatsAppPresenceEvent) => void;
  /** #331: read live at connect and send time so settings changes apply without a restart. */
  presenceMode?: () => PresenceMode;
  /** #499: per-viewer receipts on our own Status posts. */
  onStatusReceipt?: (event: WhatsAppStatusReceiptEvent) => void;
  /** #502: normalized label edits/associations; association chat ids are canonicalized. */
  onLabelEvent?: (event: NormalizedLabelEvent) => void;
  /**
   * Normalization drops that used to vanish silently (undecryptable/stub
   * bodies, unresolved LIDs, unsupported types, parse exceptions). The
   * caller archives the sanitized raw message for replay; protocol and
   * reaction traffic is handled separately and never reported here.
   */
  onDroppedMessage?: (drop: {
    reason: string;
    raw: unknown;
    historical: boolean;
    messageId?: string;
  }) => void;
  /** WA-013/WA-014 test seams; production defaults preserve the current Baileys wiring. */
  versionProvider?: () => Promise<{ version: [number, number, number] }>;
  reconnectDelays?: { baseMs: number; maxMs: number };
  /** #580 test seam: how long a history batch may stay quiet / run before it settles. */
  historyFetchTiming?: { quietMs?: number; timeoutMs?: number };
  /** WA-017 test seam: media download as a stream so byte caps are enforced during
   * transfer. Production default preserves Baileys downloadMediaMessage behavior. */
  mediaDownloader?: (message: WAMessage) => Promise<Readable>;
  /**
   * #504: when true, image/video/document bytes are downloaded (bounded)
   * and attached to the ChatMessage for the Chatwoot mirror staging.
   * Absent/false preserves caption-only parsing — no extra downloads.
   */
  mediaCaptureEnabled?: () => boolean;
  /**
   * #494: resolved egress proxy for socket + media egress. `invalid`
   * refuses every start (fail-closed: never a silent direct fallback);
   * `none`/absent preserves direct egress.
   */
  egressProxy?: EgressProxyResolution;
  /**
   * #503: SSRF-guarded link-preview resolution for direct socket sends
   * (broadcasts). Ledger sends pass their resolved preview explicitly.
   */
  resolveLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>;
} & ({
  socketFactory?: undefined;
  authStateFactory?: AuthStateFactory<AuthenticationState>;
} | {
  socketFactory: (config: SocketConfig & { auth: SocketAuthState }) => WhatsAppSocketPort;
  authStateFactory?: AuthStateFactory<SocketAuthState>;
});

export interface BaileysParseOutcome {
  message?: ChatMessage;
  dropReason?: string;
}

// #497: messageSecret is a poll/event decryption key; like mediaKey it must
// never reach the on-disk inbound archive.
const STRIPPED_RAW_KEYS = new Set(['jpegThumbnail', 'mediaKey', 'messageSecret']);

/**
 * #579: extracts the durable media descriptor from an unwrapped Baileys
 * message — everything a later on-demand download needs, captured at
 * ingest without fetching bytes. A message whose media key is absent
 * (an archived replay: keys never reach the archive) yields a
 * descriptor honestly marked `missing_key` instead of a false promise.
 */
function longToNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null && 'low' in value && 'high' in value) {
    const low = (value as { low: unknown }).low;
    const high = (value as { high: unknown }).high;
    if (typeof low === 'number' && typeof high === 'number') return low + high * 4_294_967_296;
  }
  return undefined;
}

function bytesToHex(value: unknown): string | undefined {
  return value instanceof Uint8Array && value.length > 0 ? Buffer.from(value).toString('hex') : undefined;
}

function bytesToBase64(value: unknown): string | undefined {
  return value instanceof Uint8Array && value.length > 0 ? Buffer.from(value).toString('base64') : undefined;
}

interface BaileysMediaFields {
  url?: unknown; directPath?: unknown; mediaKey?: unknown; fileEncSha256?: unknown;
  fileSha256?: unknown; fileLength?: unknown; mimetype?: unknown; fileName?: unknown;
  width?: unknown; height?: unknown; seconds?: unknown; jpegThumbnail?: unknown;
}

export function extractBaileysMediaDescriptor(
  message: proto.IMessage | null | undefined,
  opts: { viewOnce?: boolean } = {}
): MediaDescriptorInput | undefined {
  if (!message) return undefined;
  const candidates: Array<{ kind: MediaKind; fields: BaileysMediaFields | null | undefined }> = [
    { kind: 'image', fields: message.imageMessage },
    { kind: 'video', fields: message.videoMessage },
    { kind: 'audio', fields: message.audioMessage },
    { kind: 'document', fields: message.documentMessage },
    { kind: 'sticker', fields: message.stickerMessage },
  ];
  const found = candidates.find((c) => c.fields);
  if (!found?.fields) return undefined;
  const f = found.fields;
  const mediaKey = bytesToBase64(f.mediaKey);
  const directPath = typeof f.directPath === 'string' && f.directPath ? f.directPath : undefined;
  const url = typeof f.url === 'string' && f.url ? f.url : undefined;
  const viewOnce = opts.viewOnce === true;
  return {
    kind: found.kind,
    transport: 'baileys',
    ...(typeof f.mimetype === 'string' && f.mimetype ? { mimetype: f.mimetype } : {}),
    ...(typeof f.fileName === 'string' && f.fileName ? { fileName: f.fileName } : {}),
    ...(longToNumber(f.fileLength) !== undefined ? { sizeBytes: longToNumber(f.fileLength) } : {}),
    ...(typeof f.width === 'number' ? { width: f.width } : {}),
    ...(typeof f.height === 'number' ? { height: f.height } : {}),
    ...(typeof f.seconds === 'number' ? { durationSeconds: f.seconds } : {}),
    ...(bytesToHex(f.fileSha256) ? { sha256: bytesToHex(f.fileSha256) } : {}),
    ...(viewOnce ? { viewOnce: true } : {}),
    ...(!mediaKey || (!directPath && !url) ? { unavailableReason: 'missing_key' as const } : {}),
    ...(f.jpegThumbnail instanceof Uint8Array && f.jpegThumbnail.length > 0 ? { thumbnail: f.jpegThumbnail } : {}),
    retrieval: {
      transport: 'baileys',
      ...(directPath ? { directPath } : {}),
      ...(url ? { url } : {}),
      ...(mediaKey ? { mediaKey } : {}),
      ...(bytesToHex(f.fileEncSha256) ? { fileEncSha256: bytesToHex(f.fileEncSha256) } : {}),
    },
  };
}

/** Rebuilds the minimal WAMessage Baileys needs to re-download from a descriptor. */
function baileysMessageFromDescriptor(descriptor: MediaDescriptor): WAMessage {
  if (descriptor.retrieval.transport !== 'baileys') {
    throw new MediaRetrievalError('transport_unavailable', 'Descriptor does not carry Baileys retrieval material');
  }
  const r = descriptor.retrieval;
  const media = {
    ...(r.url ? { url: r.url } : {}),
    ...(r.directPath ? { directPath: r.directPath } : {}),
    ...(r.mediaKey ? { mediaKey: Buffer.from(r.mediaKey, 'base64') } : {}),
    ...(r.fileEncSha256 ? { fileEncSha256: Buffer.from(r.fileEncSha256, 'hex') } : {}),
    ...(descriptor.sha256 ? { fileSha256: Buffer.from(descriptor.sha256, 'hex') } : {}),
    ...(descriptor.sizeBytes !== undefined ? { fileLength: descriptor.sizeBytes } : {}),
    ...(descriptor.mimetype ? { mimetype: descriptor.mimetype } : {}),
    ...(descriptor.fileName ? { fileName: descriptor.fileName } : {}),
  };
  const message: proto.IMessage =
    descriptor.kind === 'image' ? { imageMessage: media } :
    descriptor.kind === 'video' ? { videoMessage: media } :
    descriptor.kind === 'audio' ? { audioMessage: media } :
    descriptor.kind === 'sticker' ? { stickerMessage: media } :
    { documentMessage: media };
  return {
    key: { remoteJid: descriptor.chatId, id: descriptor.messageId, fromMe: false },
    message,
  };
}

/**
 * JSON-safe copy of a raw WAMessage for the inbound archive: media bytes
 * and decryption keys never reach disk, media metadata (mimetype, caption,
 * file name) is kept, and protobuf Long timestamps become numbers.
 */
function readOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readStubType(value: unknown): proto.WebMessageInfo.StubType | undefined {
  if (typeof value !== 'number') return undefined;
  const candidates: proto.WebMessageInfo.StubType[] = Object.values(proto.WebMessageInfo.StubType)
    .filter((stub): stub is proto.WebMessageInfo.StubType => typeof stub === 'number');
  return candidates.find(stub => (stub as number) === value);
}

export function sanitizeBaileysRawMessage(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw;
  if (raw instanceof Uint8Array) return undefined;
  if (Array.isArray(raw)) return raw.map(item => sanitizeBaileysRawMessage(item));
  if (!isRecord(raw)) return raw;
  const record = raw;
  if (typeof record.low === 'number' && typeof record.high === 'number' &&
      Object.keys(record).every(key => ['low', 'high', 'unsigned'].includes(key))) {
    return record.low + record.high * 4_294_967_296;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (STRIPPED_RAW_KEYS.has(key)) continue;
    const sanitized = sanitizeBaileysRawMessage(value);
    if (sanitized !== undefined) clean[key] = sanitized;
  }
  return clean;
}

function prepareSocket<State extends SocketAuthState>(
  loadAuth: AuthStateFactory<State>,
  createSocket: (config: SocketConfig & { auth: State }) => WhatsAppSocketPort
) {
  return async (dir: string, guardWrite: (write: () => void | Promise<void>) => Promise<void>) => {
    const { state, saveCreds } = await loadAuth(dir);
    const keys = state.keys;
    const getKeys = keys?.get;
    const setKeys = keys?.set;
    const clearKeys = keys?.clear;
    const guardedState: State = keys ? { ...state, keys: {
      ...keys,
      ...(getKeys ? { get: getKeys.bind(keys) } : {}),
      ...(setKeys ? { set: (data: Parameters<NonNullable<typeof setKeys>>[0]) => guardWrite(() => setKeys.call(keys, data)) } : {}),
      ...(clearKeys ? { clear: () => guardWrite(() => clearKeys.call(keys)) } : {}),
    } } : state;
    return {
      state: guardedState,
      saveCreds: () => guardWrite(saveCreds),
      connect: (config: SocketConfig) => createSocket({ ...config, auth: guardedState })
    };
  };
}

function missingMessageIdError() {
  return Object.assign(new Error('WhatsApp send outcome is ambiguous: native message ID missing'), {
    code: 'WHATSAPP_ACCEPTANCE_AMBIGUOUS'
  });
}

export class WhatsAppSocketClient {
  private sock: WhatsAppSocketPort | null = null;
  private authState: SocketAuthState | null = null;
  private sessionDir: string;
  private sessionOwner?: SessionOwnership;
  private activeStarts = 0;
  private activeTeardowns = 0;
  private uncertainTeardown = false;
  private uncertainCredentialWrites = false;
  private pendingLogoutPurge = false;
  private readonly credentialWrites = new Set<Promise<void>>();
  private audioTranscriber?: AudioTranscriber;
  private onStateChange?: (state: PairingSnapshot) => void;
  private readonly onTeamProviderMessage?: (event: TeamProviderMessage) => void;
  private onMessageCallback?: (message: ChatMessage, metadata?: WhatsAppDeliveryMetadata) => void;
  // #580: in-flight older-history fetches, keyed by canonical chat id. A
  // batch settles when its count arrives, when the stream stays quiet, on
  // timeout, or when the socket generation that issued it retires.
  private readonly pendingHistoryFetches = new Map<string, {
    requested: number;
    received: number;
    generation: number;
    quietTimer: ReturnType<typeof setTimeout> | null;
    hardTimer: ReturnType<typeof setTimeout>;
    resolve: (result: { requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }) => void;
  }>();
  private readonly historyFetchTiming: { quietMs: number; timeoutMs: number };
  private onReactionCallback?: (reaction: WhatsAppReactionEvent) => void;
  private onDroppedMessageCallback?: WhatsAppSocketOptions['onDroppedMessage'];
  private onMessageStatusCallback?: (event: WhatsAppMessageStatusEvent) => void;
  private onMessageEditCallback?: WhatsAppSocketOptions['onMessageEdit'];
  private onMessageDeleteCallback?: WhatsAppSocketOptions['onMessageDelete'];
  private onCallCallback?: (event: NormalizedCallEvent) => void;
  private onGroupJoinRequestCallback?: (event: GroupJoinRequestEventInfo) => void;
  private onPresenceCallback?: (event: WhatsAppPresenceEvent) => void;
  private presenceModeProvider?: () => PresenceMode;
  /** #496: chats this socket generation already subscribed to presence for. */
  private presenceSubscribed = new Set<string>();
  private presenceSubscribedGeneration = -1;
  private onStatusReceiptCallback?: (event: WhatsAppStatusReceiptEvent) => void;
  private onPollVoteCallback?: (event: WhatsAppPollVoteEvent) => void;
  private onPollVoteUndecryptableCallback?: (event: { chatId: string; pollMessageId: string }) => void;
  private onPollMessageCallback?: (event: WhatsAppPollMessageEvent) => void;
  private pollDecryptionContext?: WhatsAppSocketOptions['pollDecryptionContext'];
  private onLabelEventCallback?: (event: NormalizedLabelEvent) => void;
  // WA-016: every insertion path into these caches enforces the bound (FIFO eviction).
  private static readonly MAX_RAW_MESSAGES = 500;
  private static readonly MAX_TRANSPORT_JIDS = 1000;
  private rawMessages = new Map<string, WAMessage>();
  private transportJids = new Map<string, string>();
  /** Phone JIDs whose LID the client looks up from WhatsApp when a LID chat is unknown. */
  private knownPhonesProvider?: () => readonly string[];
  private knownPhonesResolvedAt = 0;
  private static readonly KNOWN_PHONES_REFRESH_MS = 60_000;
  private static readonly MAX_KNOWN_PHONES = 60;

  /**
   * The numbers the business already knows (the CEO, the team roster). A message from one of
   * them can arrive under a LID with no phone attached and no stored mapping; the client then
   * asks WhatsApp for these numbers' LIDs and matches.
   */
  /** The LID a phone chat is reached over, once the client has learned it. */
  lidFor(phoneChatId: string): string | undefined {
    const transport = this.transportJids.get(phoneChatId);
    return transport && directLidJid.test(jidNormalizedUser(transport)) ? jidNormalizedUser(transport) : undefined;
  }

  setKnownPhonesProvider(provider: () => readonly string[]): void {
    this.knownPhonesProvider = provider;
    this.knownPhonesResolvedAt = 0;
  }

  private async resolveLidFromKnownPhones(lid: string): Promise<string | undefined> {
    const cached = this.transportJids.get(lid);
    if (cached && directPhoneJid.test(cached)) return cached;
    const mapping = this.sock?.signalRepository?.lidMapping;
    const provider = this.knownPhonesProvider;
    if (!mapping || !provider || Date.now() - this.knownPhonesResolvedAt < WhatsAppSocketClient.KNOWN_PHONES_REFRESH_MS) return undefined;
    this.knownPhonesResolvedAt = Date.now();
    const phones = [...new Set(provider().map((phone) => phone.replace(/\D/g, '')).filter((digits) => digits.length >= 8))]
      .slice(0, WhatsAppSocketClient.MAX_KNOWN_PHONES);
    let match: string | undefined;
    for (const digits of phones) {
      const phoneJid = `${digits}@s.whatsapp.net`;
      try {
        const found = await mapping.getLIDForPN(phoneJid);
        const foundLid = found ? jidNormalizedUser(found) : undefined;
        if (!foundLid || !directLidJid.test(foundLid)) continue;
        this.boundedCacheSet(this.transportJids, phoneJid, foundLid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
        this.boundedCacheSet(this.transportJids, foundLid, phoneJid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
        if (foundLid === lid) match = phoneJid;
      } catch (err) {
        logEvent('warn', 'whatsapp_known_phone_lid_lookup_failed', { error: describeErrorDetail(err) });
      }
    }
    return match;
  }

  /**
   * WA-016: the ONLY way these caches grow. A cache set always enforces the documented
   * bound, so no insertion path can leak memory in a long-running session.
   */
  private boundedCacheSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    if (map.has(key)) map.delete(key); // refresh FIFO position
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /**
   * WA-016: quote cache identity is (chat, message), never the bare provider message id -
   * a bare id could resolve a quote against a different contact's message.
   */
  private quoteKey(chatId: string, messageId: string): string {
    return JSON.stringify([chatId, messageId]);
  }
  private currentState: PairingState = {
    state: 'disconnected',
    updatedAt: Date.now()
  };
  // #451: transport liveness facts for mute detection. stateChangedAt moves
  // only when the state value changes (updatedAt also moves on error-only
  // updates), so stuck-connecting age measures time in state, not noise.
  private stateChangedAt = Date.now();
  private connectedAt: number | null = null;
  private lastInboundAt: number | null = null;
  private lastReceiptAt: number | null = null;
  private isConnecting = false;
  private isExplicitlyClosed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private pairingCodeRequestedNumber: string | null = null;
  /** #201: the raw QR payload behind the current qr_ready state; memory only, never in state or logs. */
  private pairingQr: string | undefined;
  private startMutex: Promise<void> = Promise.resolve();
  // WA-013: every lifecycle transition bumps the generation; callbacks from retired
  // generations fence themselves before mutating state.
  private socketGeneration = 0;
  private qrCycleCount = 0;
  private readonly loadSocket: ReturnType<typeof prepareSocket>;
  private readonly versionProvider: () => Promise<{ version: [number, number, number] }>;
  private readonly reconnectDelays: { baseMs: number; maxMs: number };
  private readonly mediaDownloader: (message: WAMessage) => Promise<Readable>;
  private readonly mediaCaptureEnabled?: () => boolean;
  // #494: one agent for the client's life — reconnects and watchdog
  // recycles reuse it, so proxied egress cannot lapse between generations.
  private readonly resolveLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>;
  private readonly egressProxyResolution: EgressProxyResolution;
  private readonly egressProxyAgent?: EgressProxyAgent;
  private egressProxyOutcome?: { reachable: boolean; at: number; error?: string };

  constructor(options: WhatsAppSocketOptions = {}) {
    this.sessionDir = options.sessionDir ?? resolveDataPath(DATA_DIRECTORIES.session.dir);
    this.audioTranscriber = options.audioTranscriber;
    this.mediaCaptureEnabled = options.mediaCaptureEnabled;
    this.onStateChange = options.onStateChange;
    this.onMessageCallback = options.onMessage;
    this.onTeamProviderMessage = options.onTeamProviderMessage;
    this.onReactionCallback = options.onReaction;
    this.onDroppedMessageCallback = options.onDroppedMessage;
    this.onMessageStatusCallback = options.onMessageStatus;
    this.onMessageEditCallback = options.onMessageEdit;
    this.onMessageDeleteCallback = options.onMessageDelete;
    this.onPresenceCallback = options.onPresence;
    this.presenceModeProvider = options.presenceMode;
    this.onCallCallback = options.onCall;
    this.onGroupJoinRequestCallback = options.onGroupJoinRequest;
    this.onStatusReceiptCallback = options.onStatusReceipt;
    this.onPollVoteCallback = options.onPollVote;
    this.onPollVoteUndecryptableCallback = options.onPollVoteUndecryptable;
    this.onPollMessageCallback = options.onPollMessage;
    this.pollDecryptionContext = options.pollDecryptionContext;
    this.onLabelEventCallback = options.onLabelEvent;
    this.loadSocket = options.socketFactory
      ? prepareSocket(options.authStateFactory ?? useMultiFileAuthState, options.socketFactory)
      : prepareSocket(options.authStateFactory ?? useMultiFileAuthState, makeWASocket);
    this.versionProvider = options.versionProvider ?? (async () => {
      try {
        const waWeb = await fetchLatestWaWebVersion();
        if (waWeb.isLatest) return waWeb;
      } catch {
        // Fall through to Baileys' bundled version lookup.
      }
      return fetchLatestBaileysVersion();
    });
    this.resolveLinkPreview = options.resolveLinkPreview;
    this.reconnectDelays = options.reconnectDelays ?? { baseMs: 500, maxMs: 15_000 };
    this.historyFetchTiming = {
      quietMs: options.historyFetchTiming?.quietMs ?? 1500,
      timeoutMs: options.historyFetchTiming?.timeoutMs ?? 30_000,
    };
    this.egressProxyResolution = options.egressProxy ?? { kind: 'none' };
    if (this.egressProxyResolution.kind === 'configured') {
      this.egressProxyAgent = createEgressProxyAgent(this.egressProxyResolution.config, {
        onOutcome: (outcome) => {
          const previous = this.egressProxyOutcome;
          this.egressProxyOutcome = outcome.ok
            ? { reachable: true, at: Date.now() }
            : { reachable: false, at: Date.now(), error: outcome.error };
          // Log transitions only: a dead proxy under bounded reconnect
          // would otherwise spam one line per attempt.
          if (previous?.reachable !== outcome.ok) {
            logEvent(outcome.ok ? 'info' : 'warn', 'whatsapp_egress_proxy_outcome', {
              endpoint: egressProxyStatus(this.egressProxyResolution, undefined).endpoint,
              reachable: outcome.ok,
              ...(outcome.ok ? {} : { error: outcome.error }),
            });
          }
        },
      });
    }
    const agent = this.egressProxyAgent;
    const resolution = this.egressProxyResolution;
    this.mediaDownloader = options.mediaDownloader
      ?? ((message) => {
        const updateMediaMessage = this.sock?.updateMediaMessage;
        return downloadMediaMessage(message, 'stream', agent && resolution.kind === 'configured'
          ? { options: egressProxyFetchOptions(agent, resolution.config) }
          : {}, updateMediaMessage
          // #579: an expired CDN object triggers a re-upload request to the
          // sender's phone before the download is declared expired.
          ? { reuploadRequest: (m) => updateMediaMessage(m), logger: pino({ level: 'warn' }) }
          : undefined);
      });
  }

  /** #494: credential-free proxy facts for readiness, status and doctor surfaces. */
  getEgressProxyStatus(): EgressProxyStatus {
    return egressProxyStatus(this.egressProxyResolution, this.egressProxyOutcome);
  }

  /**
   * #579: re-downloads a message's media from its durable descriptor,
   * through the same fetchAgent egress (#494) as ingest downloads. A
   * CDN object WhatsApp no longer serves (after a re-upload attempt)
   * maps to the typed `expired` failure; anything else is a transport
   * outage the descriptor survives.
   */
  async downloadMediaStream(descriptor: MediaDescriptor): Promise<Readable> {
    if (descriptor.retrieval.transport !== 'baileys' || !descriptor.retrieval.mediaKey) {
      throw new MediaRetrievalError('expired', 'This media can no longer be retrieved (its retrieval key was not retained)');
    }
    try {
      return await this.mediaDownloader(baileysMessageFromDescriptor(descriptor));
    } catch (error) {
      const status = isRecord(error) ? error.status : undefined;
      if (status === 404 || status === 410 || status === 416) {
        throw new MediaRetrievalError('expired', 'WhatsApp no longer serves this media');
      }
      throw error;
    }
  }

  /** Trust the current authenticated socket, never a browser or parsed chat identity. */
  getVerifiedReceivingAccount(): string | undefined {
    const socket=this.sock;
    if(this.currentState.state!=='connected'||!isPairedCreds(socket?.authState.creds)||!socket?.user?.id)return undefined;
    const jid=jidNormalizedUser(socket.user.id);
    return directPhoneJid.test(jid)?jid:undefined;
  }

  private async interceptTeamCommand(raw:WAMessage,type:'notify'|'append',socket:WhatsAppSocketPort,generation:number):Promise<boolean> {
    if(!this.onTeamProviderMessage)return false;
    const text=raw.message?.conversation??raw.message?.extendedTextMessage?.text;
    if(typeof text!=='string'||!teamCommand.test(text))return false;
    // Reserved messages never enter the generic reply/autopilot path, even if malformed or rejected.
    if(type!=='notify'||raw.key.fromMe!==false||raw.key.participant||!raw.key.remoteJid
      ||!raw.key.id||raw.key.id.length>256||text.length>256||raw.messageStubType)return true;
    const account=this.getVerifiedReceivingAccount();
    const observedAt=Number(raw.messageTimestamp)*1000,now=Date.now();
    if(!account||!Number.isSafeInteger(observedAt)||observedAt<=0||observedAt>now+5000||now-observedAt>300000)return true;
    const primary=jidNormalizedUser(raw.key.remoteJid),alt=raw.key.remoteJidAlt?jidNormalizedUser(raw.key.remoteJidAlt):undefined;
    let phone:string|undefined,lid:string|null=null;
    if(directPhoneJid.test(primary)){phone=primary;if(alt){if(!directLidJid.test(alt))return true;lid=alt;}}
    else if(directLidJid.test(primary)){lid=primary;if(alt){if(!directPhoneJid.test(alt))return true;phone=alt;}}
    else return true;
    if(lid){
      const mapping=socket.signalRepository?.lidMapping;
      if(!mapping)return true;
      const resolved=await mapping.getPNForLID(lid);
      if(!resolved)return true;
      const canonical=jidNormalizedUser(resolved);
      if(!directPhoneJid.test(canonical)||(phone&&phone!==canonical))return true;
      const reverse=await mapping.getLIDForPN(canonical);
      if(!reverse||jidNormalizedUser(reverse)!==lid)return true;
      phone=canonical;
    }
    if(!phone||phone===account||generation!==this.socketGeneration||this.sock!==socket||this.getVerifiedReceivingAccount()!==account)return true;
    this.onTeamProviderMessage(Object.freeze({accountJid:account,phoneJid:phone,lidJid:lid,messageId:raw.key.id,observedAt,text}));
    return true;
  }

  /** #201: the raw QR text while a QR is shown, for rendering in a terminal over an authorized channel. */
  getPairingQrText(): string | undefined {
    return this.currentState.state === 'qr_ready' ? this.pairingQr : undefined;
  }

  getState(): PairingState {
    return { ...this.currentState };
  }

  /** #451: in-memory liveness facts; the durable copies live in TransportHealthStore. */
  getLiveness(): TransportLiveness {
    return {
      state: this.currentState.state,
      stateChangedAt: this.stateChangedAt,
      connectedAt: this.currentState.state === 'connected' ? this.connectedAt : null,
      lastInboundAt: this.lastInboundAt,
      lastReceiptAt: this.lastReceiptAt,
    };
  }

  /**
   * #451: recycle a silent-dead socket — end the current generation and
   * reconnect through the normal start machinery, without flushing
   * credentials (FL-055: a post-pairing session must survive reconnects).
   * Only a connected or stuck-connecting socket may recycle; QR pairing,
   * terminal failure and explicit disconnects belong to the owner. Returns
   * false when a guard refuses, so the watchdog can count the attempt
   * without pretending a recycle happened.
   */
  async recycle(): Promise<boolean> {
    const state = this.currentState.state;
    if (state !== 'connected' && state !== 'connecting') return false;
    if (this.isExplicitlyClosed || this.pendingLogoutPurge ||
        this.uncertainTeardown || this.uncertainCredentialWrites) return false;
    if (this.activeStarts > 0 || this.activeTeardowns > 0) return false;
    if (state === 'connecting' && !this.sock) return false;
    logEvent('warn', 'whatsapp_socket_recycle', { state });
    await this.start(undefined, { viaReconnect: true, recycle: true });
    return true;
  }

  private ensureSessionOwnership(): SessionOwnership {
    return this.sessionOwner ??= SessionOwnership.acquire(this.sessionDir);
  }

  private clearOwnedCredentials(): void {
    const owner = this.ensureSessionOwnership();
    try {
      owner.clearCredentials();
    } catch (error) {
      // A partial purge may leave inconsistent credentials. Keep the lease
      // until process exit, just as for an uncertain transport shutdown.
      this.uncertainCredentialWrites = true;
      throw error;
    }
    this.authState = null;
  }

  private releaseSessionIfIdle(): void {
    if (!this.isExplicitlyClosed || this.sock || this.activeStarts || this.activeTeardowns ||
        this.credentialWrites.size || this.uncertainTeardown || this.uncertainCredentialWrites) return;
    const purging = this.pendingLogoutPurge;
    if (purging) {
      try {
        this.clearOwnedCredentials();
        this.pendingLogoutPurge = false;
      } catch (error) {
        this.setState({ state: 'failed', error: error instanceof Error ? error.message : 'Session logout cleanup failed' });
        return;
      }
    }
    this.sessionOwner?.release();
    this.sessionOwner = undefined;
    if (purging) {
      this.setState({ state: 'disconnected', error: 'Session logged out. Please re-pair your WhatsApp device.' });
    }
  }

  private trackCredentialWrite(generation: number, write: () => void | Promise<void>): Promise<void> {
    if (generation !== this.socketGeneration || !this.sessionOwner) {
      return Promise.reject(new Error('Retired WhatsApp socket cannot write session credentials'));
    }
    const pending = Promise.resolve().then(write);
    this.credentialWrites.add(pending);
    const settled = () => {
      this.credentialWrites.delete(pending);
      this.releaseSessionIfIdle();
    };
    void pending.then(settled, () => {
      // A failed write may leave a partial file, and batched deletions may
      // leave sibling writes running. Retain ownership until process exit.
      this.uncertainCredentialWrites = true;
      settled();
    });
    return pending;
  }

  /** Clear an idle session only while holding its exclusive ownership guard. */
  public clearSession(): void {
    if (this.sock || this.activeStarts || this.activeTeardowns || this.credentialWrites.size || this.uncertainTeardown || this.uncertainCredentialWrites) {
      throw new Error('Cannot clear a session while its transport or credential writes are active');
    }
    const existing = this.sessionOwner;
    const owner = this.ensureSessionOwnership();
    try {
      this.clearOwnedCredentials();
    } finally {
      if (!existing && !this.uncertainCredentialWrites) {
        owner.release();
        this.sessionOwner = undefined;
      }
    }
  }

  private setState(updates: Partial<PairingState>) {
    if (updates.state !== undefined && updates.state !== this.currentState.state) {
      this.stateChangedAt = Date.now();
      if (updates.state === 'connected') this.connectedAt = this.stateChangedAt;
    }
    this.currentState = {
      ...this.currentState,
      ...updates,
      updatedAt: Date.now()
    };
    if ('error' in updates && updates.error === undefined) delete this.currentState.error;
    if ('qrDataUrl' in updates && updates.qrDataUrl === undefined) delete this.currentState.qrDataUrl;
    if (this.currentState.state !== 'qr_ready' || !this.currentState.qrDataUrl) this.pairingQr = undefined;
    if ('pairingCode' in updates && updates.pairingCode === undefined) delete this.currentState.pairingCode;

    // Emit a JSON-normalized snapshot where cleared fields are explicitly null
    const snapshot = {
      ...this.currentState,
      qrDataUrl: this.currentState.qrDataUrl ?? null,
      pairingCode: this.currentState.pairingCode ?? null,
      error: this.currentState.error ?? null
    };
    this.onStateChange?.(snapshot);
  }

  /**
   * Initializes and starts the WhatsApp socket connection with serialization mutex
   */
  async start(pairingPhoneNumber?: string, options?: { refresh?: boolean; viaReconnect?: boolean; recycle?: boolean }): Promise<void> {
    // A deliberate start (UI, pairing request) is a new pairing epoch: retry budgets reset.
    // Timer-driven restarts keep counting so WA-014's bounded budget can actually exhaust.
    if (!options?.viaReconnect) {
      this.reconnectAttempts = 0;
      this.qrCycleCount = 0;
    }
    const queuedGeneration = this.socketGeneration;
    this.activeStarts++;
    const priorMutex = this.startMutex;
    let releaseMutex!: () => void;
    this.startMutex = new Promise<void>((resolve) => { releaseMutex = resolve; });
    await priorMutex.catch((err) => {
      logEvent('warn', 'whatsapp_start_previous_failed', { error: describeErrorDetail(err) });
    });

    try {
      if ((options?.viaReconnect || this.isExplicitlyClosed) && queuedGeneration !== this.socketGeneration) return;
      await this.internalStart(pairingPhoneNumber, options);
    } finally {
      releaseMutex();
      this.activeStarts--;
      this.releaseSessionIfIdle();
    }
  }

  private async internalStart(pairingPhoneNumber?: string, options?: { refresh?: boolean; viaReconnect?: boolean; recycle?: boolean }): Promise<void> {
    if (this.pendingLogoutPurge) {
      this.setState({ state: 'failed', error: 'Session logout cleanup is still pending' });
      return;
    }
    if (this.activeTeardowns) {
      this.setState({ state: 'failed', error: 'Previous transport shutdown is still pending; retry after shutdown' });
      return;
    }
    // #494: an invalid proxy config refuses the connection outright.
    // Connecting direct would silently defeat the owner's egress policy,
    // so the failure is terminal until the config is fixed or unset.
    if (this.egressProxyResolution.kind === 'invalid') {
      this.isConnecting = false;
      this.setState({
        state: 'failed',
        error: `Egress proxy configuration is invalid: ${this.egressProxyResolution.error}. Fix WA_EGRESS_PROXY_URL or unset it to restore direct egress; the socket will not connect directly while a proxy is configured.`,
      });
      return;
    }
    // #451: a watchdog recycle replaces a stuck-connecting socket instead of
    // deferring to it; unlike refresh it never clears credentials.
    if (this.isConnecting && !options?.refresh && !options?.recycle) return;
    const generation = ++this.socketGeneration;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.isExplicitlyClosed = false;

    try {
      this.ensureSessionOwnership();
    } catch (error) {
      this.isConnecting = false;
      this.setState({ state: 'failed', error: error instanceof Error ? error.message : 'Session ownership unavailable' });
      return;
    }

    if (pairingPhoneNumber) {
      this.pairingCodeRequestedNumber = pairingPhoneNumber.replace(/\D/g, '');
    } else if (options?.refresh || !pairingPhoneNumber) {
      this.pairingCodeRequestedNumber = null;
    }

    // Clean up any existing socket before reconnecting to prevent session conflicts
    if (this.sock) {
      await this.endCurrentSocket('whatsapp_socket_cleanup_failed');
      if (generation !== this.socketGeneration) return;
    }

    this.isConnecting = true;
    this.setState({ state: 'connecting', error: undefined });

    try {
      if (options?.viaReconnect && this.credentialWrites.size) {
        await Promise.allSettled(this.credentialWrites);
        if (generation !== this.socketGeneration) return;
      }
      if (this.uncertainTeardown || this.uncertainCredentialWrites) throw new Error('Previous WhatsApp transport shutdown or credential writes are uncertain; restart the owning runtime');
      if (this.credentialWrites.size) throw new Error('Previous session credential writes are pending; retry after they settle');
      const owner = this.ensureSessionOwnership();
      if (options?.refresh) {
        this.clearOwnedCredentials();
      }
      const { state, saveCreds, connect } = await this.loadSocket(owner.sessionDir, (write) => this.trackCredentialWrite(generation, write));

      // NOTE: We intentionally do NOT auto-flush credentials here based on `registered: false`.
      // After a successful QR scan, Baileys saves credentials with `me` populated but `registered: false`.
      // The `registered` flag is only set to `true` later, inside messages-recv.js after CB:success.
      // Auto-flushing on `me && !registered` wipes a valid post-pairing session and forces a new QR —
      // that is the exact login-loop bug. Session cleanup only happens on an explicit logout (401).

      // WA-013: a disconnect() or a newer start() that landed during the auth await
      // owns the lifecycle now; this older attempt must stop before touching the socket.
      if (generation !== this.socketGeneration) return;

      this.authState = state;
      const { version } = await this.versionProvider();
      if (generation !== this.socketGeneration) return;

      const requestedLevel = (process.env.BAILEYS_LOG_LEVEL ?? '').trim().toLowerCase();
      const logger = pino({ level: VALID_PINO_LEVELS.has(requestedLevel) ? requestedLevel : 'warn' });

      let sock: WhatsAppSocketPort;
      try {
        sock = connect({
          version,
          logger,
          printQRInTerminal: false,
          browser: Browsers.ubuntu('Chrome'),
          syncFullHistory: false,
          // #331: online_when_replying connects invisibly and only appears
          // around sends; always_online keeps the historical behavior.
          markOnlineOnConnect: this.presenceModeProvider?.() !== 'online_when_replying',
          connectTimeoutMs: 60_000,
          defaultQueryTimeoutMs: 60_000,
          // #494: the same agent serves the ws upgrade (agent) and media
          // upload/download (fetchAgent), so no Baileys egress path can
          // bypass the configured proxy.
          ...(this.egressProxyAgent ? { agent: this.egressProxyAgent, fetchAgent: this.egressProxyAgent } : {}),
          // #497: Baileys decrypts poll votes on receive only when getMessage
          // can return the poll creation message (its messageSecret). Serve
          // the raw cache first, then the durable poll store, so votes keep
          // decrypting after restarts and cache evictions.
          getMessage: async (key) => {
            if (!key?.id || !key.remoteJid) return undefined;
            const cached = this.rawMessages.get(this.quoteKey(key.remoteJid, key.id));
            if (cached?.message) return cached.message;
            if (!this.pollDecryptionContext) return undefined;
            try {
              const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
              const context = await this.pollDecryptionContext(chatId, key.id);
              return context ? { messageContextInfo: { messageSecret: context.secret } } : undefined;
            } catch {
              return undefined;
            }
          }
        });
      } catch (error) {
        this.uncertainTeardown = true;
        throw error;
      }
      // A factory may synchronously re-enter disconnect(). Never attach or leak
      // a socket whose generation lost ownership during construction.
      if (!this.adoptSocket(sock, generation)) {
        await this.retireSocket(sock, 'whatsapp_stale_socket_cleanup_failed');
        return;
      }

      // WA-013: credential writes flush only while this socket generation is current.
      sock.ev.on('creds.update', async () => {
        if (generation !== this.socketGeneration) return;
        try {
          await saveCreds();
        } catch (err) {
          logEvent('error', 'whatsapp_credentials_save_failed', { error: describeErrorDetail(err) });
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (generation !== this.socketGeneration) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.isConnecting = false;
          const socket = this.sock;
          if (socket && this.pairingCodeRequestedNumber && !socket.authState?.creds?.registered) {
            try {
              const code = await socket.requestPairingCode(this.pairingCodeRequestedNumber);
              if (generation !== this.socketGeneration || this.sock !== socket) return;
              this.setState({
                state: 'pairing_code_ready',
                pairingCode: code,
                qrDataUrl: undefined,
                error: undefined
              });
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.setState({ error: `Failed to request pairing code: ${msg}` });
            }
          } else {
            try {
              const dataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
              if (generation !== this.socketGeneration || this.sock !== socket) return;
              this.pairingQr = qr;
              this.setState({
                state: 'qr_ready',
                qrDataUrl: dataUrl,
                pairingCode: undefined,
                error: undefined // Clear any transient reconnect error once fresh QR is ready
              });
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.setState({ error: `Failed to render QR code: ${msg}` });
            }
          }
        }

        if (connection === 'open') {
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.reconnectAttempts = 0;
          this.qrCycleCount = 0;
          this.isConnecting = false;
          const user = this.sock?.user;
          this.setState({
            state: 'connected',
            qrDataUrl: undefined,
            pairingCode: undefined,
            error: undefined,
            connectedUser: user
              ? {
                  id: user.id,
                  name: user.name,
                  phone: user.id.split(':')[0] || user.id.split('@')[0]
                }
              : undefined
          });
        }

        if (connection === 'close') {
          this.isConnecting = false;
          if (this.isExplicitlyClosed) {
            this.setState({
              state: 'disconnected',
              error: undefined,
              qrDataUrl: undefined,
              pairingCode: undefined
            });
            return;
          }

          const error = lastDisconnect?.error;
          const output = error && 'output' in error ? error.output : undefined;
          const statusCode = output && typeof output === 'object' && 'statusCode' in output &&
            typeof output.statusCode === 'number' ? output.statusCode : undefined;
          const kind = classifyDisconnect(statusCode);

          // WA-014: terminal codes never auto-retry - evading provider restrictions is not allowed.
          if (statusCode === DisconnectReason.loggedOut) {
            this.pendingLogoutPurge = true;
            await this.disconnect();
            return;
          }
          if (kind === 'terminal') {
            this.setState({
              state: 'failed',
              error: `Connection terminated (${statusCode ?? 'unknown'}). Owner action required: review the session and reconnect manually.`
            });
            return;
          }

          if (kind === 'qr_cycle') {
            // During QR pairing, 408 (timeout), 500, and 515 are routine cycling events.
            this.qrCycleCount++;
            if (this.qrCycleCount > MAX_QR_CYCLES) {
              this.setState({
                state: 'failed',
                error: `Pairing did not complete: QR restart budget exhausted after ${MAX_QR_CYCLES} cycles. Owner action required to pair again.`
              });
              return;
            }
            this.setState({ state: 'connecting', error: undefined });
            this.scheduleReconnect(generation, this.reconnectDelays.baseMs * 3);
            return;
          }

          // transient: bounded retry with exponential backoff
          this.reconnectAttempts++;
          if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
            this.setState({
              state: 'failed',
              error: `Reconnect budget exhausted after ${MAX_RECONNECT_ATTEMPTS} attempts (last disconnect code ${statusCode ?? 'unknown'}). Owner action required.`
            });
            return;
          }
          const { baseMs, maxMs } = this.reconnectDelays;
          const maxBackoff = Math.min(baseMs * 2 * Math.pow(1.5, this.reconnectAttempts), maxMs);
          const backoff = Math.floor(baseMs + Math.random() * Math.max(1, maxBackoff - baseMs));
          this.setState({
            state: 'connecting',
            error: `Connection lost. Reconnecting in ${Math.max(1, Math.round(backoff / 1000))}s...`
          });
          this.scheduleReconnect(generation, backoff);
        }
      });


      const publishStatus = (remoteJid: string, messageId: string, status: NonNullable<ChatMessage['status']>, receipt?: WhatsAppMessageStatusEvent['receipt']) => {
        // #451: any receipt is a confirmation that the socket still moves.
        this.lastReceiptAt = Date.now();
        void this.canonicalizeJid(remoteJid)
          .then((chatId) => this.onMessageStatusCallback?.({ chatId, messageId, status, ...(receipt ? { receipt } : {}) }))
          .catch((error: unknown) => logEvent('warn', 'whatsapp_receipt_jid_unresolved', { error: describeErrorDetail(error) }));
      };

      sock.ev.on('messages.update', (updates) => {
        if (generation !== this.socketGeneration) return;
        for (const { key, update } of updates) {
          if (!key.id || !key.remoteJid) continue;
          // #495: Baileys surfaces REVOKE as an update with a null message
          // and the REVOKE stub, and MESSAGE_EDIT as an editedMessage
          // payload. Both apply to inbound messages too, so they are read
          // before the own-message status filter below.
          if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
            void this.publishMessageDelete(key, update.key ?? key, generation)
              .catch((error: unknown) => logEvent('warn', 'whatsapp_message_delete_failed', { error: describeErrorDetail(error) }));
            continue;
          }
          const editedContent = update.message?.editedMessage?.message;
          if (editedContent) {
            void this.publishMessageEdit(key, editedContent, update.messageTimestamp, generation)
              .catch((error: unknown) => logEvent('warn', 'whatsapp_message_edit_failed', { error: describeErrorDetail(error) }));
            continue;
          }
          // #497: poll votes on polls we did not create arrive with fromMe
          // false; they must reach the poll block below, so the receipt
          // filter exempts updates carrying pollUpdates.
          if (!key.id || !key.remoteJid || (key.fromMe === false && !update.pollUpdates?.length)) continue;
          // #499: status receipts belong to the status stats, never to a chat.
          if (key.remoteJid === 'status@broadcast') {
            const statusReceipt = mapStatusUpdateReceipt(key, update.status);
            if (statusReceipt) {
              this.lastReceiptAt = Date.now();
              this.onStatusReceiptCallback?.(statusReceipt);
            }
            continue;
          }
          if (!key.id || !key.remoteJid) continue;
          // #497: Baileys decrypts poll votes on receive and reports them
          // here, keyed by the poll creation message. Votes on polls we did
          // not create (fromMe false) count too, so this runs before the
          // receipt filter below.
          if (update.pollUpdates?.length) {
            const pollMessageId = key.id;
            const remoteJid = key.remoteJid;
            const pollUpdates = update.pollUpdates;
            void (async () => {
              try {
                const chatId = await this.canonicalizeJid(remoteJid, key.remoteJidAlt);
                if (generation !== this.socketGeneration || this.sock !== sock) return;
                for (const pollUpdate of pollUpdates) {
                  const voteKey = pollUpdate.pollUpdateMessageKey;
                  const selected = pollUpdate.vote?.selectedOptions ?? [];
                  const voterRaw = voteKey?.participant
                    ?? (voteKey?.fromMe ? (sock.user?.id ?? chatId) : (voteKey?.remoteJid ?? chatId));
                  const voteKeyRecord = isRecord(voteKey) ? voteKey : undefined;
                  const participantAlt = typeof voteKeyRecord?.participantAlt === 'string' ? voteKeyRecord.participantAlt : undefined;
                  const remoteJidAlt = typeof voteKeyRecord?.remoteJidAlt === 'string' ? voteKeyRecord.remoteJidAlt : undefined;
                  const voterJid = await this.canonicalizeJid(voterRaw, participantAlt ?? remoteJidAlt);
                  if (generation !== this.socketGeneration || this.sock !== sock) return;
                  this.onPollVoteCallback?.({
                    chatId,
                    pollMessageId,
                    voterJid,
                    selectedHashes: selected.map((hash) => new Uint8Array(hash)),
                    votedAtMs: Number(pollUpdate.senderTimestampMs ?? Date.now()),
                  });
                }
              } catch (error) {
                logEvent('warn', 'whatsapp_poll_update_failed', { error: describeErrorDetail(error) });
              }
            })();
          }
          if (key.fromMe !== true) continue;
          const status = mapWhatsAppMessageStatus(update.status);
          if (status) publishStatus(key.remoteJid, key.id, status, mapWhatsAppReceiptKind(update.status));
        }
      });

      // Participant receipts do not establish group-wide delivery or read state.
      sock.ev.on('message-receipt.update', (receipts) => {
        if (generation !== this.socketGeneration) return;
        for (const { key, receipt } of receipts) {
          if (!key.id || !key.remoteJid || key.fromMe === false || key.remoteJid.endsWith('@g.us')) continue;
          // #499: per-viewer status receipts (viewer = key.participant).
          if (key.remoteJid === 'status@broadcast') {
            const statusReceipt = mapStatusReceipt(key, receipt);
            if (statusReceipt) {
              this.lastReceiptAt = Date.now();
              this.onStatusReceiptCallback?.(statusReceipt);
            }
            continue;
          }
          const kind = receipt.playedTimestamp ? 'played' : receipt.readTimestamp ? 'read' : receipt.receiptTimestamp ? 'delivered' : undefined;
          const status = kind === 'played' || kind === 'read' ? 'read' : kind === 'delivered' ? 'delivered' : undefined;
          if (status && kind) publishStatus(key.remoteJid, key.id, status, kind);
        }
      });

      // #500: inbound calls. Each payload is normalized and canonicalized
      // (LID callers resolve through callerPn/mappings like messages do);
      // malformed payloads are dropped with a log line, never a crash, and
      // never reach the handler — fail closed means no reject without a
      // well-formed offer id and caller.
      sock.ev.on('call', async (events) => {
        if (generation !== this.socketGeneration) return;
        if (!Array.isArray(events)) return;
        for (const raw of events) {
          try {
            const normalized = normalizeCallEvent(raw);
            if (!normalized) {
              logEvent('warn', 'whatsapp_call_event_malformed');
              continue;
            }
            const chatId = await this.canonicalizeJid(normalized.chatId, callerPnJid(normalized.callerPn));
            if (generation !== this.socketGeneration || this.sock !== sock) return;
            this.onCallCallback?.({ ...normalized, chatId });
          } catch (error) {
            logEvent('warn', 'whatsapp_call_event_failed', { error: describeErrorDetail(error) });
          }
        }
      });

      // #501 slice 3: group join-request events. Baileys wires this event
      // only for the non-admin-add stub today, so it is a fast path into
      // the queue — the membership_approval_requests poll stays
      // authoritative. Malformed payloads drop with a log line.
      sock.ev.on('group.join-request', (raw) => {
        if (generation !== this.socketGeneration) return;
        try {
          const normalized = normalizeJoinRequestEvent(raw);
          if (!normalized) {
            logEvent('warn', 'whatsapp_group_join_request_event_malformed');
            return;
          }
          this.onGroupJoinRequestCallback?.(normalized);
        } catch (error) {
          logEvent('warn', 'whatsapp_group_join_request_event_failed', { error: describeErrorDetail(error) });
        }
      });

      // #496: contact presence. Outbound presence was always sent; inbound
      // was never subscribed, so the agent composed over customers mid-typing.
      // Each participant's state is normalized to the canonical chat id and
      // handed to the turn-taking tracker; our own presence is not news.
      sock.ev.on('presence.update', async ({ id, presences }) => {
        if (generation !== this.socketGeneration) return;
        if (!id || !isRecord(presences)) return;
        try {
          const chatId = await this.canonicalizeJid(id);
          if (generation !== this.socketGeneration || this.sock !== sock) return;
          const ownJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined;
          for (const [participant, data] of Object.entries(presences)) {
            if (!isRecord(data)) continue;
            if (ownJid && jidNormalizedUser(participant) === ownJid) continue;
            const presence = data.lastKnownPresence;
            if (presence !== 'available' && presence !== 'unavailable' && presence !== 'composing' &&
                presence !== 'recording' && presence !== 'paused') continue;
            const lastSeen = data.lastSeen;
            this.onPresenceCallback?.({
              chatId,
              presence,
              ...(typeof lastSeen === 'number' && Number.isFinite(lastSeen) && lastSeen > 0
                ? { lastSeenAt: Math.floor(lastSeen) * 1000 } : {})
            });
          }
        } catch (error) {
          logEvent('warn', 'whatsapp_presence_event_failed', { error: describeErrorDetail(error) });
        }
      });

      // #502: WhatsApp labels arrive as app-state sync actions. Each payload
      // is normalized (malformed ones dropped with a log line, message-level
      // associations ignored) and association chat ids are canonicalized like
      // callers are, so the label registry only ever holds CRM chat ids.
      sock.ev.on('labels.edit', (raw) => {
        if (generation !== this.socketGeneration) return;
        const event = normalizeLabelEdit(raw);
        if (!event) {
          logEvent('warn', 'whatsapp_label_edit_malformed');
          return;
        }
        this.onLabelEventCallback?.(event);
      });

      sock.ev.on('labels.association', async (raw) => {
        if (generation !== this.socketGeneration) return;
        try {
          const event = normalizeLabelAssociation(raw);
          if (!event || event.kind !== 'association') return;
          const chatId = await this.canonicalizeJid(event.chatId);
          if (generation !== this.socketGeneration || this.sock !== sock) return;
          this.onLabelEventCallback?.({ ...event, chatId });
        } catch (error) {
          logEvent('warn', 'whatsapp_label_association_failed', { error: describeErrorDetail(error) });
        }
      });

      // Handle incoming & synced messages (both real-time 'notify' and background 'append')
      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (generation !== this.socketGeneration) return;
        // #451: a real-time upsert proves the inbound channel is alive, even
        // when every message in it turns out to be unparseable or a status.
        if (type === 'notify' && messages.some((raw) => raw.key?.remoteJid && raw.key.remoteJid !== 'status@broadcast')) {
          this.lastInboundAt = Date.now();
        }
        for (const raw of messages) {
          if (!raw.message) {
            if (raw.messageStubType) {
              logEvent('warn', 'whatsapp_message_without_payload', { type, stubType: raw.messageStubType, chat: hashChatId(raw.key?.remoteJid ?? 'unknown') });
            }
            if (raw.key?.remoteJid !== 'status@broadcast') this.reportDrop(raw, type !== 'notify');
            continue;
          }
          // Ignore status broadcasts
          if (raw.key?.remoteJid === 'status@broadcast') continue;

          // Cache raw message for replying/quoting (bounded, composite identity).
          // #495: correction payloads never enter the quote cache in wrapper
          // form; handleUpsertCorrection refreshes a cached original instead.
          if (raw.key?.id && raw.key.remoteJid && raw.message && !this.isCorrectionPayload(raw.message)) {
            this.boundedCacheSet(this.rawMessages, this.quoteKey(raw.key.remoteJid, raw.key.id), raw, WhatsAppSocketClient.MAX_RAW_MESSAGES);
          }

          try {
            if (await this.interceptTeamCommand(raw,type,sock,generation)) continue;
            const outcome = await this.parseIncomingMessageDetailed(raw, type !== 'notify');
            if (generation !== this.socketGeneration || this.sock !== sock) continue;
            if (outcome.message && !outcome.dropReason) {
              this.onMessageCallback?.(outcome.message, { historical: type !== "notify" });
              // #496: presence only flows for subscribed chats; a live inbound
              // message is the moment turn taking starts to matter.
              if (type === 'notify' && raw.key?.remoteJid) {
                void this.subscribePresence(sock, generation, raw.key.remoteJid);
              }
            } else if (outcome.dropReason) {
              // Unresolved-LID messages are held for replay instead of being
              // delivered under a fragmented identity.
              this.reportDrop(raw, type !== 'notify', outcome.dropReason);
            }
          } catch {
            logEvent('warn', 'whatsapp_inbound_parse_failed');
            this.reportDrop(raw, type !== 'notify', 'parse_exception');
          }
        }
      });

      // Handle continuous history harvest synced from phone
      sock.ev.on('messaging-history.set', async ({ messages: historyMessages, chats, contacts }) => {
        if (generation !== this.socketGeneration) return;
        if (!historyMessages || !Array.isArray(historyMessages)) return;
        // #580: the sync carries chat names (group subjects, contact names)
        // that name history-only chats without overwriting owner-set names.
        const nameHints = new Map<string, string>();
        for (const chat of chats ?? []) {
          if (chat.id && chat.name) nameHints.set(jidNormalizedUser(chat.id), chat.name);
        }
        for (const contact of contacts ?? []) {
          const name = contact.name ?? contact.notify;
          if (contact.id && name && !nameHints.has(jidNormalizedUser(contact.id))) {
            nameHints.set(jidNormalizedUser(contact.id), name);
          }
        }
        for (const raw of historyMessages) {
          if (raw.key?.remoteJid === 'status@broadcast') continue;
          if (!raw.message) {
            this.reportDrop(raw, true);
            continue;
          }

          if (raw.key?.id && raw.key.remoteJid && raw.message && !this.isCorrectionPayload(raw.message)) {
            this.boundedCacheSet(this.rawMessages, this.quoteKey(raw.key.remoteJid, raw.key.id), raw, WhatsAppSocketClient.MAX_RAW_MESSAGES);
          }

          try {
            const outcome = await this.parseIncomingMessageDetailed(raw, true);
            if (outcome.message && !outcome.dropReason) {
              // #580: results of an on-demand fetch are tagged so the store
              // records fetch provenance and the batch settles on arrival.
              const fetching = this.pendingHistoryFetches.has(outcome.message.chatId);
              const nameHint = raw.key?.remoteJid
                ? nameHints.get(jidNormalizedUser(raw.key.remoteJid)) ?? nameHints.get(outcome.message.chatId)
                : undefined;
              this.onMessageCallback?.(outcome.message, {
                historical: true,
                historySource: fetching ? 'fetch' : 'history',
                ...(nameHint ? { nameHint } : {}),
              });
              // After delivery: a settling batch must observe the ingest.
              this.noteHistoryArrival(outcome.message.chatId);
            } else if (outcome.dropReason) {
              // Dropped payloads still count toward the batch the server
              // sent: exhaustion is about what WhatsApp returned, not what
              // parsed. Unresolved-LID drops cannot be attributed safely.
              if (outcome.message) this.noteHistoryArrival(outcome.message.chatId);
              this.reportDrop(raw, true, outcome.dropReason);
            }
          } catch (err) {
            logEvent('warn', 'whatsapp_history_parse_failed', { error: describeErrorDetail(err) });
            this.reportDrop(raw, true, 'parse_exception');
          }
        }
      });
    } catch (err: unknown) {
      if (generation !== this.socketGeneration) return;
      this.isConnecting = false;
      if (!this.sock && !this.uncertainTeardown && !this.uncertainCredentialWrites) {
        this.isExplicitlyClosed = true;
        this.authState = null;
      }
      this.setState({ state: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * WA-013/WA-014: schedules a restart owned by the socket generation that closed. If the
   * generation moved on (disconnect() or a manual start() landed first), the timer is inert.
   */
  private scheduleReconnect(generation: number, delayMs: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation !== this.socketGeneration) return;
      void this.start(this.pairingCodeRequestedNumber || undefined, { viaReconnect: true });
    }, delayMs);
  }

  /**
   * Canonicalizes any WhatsApp JID (phone, companion device, or LID) into standard <phone>@s.whatsapp.net
   */
  /**
   * Resolve a chat or sender to its phone JID. A LID-addressed message carries the phone
   * JID WhatsApp paired with it (`remoteJidAlt` / `participantAlt`): use it first, since the
   * stored LID mapping can be missing for a contact (the owner's own chat was). Without it
   * the CEO, roster members and customers all show up as unknown `@lid` chats.
   */
  async canonicalizeJid(jid: string, altJid?: string | null): Promise<string> {
    if (!jid) return jid;
    const normalized = jidNormalizedUser(jid);

    if (normalized.endsWith('@lid')) {
      const alt = altJid ? jidNormalizedUser(altJid) : undefined;
      if (alt && directPhoneJid.test(alt)) {
        this.boundedCacheSet(this.transportJids, alt, jid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
        this.boundedCacheSet(this.transportJids, jid, alt, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
        return alt;
      }
      try {
        const key = normalized.slice(0, -'@lid'.length) + '_reverse';
        const mapping = await this.authState?.keys?.get?.('lid-mapping', [key]);
        const phone = mapping?.[key];
        if (typeof phone === 'string' && phone) {
          const canonical = `${phone}@s.whatsapp.net`;
          this.boundedCacheSet(this.transportJids, canonical, jid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, jid, canonical, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
          return canonical;
        }
        // Baileys' own LID store knows mappings learned this session that are not on disk yet.
        const learned = await this.sock?.signalRepository?.lidMapping.getPNForLID(normalized);
        const learnedPhone = learned ? jidNormalizedUser(learned) : undefined;
        if (learnedPhone && directPhoneJid.test(learnedPhone)) {
          this.boundedCacheSet(this.transportJids, learnedPhone, jid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, jid, learnedPhone, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
          return learnedPhone;
        }
        const known = await this.resolveLidFromKnownPhones(normalized);
        if (known) return known;
      } catch (err) {
        logEvent('warn', 'whatsapp_lid_mapping_failed', { error: describeErrorDetail(err) });
      }
    }

    const canonical = directPhoneJid.test(normalized) ? canonicalizeParticipantJid(normalized) : normalized;
    this.boundedCacheSet(this.transportJids, canonical, jid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
    return canonical;
  }

  /**
   * Recursively unwraps nested message containers (ephemeral, viewOnce, edited, etc.)
   */
  private unwrapMessage(msg: proto.IMessage | null | undefined): proto.IMessage | null {
    if (!msg) return null;
    if (msg.ephemeralMessage?.message) return this.unwrapMessage(msg.ephemeralMessage.message);
    if (msg.viewOnceMessage?.message) return this.unwrapMessage(msg.viewOnceMessage.message);
    if (msg.viewOnceMessageV2?.message) return this.unwrapMessage(msg.viewOnceMessageV2.message);
    if (msg.documentWithCaptionMessage?.message) return this.unwrapMessage(msg.documentWithCaptionMessage.message);
    if (msg.editedMessage?.message?.protocolMessage?.editedMessage) {
      return this.unwrapMessage(msg.editedMessage.message.protocolMessage.editedMessage);
    }
    return msg;
  }

  private isCorrectionPayload(message: proto.IMessage): boolean {
    if (message.editedMessage) return true;
    const type = message.protocolMessage?.type;
    return type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
      type === proto.Message.ProtocolMessage.Type.REVOKE;
  }

  /** #495: the corrected text of an edited message, in the same rendering parse uses. */
  private readEditedText(content: proto.IMessage): string | undefined {
    const message = this.unwrapMessage(content);
    if (!message) return undefined;
    if (message.conversation) return message.conversation;
    if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
    if (message.imageMessage) return message.imageMessage.caption ? `📷 ${message.imageMessage.caption}` : '📷 [صورة]';
    if (message.videoMessage) return message.videoMessage.caption ? `🎥 ${message.videoMessage.caption}` : '🎥 [فيديو]';
    if (message.documentMessage) {
      return message.documentMessage.caption
        ? `📄 ${message.documentMessage.caption}`
        : `📄 [ملف: ${message.documentMessage.fileName || 'مستند'}]`;
    }
    return undefined;
  }

  private async correctionSender(key: WAMessage['key'], chatId: string): Promise<string> {
    if (key.fromMe) return this.sock?.user?.id || 'me';
    return key.participant ? this.canonicalizeJid(key.participant, key.participantAlt) : chatId;
  }

  private async publishMessageEdit(
    key: WAMessage['key'], editedContent: proto.IMessage,
    messageTimestamp: WAMessage['messageTimestamp'], generation: number,
  ): Promise<void> {
    if (!key.id || !key.remoteJid) return;
    const text = this.readEditedText(editedContent);
    if (text === undefined) {
      logEvent('warn', 'whatsapp_message_edit_unreadable', { chat: hashChatId(key.remoteJid) });
      return;
    }
    const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const sender = await this.correctionSender(key, chatId);
    if (generation !== this.socketGeneration) return;
    const editedAt = Number(messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
    this.refreshCachedRaw(key.remoteJid, key.id, editedContent);
    this.onMessageEditCallback?.({
      chatId, messageId: key.id, text, editedAt, fromMe: Boolean(key.fromMe), sender,
    }, { historical: false });
  }

  private async publishMessageDelete(
    key: WAMessage['key'], actorKey: WAMessage['key'], generation: number,
  ): Promise<void> {
    if (!key.id || !key.remoteJid) return;
    const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const sender = await this.correctionSender(actorKey, chatId);
    if (generation !== this.socketGeneration) return;
    this.onMessageDeleteCallback?.({
      chatId, messageId: key.id, deletedAt: Date.now(),
      fromMe: Boolean(actorKey.fromMe ?? key.fromMe), sender,
    }, { historical: false });
  }

  /** #495: a cached original quoted later must show its corrected content. */
  private refreshCachedRaw(remoteJid: string, messageId: string, editedContent: proto.IMessage): void {
    const cacheKey = this.quoteKey(remoteJid, messageId);
    const cached = this.rawMessages.get(cacheKey);
    if (cached) this.boundedCacheSet(this.rawMessages, cacheKey, { ...cached, message: editedContent }, WhatsAppSocketClient.MAX_RAW_MESSAGES);
  }

  /**
   * #495: detect an edit/delete carried by an upsert or history payload
   * (editedMessage wrapper or raw MESSAGE_EDIT/REVOKE protocolMessage)
   * before the protocol filter discards it. Returns true when handled.
   */
  private async handleUpsertCorrection(raw: WAMessage, chatId: string, historical: boolean): Promise<boolean> {
    const rawMessage = raw.message;
    const key = raw.key;
    if (!rawMessage || !key?.id || !key.remoteJid) return false;
    const sender = await this.correctionSender(key, chatId);
    const rawTimestamp = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;

    const emitEdit = async (messageId: string, content: proto.IMessage, editedAt: number): Promise<boolean> => {
      const text = this.readEditedText(content);
      if (text === undefined) return true;
      const fallback = await this.parseIncomingMessageDetailed(
        { ...raw, key: { ...key, id: messageId }, message: content }, historical, true,
      );
      this.refreshCachedRaw(key.remoteJid ?? '', messageId, content);
      this.onMessageEditCallback?.({
        chatId, messageId, text, editedAt, fromMe: Boolean(key.fromMe), sender,
        ...(fallback.message ? { fallbackMessage: { ...fallback.message, editedAt, editCount: 1 } } : {}),
      }, { historical });
      return true;
    };

    const editedWrapper = rawMessage.editedMessage?.message;
    if (editedWrapper) {
      const protocol = editedWrapper.protocolMessage;
      // A protocolMessage carrying editedMessage content is a MESSAGE_EDIT
      // even when an archived/replayed payload lost its numeric type.
      if (protocol?.editedMessage) {
        const editedAt = protocol.timestampMs ? Number(protocol.timestampMs) : rawTimestamp;
        return emitEdit(protocol.key?.id || key.id, protocol.editedMessage, editedAt);
      }
      return emitEdit(key.id, editedWrapper, rawTimestamp);
    }
    const protocol = rawMessage.protocolMessage;
    if (protocol?.editedMessage) {
      const editedAt = protocol.timestampMs ? Number(protocol.timestampMs) : rawTimestamp;
      return emitEdit(protocol.key?.id || key.id, protocol.editedMessage, editedAt);
    }
    if (protocol?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocol.key?.id) {
      this.onMessageDeleteCallback?.({
        chatId, messageId: protocol.key.id, deletedAt: rawTimestamp,
        fromMe: Boolean(key.fromMe), sender,
      }, { historical });
      return true;
    }
    return false;
  }

  /** Report a normalization drop for archiving; protocol/reaction traffic never reaches here. */
  private reportDrop(raw: WAMessage, historical: boolean, reason?: string): void {
    if (!this.onDroppedMessageCallback) return;
    this.onDroppedMessageCallback({
      reason: reason ?? (raw.messageStubType ? 'message_stub' : 'missing_message_body'),
      raw: sanitizeBaileysRawMessage(raw),
      historical,
      messageId: raw.key?.id ?? undefined,
    });
  }

  /**
   * Re-parse an archived raw WAMessage (JSON) through the live normalization
   * path. Returns the message when parseable plus the drop reason when it
   * still cannot be delivered (e.g. the LID mapping has not arrived yet).
   */
  async replayArchivedMessage(rawJson: string): Promise<BaileysParseOutcome> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { dropReason: 'malformed_archive' };
    }
    if (!isRecord(parsed) || !isRecord(parsed.key)) return { dropReason: 'malformed_archive' };
    const key = parsed.key;
    let message: proto.IMessage | undefined;
    try {
      message = isRecord(parsed.message) ? proto.Message.fromObject(parsed.message) : undefined;
    } catch {
      return { dropReason: 'malformed_archive' };
    }
    const raw: WAMessage = {
      key: {
        id: readOptionalText(key.id) ?? '',
        remoteJid: readOptionalText(key.remoteJid) ?? '',
        remoteJidAlt: readOptionalText(key.remoteJidAlt),
        participant: readOptionalText(key.participant),
        participantAlt: readOptionalText(key.participantAlt),
        fromMe: key.fromMe === true,
      },
      message,
      messageTimestamp: typeof parsed.messageTimestamp === 'number' ? parsed.messageTimestamp : undefined,
      pushName: readOptionalText(parsed.pushName),
      messageStubType: readStubType(parsed.messageStubType),
    };
    try {
      return await this.parseIncomingMessageDetailed(raw, true);
    } catch {
      return { dropReason: 'parse_exception' };
    }
  }

  /**
   * #497: fallback decryption for a pollUpdateMessage Baileys did not
   * already decrypt into messages.update. Uses the durable poll secret;
   * any failure is reported as undecryptable (counted, never tallied).
   */
  private async handlePollUpdateMessage(
    raw: WAMessage,
    pollUpdate: NonNullable<proto.IMessage['pollUpdateMessage']>,
    chatId: string,
  ): Promise<void> {
    const pollMessageId = pollUpdate.pollCreationMessageKey?.id;
    if (!pollMessageId || !pollUpdate.vote) return;
    const key = raw.key;
    const voterRaw = key.participant
      ?? (key.fromMe ? (this.sock?.user?.id ?? chatId) : chatId);
    try {
      const voterJid = await this.canonicalizeJid(voterRaw, key.participantAlt);
      const context = await this.pollDecryptionContext?.(chatId, pollMessageId);
      if (!context) {
        this.onPollVoteUndecryptableCallback?.({ chatId, pollMessageId });
        return;
      }
      const decrypted = decryptPollVote(
        { encPayload: pollUpdate.vote.encPayload ?? undefined, encIv: pollUpdate.vote.encIv ?? undefined },
        {
          pollCreatorJid: context.creatorJid === 'me' ? (this.sock?.user?.id ?? context.creatorJid) : context.creatorJid,
          pollMsgId: pollMessageId,
          pollEncKey: context.secret,
          voterJid,
        },
      );
      this.onPollVoteCallback?.({
        chatId,
        pollMessageId,
        voterJid,
        selectedHashes: (decrypted.selectedOptions ?? []).map((hash) => new Uint8Array(hash)),
        votedAtMs: Number(pollUpdate.senderTimestampMs ?? Date.now()),
      });
    } catch (error) {
      logEvent('warn', 'whatsapp_poll_vote_decrypt_failed', { error: describeErrorDetail(error) });
      this.onPollVoteUndecryptableCallback?.({ chatId, pollMessageId });
    }
  }

  /**
   * Parses a raw Baileys message into clean ChatMessage, reporting the
   * normalization drop reason when it cannot be delivered.
   */
  private async parseIncomingMessageDetailed(raw: WAMessage, historical = false, skipCorrection = false): Promise<BaileysParseOutcome> {
    const key = raw.key;
    if (!key?.remoteJid) return { dropReason: 'missing_remote_jid' };

    const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const rawMessage = raw.message;
    if (!rawMessage) {
      return { dropReason: raw.messageStubType ? 'message_stub' : 'missing_message_body' };
    }

    // #495: an edit/delete payload corrects an earlier message; it never
    // becomes a new bubble. Checked before unwrapping, which would
    // otherwise erase the edit signal.
    if (!skipCorrection && await this.handleUpsertCorrection(raw, chatId, historical)) return {};

    const message = this.unwrapMessage(rawMessage);
    if (!message) return { dropReason: 'missing_message_body' };
    // #579: view-once media keeps its descriptor but refuses lazy re-download.
    const viewOnce = Boolean(rawMessage.viewOnceMessage || rawMessage.viewOnceMessageV2 ||
      rawMessage.ephemeralMessage?.message?.viewOnceMessage || rawMessage.ephemeralMessage?.message?.viewOnceMessageV2);

    // Handle reaction messages without creating phantom message bubbles
    if (message.reactionMessage) {
      const reaction = message.reactionMessage;
      const targetId = reaction.key?.id;
      const emoji = reaction.text || '';
      if (targetId) {
        this.onReactionCallback?.({
          chatId,
          messageId: targetId,
          emoji,
          fromMe: Boolean(key.fromMe)
        });
      }
      return {};
    }

    // #497: poll votes arrive as pollUpdateMessage. Baileys usually
    // decrypts them itself (messages.update pollUpdates), but when its
    // parent lookup missed (history sync, cache race) this fallback
    // decrypts with the durable poll secret. Downstream dedupe makes a
    // double delivery harmless; a failed decryption is counted, never
    // tallied. Either way a vote is not a message bubble.
    if (message.pollUpdateMessage) {
      await this.handlePollUpdateMessage(raw, message.pollUpdateMessage, chatId);
      return {};
    }

    // Filter out internal sync and protocol messages
    if (
      message.protocolMessage ||
      message.senderKeyDistributionMessage ||
      message.keepInChatMessage
    ) {
      // Expected non-customer protocol traffic: handled, not a drop.
      return {};
    }

    const isFromMe = Boolean(key.fromMe);
    const sender = isFromMe
      ? this.sock?.user?.id || 'me'
      : (key.participant ? await this.canonicalizeJid(key.participant, key.participantAlt) : chatId);

    let type: ChatMessage['type'] = 'text';
    let text = '';
    let transcription: string | undefined = undefined;
    let audioBuffer: Buffer | undefined = undefined;
    // #504: non-audio media bytes, captured only when a consumer (the
    // Chatwoot mirror) asked for them; bounded like audio (WA-017).
    let capturedMedia: { bytes: Buffer; mimeType: string; fileName: string } | undefined;
    const captureMedia = async (mimeType: string, fileName: string): Promise<void> => {
      if (!this.sock || this.mediaCaptureEnabled?.() !== true) return;
      try {
        const stream = await this.mediaDownloader(raw);
        const bytes = await readStreamWithCap(stream, 16 * 1024 * 1024);
        if (bytes.length > 0) capturedMedia = { bytes, mimeType, fileName };
      } catch {
        // The message still persists caption-only; the mirror notes the gap.
        logEvent('warn', 'whatsapp_media_capture_failed', { kind: type });
      }
    };
    // #584: inbound media metadata (duration/waveform/mimetype/size) surfaces
    // on the message record instead of being dropped at the transport edge.
    let mediaKind: ChatMessage['mediaKind'] = undefined;
    let mediaMimetype: string | undefined = undefined;
    let mediaFileName: string | undefined = undefined;
    let mediaSizeBytes: number | undefined = undefined;
    let durationSeconds: number | undefined = undefined;
    let waveform: number[] | undefined = undefined;
    let pollSnapshot: ChatMessage['poll'] = undefined;
    let inboundLocation: LocationPayload | undefined = undefined;
    let inboundContacts: ContactCardPayload[] | undefined = undefined;
    let inboundDroppedCards = 0;
    let inboundLive: LiveLocationPayload | undefined = undefined;
    let interactiveSelection: InteractiveSelection | undefined = undefined;
    let legacyContextInfo: proto.IContextInfo | null | undefined = undefined;

    // #461: legacy button/template/list/native-flow taps carry a typed
    // selection, not free text. The selection stays unresolved here
    // (no_prompt): Baileys prompts ride as numbered text, so resolution
    // against live state is the moderator's job, exactly like the
    // numbered-text fallback. A malformed legacy shape drops honestly.
    if (hasBaileysLegacyTapShape(message)) {
      const parsedTap = parseBaileysInteractiveTap(message);
      if (!parsedTap) return { dropReason: 'unsupported_message_type' };
      text = parsedTap.tap.selectedTitle;
      interactiveSelection = {
        status: 'no_prompt', tapKind: parsedTap.tap.tapKind,
        selectedId: parsedTap.tap.selectedId, selectedTitle: parsedTap.tap.selectedTitle,
        ...(parsedTap.tap.selectedDescription ? { selectedDescription: parsedTap.tap.selectedDescription } : {}),
        ...(parsedTap.contextMessageId ? { promptMessageId: parsedTap.contextMessageId } : {}),
      };
      legacyContextInfo =
        message.buttonsResponseMessage?.contextInfo ||
        message.templateButtonReplyMessage?.contextInfo ||
        message.listResponseMessage?.contextInfo ||
        message.interactiveResponseMessage?.contextInfo;
    } else if (message.conversation) {
      text = message.conversation;
      type = 'text';
    } else if (message.extendedTextMessage?.text) {
      text = message.extendedTextMessage.text;
      type = 'text';
    } else if (message.audioMessage) {
      type = 'audio';
      mediaKind = message.audioMessage.ptt ? 'voice' : 'audio';
      mediaMimetype = message.audioMessage.mimetype || undefined;
      const declaredSeconds = message.audioMessage.seconds ?? 0;
      durationSeconds = Number.isFinite(declaredSeconds) && declaredSeconds > 0 ? declaredSeconds : undefined;
      const declaredWaveform = message.audioMessage.waveform;
      waveform = declaredWaveform && declaredWaveform.length > 0
        ? [...declaredWaveform].slice(0, 128).map((value) => Math.min(100, Math.max(0, Math.round(value || 0))))
        : undefined;
      const fileLength = Number(message.audioMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(fileLength) && fileLength > 0 ? fileLength : undefined;
      const MAX_AUDIO_BYTES = 16 * 1024 * 1024; // 16 MB limit to prevent low-spec VPS OOM
      if (fileLength > MAX_AUDIO_BYTES) {
        logEvent('warn', 'whatsapp_audio_too_large', { declaredBytes: fileLength, capBytes: MAX_AUDIO_BYTES });
        text = '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]';
      } else {
        try {
          if (this.sock) {
            // WA-017: stream with a hard byte cap during transfer; a false declared
            // fileLength can never cause an unbounded download.
            const stream = await this.mediaDownloader(raw);
            const buffer = await readStreamWithCap(stream, MAX_AUDIO_BYTES);
            audioBuffer = buffer;
            if (this.audioTranscriber && buffer && buffer.length > 0) {
              const result = await this.audioTranscriber.transcribeAudio(buffer, message.audioMessage.mimetype || 'audio/ogg; codecs=opus');
              transcription = result.transcription;
              text = transcription ? `🎵 [صوتي: ${transcription}]` : '🎵 [رسالة صوتية]';
            } else {
              text = '🎵 [رسالة صوتية]';
            }
          }
        } catch (err) {
          if (err instanceof MediaTooLargeError) {
            logEvent('warn', 'whatsapp_audio_too_large', { capBytes: MAX_AUDIO_BYTES, duringTransfer: true });
            text = '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]';
          } else {
            text = '🎵 [رسالة صوتية]';
          }
        }
      }
    } else if (message.imageMessage) {
      type = 'image';
      mediaKind = 'image';
      mediaMimetype = message.imageMessage.mimetype || undefined;
      const imageBytes = Number(message.imageMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(imageBytes) && imageBytes > 0 ? imageBytes : undefined;
      text = message.imageMessage.caption ? `📷 ${message.imageMessage.caption}` : '📷 [صورة]';
      await captureMedia(message.imageMessage.mimetype || 'image/jpeg', 'image');
    } else if (message.videoMessage) {
      type = 'video';
      mediaKind = 'video';
      mediaMimetype = message.videoMessage.mimetype || undefined;
      const videoBytes = Number(message.videoMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(videoBytes) && videoBytes > 0 ? videoBytes : undefined;
      const videoSeconds = message.videoMessage.seconds ?? 0;
      durationSeconds = Number.isFinite(videoSeconds) && videoSeconds > 0 ? videoSeconds : undefined;
      text = message.videoMessage.caption ? `🎥 ${message.videoMessage.caption}` : '🎥 [فيديو]';
      await captureMedia(message.videoMessage.mimetype || 'video/mp4', 'video');
    } else if (message.documentMessage) {
      type = 'document';
      mediaKind = 'document';
      mediaMimetype = message.documentMessage.mimetype || undefined;
      mediaFileName = message.documentMessage.fileName || undefined;
      const documentBytes = Number(message.documentMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(documentBytes) && documentBytes > 0 ? documentBytes : undefined;
      text = message.documentMessage.caption
        ? `📄 ${message.documentMessage.caption}`
        : `📄 [ملف: ${message.documentMessage.fileName || 'مستند'}]`;
      await captureMedia(message.documentMessage.mimetype || 'application/octet-stream', message.documentMessage.fileName || 'document');
    } else if (message.stickerMessage) {
      // #504 final: stickers are conversation content, not protocol
      // traffic — persist them (with bytes staged for mirrors) instead of
      // dropping them as unsupported.
      type = 'sticker';
      mediaKind = 'sticker';
      mediaMimetype = message.stickerMessage.mimetype || 'image/webp';
      const stickerBytes = Number(message.stickerMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(stickerBytes) && stickerBytes > 0 ? stickerBytes : undefined;
      text = '🏷️ [ملصق]';
      await captureMedia(mediaMimetype, 'sticker.webp');
    } else if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3) {
      // #497: native poll creation. Register it durably (with its
      // decryption secret) before the message lands so votes can decrypt
      // and the bubble renders live tallies from the store.
      const creation = message.pollCreationMessage ?? message.pollCreationMessageV2 ?? message.pollCreationMessageV3;
      const optionNames = (creation?.options ?? []).map((option) => option.optionName ?? '');
      const selectableRaw = creation?.selectableOptionsCount ?? 1;
      const validated = validatePollPayload({
        question: creation?.name ?? '',
        options: optionNames,
        // WhatsApp encodes "select all that apply" as 0.
        selectableCount: selectableRaw === 0 ? optionNames.length : selectableRaw,
      });
      if (!validated.ok || !key.id) {
        return { dropReason: 'invalid_poll_payload' };
      }
      type = 'poll';
      text = renderPollSummary(validated.value);
      const secret = rawMessage.messageContextInfo?.messageSecret ?? message.messageContextInfo?.messageSecret;
      const timestampMs = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
      this.onPollMessageCallback?.({
        chatId,
        pollMessageId: key.id,
        creatorJid: sender,
        payload: validated.value,
        ...(secret ? { messageSecret: new Uint8Array(secret) } : {}),
        timestampMs,
      });
      pollSnapshot = {
        question: validated.value.question,
        options: validated.value.options,
        selectableCount: validated.value.selectableCount,
        state: 'open',
        tallies: validated.value.options.map((name, index) => ({ index, name, votes: 0 })),
        totalVoters: 0,
        createdAt: timestampMs,
      };
    } else if (message.locationMessage || message.liveLocationMessage || message.contactMessage || message.contactsArrayMessage) {
      // #622: pins and cards parse into typed payloads with the outbound
      // summary text; an invalid payload keeps a generic marker, never a drop.
      // #504: live shares parse into sequenced updates; the store folds
      // them into the sender's anchor pin.
      const shareable = parseBaileysShareable(message, {
        durationSeconds: typeof raw.duration === 'number' ? raw.duration : undefined,
        finalLiveLocation: raw.finalLiveLocation ?? undefined,
      });
      if (shareable?.kind === 'location') {
        type = 'location';
        inboundLocation = shareable.location;
        text = shareable.location ? renderLocationSummary(shareable.location) : '📍 [موقع]';
      } else if (shareable?.kind === 'live-location') {
        type = 'live-location';
        if (shareable.live) {
          const ts = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
          const { final, ...update } = shareable.live;
          inboundLive = {
            ...update, startedAt: ts, updatedAt: ts,
            ...(final ? { endedAt: ts } : {}),
          };
          text = renderLiveLocationSummary(shareable.live);
        } else {
          text = '📍 [موقع مباشر]';
        }
      } else if (shareable?.kind === 'contact') {
        type = 'contact';
        inboundContacts = shareable.contacts;
        inboundDroppedCards = shareable.droppedCount;
        text = shareable.contacts[0] ? renderContactSummary(shareable.contacts[0]) : '👤 [بطاقة تواصل]';
      }
    }

    // Do NOT generate phantom bubbles for empty / unsupported messages
    if (!text.trim() && type === 'text') {
      return { dropReason: 'unsupported_message_type' };
    }

    const contextInfo =
      legacyContextInfo ||
      message.extendedTextMessage?.contextInfo ||
      message.imageMessage?.contextInfo ||
      message.videoMessage?.contextInfo ||
      message.audioMessage?.contextInfo ||
      message.documentMessage?.contextInfo ||
      message.stickerMessage?.contextInfo ||
      message.locationMessage?.contextInfo ||
      message.liveLocationMessage?.contextInfo ||
      message.contactMessage?.contextInfo ||
      message.contactsArrayMessage?.contextInfo;

    const replyToId = contextInfo?.stanzaId || undefined;
    let quotedMessage: ChatMessage['quotedMessage'] = undefined;
    // #292: the connected number is known by its phone JID and, in groups, by its linked id.
    const ownPhoneJid = this.sock?.user?.id;
    // Only a message that mentions or quotes someone needs the linked-id lookup.
    const addressesSomeone = Boolean(contextInfo?.mentionedJid?.length || (replyToId && contextInfo?.participant));
    const ownLid = this.sock?.user?.lid ?? (addressesSomeone && ownPhoneJid
      ? await this.sock?.signalRepository?.lidMapping.getLIDForPN(jidNormalizedUser(ownPhoneJid))
      : undefined);
    const ownIds = new Set([ownPhoneJid, ownLid].flatMap((id) => (id ? [jidNormalizedUser(id)] : [])));
    const isOwnJid = (jid: string | null | undefined) =>
      Boolean(jid) && (ownIds.has(jidNormalizedUser(jid ?? '')) || [...ownIds].some((own) => samePhoneIdentity(jid ?? '', own)));
    const mentionsMe = (contextInfo?.mentionedJid ?? []).some(isOwnJid);
    const quotesMe = Boolean(replyToId) && isOwnJid(contextInfo?.participant);

    if (replyToId && contextInfo) {
      const qMsg = this.unwrapMessage(contextInfo.quotedMessage);
      let quotedText = '';
      let quotedType = 'text';

      if (qMsg) {
        if (qMsg.conversation) {
          quotedText = qMsg.conversation;
        } else if (qMsg.extendedTextMessage?.text) {
          quotedText = qMsg.extendedTextMessage.text;
        } else if (qMsg.imageMessage) {
          quotedText = qMsg.imageMessage.caption ? `📷 ${qMsg.imageMessage.caption}` : '📷 صورة';
          quotedType = 'image';
        } else if (qMsg.videoMessage) {
          quotedText = qMsg.videoMessage.caption ? `🎥 ${qMsg.videoMessage.caption}` : '🎥 فيديو';
          quotedType = 'video';
        } else if (qMsg.audioMessage) {
          quotedText = '🎵 رسالة صوتية';
          quotedType = 'audio';
        } else if (qMsg.documentMessage) {
          quotedText = `📄 ${qMsg.documentMessage.fileName || 'مستند'}`;
          quotedType = 'document';
        } else if (qMsg.stickerMessage) {
          quotedText = '🏷️ ملصق';
          quotedType = 'sticker';
        } else if (qMsg.locationMessage || qMsg.liveLocationMessage || qMsg.contactMessage || qMsg.contactsArrayMessage) {
          const quotedShareable = parseBaileysShareable(qMsg);
          if (quotedShareable?.kind === 'location') {
            quotedText = quotedShareable.location ? renderLocationSummary(quotedShareable.location) : '📍 موقع';
            quotedType = 'location';
          } else if (quotedShareable?.kind === 'live-location') {
            quotedText = quotedShareable.live ? renderLiveLocationSummary(quotedShareable.live) : '📍 موقع مباشر';
            quotedType = 'live-location';
          } else if (quotedShareable?.kind === 'contact') {
            quotedText = quotedShareable.contacts[0] ? renderContactSummary(quotedShareable.contacts[0]) : '👤 بطاقة تواصل';
            quotedType = 'contact';
          }
        } else if (qMsg.buttonsMessage) {
          quotedText = qMsg.buttonsMessage.contentText || '🔘 أزرار';
        } else if (qMsg.listMessage) {
          quotedText = qMsg.listMessage.description || qMsg.listMessage.title || '📋 قائمة';
        } else if (qMsg.templateMessage) {
          const hydrated = qMsg.templateMessage.hydratedTemplate;
          quotedText = hydrated?.hydratedContentText || hydrated?.hydratedTitleText || '📋 قالب';
        }
      }

      quotedMessage = {
        id: replyToId,
        sender: contextInfo.participant ? await this.canonicalizeJid(contextInfo.participant) : chatId,
        senderName: quotesMe ? 'أنت' : (raw.pushName || undefined),
        text: quotedText,
        type: quotedType
      };
    }

    const parsed: ChatMessage = {
      id: key.id || `msg_${Date.now()}`, 
      chatId,
      sender,
      senderName: raw.pushName || undefined,
      text,
      timestamp: Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000,
      isFromMe,
      type,
      ...(type === 'poll' && pollSnapshot ? { poll: pollSnapshot } : {}),
      transcription,
      mediaBuffer: audioBuffer ?? capturedMedia?.bytes,
      mediaKind,
      mediaMimetype,
      mediaFileName: mediaFileName ?? capturedMedia?.fileName ?? (audioBuffer ? 'voice-note.ogg' : undefined),
      mediaSizeBytes,
      durationSeconds,
      waveformPresent: waveform !== undefined ? true : type === 'audio' ? false : undefined,
      waveform,
      // #579: the durable descriptor travels with the message into the store;
      // bytes stay lazy (audio already downloaded above seeds the cache).
      media: extractBaileysMediaDescriptor(message, { viewOnce }),
      ...(capturedMedia ? { mediaMimeType: capturedMedia.mimeType } : {}),
      ...(audioBuffer ? { mediaMimeType: message.audioMessage?.mimetype || 'audio/ogg; codecs=opus' } : {}),
      replyToId: replyToId || undefined,
      quotedMessage,
      ...(interactiveSelection ? { interactiveSelection } : {}),
      ...(mentionsMe ? { mentionsMe } : {}),
      ...(quotesMe ? { quotesMe } : {}),
      ...(inboundLocation ? { location: inboundLocation } : {}),
      ...(inboundContacts?.[0] ? { contact: inboundContacts[0] } : {}),
      ...(inboundContacts && inboundContacts.length > 1 ? { sharedContacts: inboundContacts } : {}),
      ...(inboundDroppedCards > 0 ? { droppedContactCards: inboundDroppedCards } : {}),
      ...(inboundLive ? { liveLocation: inboundLive } : {}),
      status: isFromMe ? (mapWhatsAppMessageStatus(raw.status) ?? 'sent') : 'delivered'
    };
    if (chatId.endsWith('@lid')) {
      return { message: parsed, dropReason: 'unresolved_lid' };
    }
    return { message: parsed };
  }

  private notConnectedError(): Error & { code: string } {
    return Object.assign(new Error('WhatsApp socket is not connected'), { code: 'WHATSAPP_NOT_CONNECTED' });
  }

  /**
   * WA-013: a send must stay bound to the socket generation that accepted it. If the socket
   * was swapped or torn down mid-flight (stale generation), fail instead of writing through
   * a socket that no longer owns the pairing.
   */
  private assertCurrentSocket(socketAtEntry: WhatsAppSocketPort | null, generationAtEntry: number): WhatsAppSocketPort {
    if (!socketAtEntry || this.sock !== socketAtEntry || this.socketGeneration !== generationAtEntry) {
      throw this.notConnectedError();
    }
    return socketAtEntry;
  }

  /**
   * Sends a message to a WhatsApp chat with optional realistic typing delay
   */
  /**
   * #331: mark the customer's message read before the agent starts typing. Baileys sends `read` or
   * `read-self` according to the account's own privacy setting, so an owner who turned blue ticks off
   * keeps them off. A failure is logged and never blocks the reply.
   */
  /**
   * #500: reject a ringing call. Single attempt by design — a ringing call
   * will not wait for retries — and failures throw so the caller can record
   * the outcome; nothing here retries or swallows.
   */
  async rejectCall(callId: string, callFrom: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.rejectCall) {
      throw new Error('Call rejection is not supported by this socket');
    }
    await socketAtEntry.rejectCall(callId, callFrom);
  }

  /** #501: the account's own identities (phone + LID), device-stripped. */
  /** #501 slice 2: the group-admin port's self-identity view. */
  selfJids(): string[] {
    return this.getSelfJids();
  }

  getSelfJids(): string[] {
    const user = this.sock?.user;
    const jids: string[] = [];
    if (user?.id) jids.push(stripDevice(user.id));
    if (user?.lid) jids.push(stripDevice(user.lid));
    return jids;
  }

  /**
   * #501: fetch and normalize one group's metadata. The response must name
   * the requested group; a mismatched payload is refused rather than stored
   * under the wrong group.
   */
  async getGroupMetadata(groupId: string): Promise<GroupMetadataSnapshot> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupMetadata) {
      throw new Error('Group metadata is not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const raw = await socketAtEntry.groupMetadata(targetJid);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    const snapshot = normalizeGroupMetadata(raw, this.getSelfJids(), Date.now());
    if (snapshot.groupId !== validGroupId) {
      throw new Error('Group metadata response did not match the requested group');
    }
    return snapshot;
  }

  /** #501: the group's current invite code, when the transport exposes one. */
  async getGroupInviteCode(groupId: string): Promise<string | undefined> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupInviteCode) {
      throw new Error('Group invite codes are not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const code = await socketAtEntry.groupInviteCode(targetJid);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return code;
  }

  /** #501: revoke the group's invite link; Baileys returns the rotated code. */
  async revokeGroupInvite(groupId: string): Promise<string | undefined> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupRevokeInvite) {
      throw new Error('Group invite revocation is not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const code = await socketAtEntry.groupRevokeInvite(targetJid);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return code;
  }

  /** #501 slice 2: create a group; the returned metadata names the new group. */
  async createGroup(subject: string, participants: string[]): Promise<GroupMetadataSnapshot> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupCreate) {
      throw new Error('Group creation is not supported by this socket');
    }
    const raw = await socketAtEntry.groupCreate(subject, participants);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return normalizeGroupMetadata(raw, this.getSelfJids(), Date.now());
  }

  /** #501 slice 2: one participant mutation; Baileys answers per participant. */
  async updateGroupParticipants(
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<Array<{ jid: string; status: string }>> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupParticipantsUpdate) {
      throw new Error('Group participant updates are not supported by this socket');
    }
    const targetJid = this.transportJids.get(validGroupId) || validGroupId;
    const raw = await socketAtEntry.groupParticipantsUpdate(targetJid, participants, action);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return raw.map((entry) => ({
      jid: typeof entry.jid === 'string' ? entry.jid : '',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
    }));
  }

  /** #501 slice 2: rename the group. */
  async updateGroupSubject(groupId: string, subject: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupUpdateSubject) {
      throw new Error('Group subject updates are not supported by this socket');
    }
    await socketAtEntry.groupUpdateSubject(this.transportJids.get(validGroupId) || validGroupId, subject);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: set or clear (undefined) the group description. */
  async updateGroupDescription(groupId: string, description?: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupUpdateDescription) {
      throw new Error('Group description updates are not supported by this socket');
    }
    await socketAtEntry.groupUpdateDescription(this.transportJids.get(validGroupId) || validGroupId, description);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: replace the group picture (Baileys profile-picture upload). */
  async updateGroupPicture(groupId: string, image: Uint8Array): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.updateProfilePicture) {
      throw new Error('Group picture updates are not supported by this socket');
    }
    await socketAtEntry.updateProfilePicture(this.transportJids.get(validGroupId) || validGroupId, Buffer.from(image));
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: announcement mode — only admins may post. */
  async setGroupAnnouncement(groupId: string, announce: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupSettingUpdate) {
      throw new Error('Group setting updates are not supported by this socket');
    }
    await socketAtEntry.groupSettingUpdate(
      this.transportJids.get(validGroupId) || validGroupId,
      announce ? 'announcement' : 'not_announcement',
    );
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: locked mode — only admins may change group settings. */
  async setGroupLocked(groupId: string, locked: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupSettingUpdate) {
      throw new Error('Group setting updates are not supported by this socket');
    }
    await socketAtEntry.groupSettingUpdate(
      this.transportJids.get(validGroupId) || validGroupId,
      locked ? 'locked' : 'unlocked',
    );
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: who may add participants. */
  async setGroupMemberAddMode(groupId: string, allMembers: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupMemberAddMode) {
      throw new Error('Group member-add mode is not supported by this socket');
    }
    await socketAtEntry.groupMemberAddMode(
      this.transportJids.get(validGroupId) || validGroupId,
      allMembers ? 'all_member_add' : 'admin_add',
    );
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: join-approval mode for invite-link requests. */
  async setGroupJoinApprovalMode(groupId: string, on: boolean): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupJoinApprovalMode) {
      throw new Error('Group join-approval mode is not supported by this socket');
    }
    await socketAtEntry.groupJoinApprovalMode(this.transportJids.get(validGroupId) || validGroupId, on ? 'on' : 'off');
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: disappearing-message duration in seconds (0 disables). */
  async setGroupEphemeral(groupId: string, seconds: number): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupToggleEphemeral) {
      throw new Error('Group ephemeral settings are not supported by this socket');
    }
    await socketAtEntry.groupToggleEphemeral(this.transportJids.get(validGroupId) || validGroupId, seconds);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 2: leave the group; irreversible from this number. */
  async leaveGroup(groupId: string): Promise<void> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupLeave) {
      throw new Error('Leaving groups is not supported by this socket');
    }
    await socketAtEntry.groupLeave(this.transportJids.get(validGroupId) || validGroupId);
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
  }

  /** #501 slice 3: pending join requests from the authoritative Baileys poll. */
  async listGroupJoinRequests(groupId: string): Promise<GroupJoinRequestInfo[]> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupRequestParticipantsList) {
      throw new Error('Group join requests are not supported by this socket');
    }
    const raw = await socketAtEntry.groupRequestParticipantsList(
      this.transportJids.get(validGroupId) || validGroupId,
    );
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return normalizeJoinRequestList(raw, Date.now());
  }

  /** #501 slice 3: approve or reject pending join requests; per-request statuses verbatim. */
  async updateGroupJoinRequests(
    groupId: string,
    participants: string[],
    action: GroupJoinRequestAction,
  ): Promise<Array<{ jid: string; status: string }>> {
    const validGroupId = requireGroupJid(groupId);
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.groupRequestParticipantsUpdate) {
      throw new Error('Group join requests are not supported by this socket');
    }
    const raw = await socketAtEntry.groupRequestParticipantsUpdate(
      this.transportJids.get(validGroupId) || validGroupId, participants, action,
    );
    this.assertCurrentSocket(socketAtEntry, this.socketGeneration);
    return raw.map((entry) => ({
      jid: typeof entry.jid === 'string' ? entry.jid : '',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
    }));
  }

  /**
   * #580: request one bounded batch of older history anchored at the
   * oldest stored message. Results stream back through
   * `messaging-history.set` and are delivered as fetch-sourced historical
   * messages; the returned promise settles when the batch completes, the
   * stream goes quiet, the batch times out, or this socket generation
   * retires. Single-flight per chat.
   */
  async fetchOlderHistory(
    chatId: string,
    count: number,
    anchor: { id: string; timestamp: number; fromMe: boolean; participant?: string }
  ): Promise<{ requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }> {
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new RangeError('count must be an integer between 1 and 100');
    }
    if (!anchor.id || !Number.isFinite(anchor.timestamp) || anchor.timestamp <= 0) {
      throw new RangeError('a valid anchor message is required');
    }
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!socketAtEntry.fetchMessageHistory) {
      throw Object.assign(new Error('Older-history fetch is not supported by this socket'), {
        code: 'HISTORY_FETCH_UNSUPPORTED',
      });
    }
    if (this.pendingHistoryFetches.has(chatId)) {
      throw Object.assign(new Error('A history fetch for this chat is already running'), {
        code: 'HISTORY_FETCH_IN_FLIGHT',
      });
    }
    const targetJid = this.transportJids.get(chatId) || chatId;
    const settled = new Promise<{ requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }>((resolve) => {
      const hardTimer = setTimeout(() => this.settleHistoryFetch(chatId, 'timeout'), this.historyFetchTiming.timeoutMs);
      hardTimer.unref?.();
      this.pendingHistoryFetches.set(chatId, {
        requested: count, received: 0, generation: generationAtEntry,
        quietTimer: null, hardTimer, resolve,
      });
    });
    try {
      await socketAtEntry.fetchMessageHistory(count, {
        remoteJid: targetJid,
        id: anchor.id,
        fromMe: anchor.fromMe,
        ...(anchor.participant ? { participant: this.transportJids.get(anchor.participant) || anchor.participant } : {}),
      }, anchor.timestamp);
    } catch (err) {
      const pending = this.pendingHistoryFetches.get(chatId);
      if (pending) {
        clearTimeout(pending.hardTimer);
        if (pending.quietTimer) clearTimeout(pending.quietTimer);
        this.pendingHistoryFetches.delete(chatId);
      }
      this.assertCurrentSocket(socketAtEntry, generationAtEntry);
      throw err;
    }
    return settled;
  }

  /** Count one delivered history message toward its chat's pending batch. */
  private noteHistoryArrival(chatId: string): void {
    const pending = this.pendingHistoryFetches.get(chatId);
    if (!pending) return;
    if (pending.generation !== this.socketGeneration) {
      this.settleHistoryFetch(chatId, 'generation_changed');
      return;
    }
    pending.received += 1;
    if (pending.received >= pending.requested) {
      this.settleHistoryFetch(chatId, 'settled');
      return;
    }
    if (pending.quietTimer) clearTimeout(pending.quietTimer);
    pending.quietTimer = setTimeout(() => this.settleHistoryFetch(chatId, 'settled'), this.historyFetchTiming.quietMs);
    pending.quietTimer.unref?.();
  }

  private settleHistoryFetch(chatId: string, outcome: 'settled' | 'timeout' | 'generation_changed'): void {
    const pending = this.pendingHistoryFetches.get(chatId);
    if (!pending) return;
    this.pendingHistoryFetches.delete(chatId);
    clearTimeout(pending.hardTimer);
    if (pending.quietTimer) clearTimeout(pending.quietTimer);
    pending.resolve({ requested: pending.requested, received: pending.received, outcome });
  }

  /** Retiring a generation interrupts every batch it issued. */
  private settleAllHistoryFetches(): void {
    // Deleting the current key during Map iteration is safe.
    for (const chatId of this.pendingHistoryFetches.keys()) {
      this.settleHistoryFetch(chatId, 'generation_changed');
    }
  }

  /**
   * #496: subscribe to a chat's presence once per socket generation.
   * Subscriptions do not survive reconnects, so the set resets with the
   * generation; failures are logged and never block message handling.
   */
  private async subscribePresence(sock: WhatsAppSocketPort, generation: number, jid: string): Promise<void> {
    if (!sock.presenceSubscribe) return;
    if (this.presenceSubscribedGeneration !== generation) {
      this.presenceSubscribedGeneration = generation;
      this.presenceSubscribed.clear();
    }
    if (this.presenceSubscribed.has(jid) || this.presenceSubscribed.size >= 1000) return;
    this.presenceSubscribed.add(jid);
    try {
      await sock.presenceSubscribe(jid);
    } catch (err) {
      this.presenceSubscribed.delete(jid);
      logEvent('warn', 'whatsapp_presence_subscribe_failed', { chat: hashChatId(jid), error: describeErrorDetail(err) });
    }
  }

  /** #331: appear online around a send only when the owner chose online_when_replying. */
  private async sendAvailability(sock: WhatsAppSocketPort, targetJid: string, available: boolean): Promise<void> {
    if (this.presenceModeProvider?.() !== 'online_when_replying') return;
    try {
      await sock.sendPresenceUpdate(available ? 'available' : 'unavailable', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: available ? 'available' : 'unavailable', error: describeErrorDetail(err) });
    }
  }

  /**
   * #493: batched onWhatsApp registration check. Baileys answers with one
   * entry per registered number (unregistered numbers are filtered out of
   * its USync answer), so a missing entry on a successful query means
   * not-on-WhatsApp, while an undefined answer means the query itself
   * failed and throws — the caller must treat that as unknown, never as a
   * negative verdict. Registered numbers also resolve their LID through
   * the signal repository (best-effort: a LID miss never fails the check)
   * and seed the transport-JID cache both ways.
   */
  async verifyOnWhatsApp(phoneDigitsList: readonly string[]): Promise<Map<string, { exists: boolean; lidJid?: string }>> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!socketAtEntry.onWhatsApp) {
      throw new Error('onWhatsApp verification is not supported by this socket');
    }
    const jids = phoneDigitsList.map((digits) => `${digits}@s.whatsapp.net`);
    const results = await socketAtEntry.onWhatsApp(...jids);
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);
    if (results === undefined) {
      throw Object.assign(new Error('onWhatsApp query returned no answer'), { code: 'WHATSAPP_VERIFICATION_UNAVAILABLE' });
    }
    const byJid = new Map(results.map((result) => [jidNormalizedUser(result.jid), result.exists]));
    const out = new Map<string, { exists: boolean; lidJid?: string }>();
    for (const digits of phoneDigitsList) {
      const jid = `${digits}@s.whatsapp.net`;
      if (byJid.get(jid) !== true) continue;
      let lidJid: string | undefined;
      try {
        const found = await socketAtEntry.signalRepository?.lidMapping.getLIDForPN(jid);
        const normalized = found ? jidNormalizedUser(found) : undefined;
        if (normalized && directLidJid.test(normalized)) {
          lidJid = normalized;
          this.boundedCacheSet(this.transportJids, jid, normalized, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, normalized, jid, WhatsAppSocketClient.MAX_TRANSPORT_JIDS);
        }
      } catch (err) {
        logEvent('warn', 'whatsapp_verification_lid_lookup_failed', { error: describeErrorDetail(err) });
      }
      out.set(digits, { exists: true, ...(lidJid ? { lidJid } : {}) });
    }
    return out;
  }

  /**
   * #502: create, rename, recolor, or delete a WhatsApp label. Baileys rides
   * an app-state patch keyed by label id, so repeating the same upsert is a
   * no-op on the phone; failures throw so the sync service can record them.
   */
  async upsertWhatsAppLabel(label: { id: string; name: string; colorId?: number; deleted?: boolean }): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.addLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    const accountJid = socketAtEntry.user?.id ? jidNormalizedUser(socketAtEntry.user.id) : undefined;
    if (!accountJid) throw this.notConnectedError();
    await socketAtEntry.addLabel(accountJid, {
      id: label.id,
      name: label.name,
      ...(label.colorId !== undefined ? { color: label.colorId } : {}),
      ...(label.deleted !== undefined ? { deleted: label.deleted } : {}),
    });
  }

  /** #502: attach a label to a chat (the phone-side half of a CRM tag). */
  async addChatLabel(chatId: string, labelId: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.addChatLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    await socketAtEntry.addChatLabel(this.transportJids.get(chatId) || chatId, labelId);
  }

  /** #502: detach a label from a chat. */
  async removeChatLabel(chatId: string, labelId: string): Promise<void> {
    const socketAtEntry = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socketAtEntry.removeChatLabel) {
      throw new Error('WhatsApp labels are not supported by this socket');
    }
    await socketAtEntry.removeChatLabel(this.transportJids.get(chatId) || chatId, labelId);
  }

  async markRead(chatId: string, messageId: string): Promise<boolean> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.sock;
    if (!socketAtEntry?.readMessages) return false;
    const targetJid = this.transportJids.get(chatId) || chatId;
    try {
      await socketAtEntry.readMessages([{ remoteJid: targetJid, id: messageId, fromMe: false }]);
      return true;
    } catch (err) {
      logEvent('warn', 'whatsapp_read_receipt_failed', { error: describeErrorDetail(err) });
      this.assertCurrentSocket(socketAtEntry, generationAtEntry);
      return false;
    }
  }

  async sendMessage(
    chatId: string,
    text: string,
    options: {
      replyToMessageId?: string;
      simulatedDelayMs?: number;
      /** #503: caller-resolved preview; explicit null means "no preview". */
      linkPreview?: ResolvedLinkPreview | null;
    } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);

    const targetJid = this.transportJids.get(chatId) || chatId;

    // #503: resolve the guarded preview alongside the presence/delay work
    // below. Baileys fetches previews itself only when linkPreview is
    // undefined, so the content always carries an explicit value — our
    // SSRF-guarded preview or null, never Baileys' own fetcher.
    const previewPromise = options.linkPreview !== undefined
      ? Promise.resolve(options.linkPreview)
      : this.resolveLinkPreview
        ? this.resolveLinkPreview(text)
          .then((outcome) => (outcome.kind === 'attached' ? outcome.preview : null))
          .catch(() => null)
        : Promise.resolve(null);

    await this.sendAvailability(socketAtEntry, targetJid, true);
    // Emit composing presence indicator
    try {
      await socketAtEntry.sendPresenceUpdate('composing', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'composing', error: describeErrorDetail(err) });
    }

    if (options.simulatedDelayMs && options.simulatedDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.simulatedDelayMs));
    }

    // WA-013: re-check after the delay - the socket may have been replaced or disconnected meanwhile
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }
    await this.sendAvailability(socketAtEntry, targetJid, false);

    // Safely resolve quoted message: only pass if raw message is cached with authentic proto.IMessage
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const preview = await previewPromise;
    const linkPreview: WAUrlInfo | null = preview
      ? {
        'matched-text': preview.matchedText,
        'canonical-url': preview.canonicalUrl,
        title: preview.title,
        ...(preview.description ? { description: preview.description } : {}),
        ...(preview.jpegThumbnail ? { jpegThumbnail: preview.jpegThumbnail } : {}),
      }
      : null;
    const sent = await socketAtEntry.sendMessage(targetJid, { text, linkPreview }, quoted ? { quoted } : undefined);

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * Sends a native WhatsApp PTT voice note (recording audio)
   */
  async sendVoiceNote(
    chatId: string,
    audioBuffer: Buffer | Uint8Array,
    options: { replyToMessageId?: string; simulatedRecordingDurationMs?: number; seconds?: number; waveform?: Uint8Array } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);

    const targetJid = this.transportJids.get(chatId) || chatId;

    await this.sendAvailability(socketAtEntry, targetJid, true);
    // Emit recording audio presence indicator
    try {
      await socketAtEntry.sendPresenceUpdate('recording', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'recording', error: describeErrorDetail(err) });
    }

    const recordingDelay = options.simulatedRecordingDurationMs ?? 2500;
    if (recordingDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, recordingDelay));
    }

    // WA-013: re-check after the recording delay
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }
    await this.sendAvailability(socketAtEntry, targetJid, false);

    // Safely resolve quoted message if available
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);

    // #584: real duration + waveform ride the PTT content. Baileys' media
    // preparation honors a supplied waveform/seconds verbatim (it only
    // computes its own when they are undefined), on 7.1.x and 7.2.4 alike.
    const seconds = options.seconds !== undefined && Number.isFinite(options.seconds)
      ? Math.min(300, Math.max(1, Math.round(options.seconds))) : undefined;
    const waveform = options.waveform && options.waveform.length === 64
      ? Buffer.from(options.waveform) : undefined;
    const sent = await socketAtEntry.sendMessage(
      targetJid,
      {
        audio: buf,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        ...(seconds !== undefined ? { seconds } : {}),
        ...(waveform ? { waveform } : {})
      },
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * Reacts to a message with an emoji (e.g. 👍, ❤️, 🙏)
   */
  /**
   * #497: sends a native WhatsApp poll. The socket generates the poll's
   * 32-byte message secret itself (Baileys accepts a caller-provided
   * secret) so the caller can persist it durably for vote decryption
   * instead of depending on the returned message shape.
   */
  async sendPoll(
    chatId: string,
    payload: PollPayload,
  ): Promise<{ messageId: string; messageSecret: Uint8Array; creatorJid: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    const targetJid = this.transportJids.get(chatId) || chatId;
    const messageSecret = randomBytes(32);
    const sent = await socketAtEntry.sendMessage(targetJid, {
      poll: {
        name: payload.question,
        values: payload.options,
        selectableCount: payload.selectableCount,
        messageSecret,
      },
    });
    const messageId = sent?.key?.id;
    if (!messageId) throw missingMessageIdError();
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return {
      messageId,
      messageSecret,
      creatorJid: socketAtEntry.user?.id ? jidNormalizedUser(socketAtEntry.user.id) : 'me',
    };
  }

  async sendReaction(chatId: string, messageId: string, emoji: string): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    const sent = await socket.sendMessage(targetJid, {
      react: {
        text: emoji,
        key: {
          remoteJid: targetJid,
          id: messageId
        }
      }
    });
    const reactionId = sent?.key?.id;
    if (!reactionId) throw missingMessageIdError();
    return { messageId: reactionId };
  }

  /**
   * Sends a WebP sticker to a WhatsApp chat
   */
  async sendSticker(
    chatId: string,
    stickerBuffer: Buffer | Uint8Array,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    if (!this.sock) {
      throw this.notConnectedError();
    }

    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(stickerBuffer) ? stickerBuffer : Buffer.from(stickerBuffer);
    const sent = await this.sock.sendMessage(
      targetJid,
      {
        sticker: buf
      },
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #498: sends a native WhatsApp location message (static pin, not live).
   */
  async sendLocation(
    chatId: string,
    payload: LocationPayload,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }
    const sent = await socket.sendMessage(
      targetJid,
      buildBaileysLocationContent(payload),
      quoted ? { quoted } : undefined
    );
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #498: sends a native WhatsApp contact card (vCard built from the
   * validated, owner-selected fields only).
   */
  async sendContact(
    chatId: string,
    payload: ContactCardPayload,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }
    const sent = await socket.sendMessage(
      targetJid,
      buildBaileysContactsContent(payload),
      quoted ? { quoted } : undefined
    );
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #504: sends one sequenced owner live-location update. Baileys has
   * no typed live-location send content, so the proto message rides
   * `relayMessage` directly; the returned id is the update's own
   * message id (the start's id becomes the session anchor). Wire
   * caveat, stated honestly: live framing could not be exercised
   * against a live phone here — the sequence discipline mirrors the
   * inbound model, and our own echoes fold stale against the anchor.
   */
  async sendLiveLocation(
    chatId: string,
    update: LiveLocationUpdate
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socket.relayMessage) throw this.notConnectedError();
    const targetJid = this.transportJids.get(chatId) || chatId;
    const messageId = await socket.relayMessage(
      targetJid,
      buildBaileysLiveLocationMessage(update),
      {}
    );
    if (!messageId) {
      throw missingMessageIdError();
    }
    return { messageId };
  }

  /**
   * Sends a rich media message (image, video, or document) to a WhatsApp chat.
   */
  async sendRichMedia(
    chatId: string,
    media:
      | { kind: 'image'; buffer: Buffer | Uint8Array; caption?: string; mimetype?: string }
      | { kind: 'video'; buffer: Buffer | Uint8Array; caption?: string; mimetype?: string }
      | { kind: 'audio'; buffer: Buffer | Uint8Array; mimetype: string; seconds?: number }
      | { kind: 'document'; buffer: Buffer | Uint8Array; fileName: string; mimetype: string; caption?: string },
    options: { replyToMessageId?: string; simulatedDelayMs?: number } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    const targetJid = this.transportJids.get(chatId) || chatId;

    try {
      await socketAtEntry.sendPresenceUpdate('composing', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'composing', error: describeErrorDetail(err) });
    }

    if (options.simulatedDelayMs && options.simulatedDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.simulatedDelayMs));
    }

    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }

    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(media.buffer) ? media.buffer : Buffer.from(media.buffer);
    const content: Parameters<WhatsAppSocketPort['sendMessage']>[1] =
      media.kind === 'image'
        ? { image: buf, ...(media.mimetype ? { mimetype: media.mimetype } : {}), ...(media.caption ? { caption: media.caption } : {}) }
        : media.kind === 'video'
        ? { video: buf, ...(media.mimetype ? { mimetype: media.mimetype } : {}), ...(media.caption ? { caption: media.caption } : {}) }
        : media.kind === 'audio'
        ? { audio: buf, mimetype: media.mimetype, ptt: false, ...(media.seconds !== undefined ? { seconds: media.seconds } : {}) }
        : { document: buf, fileName: media.fileName, mimetype: media.mimetype, ...(media.caption ? { caption: media.caption } : {}) };

    const sent = await socketAtEntry.sendMessage(
      targetJid,
      content,
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #499: post to WhatsApp Status (status@broadcast) for an explicit
   * audience. Baileys requires the statusJidList — without it the post
   * reaches nobody — so an empty list is refused here as well as in the
   * service (defense in depth against a silent no-op post).
   */
  async sendStatusPost(input: {
    kind: 'text' | 'image' | 'video';
    text: string;
    media?: { bytes: Buffer | Uint8Array; mimetype: string };
    backgroundColor?: string;
    font?: number;
    statusJidList: string[];
  }): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (input.statusJidList.length === 0) {
      throw Object.assign(new Error('Status post requires a non-empty audience'), { code: 'WHATSAPP_NOT_SENT' });
    }
    let content: Parameters<WhatsAppSocketPort['sendMessage']>[1];
    if (input.kind === 'text') {
      content = {
        text: input.text,
        ...(input.backgroundColor !== undefined ? { backgroundColor: input.backgroundColor } : {}),
        ...(input.font !== undefined ? { font: input.font } : {}),
      };
    } else {
      if (!input.media) throw new Error('Status media post requires prepared media bytes');
      const buf = Buffer.isBuffer(input.media.bytes) ? input.media.bytes : Buffer.from(input.media.bytes);
      content = input.kind === 'image'
        ? { image: buf, mimetype: input.media.mimetype, ...(input.text ? { caption: input.text } : {}) }
        : { video: buf, mimetype: input.media.mimetype, ...(input.text ? { caption: input.text } : {}) };
    }
    const sent = await socketAtEntry.sendMessage('status@broadcast', content, {
      statusJidList: input.statusJidList,
    });
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey('status@broadcast', messageId), sent, WhatsAppSocketClient.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /** #499: delete our own live Status post by its native message id. */
  async deleteStatusPost(messageId: string): Promise<void> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!messageId.trim()) throw new Error('Status delete requires a native message ID');
    await socketAtEntry.sendMessage('status@broadcast', {
      delete: {
        remoteJid: 'status@broadcast',
        id: messageId,
        fromMe: true,
        ...(socketAtEntry.user?.id ? { participant: jidNormalizedUser(socketAtEntry.user.id) } : {}),
      },
    });
  }

  private adoptSocket(socket: WhatsAppSocketPort, generation: number): boolean {
    if (generation !== this.socketGeneration) return false;
    this.sock = socket;
    return true;
  }

  private async endCurrentSocket(failureEvent: string): Promise<void> {
    const socket = this.sock;
    if (!socket) return;
    this.sock = null;
    await this.retireSocket(socket, failureEvent);
  }

  private async retireSocket(socket: WhatsAppSocketPort, failureEvent: string): Promise<void> {
    // #580: batches this generation issued can never complete now.
    this.settleAllHistoryFetches();
    this.activeTeardowns++;
    try {
      socket.ev.removeAllListeners('connection.update');
      socket.ev.removeAllListeners('creds.update');
      socket.ev.removeAllListeners('messages.upsert');
      socket.ev.removeAllListeners('messages.update');
      socket.ev.removeAllListeners('message-receipt.update');
      socket.ev.removeAllListeners('messaging-history.set');
      await socket.end(undefined);
    } catch (err) {
      this.uncertainTeardown = true;
      logEvent('warn', failureEvent, { error: describeErrorDetail(err) });
    } finally {
      this.activeTeardowns--;
      this.releaseSessionIfIdle();
    }
  }

  /**
   * Disconnects the socket
   */
  async disconnect(clearSession: boolean = false): Promise<void> {
    // A non-owner cannot remove credentials even if it never started a socket.
    if (clearSession) this.ensureSessionOwnership();
    const generation = ++this.socketGeneration;
    this.isExplicitlyClosed = true;
    this.activeTeardowns++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      await this.endCurrentSocket('whatsapp_socket_disconnect_failed');
      if (generation !== this.socketGeneration) {
        if (clearSession) throw new Error('Session cleanup superseded by a newer lifecycle request');
        return;
      }
      this.isConnecting = false;
      if (clearSession) {
        if (this.activeStarts || this.activeTeardowns !== 1 || this.credentialWrites.size || this.uncertainTeardown || this.uncertainCredentialWrites) {
          throw new Error('Session cleanup is unsafe while transport shutdown or credential writes are pending; retry after shutdown');
        }
        this.clearOwnedCredentials();
      }
      const uncertain = this.uncertainTeardown || this.uncertainCredentialWrites;
      this.setState({
        state: uncertain ? 'failed' : 'disconnected',
        error: uncertain ? 'Previous WhatsApp transport shutdown or credential writes are uncertain; restart the owning runtime' : undefined,
        qrDataUrl: undefined,
        pairingCode: undefined
      });
    } catch (error) {
      if (generation === this.socketGeneration) {
        this.isConnecting = false;
        this.setState({ state: 'failed', error: error instanceof Error ? error.message : 'Session shutdown failed', qrDataUrl: undefined, pairingCode: undefined });
      }
      throw error;
    } finally {
      this.activeTeardowns--;
      this.releaseSessionIfIdle();
    }
  }
}
