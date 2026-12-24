import {
  makeWASocket,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  jidNormalizedUser,
  proto,
  type WAMessage,
} from '@whiskeysockets/baileys';
import type { Readable } from 'node:stream';
import type { LinkPreviewOutcome } from '../agent/link-preview';
import pino from 'pino';
import { SessionOwnership } from './session-ownership';
import { isPairedCreds } from './paired-creds';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ChatMessage, PairingState, PresenceMode } from '../domain/types';
import { resolveDataPath } from '../domain/data-dir';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { DATA_DIRECTORIES } from '../persistence/sqlite/data-files';
import { canonicalizeParticipantJid } from '../crm/phone';
import type { NormalizedCallEvent } from './call-events';
import { stripDevice, type GroupJoinRequestEventInfo } from './group-admin';
import type { NormalizedLabelEvent } from './label-events';
import {
  createEgressProxyAgent,
  egressProxyFetchOptions,
  egressProxyStatus,
  type EgressProxyAgent,
  type EgressProxyResolution,
} from './egress-proxy';
import { sanitizeBaileysRawMessage } from './baileys-media';
import type { WhatsAppMessageStatusEvent, WhatsAppStatusReceiptEvent } from './baileys-receipts';
import { WhatsAppGroupAdmin } from './baileys-group-admin';
import { BaileysInboundParser } from './baileys-inbound-parser';
import {
  type BaileysParseOutcome,
  type PairingSnapshot,
  type SocketAuthState,
  type TeamProviderMessage,
  type WhatsAppDeliveryMetadata,
  type WhatsAppPollMessageEvent,
  type WhatsAppPollVoteEvent,
  type WhatsAppPresenceEvent,
  type WhatsAppReactionEvent,
  type WhatsAppSocketOptions,
  type WhatsAppSocketPort,
  directLidJid,
  directPhoneJid,
  prepareSocket,
  teamCommand,
} from './whatsapp-socket-types';

/** The WhatsApp socket client's state, caches, session ownership and the readers every layer shares. */
export abstract class WhatsAppSocketCore {
  protected sock: WhatsAppSocketPort | null = null;
  protected authState: SocketAuthState | null = null;
  protected sessionDir: string;
  protected sessionOwner?: SessionOwnership;
  protected activeStarts = 0;
  protected activeTeardowns = 0;
  protected uncertainTeardown = false;
  protected uncertainCredentialWrites = false;
  protected pendingLogoutPurge = false;
  protected readonly credentialWrites = new Set<Promise<void>>();
  protected audioTranscriber?: AudioTranscriber;
  protected onStateChange?: (state: PairingSnapshot) => void;
  protected readonly onTeamProviderMessage?: (event: TeamProviderMessage) => void;
  protected onMessageCallback?: (message: ChatMessage, metadata?: WhatsAppDeliveryMetadata) => void;
  // #580: in-flight older-history fetches, keyed by canonical chat id. A
  // batch settles when its count arrives, when the stream stays quiet, on
  // timeout, or when the socket generation that issued it retires.
  protected readonly pendingHistoryFetches = new Map<string, {
    requested: number;
    received: number;
    generation: number;
    quietTimer: ReturnType<typeof setTimeout> | null;
    hardTimer: ReturnType<typeof setTimeout>;
    resolve: (result: { requested: number; received: number; outcome: 'settled' | 'timeout' | 'generation_changed' }) => void;
  }>();
  protected readonly historyFetchTiming: { quietMs: number; timeoutMs: number };
  protected onReactionCallback?: (reaction: WhatsAppReactionEvent) => void;
  protected onDroppedMessageCallback?: WhatsAppSocketOptions['onDroppedMessage'];
  protected onMessageStatusCallback?: (event: WhatsAppMessageStatusEvent) => void;
  protected onMessageEditCallback?: WhatsAppSocketOptions['onMessageEdit'];
  protected onMessageDeleteCallback?: WhatsAppSocketOptions['onMessageDelete'];
  protected onCallCallback?: (event: NormalizedCallEvent) => void;
  protected onGroupJoinRequestCallback?: (event: GroupJoinRequestEventInfo) => void;
  protected onPresenceCallback?: (event: WhatsAppPresenceEvent) => void;
  protected presenceModeProvider?: () => PresenceMode;
  /** #496: chats this socket generation already subscribed to presence for. */
  protected presenceSubscribed = new Set<string>();
  protected presenceSubscribedGeneration = -1;
  protected onStatusReceiptCallback?: (event: WhatsAppStatusReceiptEvent) => void;
  protected onPollVoteCallback?: (event: WhatsAppPollVoteEvent) => void;
  protected onPollVoteUndecryptableCallback?: (event: { chatId: string; pollMessageId: string }) => void;
  protected onPollMessageCallback?: (event: WhatsAppPollMessageEvent) => void;
  protected pollDecryptionContext?: WhatsAppSocketOptions['pollDecryptionContext'];
  protected onLabelEventCallback?: (event: NormalizedLabelEvent) => void;
  // WA-016: every insertion path into these caches enforces the bound (FIFO eviction).
  protected static readonly MAX_RAW_MESSAGES = 500;
  protected static readonly MAX_TRANSPORT_JIDS = 1000;
  protected rawMessages = new Map<string, WAMessage>();
  protected transportJids = new Map<string, string>();
  // #501: group administration runs against the socket generation current at each call.
  // Inbound parsing reads the client's socket, callbacks and helpers at call time.
  protected readonly inboundParser: BaileysInboundParser = (() => {
    const state = {
      sock: () => this.sock,
      audioTranscriber: () => this.audioTranscriber,
      mediaCaptureEnabled: () => this.mediaCaptureEnabled,
      mediaDownloader: () => this.mediaDownloader,
      onReactionCallback: () => this.onReactionCallback,
      onPollMessageCallback: () => this.onPollMessageCallback,
    };
    return new BaileysInboundParser({
      get sock() { return state.sock(); },
      get audioTranscriber() { return state.audioTranscriber(); },
      get mediaCaptureEnabled() { return state.mediaCaptureEnabled(); },
      get mediaDownloader() { return state.mediaDownloader(); },
      get onReactionCallback() { return state.onReactionCallback(); },
      get onPollMessageCallback() { return state.onPollMessageCallback(); },
      canonicalizeJid: (jid, altJid) => this.canonicalizeJid(jid, altJid),
      handleUpsertCorrection: (raw, chatId, historical) => this.handleUpsertCorrection(raw, chatId, historical),
      handlePollUpdateMessage: (raw, pollUpdate, chatId) => this.handlePollUpdateMessage(raw, pollUpdate, chatId),
      unwrapMessage: (msg) => this.unwrapMessage(msg),
    });
  })();
  protected readonly groupAdmin = new WhatsAppGroupAdmin({
    currentSocket: () => this.sock,
    currentGeneration: () => this.socketGeneration,
    assertCurrentSocket: (socketAtEntry, generationAtEntry) => this.assertCurrentSocket(socketAtEntry, generationAtEntry),
    getSelfJids: () => this.getSelfJids(),
  }, this.transportJids);
  /** Phone JIDs whose LID the client looks up from WhatsApp when a LID chat is unknown. */
  protected knownPhonesProvider?: () => readonly string[];
  protected knownPhonesResolvedAt = 0;
  protected static readonly KNOWN_PHONES_REFRESH_MS = 60_000;
  protected static readonly MAX_KNOWN_PHONES = 60;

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

  protected async resolveLidFromKnownPhones(lid: string): Promise<string | undefined> {
    const cached = this.transportJids.get(lid);
    if (cached && directPhoneJid.test(cached)) return cached;
    const mapping = this.sock?.signalRepository?.lidMapping;
    const provider = this.knownPhonesProvider;
    if (!mapping || !provider || Date.now() - this.knownPhonesResolvedAt < WhatsAppSocketCore.KNOWN_PHONES_REFRESH_MS) return undefined;
    this.knownPhonesResolvedAt = Date.now();
    const phones = [...new Set(provider().map((phone) => phone.replace(/\D/g, '')).filter((digits) => digits.length >= 8))]
      .slice(0, WhatsAppSocketCore.MAX_KNOWN_PHONES);
    let match: string | undefined;
    for (const digits of phones) {
      const phoneJid = `${digits}@s.whatsapp.net`;
      try {
        const found = await mapping.getLIDForPN(phoneJid);
        const foundLid = found ? jidNormalizedUser(found) : undefined;
        if (!foundLid || !directLidJid.test(foundLid)) continue;
        this.boundedCacheSet(this.transportJids, phoneJid, foundLid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
        this.boundedCacheSet(this.transportJids, foundLid, phoneJid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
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
  protected boundedCacheSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    if (map.has(key)) map.delete(key); // refresh FIFO position
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** Applies an edit or delete that arrived as a message upsert; true when it was one. Events layer. */
  protected abstract handleUpsertCorrection(raw: WAMessage, chatId: string, historical: boolean): Promise<boolean>;
  /** Records a poll vote that arrived as a message upsert. Events layer. */
  protected abstract handlePollUpdateMessage(
    raw: WAMessage,
    pollUpdate: NonNullable<proto.IMessage['pollUpdateMessage']>,
    chatId: string,
  ): Promise<void>;

  /**
   * WA-016: quote cache identity is (chat, message), never the bare provider message id -
   * a bare id could resolve a quote against a different contact's message.
   */
  protected quoteKey(chatId: string, messageId: string): string {
    return JSON.stringify([chatId, messageId]);
  }
  protected currentState: PairingState = {
    state: 'disconnected',
    updatedAt: Date.now()
  };
  // #451: transport liveness facts for mute detection. stateChangedAt moves
  // only when the state value changes (updatedAt also moves on error-only
  // updates), so stuck-connecting age measures time in state, not noise.
  protected stateChangedAt = Date.now();
  protected connectedAt: number | null = null;
  protected lastInboundAt: number | null = null;
  protected lastReceiptAt: number | null = null;
  protected isConnecting = false;
  protected isExplicitlyClosed = false;
  protected reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  protected reconnectAttempts = 0;
  protected pairingCodeRequestedNumber: string | null = null;
  /** #201: the raw QR payload behind the current qr_ready state; memory only, never in state or logs. */
  protected pairingQr: string | undefined;
  protected startMutex: Promise<void> = Promise.resolve();
  // WA-013: every lifecycle transition bumps the generation; callbacks from retired
  // generations fence themselves before mutating state.
  protected socketGeneration = 0;
  protected qrCycleCount = 0;
  protected readonly loadSocket: ReturnType<typeof prepareSocket>;
  protected readonly versionProvider: () => Promise<{ version: [number, number, number] }>;
  protected readonly reconnectDelays: { baseMs: number; maxMs: number };
  protected readonly mediaDownloader: (message: WAMessage) => Promise<Readable>;
  protected readonly mediaCaptureEnabled?: () => boolean;
  // #494: one agent for the client's life — reconnects and watchdog
  // recycles reuse it, so proxied egress cannot lapse between generations.
  protected readonly resolveLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>;
  protected readonly egressProxyResolution: EgressProxyResolution;
  protected readonly egressProxyAgent?: EgressProxyAgent;
  protected egressProxyOutcome?: { reachable: boolean; at: number; error?: string };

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

  /** Trust the current authenticated socket, never a browser or parsed chat identity. */
  getVerifiedReceivingAccount(): string | undefined {
    const socket=this.sock;
    if(this.currentState.state!=='connected'||!isPairedCreds(socket?.authState.creds)||!socket?.user?.id)return undefined;
    const jid=jidNormalizedUser(socket.user.id);
    return directPhoneJid.test(jid)?jid:undefined;
  }

  protected async interceptTeamCommand(raw:WAMessage,type:'notify'|'append',socket:WhatsAppSocketPort,generation:number):Promise<boolean> {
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

  protected ensureSessionOwnership(): SessionOwnership {
    return this.sessionOwner ??= SessionOwnership.acquire(this.sessionDir);
  }

  protected clearOwnedCredentials(): void {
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

  protected releaseSessionIfIdle(): void {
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

  protected trackCredentialWrite(generation: number, write: () => void | Promise<void>): Promise<void> {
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

  protected setState(updates: Partial<PairingState>) {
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
        this.boundedCacheSet(this.transportJids, alt, jid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
        this.boundedCacheSet(this.transportJids, jid, alt, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
        return alt;
      }
      try {
        const key = normalized.slice(0, -'@lid'.length) + '_reverse';
        const mapping = await this.authState?.keys?.get?.('lid-mapping', [key]);
        const phone = mapping?.[key];
        if (typeof phone === 'string' && phone) {
          const canonical = `${phone}@s.whatsapp.net`;
          this.boundedCacheSet(this.transportJids, canonical, jid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, jid, canonical, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
          return canonical;
        }
        // Baileys' own LID store knows mappings learned this session that are not on disk yet.
        const learned = await this.sock?.signalRepository?.lidMapping.getPNForLID(normalized);
        const learnedPhone = learned ? jidNormalizedUser(learned) : undefined;
        if (learnedPhone && directPhoneJid.test(learnedPhone)) {
          this.boundedCacheSet(this.transportJids, learnedPhone, jid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
          this.boundedCacheSet(this.transportJids, jid, learnedPhone, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
          return learnedPhone;
        }
        const known = await this.resolveLidFromKnownPhones(normalized);
        if (known) return known;
      } catch (err) {
        logEvent('warn', 'whatsapp_lid_mapping_failed', { error: describeErrorDetail(err) });
      }
    }

    const canonical = directPhoneJid.test(normalized) ? canonicalizeParticipantJid(normalized) : normalized;
    this.boundedCacheSet(this.transportJids, canonical, jid, WhatsAppSocketCore.MAX_TRANSPORT_JIDS);
    return canonical;
  }

  /**
   * Recursively unwraps nested message containers (ephemeral, viewOnce, edited, etc.)
   */
  protected unwrapMessage(msg: proto.IMessage | null | undefined): proto.IMessage | null {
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

  protected isCorrectionPayload(message: proto.IMessage): boolean {
    if (message.editedMessage) return true;
    const type = message.protocolMessage?.type;
    return type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
      type === proto.Message.ProtocolMessage.Type.REVOKE;
  }

  /** #495: the corrected text of an edited message, in the same rendering parse uses. */
  protected readEditedText(content: proto.IMessage): string | undefined {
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

  protected async correctionSender(key: WAMessage['key'], chatId: string): Promise<string> {
    if (key.fromMe) return this.sock?.user?.id || 'me';
    return key.participant ? this.canonicalizeJid(key.participant, key.participantAlt) : chatId;
  }

  /** #495: a cached original quoted later must show its corrected content. */
  protected refreshCachedRaw(remoteJid: string, messageId: string, editedContent: proto.IMessage): void {
    const cacheKey = this.quoteKey(remoteJid, messageId);
    const cached = this.rawMessages.get(cacheKey);
    if (cached) this.boundedCacheSet(this.rawMessages, cacheKey, { ...cached, message: editedContent }, WhatsAppSocketCore.MAX_RAW_MESSAGES);
  }

  /** Report a normalization drop for archiving; protocol/reaction traffic never reaches here. */
  protected reportDrop(raw: WAMessage, historical: boolean, reason?: string): void {
    if (!this.onDroppedMessageCallback) return;
    this.onDroppedMessageCallback({
      reason: reason ?? (raw.messageStubType ? 'message_stub' : 'missing_message_body'),
      raw: sanitizeBaileysRawMessage(raw),
      historical,
      messageId: raw.key?.id ?? undefined,
    });
  }

  /**
   * Parses a raw Baileys message into clean ChatMessage, reporting the
   * normalization drop reason when it cannot be delivered.
   */
  protected async parseIncomingMessageDetailed(raw: WAMessage, historical = false, skipCorrection = false): Promise<BaileysParseOutcome> {
    return this.inboundParser.parse(raw, historical, skipCorrection);
  }

  protected notConnectedError(): Error & { code: string } {
    return Object.assign(new Error('WhatsApp socket is not connected'), { code: 'WHATSAPP_NOT_CONNECTED' });
  }

  /**
   * WA-013: a send must stay bound to the socket generation that accepted it. If the socket
   * was swapped or torn down mid-flight (stale generation), fail instead of writing through
   * a socket that no longer owns the pairing.
   */
  protected assertCurrentSocket(socketAtEntry: WhatsAppSocketPort | null, generationAtEntry: number): WhatsAppSocketPort {
    if (!socketAtEntry || this.sock !== socketAtEntry || this.socketGeneration !== generationAtEntry) {
      throw this.notConnectedError();
    }
    return socketAtEntry;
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

  /** Count one delivered history message toward its chat's pending batch. */
  protected noteHistoryArrival(chatId: string): void {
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

  protected settleHistoryFetch(chatId: string, outcome: 'settled' | 'timeout' | 'generation_changed'): void {
    const pending = this.pendingHistoryFetches.get(chatId);
    if (!pending) return;
    this.pendingHistoryFetches.delete(chatId);
    clearTimeout(pending.hardTimer);
    if (pending.quietTimer) clearTimeout(pending.quietTimer);
    pending.resolve({ requested: pending.requested, received: pending.received, outcome });
  }

  /** Retiring a generation interrupts every batch it issued. */
  protected settleAllHistoryFetches(): void {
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
  protected async subscribePresence(sock: WhatsAppSocketPort, generation: number, jid: string): Promise<void> {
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
  protected async sendAvailability(sock: WhatsAppSocketPort, targetJid: string, available: boolean): Promise<void> {
    if (this.presenceModeProvider?.() !== 'online_when_replying') return;
    try {
      await sock.sendPresenceUpdate(available ? 'available' : 'unavailable', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: available ? 'available' : 'unavailable', error: describeErrorDetail(err) });
    }
  }

  protected adoptSocket(socket: WhatsAppSocketPort, generation: number): boolean {
    if (generation !== this.socketGeneration) return false;
    this.sock = socket;
    return true;
  }

  protected async endCurrentSocket(failureEvent: string): Promise<void> {
    const socket = this.sock;
    if (!socket) return;
    this.sock = null;
    await this.retireSocket(socket, failureEvent);
  }

  protected async retireSocket(socket: WhatsAppSocketPort, failureEvent: string): Promise<void> {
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
}
