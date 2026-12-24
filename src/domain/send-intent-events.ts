import {
  mapContactSent,
  mapInteractivePromptSent,
  mapLiveLocationSent,
  mapLocationSent,
  mapMediaMessageSent,
  mapMessageSent,
  mapPollCreated,
  mapShareSent,
  type CatalogSource,
} from './event-catalog';
import type { SendIntent } from './send-ledger';
import { describeError, hashChatId, logEvent } from '../observability/safe-log';
import { classifySendClass, outboundAccountKey } from './outbound-budget';
import { isQuietHour, quietHoursEnd } from './quiet-hours';
import {
  CONSENT_UNKNOWN_RETRY_MS,
  type DispatchFlight,
  SENT_RESULT_STATES,
  type SendResult,
  type SentMediaMetadata,
} from './send-intent-types';
import { SendIntentCore } from './send-intent-core';

/** Catalog emissions for accepted sends, and the checks that may hold or fail a queued intent before its claim. */
export class SendIntentEvents extends SendIntentCore {
  protected emitPollCreated(accepted: SendIntent): void {
    if (!accepted.poll || !accepted.nativeMessageId) return;
    try {
      const emission = mapPollCreated({
        chatId: accepted.chatId,
        pollMessageId: accepted.nativeMessageId,
        pollIntentId: accepted.id,
        question: accepted.poll.question,
        optionCount: accepted.poll.options.length,
        selectableCount: accepted.poll.selectableCount,
        state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'poll.created', error: describeError(err) });
    }
  }

  protected emitPromptSent(
    accepted: SendIntent,
    deliveryMode: 'native' | 'numbered',
    promptKind: 'buttons' | 'list',
    choiceCount: number,
    source: 'meta-cloud' | 'baileys',
  ): void {
    try {
      const emission = mapInteractivePromptSent({
        chatId: accepted.chatId, promptIntentId: accepted.id,
        promptMessageId: accepted.nativeMessageId, deliveryMode, promptKind,
        choiceCount, state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'interactive.prompt_sent', error: describeError(err) });
    }
  }

  /**
   * #504: every accepted customer-facing dispatch is one `message.sent`
   * catalog emission at the outbox choke point — UI, autopilot, draft,
   * MCP, and bridge sends alike. Team sends stay internal (they are not
   * customer traffic). #504 final: stickers, reactions, and templates
   * emit too — a mirror that silently drops them misrepresents the
   * conversation; each carries the fields a mirror needs (sticker media
   * kind, reaction emoji + target, template name/language/parameters).
   * Emission failure never un-accepts a send. Media sends route through
   * emitMediaSent instead, which merges the #584 metadata-only media
   * fields into this same single emission.
   */
  protected emitMessageSent(accepted: SendIntent): void {
    // Status posts (#499) go to status@broadcast, not a customer conversation.
    if (accepted.sourceKind === 'team' || accepted.actionKind === 'status') return;
    try {
      const source: CatalogSource = accepted.actionKind === 'interactive' && accepted.interactive
        ? 'meta-cloud'
        : accepted.actionKind === 'template' ? 'meta-cloud'
        : accepted.interactiveFallback ? 'baileys' : 'crm';
      const templateParams = accepted.template?.components
        ?.flatMap((component) => component.parameters.map((parameter) => parameter.text))
        .filter((text) => text.length > 0) ?? [];
      const text = accepted.actionKind === 'template' && accepted.template
        ? `📋 Template "${accepted.template.name}" (${accepted.template.languageCode})${templateParams.length > 0 ? `: ${templateParams.join(', ')}` : ''}`
        : accepted.text;
      const emission = mapMessageSent({
        chatId: accepted.chatId,
        text,
        status: accepted.state,
        messageId: accepted.nativeMessageId,
        sourceKind: accepted.sourceKind,
        sourceId: accepted.sourceId,
        actionKind: accepted.actionKind,
        ...(accepted.actionKind === 'image' && accepted.mediaUrl ? { mediaUrl: accepted.mediaUrl } : {}),
        ...(accepted.actionKind === 'sticker' ? { mediaKind: 'sticker' as const } : {}),
        ...(accepted.actionKind === 'reaction'
          ? {
            reactionEmoji: accepted.text, reactionTargetMessageId: accepted.replyToMessageId,
            // #504 remainder: an empty-emoji reaction send is a removal;
            // mirrors must see the retraction, not silence.
            ...(accepted.text === '' ? { reactionRemoved: true } : {}),
          }
          : {}),
        ...(accepted.actionKind === 'template' && accepted.template
          ? { templateName: accepted.template.name, templateLanguage: accepted.template.languageCode }
          : {}),
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'message.sent', error: describeError(err) });
    }
  }

  protected emitLocationContactSent(accepted: SendIntent): void {
    try {
      const emission = accepted.actionKind === 'location' && accepted.location
        ? mapLocationSent({
          chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
          hasName: Boolean(accepted.location.name), hasAddress: Boolean(accepted.location.address),
          state: accepted.state,
        })
        : mapContactSent({
          chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
          phoneCount: accepted.contact?.phones.length ?? 0,
          emailCount: accepted.contact?.emails?.length ?? 0,
          hasOrganization: Boolean(accepted.contact?.organization),
          state: accepted.state,
        });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: this.options.locationContactSource ?? 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: accepted.actionKind, error: describeError(err) });
    }
  }

  /**
   * #584 + #504: an accepted media send is still exactly one
   * `message.sent` emission — the metadata-only media fields ride the
   * same emission as the origin fields integrators (the Chatwoot
   * mirror above all) need for loop prevention, never a second event.
   */
  protected emitMediaSent(accepted: SendIntent, media: SentMediaMetadata): void {
    if (accepted.sourceKind === 'team') return;
    try {
      const mediaEmission = mapMediaMessageSent({
        chatId: accepted.chatId,
        messageId: accepted.nativeMessageId,
        mediaKind: media.mediaKind,
        mimetype: media.mimetype,
        sizeBytes: media.sizeBytes,
        durationSeconds: media.durationSeconds,
        waveformPresent: media.waveformPresent,
        fileName: media.fileName,
      });
      const base = mapMessageSent({
        chatId: accepted.chatId,
        text: accepted.text,
        status: accepted.state,
        messageId: accepted.nativeMessageId,
        sourceKind: accepted.sourceKind,
        sourceId: accepted.sourceId,
        actionKind: accepted.actionKind,
        ...(accepted.actionKind === 'image' && accepted.mediaUrl ? { mediaUrl: accepted.mediaUrl } : {}),
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        base.event, { ...mediaEmission.data, ...base.data }, { source: this.options.catalogSource ?? 'baileys' });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'message.sent', error: describeError(err) });
    }
  }

  /** #504: owner live sends emit phase/sequence metadata only — never coordinates. */
  protected emitLiveLocationSent(accepted: SendIntent): void {
    try {
      const live = accepted.live;
      if (!live) return;
      const emission = mapLiveLocationSent({
        chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
        phase: live.final ? 'end' : live.sequenceNumber === 0 ? 'start' : 'update',
        sequenceNumber: live.sequenceNumber,
        ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
        hasCaption: Boolean(live.caption),
        state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'live-location.sent', error: describeError(err) });
    }
  }

  protected emitShareSent(accepted: SendIntent): void {
    try {
      const marker = accepted.sourceId.indexOf(':share:');
      const sourceId = accepted.sourceId.slice(marker + ':share:'.length).split(':')[0] ?? '';
      const emission = mapShareSent({
        chatId: accepted.chatId, intentId: accepted.id, messageId: accepted.nativeMessageId,
        kind: accepted.actionKind === 'contact' ? 'contact' : 'location',
        sourceId, state: accepted.state,
      });
      this.options.memoryStore.getCrmStore().enqueueWebhookEvent(
        emission.event, emission.data, { source: this.options.locationContactSource ?? 'baileys' },
      );
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event: 'share.sent', error: describeError(err) });
    }
  }

  /** The checks that may hold, withdraw or fail a queued intent before it is claimed; undefined lets it go on. */
  protected async dispatchGate(id: string, now: number, ledger: DispatchFlight['ledger'], current: SendIntent): Promise<SendResult | undefined> {
    // #495: a queued reply to an edited/deleted message dies here, before
    // any claim churn; fenceNetworkStart re-checks after preparation.
    const fenceReason = this.answeredMessageFence(current);
    if (fenceReason) {
      const stopped = ledger.supersede(id, fenceReason, now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }

    // WA-015: a batch part may only dispatch after its predecessor reached the customer.
    // An unfinished predecessor keeps the part queued; a failed one cancels the remainder,
    // because a partial reply must not arrive out of order after a permanent gap.
    const predecessor = ledger.batchPredecessor(id);
    if (predecessor) {
      // #332: the retry scanner must obey the same cancellation rule as live delivery.
      // Use the persisted first bubble's inbound anchor, not a process-local timestamp.
      if (current.sourceKind === 'autopilot') {
        if (predecessor.state === 'superseded' || this.hasNewerInbound(current)) {
          const stopped = ledger.supersede(id, 'superseded_by_newer_inbound', now);
          if (stopped) this.notify(stopped);
          return this.result(stopped ?? this.requireIntent(id));
        }
      }
      if (predecessor.state === 'failed') {
        const stopped = ledger.failQueued(id, 'predecessor_failed', now);
        if (stopped) this.notify(stopped);
        return this.result(this.requireIntent(id));
      }
      if (!['accepted', 'delivered', 'read'].includes(predecessor.state)) {
        return this.result(current);
      }
    }

    // #508: a reply still waiting out its delay is withdrawn when the
    // customer writes again; the new turn re-plans with both messages.
    if (this.pendingReplyWithdrawable(current, now)) {
      const stopped = ledger.supersede(id, 'superseded_by_newer_inbound', now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }

    // #464/#508: chained media follows its text. It waits while the text is
    // in flight and is withdrawn with it, never arriving on its own.
    if (current.afterIntentId) {
      const anchor = ledger.getIntent(current.afterIntentId);
      if (!anchor || anchor.state === 'superseded' || anchor.state === 'failed') {
        const stopped = ledger.supersede(id, 'predecessor_not_sent', now);
        if (stopped) this.notify(stopped);
        return this.result(stopped ?? this.requireIntent(id));
      }
      if (!SENT_RESULT_STATES.has(anchor.state)) return this.result(current);
    }

    if (current.actionKind !== 'template' && current.sourceKind === 'autopilot' && !current.transactional && this.options.memoryStore.getChat(current.chatId)?.agentMode !== 'autopilot') {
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
    // #493: the onWhatsApp verification gate runs first — a proven
    // not-on-WhatsApp verdict is permanent, so it must not consume
    // budget-window holds or presence deferrals. Only a proven verdict
    // fails the intent, with the reason surfaced in its ledger events;
    // unknown (check failure, unsupported transport, rate-guard cooldown)
    // always proceeds. Status intents skip it: a post has no single
    // recipient to verify (its segment audience resolves fresh inside
    // the status branch, from contacts with prior interaction).
    const verification = this.options.verification;
    if (verification && current.actionKind !== 'status') {
      const decision = await verification.check(current.chatId);
      if (decision.status === 'not_on_whatsapp') {
        const stopped = ledger.failQueued(id, 'not_on_whatsapp', now);
        if (stopped) this.notify(stopped);
        return this.result(stopped ?? this.requireIntent(id));
      }
      if (decision.status === 'unknown' && decision.source === 'fail_safe') {
        logEvent('warn', 'whatsapp_verification_unknown_send_proceeds', {
          chat: hashChatId(current.chatId),
          ...(decision.previousStatus ? { previousStatus: decision.previousStatus } : {}),
        });
      }
    }
    // #211: consent is rechecked at dispatch, after the verification gate.
    // A customer who opted out after this send was queued is never messaged
    // by an automated proactive send; the intent fails with a typed reason.
    // An opt-out record that cannot answer defers instead of clearing.
    const consentDecision = this.consentDecision(current);
    if (consentDecision === 'suppressed') {
      const stopped = ledger.failQueued(id, 'consent_revoked', now);
      if (stopped) this.notify(stopped);
      return this.result(stopped ?? this.requireIntent(id));
    }
    if (consentDecision === 'unknown') {
      const held = ledger.holdQueued(id, 'consent_unknown', now + CONSENT_UNKNOWN_RETRY_MS, now);
      if (held) this.notify(held);
      return this.result(held ?? this.requireIntent(id));
    }
    // #211: quiet hours defer an automated proactive send to the end of the
    // window. The hold keeps the intent queued, so nothing is dropped.
    const quiet = this.automatedProactive(current) ? this.options.quietHours?.() : undefined;
    if (quiet && isQuietHour(now, quiet)) {
      const held = ledger.holdQueued(id, 'quiet_hours', quietHoursEnd(now, quiet.timeZone, quiet.to), now);
      if (held) this.notify(held);
      return this.result(held ?? this.requireIntent(id));
    }
    // #496: hold composition while the customer is typing. The deferral may
    // spend the sampled budget first and extend past the deadline by at most
    // the persisted cap, so a stuck presence can never stall the reply; the
    // spent deferral is durable, so the bound holds across restarts.
    const pacing = current.pacing ??
      (current.batchId ? ledger.batchFirst(current.id)?.pacing : undefined);
    if (pacing && pacing.presenceCapMs > 0 && current.nextAttemptAt <= now &&
        now < pacing.deadlineAt + pacing.presenceCapMs && this.options.customerTyping?.(current.chatId)) {
      const until = Math.min(now + 1_000, pacing.deadlineAt + pacing.presenceCapMs);
      const deferred = ledger.deferQueued(id, until, pacing.deferralUsedMs + (until - now), now);
      if (deferred) {
        this.notify(deferred);
        return this.result(deferred);
      }
    }
    // #257: the account-level budget gate. A hold keeps the intent queued
    // (the retry scanner resumes it when the window refills or the owner
    // resumes a pause); an eligibility refusal fails it with the reason
    // recorded. Team sends ride their own delivery policy and stay exempt.
    // Status intents enforce through their own seam at network time
    // (#499): a scheduled post that misses its window fails with the
    // budget reason recorded instead of landing stale hours later.
    const gate = this.options.outboundGate;
    if (gate && current.sourceKind !== 'team' && current.actionKind !== 'status') {
      const admission = gate.admit({
        accountKey: outboundAccountKey(current),
        intentKey: current.id,
        chatId: current.chatId,
        sendClass: classifySendClass(current),
        optedIn: Boolean(current.templateEligibility),
        now,
      });
      if (admission.decision === 'hold') {
        const held = ledger.holdQueued(id, admission.reason, admission.retryAt, now);
        if (held) this.notify(held);
        return this.result(held ?? this.requireIntent(id));
      }
      if (admission.decision === 'refuse') {
        const stopped = ledger.failQueued(id, admission.reason, now);
        if (stopped) this.notify(stopped);
        return this.result(stopped ?? this.requireIntent(id));
      }
    }
    return undefined;
  }
}
