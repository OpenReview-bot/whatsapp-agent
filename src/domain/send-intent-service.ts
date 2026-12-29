import {
  interactiveChoices,
  renderInteractiveFallbackText,
  validateInteractivePayload,
  type InteractivePayload,
} from './interactive-message';
import { validateFlowSendPayload, type FlowSendPayload } from './meta-flow';
import { validatePollPayload, type PollPayload } from './poll-message';
import {
  renderContactSummary,
  renderLiveLocationSummary,
  renderLocationSummary,
  validateContactCardPayload,
  validateLiveLocationUpdate,
  validateLocationPayload,
} from './location-contact-message';
import { decodeImageBase64, decodeStickerBase64 } from '../agent/media-bounds';
import type { SendIntent, SendIntentInput, SendTemplateIntentInput } from './send-ledger';
import { logEvent } from '../observability/safe-log';
import {
  PollUnavailableError,
  RECONCILE_CLOCK_SKEW_MS,
  ReconcileRefusal,
  type ReconcileVerdict,
  SENT_RESULT_STATES,
  type SendResult,
  draftIdOf,
  draftSplitter,
} from './send-intent-types';
export {
  DEFAULT_OUTBOUND_LIMITS,
  PollUnavailableError,
  ReconcileRefusal,
  outboundLimitsFromEnv,
} from './send-intent-types';
export type {
  MetaTemplateTransportRequest,
  OutboundLimits,
  PreparedImage,
  PreparedVoice,
  ReconcileVerdict,
  SendResult,
  SentMediaMetadata,
  StageSentMediaInput,
  StatusAudienceResolution,
  StatusBudgetRequest,
  StatusSendRequest,
  VerifiedTemplateAuthorization,
} from './send-intent-types';


import { SendIntentDispatch } from './send-intent-dispatch';
export class SendIntentService extends SendIntentDispatch {
  async sendText(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'text' || input.sourceKind === 'team') throw new Error('Text delivery requires a non-team text intent');
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient(input));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  /**
   * #461: owner-configured transactional text (agenda reminders). The
   * customer booked the appointment and the owner enabled the channel, so
   * the per-chat autopilot-mode gate for conversational replies does not
   * apply; every other guard does — ledger idempotency by source identity,
   * recipient capture, claim fencing, rate limits, and honest
   * uncertain/failed states.
   */
  async sendSystemText(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'text' || input.sourceKind !== 'autopilot') {
      throw new Error('System text delivery requires an autopilot text intent');
    }
    const { intent, created } = this.options.memoryStore.getSendLedger()
      .createIntentWithStatus(this.captureRecipient({ ...input, transactional: true }));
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

  /** #900: routes an owner-initiated WhatsApp Flow send through the SendLedger. */
  async sendOwnerFlow(input: { chatId: string; sourceId: string; payload: FlowSendPayload }): Promise<SendResult> {
    const transport = this.options.flowTransport;
    if (!transport || !this.flowAvailable) throw new Error('Flow delivery unavailable');
    const validated = validateFlowSendPayload(input.payload);
    if (!validated.ok) throw new Error('Invalid flow payload');
    const ledger = this.options.memoryStore.getSendLedger();
    const { intent, created } = ledger.createIntentWithStatus(this.captureRecipient({
      sourceKind: 'ui', sourceId: input.sourceId, sourceRevision: 1, actionKind: 'flow',
      text: validated.value.body, chatId: input.chatId, flow: validated.value,
      transportAccountId: transport.accountId, policyRevision: 1,
    }));
    if (created) this.observeCreated(intent);
    return this.dispatch(intent.id);
  }

  /**
   * #499: one status post through the ledger. No recipient capture: a
   * status addresses status@broadcast and its audience resolves fresh
   * inside dispatch, so there is no single recipient to bind. The
   * onIntentCreated hook lets the caller record dispatch start against
   * the durable intent before any network call.
   */
  async sendStatus(
    input: SendIntentInput,
    onIntentCreated?: (intent: SendIntent) => void,
  ): Promise<SendResult> {
    if (input.actionKind !== 'status' || (input.sourceKind !== 'ui' && input.sourceKind !== 'mcp')) {
      throw new Error('Status delivery requires a ui/mcp status intent');
    }
    const ledger = this.options.memoryStore.getSendLedger();
    const { intent, created } = ledger.createIntentWithStatus(input);
    if (created) this.observeCreated(intent);
    onIntentCreated?.(intent);
    return this.dispatch(intent.id);
  }

  async sendPoll(input: SendIntentInput): Promise<SendResult> {
    if (input.actionKind !== 'poll' || !input.poll) {
      throw new Error('Poll delivery requires a poll payload');
    }
    const validated = validatePollPayload(input.poll);
    if (!validated.ok) throw new Error('Invalid poll payload');
    if (!this.options.pollTransport) throw new PollUnavailableError();
    this.requireAutopilotMode(input);
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      ...input,
      text: validated.value.question,
      poll: validated.value,
    }));
    if (created) this.observeCreated(intent);
    const res = await this.dispatch(intent.id);
    return {
      ...res,
      pollDelivery: { deliveryMode: 'native', ...(res.intent.nativeMessageId ? { pollMessageId: res.intent.nativeMessageId } : {}) },
    };
  }

  async sendOwnerPoll(input: { chatId: string; sourceId: string; payload: PollPayload }): Promise<SendResult> {
    if (!this.options.pollTransport) throw new PollUnavailableError();
    const validated = validatePollPayload(input.payload);
    if (!validated.ok) throw new Error('Invalid poll payload');
    const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
      sourceKind: 'ui', sourceId: input.sourceId, sourceRevision: 1, actionKind: 'poll',
      text: validated.value.question, chatId: input.chatId, poll: validated.value, policyRevision: 1
    }));
    if (created) this.observeCreated(intent);
    const res = await this.dispatch(intent.id);
    return {
      ...res,
      pollDelivery: { deliveryMode: 'native', ...(res.intent.nativeMessageId ? { pollMessageId: res.intent.nativeMessageId } : {}) },
    };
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

  /** #495: withdraw queued replies to a corrected message and notify subscribers. */
  supersedeForAnsweredMessage(chatId: string, messageIds: readonly string[], reason: string): SendIntent[] {
    const superseded = this.options.memoryStore.getSendLedger()
      .supersedeQueuedForAnsweredMessage(chatId, messageIds, reason);
    for (const intent of superseded) this.notify(intent);
    return superseded;
  }

  /**
   * #508: the owner answered the chat by hand, so queued autopilot replies
   * for it are stale. Claimed intents are already on the wire and stay.
   */
  cancelPendingAutopilot(chatId: string, reason: string, now = Date.now()): SendIntent[] {
    const superseded = this.options.memoryStore.getSendLedger()
      .supersedeQueuedAutopilotForChat(chatId, reason, now);
    for (const intent of superseded) this.notify(intent);
    return superseded;
  }

  async approveDraft(draftId: string, text?: string, policyRevision = 1, asVoice = false): Promise<{
    created: boolean; result?: SendResult;
    /** #495: approval refused because the answered message was edited or deleted after the draft. */
    fenced?: 'answered_message_edited' | 'answered_message_deleted';
    /** #260 slice 3: an executive draft to a team-governed chat; the draft stays pending. */
    teamGoverned?: true;
  }> {
    const draft = this.options.memoryStore.getDraft(draftId);
    if (!draft) return { created: false };
    if (draft.status === 'pending' && draft.executive && this.options.teamGovernedChat?.(draft.chatId)) {
      return { created: false, teamGoverned: true };
    }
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
    // #497: a held poll draft approves into a native poll send. The intent
    // is idempotent per draft, and dispatch marks the draft sent on
    // acceptance like every draft-sourced send.
    if (draft.poll && !text?.trim() && !asVoice) {
      if (!this.options.pollTransport) throw new PollUnavailableError();
      const validated = validatePollPayload(draft.poll);
      if (!validated.ok) return { created: false };
      const { intent, created } = this.options.memoryStore.getSendLedger().createIntentWithStatus(this.captureRecipient({
        sourceKind: 'draft', sourceId: draft.id, sourceRevision: 1, actionKind: 'poll',
        text: validated.value.question, chatId: draft.chatId, poll: validated.value,
        replyToMessageId: draft.incomingMessageId, policyRevision
      }));
      if (created) this.observeCreated(intent);
      const result = await this.dispatch(intent.id);
      return {
        created,
        result: {
          ...result,
          pollDelivery: { deliveryMode: 'native', ...(result.intent.nativeMessageId ? { pollMessageId: result.intent.nativeMessageId } : {}) },
        },
      };
    }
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

  /**
   * #209: cancel an operation that has not been claimed yet. Only `queued`
   * intents stop; anything a send already claimed runs to an outcome, so a
   * cancel can never race a message that may already be on the wire.
   */
  cancelQueued(id: string, reason = 'cancelled_by_owner', now = Date.now()): { cancelled: boolean; intent?: SendIntent } {
    const ledger = this.options.memoryStore.getSendLedger();
    const current = ledger.getIntent(id);
    if (!current || current.sourceKind === 'team') return { cancelled: false };
    if (current.state !== 'queued') return { cancelled: false, intent: current };
    const stopped = ledger.supersede(id, reason, now);
    if (!stopped) return { cancelled: false, intent: ledger.getIntent(id) };
    this.notify(stopped);
    return { cancelled: true, intent: stopped };
  }

  /**
   * #215 (AC-20, decision 5A): look for evidence that an uncertain send landed before anyone resends
   * it. The evidence is the send's own message in the chat: a message from us, after the attempt
   * started, with the same text, whose native id no other send has claimed. One match reconciles
   * the send as accepted; several are ambiguous; none leaves it unproven. Every check is recorded on
   * the send's history.
   */
  reconcileUncertain(id: string, now = Date.now()): ReconcileVerdict {
    const ledger = this.options.memoryStore.getSendLedger();
    const intent = ledger.getIntent(id);
    if (!intent || intent.sourceKind === 'team' || intent.state !== 'uncertain') {
      return { verdict: 'not_uncertain', ...(intent ? { state: intent.state } : {}) };
    }
    if (intent.actionKind !== 'text' || !intent.text?.trim()) {
      ledger.recordReconcileCheck(id, 'unproven', now);
      return { verdict: 'unproven', reason: 'no_evidence_source' };
    }
    const attempts = ledger.getAttempts(id);
    const startedAt = Math.min(...attempts.map((attempt) => attempt.networkStartedAt ?? attempt.startedAt), intent.updatedAt);
    const text = intent.text.trim();
    const candidates = this.options.memoryStore.getMessages(intent.chatId, 100)
      .filter((message) => message.isFromMe && message.timestamp >= startedAt - RECONCILE_CLOCK_SKEW_MS &&
        (message.text ?? '').trim() === text && !ledger.nativeIdClaimed(intent.chatId, message.id));
    if (candidates.length === 1 && candidates[0]) {
      const reconciled = ledger.reconcileFromEvidence(id, candidates[0].id, now);
      if (reconciled) {
        this.notify(reconciled);
        return { verdict: 'landed', nativeMessageId: candidates[0].id, state: reconciled.state };
      }
    }
    if (candidates.length > 1) {
      ledger.recordReconcileCheck(id, 'ambiguous', now);
      return { verdict: 'ambiguous', matches: candidates.length };
    }
    ledger.recordReconcileCheck(id, 'unproven', now);
    return { verdict: 'unproven', reason: 'no_matching_message' };
  }

  async retryUncertain(id: string, mutationId: string): Promise<SendResult> {
    const original = this.options.memoryStore.getSendLedger().getIntent(id);
    if (!original || original.sourceKind === 'team' || original.state !== 'uncertain') {
      throw new Error('Only uncertain intents can be retried explicitly');
    }
    // #215 (AC-20): evidence first. A send the chat shows as delivered is reconciled, never resent;
    // an ambiguous match is not resent either. Only an unproven send may be retried.
    const evidence = this.reconcileUncertain(id);
    if (evidence.verdict === 'landed') throw new ReconcileRefusal('already_landed', evidence);
    if (evidence.verdict === 'ambiguous') throw new ReconcileRefusal('ambiguous_evidence', evidence);
    if (original.actionKind === 'template') throw new Error('Ambiguous template intent cannot be manually replayed');
    // #499: an uncertain status post reposts through StatusService as a new
    // post revision, so the post row and its intent never diverge.
    if (original.actionKind === 'status') throw new Error('Ambiguous status intent reposts through the status service');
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
      recipientBinding: original.recipientBinding,
      ...(original.poll ? { poll: original.poll } : {})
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
}
