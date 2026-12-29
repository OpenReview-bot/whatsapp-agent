import { interactiveChoices } from './interactive-message';
import { commercialClaimGate } from './commercial-claims';
import { decodeImageBase64, decodeStickerBase64, sniffImageMime } from '../agent/media-bounds';
import type { SendIntent } from './send-ledger';
import { RecipientBindingChangedError } from '../identity/contact-directory';
import { describeError, logEvent } from '../observability/safe-log';
import type { LinkPreviewOutcome } from '../agent/link-preview';
import { classifySendClass, outboundAccountKey, type OutboundGate } from './outbound-budget';
import type { WhatsAppVerificationService } from './whatsapp-verification';
import { metaRetryDecision } from '../transport/meta-error';
import { MetaCloudNotSentError } from '../transport/meta-cloud-api';
import {
  type DispatchFlight,
  type PreparedImage,
  type PreparedVoice,
  type SendResult,
  type StatusBudgetRequest,
  draftIdOf,
  metaExplanationOf,
  normalizePreparedVoice,
} from './send-intent-types';
import { SendIntentEvents } from './send-intent-events';

/** Dispatch of queued intents: the claim, the transport send, acceptance and failure. */
export class SendIntentDispatch extends SendIntentEvents {
  async dispatch(id: string, now = Date.now()): Promise<SendResult> {
    const dispatchStartedReal = Date.now();
    // One clock for the whole dispatch: the caller's `now` advanced by the
    // real time spent preparing and sending. Production passes the real
    // clock, so this is the real time; pinned-clock tests stay consistent
    // across claim, fence, and acceptance.
    const clockNow = () => now + Math.max(0, Date.now() - dispatchStartedReal);
    const ledger = this.options.memoryStore.getSendLedger();
    const current = ledger.getIntent(id);
    if (!current) throw new Error('Send intent does not exist');
    if (current.state !== 'queued') return this.result(current);

    const gated = await this.dispatchGate(id, now, ledger, current);
    if (gated) return gated;
    const claimed = ledger.claim(id, this.workerId, now, this.claimLeaseMs);
    if (!claimed) return this.result(this.requireIntent(id));
    const { intent, attempt } = claimed;
    this.notify(intent);
    const flight: DispatchFlight = {
      now, clockNow, ledger, intent, attempt,
      whatsappCallMayHaveStarted: false, sentMedia: undefined, statusAudienceCount: undefined, stagedMedia: undefined,
    };
    try {
      return await this.sendClaimed(flight);
    } catch (error) {
      return this.failClaimed(flight, error);
    }
  }

  /** Sends a claimed intent over the transport and records its acceptance. */
  protected async sendClaimed(flight: DispatchFlight): Promise<SendResult> {
    const { attempt, clockNow, intent, ledger, now } = flight;
    // Voice synthesis is deliberately finished before a WhatsApp network attempt starts.
    let sent: { messageId: string; messageSecret?: Uint8Array; creatorJid?: string };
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
        flight.sentMedia = {
          mediaKind: 'voice', mimetype: prepared.mimetype, fileName: prepared.fileName,
          sizeBytes: prepared.sizeBytes, durationSeconds: prepared.durationSeconds,
          waveformPresent: prepared.waveformPresent,
        };
      } else {
        if (!this.options.prepareVoice) throw new Error('Voice adapter is not configured');
        preparedVoice = normalizePreparedVoice(await this.options.prepareVoice(intent.text, intent.chatId));
        flight.sentMedia = {
          mediaKind: 'voice', mimetype: 'audio/ogg; codecs=opus',
          sizeBytes: preparedVoice.bytes.byteLength, durationSeconds: preparedVoice.durationSeconds,
          waveformPresent: preparedVoice.waveformPresent ?? false,
        };
      }
      flight.stagedMedia = {
        mediaKind: 'voice', mimeType: 'audio/ogg; codecs=opus', fileName: 'voice-note.ogg',
        bytes: preparedVoice.bytes,
      };
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) {
        return this.result(this.requireIntent(intent.id));
      }
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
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
      flight.whatsappCallMayHaveStarted = true;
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
      flight.sentMedia = {
        mediaKind: prepared.kind, mimetype: prepared.mimetype, fileName: prepared.fileName,
        sizeBytes: prepared.sizeBytes, durationSeconds: prepared.durationSeconds,
        waveformPresent: prepared.waveformPresent,
      };
      flight.stagedMedia = {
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
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) {
        return this.result(this.requireIntent(intent.id));
      }
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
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
      flight.sentMedia = {
        mediaKind: 'image', mimetype: prepared.mimetype, fileName: `image.${imageExt}`,
        sizeBytes: prepared.bytes.byteLength, waveformPresent: false,
      };
      flight.stagedMedia = {
        mediaKind: 'image', mimeType: prepared.mimetype, fileName: `image.${imageExt}`,
        bytes: prepared.bytes,
      };
    } else if (intent.actionKind === 'sticker') {
      const bytes = decodeStickerBase64(intent.stickerBase64);
      if (!bytes || !this.options.sendSticker) throw new Error('Sticker adapter or payload unavailable');
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendSticker(destination, bytes, { replyToMessageId: intent.replyToMessageId });
      flight.stagedMedia = {
        mediaKind: 'sticker', mimeType: 'image/webp', fileName: 'sticker.webp', bytes,
      };
    } else if (intent.actionKind === 'reaction') {
      if (!this.options.sendReaction || !intent.replyToMessageId) throw new Error('Reaction adapter or target unavailable');
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendReaction(destination, intent.replyToMessageId, intent.text);
    } else if (intent.actionKind === 'location') {
      if (!this.options.sendLocation || !intent.location) throw new Error('Location adapter or payload unavailable');
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendLocation(destination, intent.location, { replyToMessageId: intent.replyToMessageId });
    } else if (intent.actionKind === 'contact') {
      if (!this.options.sendContact || !intent.contact) throw new Error('Contact adapter or payload unavailable');
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendContact(destination, intent.contact, { replyToMessageId: intent.replyToMessageId });
    } else if (intent.actionKind === 'live-location') {
      if (!this.options.sendLiveLocation || !intent.live) throw new Error('Live-location adapter or payload unavailable');
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendLiveLocation(destination, intent.live);
    } else if (intent.actionKind === 'interactive') {
      const transport = this.options.interactiveTransport;
      if (!this.interactiveAvailable || !transport || !intent.interactive || transport.accountId !== intent.transportAccountId) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'interactive_adapter_unavailable');
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await transport.send(destination, intent.interactive);
    } else if (intent.actionKind === 'flow') {
      const transport = this.options.flowTransport;
      if (!this.flowAvailable || !transport || !intent.flow || transport.accountId !== intent.transportAccountId) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'flow_adapter_unavailable');
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await transport.send(destination, intent.flow);
    } else if (intent.actionKind === 'poll') {
      const transport = this.options.pollTransport;
      if (!transport || !intent.poll) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'poll_adapter_unavailable');
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const destination = this.destinationFor(intent);
      if (!this.fenceNetworkStart(intent.id, attempt.id)) return this.result(this.requireIntent(intent.id));
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await transport.send(destination, intent.poll);
    } else if (intent.actionKind === 'template') {
      const policy = await this.verifyTemplate(intent, Date.now());
      const destination = this.destinationFor(intent);
      if (!this.options.sendTemplate || !intent.template) throw new Error('Template adapter unavailable');
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) {
        return this.result(this.requireIntent(intent.id));
      }
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendTemplate({
        to: destination.slice(0, destination.indexOf('@')),
        template: intent.template,
        eligibility: { optedInAtMs: policy.optedInAtMs, approvedTemplate: true }
      });
    } else if (intent.actionKind === 'status') {
      // #499: audience, claim gate, and budget all resolve fresh at
      // network time, before the fence. Every refusal here is terminal
      // and pre-network: nothing was sent, and retrying the same post
      // revision against the same segment/claims/budget cannot pass.
      const statusDispatch = this.options.statusDispatch;
      if (!statusDispatch || !intent.status) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'status_adapter_unavailable');
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const audience = statusDispatch.resolveAudience(intent.sourceId);
      if (!audience.ok) {
        const failed = ledger.failAttempt(intent.id, attempt.id, audience.reason);
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const claimGate = commercialClaimGate(intent.text, statusDispatch.claimEvidence?.());
      if (claimGate.unverified.length > 0) {
        const failed = ledger.failAttempt(intent.id, attempt.id, 'commercial_claim_unverified');
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      const budgetRequest: StatusBudgetRequest = {
        classification: 'initiated', accountId: 'baileys:default', postId: intent.sourceId,
      };
      const budget = statusDispatch.checkBudget?.(budgetRequest);
      if (budget && !budget.ok) {
        const failed = ledger.failAttempt(intent.id, attempt.id, budget.reason);
        if (failed) this.notify(failed);
        return this.result(failed ?? this.requireIntent(intent.id));
      }
      // Media bytes are fetched under the SSRF guard before the fence,
      // like image sends; a fetch failure is a bounded pre-send retry.
      let media: PreparedImage | undefined;
      if (intent.status.kind !== 'text') {
        if (!statusDispatch.prepareMedia || !intent.status.mediaUrl) {
          throw new Error('Status media adapter is not configured');
        }
        media = await statusDispatch.prepareMedia(intent.status.mediaUrl, intent.status.kind);
      }
      if (!this.fenceNetworkStart(intent.id, attempt.id)) {
        return this.result(this.requireIntent(intent.id));
      }
      this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await statusDispatch.send({
        postId: intent.sourceId,
        kind: intent.status.kind,
        text: intent.text,
        ...(media ? { media } : {}),
        ...(intent.status.backgroundColor !== undefined ? { backgroundColor: intent.status.backgroundColor } : {}),
        ...(intent.status.font !== undefined ? { font: intent.status.font } : {}),
        statusJidList: audience.jids,
      });
      flight.statusAudienceCount = audience.jids.length;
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
      if (!this.fenceNetworkStart(intent.id, attempt.id, clockNow())) {
        return this.result(this.requireIntent(intent.id));
      }
      if (intent.sourceKind !== 'team') this.observeStage(intent, 'sending', 'ok');
      flight.whatsappCallMayHaveStarted = true;
      sent = await this.options.sendText(destination, intent.text, {
        replyToMessageId: intent.replyToMessageId,
        simulatedDelayMs: preparedText ? undefined : intent.simulatedDelayMs,
        linkPreview: previewOutcome?.kind === 'attached' ? previewOutcome.preview : null,
        previewUrl: previewOutcome?.kind === 'meta_preview' ? true : undefined
      });
    }
    if (!sent.messageId) throw new Error('Transport acceptance did not include a native message ID');
    // Acceptance time on the dispatch clock: the caller's `now` plus the
    // real time this dispatch spent preparing and sending, so pinned-clock
    // tests and production agree on what "actual latency" means.
    const acceptedAt = clockNow();
    const accepted = ledger.accepted(intent.id, attempt.id, sent.messageId, acceptedAt);
    if (!accepted) throw new Error('Send attempt state changed before acceptance could be persisted');
    this.observeStage(accepted, 'accepted', 'ok');
    // #508/#331: close the durable timeline — measure the first bubble's
    // receipt-to-send latency against its sample, and make the persisted
    // inter-bubble gap the successor's due instant. The timeline lives on
    // the batch's first intent; later bubbles read it from there.
    const timeline = accepted.pacing ??
      (accepted.batchId ? ledger.batchFirst(accepted.id)?.pacing : undefined);
    if (timeline) {
      if (accepted.batchOrdinal === undefined || accepted.batchOrdinal === 0) {
        ledger.recordPacingActual(accepted.id, acceptedAt - timeline.burstCloseAt);
        if (timeline.sampledDelayMs > 0) {
          logEvent('info', 'reply_delay_measured', {
            sampledMs: timeline.sampledDelayMs,
            actualMs: Math.max(0, acceptedAt - timeline.burstCloseAt),
            deferralUsedMs: timeline.deferralUsedMs
          });
        }
      }
      const gapMs = accepted.batchOrdinal === undefined
        ? 0 : timeline.bubbles[accepted.batchOrdinal]?.gapMs ?? 0;
      if (gapMs > 0) ledger.scheduleBatchSuccessor(accepted.id, acceptedAt + gapMs, acceptedAt);
    }
    // #257: count the send exactly once at transport acceptance; the
    // budget store's per-intent uniqueness makes retries idempotent.
    // Status posts record through their seam below (one authority).
    if (accepted.actionKind !== 'status') {
      this.options.outboundGate?.recordDispatch({
        accountKey: outboundAccountKey(accepted),
        intentKey: accepted.id,
        chatId: accepted.chatId,
        sendClass: classifySendClass(accepted),
        now,
      });
    }
    // #493: transport acceptance proves the number is reachable; refresh
    // the verification cache so later sends skip the live check.
    this.options.verification?.recordSendAccepted(accepted.chatId);
    // #497: an accepted poll becomes durable before anything can vote on
    // it — the store keeps the definition + decryption secret so votes
    // survive restarts. Registration failure never un-sends the poll; it
    // degrades to undecryptable-vote accounting with a loud log line.
    if (accepted.actionKind === 'poll' && accepted.poll && accepted.nativeMessageId) {
      try {
        this.options.memoryStore.getPollStore().registerPoll({
          chatId: accepted.chatId,
          pollMessageId: accepted.nativeMessageId,
          creatorJid: sent.creatorJid ?? 'me',
          payload: accepted.poll,
          ...(sent.messageSecret ? { messageSecret: sent.messageSecret } : {}),
          source: 'outbound',
          intentId: accepted.id,
          createdAt: accepted.updatedAt,
        });
      } catch (err) {
        logEvent('warn', 'poll_registration_failed', { error: describeError(err) });
      }
      this.emitPollCreated(accepted);
    }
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
    if (flight.stagedMedia && accepted.nativeMessageId && accepted.sourceKind !== 'team') {
      try {
        this.options.stageSentMedia?.({
          chatId: accepted.chatId, waMessageId: accepted.nativeMessageId, ...flight.stagedMedia,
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
    if (flight.sentMedia) this.emitMediaSent(accepted, flight.sentMedia);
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
    if (accepted.actionKind === 'status') {
      // #608 seam: only a post that actually landed counts against the budget.
      this.options.statusDispatch?.recordBudget?.({
        classification: 'initiated', accountId: 'baileys:default', postId: accepted.sourceId,
      });
    }
    this.notify(accepted);
    return {
      ...this.result(accepted, flight.sentMedia),
      ...(flight.statusAudienceCount !== undefined ? { statusAudienceCount: flight.statusAudienceCount } : {}),
    };
  }

  /** Settles a claimed intent whose send threw: retryable before any network call, uncertain after. */
  protected failClaimed(flight: DispatchFlight, error: unknown): SendResult {
    const { attempt, intent, ledger } = flight;
    // Only a failure before the WhatsApp call, or an explicit transport error that
    // proves nothing was sent (no socket, or a Meta media upload that failed before
    // the message call), is eligible for automatic retry. Every other failure is ambiguous.
    const bindingChanged = error instanceof RecipientBindingChangedError;
    if (!flight.whatsappCallMayHaveStarted && (bindingChanged || intent.actionKind === 'template')) {
      const failed = ledger.failAttempt(intent.id, attempt.id,
        bindingChanged ? 'recipient_binding_changed' : 'template_policy_denied');
      if (failed) {
        this.notify(failed);
        return this.result(failed);
      }
    }
    const explicitPreNetwork = !flight.whatsappCallMayHaveStarted ||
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

  /** #257: the configured outbound budget gate, for status/operator surfaces. */
  outboundGateRef(): OutboundGate | undefined {
    return this.options.outboundGate;
  }

  /** #493: the configured verification service, for status/operator surfaces. */
  verificationRef(): WhatsAppVerificationService | undefined {
    return this.options.verification;
  }

  async dispatchDue(now = Date.now(), limit = 20): Promise<SendResult[]> {
    const ledger = this.options.memoryStore.getSendLedger();
    ledger.recoverInterrupted(now);
    // #210: drain receipts that arrived before their acceptance; expire ones that never matched.
    ledger.repairReceiptBuffer(now);
    // #257: each retry sweep re-evaluates ban-risk signals (low reply rate
    // has no event of its own) before held sends are reconsidered.
    this.options.outboundGate?.evaluateSignals('baileys:default', now);
    // #211: bounded fair work. A sweep takes at most `limit` intents,
    // round-robin across chats; the rest wait for the next sweep.
    const { intents: pending, deferred, windowFull } = ledger.dueFair(now, limit);
    if (deferred > 0) logEvent('info', 'send_dispatch_saturated', { taken: pending.length, deferred, windowFull });
    const results: SendResult[] = [];
    for (const intent of pending) {
      if (this.liveBatchIntents.has(intent.id)) continue;
      results.push(await this.dispatch(intent.id, now));
    }
    return results;
  }
}
