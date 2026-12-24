import {
  type makeWASocket,
  DisconnectReason,
  type AuthenticationState,
  type WASocket,
  type WAMessage,
} from '@whiskeysockets/baileys';
import type { Readable } from 'node:stream';
import type { LinkPreviewOutcome } from '../agent/link-preview';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ChatMessage, PairingState, PresenceMode } from '../domain/types';
import type { ContactPresence } from '../domain/presence-tracker';
import type { PollPayload } from '../domain/poll-message';
import type { NormalizedCallEvent } from './call-events';
import type { GroupJoinRequestEventInfo } from './group-admin';
import type { NormalizedLabelEvent } from './label-events';
import type { EgressProxyResolution } from './egress-proxy';
import type { WhatsAppMessageStatusEvent, WhatsAppStatusReceiptEvent } from './baileys-receipts';

/** Events, ports, options and helpers shared by the WhatsApp socket client layers. */

export const VALID_PINO_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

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
export const directPhoneJid = /^\d{8,15}@s\.whatsapp\.net$/;
export const directLidJid = /^\d{5,20}@lid$/;
export const teamCommand = /^TC-(?:ID|CONSENT|REVOKE)(?:\s|$)/;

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

export type BaileysConfig = Parameters<typeof makeWASocket>[0];
export type SocketConfig = Omit<BaileysConfig, 'auth'>;
export type SocketAuthState = {
  keys?: {
    get?: (type: 'lid-mapping', ids: string[]) => Record<string, unknown> | Promise<Record<string, unknown>>;
    set?: AuthenticationState['keys']['set'];
    clear?: AuthenticationState['keys']['clear'];
  };
  creds: WhatsAppSocketPort['authState']['creds'];
};
export type AuthStateFactory<State> = (sessionDir: string) => Promise<{ state: State; saveCreds: () => Promise<void> }>;
export type PairingSnapshot = Omit<PairingState, 'qrDataUrl' | 'pairingCode' | 'error'> & {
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

export function prepareSocket<State extends SocketAuthState>(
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

export function missingMessageIdError() {
  return Object.assign(new Error('WhatsApp send outcome is ambiguous: native message ID missing'), {
    code: 'WHATSAPP_ACCEPTANCE_AMBIGUOUS'
  });
}
