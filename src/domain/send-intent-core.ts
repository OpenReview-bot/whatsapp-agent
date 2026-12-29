import { renderInteractiveSummary, type InteractivePayload } from './interactive-message';
import type { FlowSendPayload } from './meta-flow';
import type { ClaimEvidence } from './commercial-claims';
import { renderPollSummary, type PollPayload } from './poll-message';
import type {
  ContactCardPayload,
  LiveLocationUpdate,
  LocationPayload,
} from './location-contact-message';
import type { ShareSelection } from './shareable-sources';
import type { MediaDescriptor, PreparedMediaSend } from '../media/media-store';
import { randomUUID } from 'node:crypto';
import type { TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import type { MemoryStore } from './memory-store';
import type { ChatMessage } from './types';
import type { SendIntent, SendIntentInput } from './send-ledger';
import { RecipientBindingChangedError } from '../identity/contact-directory';
import { assertReplyTargetResolvable } from './send-target';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type {
  DiagnosticsCore,
  DiagnosticStage,
  DiagnosticOutcome,
  ReceiptState,
} from '../observability/diagnostics-core';
import { canonicalizeParticipantJid, phoneVariantChatIds } from '../crm/phone';
import { describeError, logEvent } from '../observability/safe-log';
import type { LinkPreviewOutcome } from '../agent/link-preview';
import { classifySendClass, type OutboundGate } from './outbound-budget';
import type { WhatsAppVerificationService } from './whatsapp-verification';
import type { QuietHours } from './quiet-hours';
import {
  type MetaTemplateTransportRequest,
  type OutboundLimits,
  type PreparedImage,
  type PreparedVoice,
  type SendContact,
  type SendImage,
  type SendLiveLocation,
  type SendLocation,
  type SendMediaFile,
  type SendReaction,
  type SendResult,
  type SendText,
  type SendVoice,
  type SentMediaMetadata,
  type StageSentMediaInput,
  type StatusAudienceResolution,
  type StatusBudgetRequest,
  type StatusSendRequest,
  type VerifiedTemplateAuthorization,
  normalizedOutboundText,
  outboundLimitsFromEnv,
} from './send-intent-types';

/** The send-intent service's options, limits, availability and the intent readers every layer shares. */
export class SendIntentCore {
  protected readonly maxAttempts: number;
  protected readonly retryBaseMs: number;
  protected readonly claimLeaseMs: number;
  protected readonly random: () => number;
  protected readonly workerId = randomUUID();
  protected readonly limits: OutboundLimits;
  protected readonly liveBatchIntents = new Set<string>();

  constructor(protected readonly options: {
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
    /** #900: Meta-only WhatsApp Flow send transport. */
    flowTransport?: {
      accountId: string;
      send: (to: string, payload: FlowSendPayload) => Promise<{ messageId: string }>;
    };
    /** #497: Baileys native poll send; returns the poll's decryption secret for durable storage. */
    pollTransport?: {
      send: (chatId: string, payload: PollPayload) => Promise<{ messageId: string; messageSecret?: Uint8Array; creatorJid?: string }>;
    };
    sendTemplate?: (input: MetaTemplateTransportRequest) => Promise<{ messageId: string }>;
    verifyTemplateEligibility?: (intent: SendIntent, now: number) => Promise<VerifiedTemplateAuthorization>;
    /**
     * #499: status dispatch wiring. Absent on Meta Cloud (no Status
     * endpoint), which makes every status intent fail terminally and
     * honestly instead of pretending to post.
     */
    statusDispatch?: {
      resolveAudience: (postId: string) => StatusAudienceResolution;
      prepareMedia?: (mediaUrl: string, kind: 'image' | 'video') => Promise<PreparedImage>;
      send: (request: StatusSendRequest) => Promise<{ messageId: string }>;
      checkBudget?: (request: StatusBudgetRequest) => { ok: true } | { ok: false; reason: string };
      recordBudget?: (request: StatusBudgetRequest) => void;
      claimEvidence?: () => ClaimEvidence | undefined;
    };
    verifyTeamDelivery?: TeamDeliveryVerifier;
    /**
     * #260 slice 3: true for a chat governed by the team fence. An executive draft to such a chat
     * is never approved as an ordinary draft send, so it cannot skip the project's checks.
     */
    teamGovernedChat?: (chatId: string) => boolean;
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
    /** #257: account-level outbound budget gate; absent keeps dispatch unchanged. */
    outboundGate?: OutboundGate;
    /** #493: onWhatsApp verification gate; absent keeps dispatch unchanged. */
    verification?: WhatsAppVerificationService;
    /**
     * #211: one consent seam over the existing opt-out records, rechecked at
     * dispatch for automated proactive sends. `unknown` (a record that could
     * not answer) defers; absent keeps dispatch unchanged.
     */
    consent?: (chatId: string) => 'clear' | 'suppressed' | 'unknown';
    /**
     * #211: quiet hours for the same automated proactive sends the consent
     * gate covers. Inside the window the intent is held to the window's end;
     * absent keeps dispatch unchanged.
     */
    quietHours?: () => QuietHours | undefined;
    cancelOnNewMessage?: () => 'remaining_bubbles' | 'never' | undefined;
    /** #496: live customer-typing probe (Baileys presence); absent on transports without presence. */
    customerTyping?: (chatId: string) => boolean;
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

  get locationContactAvailable(): boolean {
    return Boolean(this.options.sendLocation && this.options.sendContact);
  }

  get liveLocationAvailable(): boolean {
    return Boolean(this.options.sendLiveLocation);
  }

  get interactiveAvailable(): boolean {
    return Boolean(this.options.interactiveTransport && this.options.recipientDirectory && this.options.brandId);
  }

  get flowAvailable(): boolean {
    return Boolean(this.options.flowTransport && this.options.recipientDirectory && this.options.brandId);
  }

  get pollAvailable(): boolean {
    return Boolean(this.options.pollTransport);
  }

  protected requireIntent(id: string): SendIntent {
    const intent = this.options.memoryStore.getSendLedger().getIntent(id);
    if (!intent) throw new Error(`Missing send intent ${id}`);
    return intent;
  }

  protected captureRecipient(input: SendIntentInput): SendIntentInput {
    assertReplyTargetResolvable(this.options.memoryStore, input);
    // One canonical identity at the send boundary (#414): phone-variant chat
    // ids route and record under the canonical id; group/LID/broadcast ids
    // pass through exactly.
    const canonicalChatId = canonicalizeParticipantJid(input.chatId);
    const canonicalInput = canonicalChatId === input.chatId ? input : { ...input, chatId: canonicalChatId };
    const directory = this.options.recipientDirectory;
    if (!directory) return canonicalInput;
    // #497: group chats have no direct-recipient binding to capture; the
    // group JID itself is the destination fence for poll sends.
    if (canonicalInput.chatId.endsWith('@g.us')) return canonicalInput;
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

  protected destinationFor(intent: SendIntent): string {
    const directory = this.options.recipientDirectory;
    if (!directory) {
      if (intent.actionKind === 'template' || intent.sourceKind === 'team') throw new RecipientBindingChangedError();
      return intent.chatId;
    }
    // #497: group destinations are fenced by the group JID itself; direct
    // recipient bindings do not exist for groups.
    if (intent.chatId.endsWith('@g.us')) return intent.chatId;
    if (!intent.recipientBinding || intent.recipientBinding.brandId !== this.options.brandId ||
        intent.recipientBinding.jid !== intent.chatId) throw new RecipientBindingChangedError();
    const jid = directory.revalidateRecipient(intent.recipientBinding);
    if (jid !== intent.chatId) throw new RecipientBindingChangedError();
    return jid;
  }

  protected async verifyTemplate(intent: SendIntent, now: number): Promise<VerifiedTemplateAuthorization> {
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

  protected requireAutopilotMode(input: SendIntentInput): void {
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
  protected answeredMessageFence(intent: SendIntent): 'answered_message_edited' | 'answered_message_deleted' | undefined {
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

  protected fenceNetworkStart(id: string, attemptId: string, now = Date.now()): boolean {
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

  protected hasNewerInbound(intent: SendIntent): boolean {
    if (intent.sourceKind !== 'autopilot' || !intent.batchOrdinal ||
        this.options.cancelOnNewMessage?.() === 'never') return false;
    const jobs = this.options.memoryStore.getInboundJobLedger();
    return intent.answeredIngress !== undefined && jobs.latestIngress(intent.chatId) > intent.answeredIngress;
  }

  /**
   * #508: a reply still waiting out its sampled delay has not started
   * composing, so #332's "the first bubble is never withdrawn" does not
   * protect it yet: a newer inbound message withdraws it and the new turn
   * re-plans (and re-samples) with both messages in view. Once the reply is
   * due and composing begins, the #332 rule takes over.
   */
  protected pendingReplyWithdrawable(intent: SendIntent, now: number): boolean {
    if (intent.sourceKind !== 'autopilot' || intent.answeredIngress === undefined ||
        this.options.cancelOnNewMessage?.() === 'never') return false;
    if (intent.nextAttemptAt <= now) return false;
    const jobs = this.options.memoryStore.getInboundJobLedger();
    return jobs.latestIngress(intent.chatId) > intent.answeredIngress;
  }

  /** WA-AUDIT-06: the recorded reason this intent may not reach WhatsApp now, if any. */
  protected outboundRefusal(intent: SendIntent, now: number): 'rate_limited' | 'duplicate_suppressed' | undefined {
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

  /**
   * #211: the sends the consent and quiet-hours gates cover. Exempt by name:
   * replies to the customer's own message, owner-composed sends (UI, drafts),
   * team sends, transactional reminders and status posts.
   */
  protected automatedProactive(intent: SendIntent): boolean {
    if (intent.sourceKind === 'team' || intent.sourceKind === 'ui' || intent.sourceKind === 'draft') return false;
    if (intent.transactional || intent.actionKind === 'status') return false;
    return classifySendClass(intent) === 'initiated';
  }

  /**
   * #211: which sends the consent gate covers. Exempt by name: replies to the
   * customer's own message, owner-composed sends (UI, drafts), team sends,
   * and transactional reminders (governed by their own STOP handling).
   */
  protected consentDecision(intent: SendIntent): 'clear' | 'suppressed' | 'unknown' | 'exempt' {
    const consent = this.options.consent;
    if (!consent || !this.automatedProactive(intent)) return 'exempt';
    try {
      return consent(intent.chatId);
    } catch {
      return 'unknown';
    }
  }

  protected result(intent: SendIntent, sentMedia?: SentMediaMetadata): SendResult {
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
                : intent.poll ? renderPollSummary(intent.poll)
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
                    : intent.actionKind === 'document' ? 'document'
                      : intent.actionKind === 'poll' ? 'poll' : 'text',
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

  protected recordDeliveredResponse(intent: SendIntent, message: ChatMessage | undefined): void {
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
  protected observe(intent: SendIntent, record: (diagnostics: DiagnosticsCore) => void): void {
    const diagnostics = this.options.diagnostics;
    if (!diagnostics || intent.sourceKind === 'team') return;
    try {
      diagnostics.startTrace({ traceId: intent.id, conversationId: intent.chatId });
      record(diagnostics);
    } catch {
      // Intent and receipt persistence are authoritative even when telemetry fails.
    }
  }

  protected observeCreated(intent: SendIntent): void {
    if (intent.state !== 'queued' || intent.attemptCount !== 0) return;
    this.observe(intent, diagnostics => {
      if (!diagnostics.getTrace(intent.id).some(event => event.stage === 'intent_created')) {
        diagnostics.recordStage({ traceId: intent.id, stage: 'intent_created' });
      }
    });
  }

  protected observeStage(intent: SendIntent, stage: DiagnosticStage, outcome: DiagnosticOutcome): void {
    this.observe(intent, diagnostics => diagnostics.recordStage({ traceId: intent.id, stage, outcome }));
  }

  protected observeReceipt(intent: SendIntent, state: ReceiptState): void {
    this.observe(intent, diagnostics => diagnostics.recordReceipt({ traceId: intent.id, state }));
  }

  protected notify(intent: SendIntent): void {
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
