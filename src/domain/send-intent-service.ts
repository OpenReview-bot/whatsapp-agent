import { decodeStickerBase64 } from '../agent/media-bounds';
import { randomUUID } from 'node:crypto';
import type { TeamDeliveryVerifier } from '../agent/team-coordinator/delivery';
import type { MemoryStore } from './memory-store';
import type { ChatMessage } from './types';
import type { SendIntent, SendIntentInput, SendInteractiveIntentInput, SendTemplateIntentInput, SendTemplatePayload } from './send-ledger';
import {
  parseInteractiveTextReply, renderInteractiveFallbackText, renderInteractiveSummary,
  resolveInteractiveTap, validateInteractivePayload,
  type InteractivePayload, type InteractiveSelection, type InteractiveTap
} from './interactive-message';
import { RecipientBindingChangedError } from '../identity/contact-directory';
import type { ContactIdentityDirectory } from '../identity/contact-directory';
import type { DiagnosticsCore, DiagnosticStage, DiagnosticOutcome, ReceiptState } from '../observability/diagnostics-core';
import { MessageSplitter } from './message-splitter';

const draftSplitter = new MessageSplitter();
const SENT_RESULT_STATES = new Set(['accepted', 'delivered', 'read']);
/** Later bubbles of a split draft carry `<draftId>:part-N-of-M`; the draft itself is the prefix. */
const draftIdOf = (sourceId: string) => sourceId.replace(/:part-\d+-of-\d+$/, '');

export interface SendResult {
  intent: SendIntent;
  message?: ChatMessage;
  /** #418: how an interactive prompt reached the customer; absent for other actions. */
  interactiveDelivery?: 'interactive' | 'text_fallback';
}

type SendText = (
  chatId: string,
  text: string,
  options?: { replyToMessageId?: string; simulatedDelayMs?: number }
) => Promise<{ messageId: string }>;

type SendReaction = (chatId: string, targetMessageId: string, emoji: string) => Promise<{ messageId: string }>;

type SendInteractive = (chatId: string, payload: InteractivePayload) => Promise<{ messageId: string }>;

type SendVoice = (
  chatId: string,
  preparedAudio: Buffer | Uint8Array,
  options?: { replyToMessageId?: string }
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
  if (intent.actionKind !== 'text' && intent.actionKind !== 'voice') return undefined;
  const text = intent.text.trim().toLowerCase();
  return text || undefined;
}

export class SendIntentService {
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly claimLeaseMs: number;
  private readonly random: () => number;
  private readonly workerId = randomUUID();
  private readonly limits: OutboundLimits;

  constructor(private readonly options: {
    memoryStore: MemoryStore;
    diagnostics?: DiagnosticsCore;
    sendText: SendText;
    prepareVoice?: (text: string, chatId: string) => Promise<Buffer | Uint8Array>;
    sendVoice?: SendVoice;
    sendSticker?: SendVoice;
    sendReaction?: SendReaction;
    /** #418: native interactive adapter (Meta Cloud). Absent means numbered-text fallback. */
    sendInteractive?: SendInteractive;
    sendTemplate?: (input: MetaTemplateTransportRequest) => Promise<{ messageId: string }>;
    verifyTemplateEligibility?: (intent: SendIntent, now: number) => Promise<VerifiedTemplateAuthorization>;
    verifyTeamDelivery?: TeamDeliveryVerifier;
    recipientDirectory?: Pick<ContactIdentityDirectory, 'bindRecipient' | 'revalidateRecipient'>;
    brandId?: string;
    maxAttempts?: number;
    retryBaseMs?: number;
    claimLeaseMs?: number;
    random?: () => number;
    publish?: (event: 'new_message' | 'send_intent' | 'message_reaction', data: unknown) => void;
    outboundLimits?: OutboundLimits;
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

  /**
   * #418: sends reply buttons or a list through the ledger like every outbound.
   * Meta Cloud delivers native choices; without the adapter the same validated
   * payload goes out as numbered text the customer can answer deterministically.
   */
  async sendInteractive(input: SendInteractiveIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'interactive' || input.sourceKind === 'team') {
      throw new Error('Interactive delivery requires a non-team interactive intent');
    }
    const validated = validateInteractivePayload(input.interactive);
    if (!validated.ok) {
      throw new Error(`Invalid interactive payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input, text: validated.value.body, interactive: validated.value
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  /**
   * #418: resolves a Meta tap against the prompt it names. The originating
   * prompt is the ledger intent behind the tapped message; a tap naming an
   * older prompt than the latest one is stale and must not act.
   */
  resolveInteractiveTap(chatId: string, tap: InteractiveTap, contextMessageId: string | undefined, nowMs: number): InteractiveSelection {
    const ledger = this.options.memoryStore.getSendLedger();
    const latest = ledger.latestInteractivePrompt(chatId);
    const originating = contextMessageId ? ledger.getByNativeMessageId(chatId, contextMessageId) : undefined;
    const promptIntent = originating?.actionKind === 'interactive' && originating.interactive
      ? originating
      : !contextMessageId ? latest : undefined;
    return resolveInteractiveTap({
      tap,
      prompt: promptIntent?.interactive ? {
        intentId: promptIntent.id,
        nativeMessageId: promptIntent.nativeMessageId,
        payload: promptIntent.interactive,
        sentAtMs: promptIntent.updatedAt,
        isLatest: latest?.id === promptIntent.id
      } : null,
      contextMessageId,
      nowMs
    });
  }

  /**
   * #418: a plain text answer to the latest prompt (the Baileys fallback, or a
   * typed number on Meta) resolves to the same deterministic selection a tap
   * would. Unmatched or expired prompts leave the text to ordinary handling.
   */
  resolveInteractiveTextReply(chatId: string, text: string, nowMs: number): InteractiveSelection | undefined {
    const latest = this.options.memoryStore.getSendLedger().latestInteractivePrompt(chatId);
    if (!latest?.interactive) return undefined;
    const choice = parseInteractiveTextReply(text, latest.interactive);
    if (!choice) return undefined;
    const selection = resolveInteractiveTap({
      tap: { tapKind: 'text_fallback', selectedId: choice.id, selectedTitle: choice.title },
      prompt: {
        intentId: latest.id, nativeMessageId: latest.nativeMessageId,
        payload: latest.interactive, sentAtMs: latest.updatedAt, isLatest: true
      },
      contextMessageId: latest.nativeMessageId,
      nowMs
    });
    return selection.status === 'matched' ? selection : undefined;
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

  private requireIntent(id: string): SendIntent {
    const intent = this.options.memoryStore.getSendLedger().getIntent(id);
    if (!intent) throw new Error(`Missing send intent ${id}`);
    return intent;
  }

  private captureRecipient(input: SendIntentInput): SendIntentInput {
    const directory = this.options.recipientDirectory;
    if (!directory) return input;
    if (!this.options.brandId) {
      throw new Error('brandId is required when recipientDirectory is configured');
    }
    const binding = directory.bindRecipient({
      brandId: this.options.brandId,
      jid: input.chatId
    });
    if (input.recipientBinding &&
        JSON.stringify(input.recipientBinding) !== JSON.stringify(binding)) {
      throw new RecipientBindingChangedError();
    }
    return { ...input, recipientBinding: binding };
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
    if (input.sourceKind === 'autopilot' && this.options.memoryStore.getChat(input.chatId)?.agentMode !== 'autopilot') {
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
  private fenceNetworkStart(id: string, attemptId: string, now = Date.now()): boolean {
    const ledger = this.options.memoryStore.getSendLedger();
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

  async dispatch(id: string, now = Date.now()): Promise<SendResult> {
    const ledger = this.options.memoryStore.getSendLedger();
    const current = ledger.getIntent(id);
    if (!current) throw new Error('Send intent does not exist');
    if (current.state !== 'queued') return this.result(current);

    // WA-015: a batch part may only dispatch after its predecessor reached the customer.
    // An unfinished predecessor keeps the part queued; a failed one cancels the remainder,
    // because a partial reply must not arrive out of order after a permanent gap.
    const predecessor = ledger.batchPredecessor(id);
    if (predecessor) {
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
    try {
      // Voice synthesis is deliberately finished before a WhatsApp network attempt starts.
      let sent: { messageId: string };
      if (intent.actionKind === 'voice') {
        if (!this.options.prepareVoice || !this.options.sendVoice) {
          throw new Error('Voice adapter is not configured');
        }
        const audio = await this.options.prepareVoice(intent.text, intent.chatId);
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendVoice(destination, audio, {
          replyToMessageId: intent.replyToMessageId
        });
      } else if (intent.actionKind === 'sticker') {
        const bytes = decodeStickerBase64(intent.stickerBase64);
        if (!bytes || !this.options.sendSticker) throw new Error('Sticker adapter or payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendSticker(destination, bytes, { replyToMessageId: intent.replyToMessageId });
      } else if (intent.actionKind === 'reaction') {
        if (!this.options.sendReaction || !intent.replyToMessageId) throw new Error('Reaction adapter or target unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendReaction(destination, intent.replyToMessageId, intent.text);
      } else if (intent.actionKind === 'interactive') {
        if (!intent.interactive) throw new Error('Interactive payload unavailable');
        const destination = this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        // Meta Cloud sends native choices; Baileys sends the same choices as
        // numbered text, which resolveInteractiveTextReply parses back.
        sent = this.options.sendInteractive
          ? await this.options.sendInteractive(destination, intent.interactive)
          : await this.options.sendText(destination, renderInteractiveFallbackText(intent.interactive), {
              replyToMessageId: intent.replyToMessageId
            });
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
        const destination = intent.sourceKind === 'team' ? intent.chatId : this.destinationFor(intent);
        if (!this.fenceNetworkStart(intent.id, attempt.id)) {
          return this.result(this.requireIntent(intent.id));
        }
        if (intent.sourceKind !== 'team') this.observeStage(intent, 'sending', 'ok');
        whatsappCallMayHaveStarted = true;
        sent = await this.options.sendText(destination, intent.text, {
          replyToMessageId: intent.replyToMessageId,
          simulatedDelayMs: intent.simulatedDelayMs
        });
      }
      if (!sent.messageId) throw new Error('Transport acceptance did not include a native message ID');
      const accepted = ledger.accepted(intent.id, attempt.id, sent.messageId);
      if (!accepted) throw new Error('Send attempt state changed before acceptance could be persisted');
      this.observeStage(accepted, 'accepted', 'ok');
      if (accepted.sourceKind === 'draft') this.options.memoryStore.updateDraftStatus(draftIdOf(accepted.sourceId), 'sent');
      if (accepted.actionKind === 'reaction' && accepted.replyToMessageId) {
        this.options.memoryStore.addReaction(accepted.chatId, accepted.replyToMessageId, accepted.text);
        this.options.publish?.('message_reaction', { chatId: accepted.chatId, messageId: accepted.replyToMessageId, emoji: accepted.text });
      }
      this.notify(accepted);
      return this.result(accepted);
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
      if (explicitPreNetwork && intent.actionKind === 'interactive' &&
          typeof error === 'object' && error !== null && 'code' in error && error.code === 'WHATSAPP_NOT_SENT') {
        // A prompt the transport proved unsent (closed window, invalid payload)
        // is terminal: retrying seconds later cannot reopen the window, and a
        // stale prompt arriving late would offer choices out of context. A
        // disconnected fallback transport (WHATSAPP_NOT_CONNECTED) still retries.
        const failed = ledger.failAttempt(intent.id, attempt.id, 'interactive_not_sent');
        if (failed) {
          this.notify(failed);
          return this.result(failed);
        }
      }
      if (explicitPreNetwork && intent.actionKind === 'reaction') {
        // A reaction that missed its moment is worse than none: never queue it for later.
        const failed = ledger.failAttempt(intent.id, attempt.id, 'reaction_not_sent');
        if (failed) {
          this.notify(failed);
          return this.result(failed);
        }
      }
      if (explicitPreNetwork) {
        const retryDelay = Math.min(60_000, this.retryBaseMs * 2 ** Math.min(intent.attemptCount - 1, 8));
        const jitter = 0.75 + Math.max(0, Math.min(1, this.random())) * 0.5;
        const retryAt = Date.now() + Math.ceil(retryDelay * jitter);
        const retry = ledger.preSendFailure(intent.id, attempt.id, retryAt, this.maxAttempts);
        if (retry) {
          this.notify(retry);
          return this.result(retry);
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
        return this.result(uncertain);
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

  async dispatchDue(now = Date.now(), limit = 20): Promise<SendResult[]> {
    const ledger = this.options.memoryStore.getSendLedger();
    ledger.recoverInterrupted(now);
    const pending = ledger.due(now, limit);
    const results: SendResult[] = [];
    for (const intent of pending) {
      results.push(await this.dispatch(intent.id, now));
    }
    return results;
  }

  async approveDraft(draftId: string, text?: string, policyRevision = 1, asVoice = false): Promise<{ created: boolean; result?: SendResult }> {
    const draft = this.options.memoryStore.getDraft(draftId);
    if (!draft) return { created: false };
    if (draft.status !== 'pending') {
      // Historical approvals are read-only acknowledgements, even if aliases changed.
      const existing = this.options.memoryStore.getSendLedger().approveDraft(
        draftId, text?.trim() || draft.proposedReply, policyRevision, Date.now(),
        asVoice ? 'voice' : draft.interactive ? 'interactive' : 'text', undefined, undefined,
        !asVoice ? draft.interactive : undefined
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
    const replyText = text?.trim() || draft.proposedReply;
    // #418: a draft holding an interactive prompt approves as choices, with the
    // owner's edited text as the prompt body. An edit that breaks Meta's caps
    // falls back to a plain text draft rather than failing the approval.
    const interactive = !asVoice && draft.interactive
      ? validateInteractivePayload({ ...draft.interactive, body: replyText })
      : undefined;
    const interactivePayload = interactive?.ok ? interactive.value : undefined;
    // Text drafts go out as the same WhatsApp bubbles an autopilot reply would ("|||" markers,
    // paragraphs, long replies); a voice note carries the whole reply as one recording.
    const parts = asVoice || interactivePayload ? undefined : draftSplitter.split(replyText);
    const claim = this.options.memoryStore.getSendLedger().approveDraft(
      draftId, replyText, policyRevision, Date.now(),
      asVoice ? 'voice' : interactivePayload ? 'interactive' : 'text', recipientBinding, parts, interactivePayload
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
      interactive: original.interactive,
      stickerBase64: original.stickerBase64,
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
      this.notify(intent);
    }
    return intent;
  }

  private result(intent: SendIntent): SendResult {
    const interactiveDelivery = intent.actionKind === 'interactive'
      ? (this.options.sendInteractive ? 'interactive' as const : 'text_fallback' as const)
      : undefined;
    if (!intent.nativeMessageId || intent.sourceKind === 'team' || intent.actionKind === 'reaction') {
      return { intent, ...(interactiveDelivery ? { interactiveDelivery } : {}) };
    }
    let message = this.options.memoryStore.getMessage(intent.chatId, intent.nativeMessageId);
    if (!message) {
      message = this.options.memoryStore.addMessage({
        id: intent.nativeMessageId,
        chatId: intent.chatId,
        sender: 'me',
        text: intent.actionKind === 'voice'
          ? `🎵 [رسالة صوتية صادرة: ${intent.text}]`
          : intent.actionKind === 'template'
            ? `[Meta template: ${intent.template?.name ?? 'approved'}]`
            : intent.actionKind === 'interactive' && intent.interactive
              ? renderInteractiveSummary(intent.interactive)
              : intent.text,
        transcription: intent.actionKind === 'voice' ? intent.text : undefined,
        timestamp: intent.updatedAt,
        isFromMe: true,
        type: intent.actionKind === 'voice' ? 'audio' : 'text',
        replyToId: intent.replyToMessageId,
        ...(intent.actionKind === 'interactive' && intent.interactive ? { interactive: intent.interactive } : {}),
        status: intent.state === 'read' ? 'read' : intent.state === 'delivered' ? 'delivered' : 'sent'
      });
      this.options.publish?.('new_message', message);
    }
    const caughtUp = message.status === 'delivered' || message.status === 'read'
      ? this.options.memoryStore.getSendLedger().advanceReceipt(intent.chatId, intent.nativeMessageId, message.status)
      : undefined;
    if (caughtUp) {
      this.observeReceipt(caughtUp, caughtUp.state === 'read' ? 'read' : 'delivered');
      this.notify(caughtUp);
    }
    return { intent: caughtUp ?? intent, message, ...(interactiveDelivery ? { interactiveDelivery } : {}) };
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
