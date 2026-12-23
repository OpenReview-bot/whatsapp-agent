import { randomUUID } from 'node:crypto';
import type {
  BroadcastCampaign,
  BroadcastRecipient,
  BroadcastRichContent,
} from '../domain/broadcast-types';
import {
  resolveTemplateBodyParameters,
  resolveTemplateButtonParameter,
  resolveTemplateHeaderParameter,
} from '../domain/template-variables';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import type { MetaCloudTemplateComponent } from '../transport/meta-cloud-api';
import { commercialClaimGate } from '../domain/commercial-claims';
import {
  assertMediaUrlDeliverable,
  assertStudioSendAllowed,
  resolveMediaBuffer,
  resolveTransport,
  syncedTemplate,
  templateBlockReason,
  verificationSkipReason,
  isWithinQuietHours,
} from './broadcast-send-checks';

import type { BroadcastOrchestratorDeps } from './broadcast-orchestrator';

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function publishBroadcastCampaign(deps: BroadcastOrchestratorDeps, campaignId: string): void {
  const campaign = deps.store.getCampaign(campaignId);
  if (!campaign) return;
  deps.publish?.('broadcast_updated', {
    ...campaign,
    stats: deps.store.getCampaignStats(campaignId),
  });
}

export async function sendBroadcastToRecipient(
  deps: BroadcastOrchestratorDeps,
  clock: () => number,
  campaign: BroadcastCampaign,
  recipient: BroadcastRecipient,
  text: string,
  richContent: BroadcastRichContent
): Promise<{ messageId: string; transportUsed: 'baileys' | 'meta-cloud' }> {
  const transportUsed = resolveTransport(deps, campaign.transport);

  if (transportUsed === 'baileys') {
    const wa = deps.whatsappClient;
    if (!wa) throw new Error('Baileys transport is not available');

    if (richContent.kind === 'image' || richContent.kind === 'video' || richContent.kind === 'document') {
      const buffer = await resolveMediaBuffer(deps, richContent);
      const mediaPayload =
        richContent.kind === 'image'
          ? { kind: 'image' as const, buffer, caption: text, mimetype: richContent.mimeType }
          : richContent.kind === 'video'
          ? { kind: 'video' as const, buffer, caption: text, mimetype: richContent.mimeType }
          : {
              kind: 'document' as const,
              buffer,
              fileName: richContent.fileName || 'attachment.pdf',
              mimetype: richContent.mimeType || 'application/pdf',
              caption: text,
            };
      assertStudioSendAllowed(deps, clock, campaign, recipient);
      const res = await wa.sendRichMedia(recipient.chatId, mediaPayload);
      return { messageId: res.messageId, transportUsed };
    }

    if (richContent.kind === 'voice_note' && !deps.voiceSynthesizer?.available) throw new Error(deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis unavailable');
    if (richContent.kind === 'voice_note' && deps.voiceSynthesizer) {
      const audio = await deps.voiceSynthesizer.synthesizeVoice(text, deps.voiceName?.(recipient.chatId) ?? 'Kore');
      assertStudioSendAllowed(deps, clock, campaign, recipient);
      const res = await wa.sendVoiceNote(recipient.chatId, audio);
      return { messageId: res.messageId, transportUsed };
    }

    assertStudioSendAllowed(deps, clock, campaign, recipient);
    const res = await wa.sendMessage(recipient.chatId, text);
    return { messageId: res.messageId, transportUsed };
  }

  const meta = deps.metaClient;
  if (!meta) throw new Error('Meta Cloud API transport is not available');

  const audience = deps.store.findEligibleAudience({ chatIds: [recipient.chatId], excludeOptedOut: false }, clock())[0];
  const lastInboundAtMs = audience?.lastInboundAtMs ?? 0;
  const within24h = lastInboundAtMs > 0 && clock() - lastInboundAtMs < SERVICE_WINDOW_MS;

  if (richContent.kind === 'template' || !within24h) {
    if (!richContent.templateName) {
      throw new Error('Meta Cloud outside-24h broadcast requires an approved templateName');
    }
    // #417: re-check the lifecycle at send time (follow-ups reach here
    // without the dispatch loop's gate).
    const blockReason = templateBlockReason(deps, richContent);
    if (blockReason) throw new Error(blockReason);
    const synced = syncedTemplate(deps, richContent);
    const contact = {
      name: audience?.name ?? recipient.contactName,
      phoneNumber: audience?.phoneNumber ?? recipient.phoneNumber,
      stage: audience?.stage,
      chatId: recipient.chatId,
    };
    const components: MetaCloudTemplateComponent[] = [];
    const syncedHeaderMedia: 'image' | 'video' | 'document' | undefined =
      synced?.headerFormat === 'IMAGE' ? 'image'
        : synced?.headerFormat === 'VIDEO' ? 'video'
          : synced?.headerFormat === 'DOCUMENT' ? 'document'
            : undefined;
    const headerMediaType = richContent.templateHeaderMediaType ?? syncedHeaderMedia;
    if (headerMediaType && richContent.templateHeaderMediaUrl) {
      await assertMediaUrlDeliverable(deps, richContent.templateHeaderMediaUrl);
      const headerParam =
        headerMediaType === 'image'
          ? { type: 'image' as const, image: { link: richContent.templateHeaderMediaUrl } }
          : headerMediaType === 'video'
            ? { type: 'video' as const, video: { link: richContent.templateHeaderMediaUrl } }
            : { type: 'document' as const, document: { link: richContent.templateHeaderMediaUrl } };
      components.push({
        type: 'header',
        parameters: [headerParam],
      });
    } else if (syncedHeaderMedia) {
      throw new Error(`Meta template "${richContent.templateName}" header requires ${syncedHeaderMedia} media (templateHeaderMediaUrl)`);
    }
    if (richContent.templateHeaderVariable) {
      const headerParameter = resolveTemplateHeaderParameter({
        binding: richContent.templateHeaderVariable,
        contact,
        explicitValues: richContent.templateVariableValues,
      });
      components.push({ type: 'header', parameters: [{ type: 'text', text: headerParameter }] });
    } else if (synced?.headerFormat === 'TEXT' && (synced.headerVariableCount ?? 0) > 0) {
      throw new Error(`Meta template "${richContent.templateName}" header requires a {{1}} variable; set templateHeaderVariable`);
    }
    const effectiveBody = richContent.templateBody ?? synced?.bodyText;
    if (richContent.templateVariables === undefined && richContent.templateBody === undefined &&
        synced?.bodyVariableCount !== undefined) {
      // Legacy campaigns against a synced template: the synced body decides
      // what Meta expects instead of the blind single parameter.
      if (synced.bodyVariableCount > 1) {
        throw new Error(`Meta template "${richContent.templateName}" requires ${synced.bodyVariableCount} body variables; configure templateVariables to bind them`);
      }
      if (synced.bodyVariableCount === 1) {
        if (!text.trim()) throw new Error(`Missing template variable {{1}} for Meta template "${richContent.templateName}"`);
        components.push({ type: 'body', parameters: [{ type: 'text', text: text.slice(0, 1024) }] });
      }
    } else if (richContent.templateVariables !== undefined || effectiveBody !== undefined) {
      // #417 preflight: resolve every ordered {{n}} binding before the
      // network call. A missing variable throws here, so dispatch marks
      // this recipient failed with the variable named and sends nothing.
      const parameters = resolveTemplateBodyParameters({
        bindings: richContent.templateVariables,
        templateBody: effectiveBody,
        contact,
        explicitValues: richContent.templateVariableValues,
      });
      if (parameters.length) {
        components.push({
          type: 'body',
          parameters: parameters.map((parameter) => ({ type: 'text' as const, text: parameter })),
        });
      }
    } else if (text.trim()) {
      components.push({
        type: 'body',
        parameters: [{ type: 'text', text: text.slice(0, 1024) }],
      });
    }
    if (richContent.templateButtons?.length) {
      richContent.templateButtons.forEach((btn, idx) => {
        if (btn.urlOrPayload) {
          const parameter = resolveTemplateButtonParameter({
            value: btn.urlOrPayload,
            contact,
            explicitValues: richContent.templateVariableValues,
          });
          components.push({
            type: 'button',
            sub_type: btn.type,
            index: idx,
            parameters: [
              btn.type === 'url'
                ? { type: 'text', text: parameter }
                : { type: 'payload', payload: parameter },
            ],
          });
        }
      });
    }
    const res = await meta.sendTemplate({
      to: recipient.chatId,
      template: {
        name: richContent.templateName,
        languageCode: richContent.templateLanguage || 'en_US',
        ...(components.length ? { components } : {}),
      },
      eligibility: {
        optedInAtMs: audience?.lastMessageAtMs ?? (clock() - 1000),
        approvedTemplate: true,
      },
    });
    return { messageId: res.messageId, transportUsed };
  }

  if ((richContent.kind === 'image' || richContent.kind === 'video' || richContent.kind === 'document' || richContent.kind === 'voice_note') && richContent.mediaUrl) {
    await assertMediaUrlDeliverable(deps, richContent.mediaUrl);
    const kind = richContent.kind === 'voice_note' ? 'audio' : richContent.kind;
    const res = await meta.sendRichMedia({
      to: recipient.chatId,
      kind,
      mediaUrl: richContent.mediaUrl,
      caption: text,
      fileName: richContent.fileName,
      lastInboundAtMs,
    });
    return { messageId: res.messageId, transportUsed };
  }

  const preview = await deps.resolveLinkPreview?.(text).catch(() => undefined);
  const res = await meta.sendText({
    to: recipient.chatId,
    text,
    lastInboundAtMs,
    previewUrl: preview?.kind === 'meta_preview',
  });
  return { messageId: res.messageId, transportUsed };
}

export async function processBroadcastFollowUps(deps: BroadcastOrchestratorDeps, clock: () => number): Promise<number> {
  const now = clock();
  const due = deps.store.findDueFollowUps(now);
  let processed = 0;

  for (const recipient of due) {
    const campaign = deps.store.getCampaign(recipient.campaignId);
    if (!campaign || !campaign.followUp.enabled || recipient.followUpCount >= campaign.followUp.maxFollowUps) {
      deps.store.updateRecipientDelivery(recipient.id, { status: recipient.status, nextFollowUpAt: null });
      continue;
    }
    if (deps.store.isOptedOut(recipient.chatId)) {
      deps.store.updateRecipientDelivery(recipient.id, { status: 'opted_out', nextFollowUpAt: null });
      continue;
    }

    // #493: a number deregistered since the original send must not get
    // the follow-up; the confirmed original delivery stays untouched.
    const followUpSkip = await verificationSkipReason(deps, recipient.chatId, campaign.transport);
    if (followUpSkip) {
      deps.store.updateRecipientDelivery(recipient.id, {
        status: recipient.status,
        nextFollowUpAt: null,
        error: `Follow-up skipped: ${followUpSkip}`,
      });
      continue;
    }

    const contact = deps.store.findEligibleAudience({ chatIds: [recipient.chatId], excludeOptedOut: false }, now)[0] ?? {
      chatId: recipient.chatId,
      name: recipient.contactName,
      phoneNumber: recipient.phoneNumber,
      stage: 'lead',
      facts: [],
      memories: [],
      messageCount: 1,
    };

    const followUpText = await deps.composer.personalizeForContact(
      contact,
      `${campaign.followUp.messagePrompt}\nOriginal message: ${recipient.personalizedText}`,
      { isFollowUp: true, history: deps.store.getConversationContext(recipient.chatId), templateOnly: campaign.richContent.compositionMode === 'template' }
    );

    // #320: a free-form follow-up brief isn't authoritative scoped pricing or policy.
    // Leave generated commitments to the owner's review path rather than sending them.
    if (campaign.richContent.compositionMode !== 'template') {
      const gate = commercialClaimGate(followUpText);
      if (gate.unverified.length > 0) {
        const current = deps.store.getRecipient(recipient.id);
        deps.store.updateRecipientDelivery(recipient.id, {
          status: current?.status ?? recipient.status,
          nextFollowUpAt: null,
          error: `Follow-up held by claim gate: ${gate.unverified.join(', ')}`
        });
        continue;
      }
    }

    const latest = deps.store.getRecipient(recipient.id);
    const latestCampaign = deps.store.getCampaign(campaign.id);
    if (!latest || latest.repliedAt || deps.store.isOptedOut(recipient.chatId) || !latestCampaign || !['running','completed'].includes(latestCampaign.status) || isWithinQuietHours(campaign.pacing, clock()) || !deps.store.findEligibleAudience({chatIds:[recipient.chatId]}, clock()).length) continue;
    if (resolveTransport(deps, campaign.transport) === 'baileys' && deps.whatsappClient?.getState().state !== 'connected') continue;
    // Clear the due time before crossing the transport boundary; an interrupted send is not replayed.
    deps.store.updateRecipientDelivery(recipient.id, {status: latest.status, nextFollowUpAt: null});
    let followUpSent: { messageId: string; transportUsed: 'baileys' | 'meta-cloud' };
    try {
      followUpSent = await sendBroadcastToRecipient(deps, clock, 
        campaign,
        recipient,
        followUpText,
        { kind: campaign.richContent.kind === 'template' ? 'template' : 'text', messageGoal: followUpText, templateName: campaign.richContent.templateName, templateLanguage: campaign.richContent.templateLanguage, templateBody: campaign.richContent.templateBody, templateVariables: campaign.richContent.templateVariables, templateVariableValues: recipient.richContent.templateVariableValues, templateHeaderMediaType: campaign.richContent.templateHeaderMediaType, templateHeaderMediaUrl: campaign.richContent.templateHeaderMediaUrl, templateHeaderVariable: campaign.richContent.templateHeaderVariable, templateButtons: campaign.richContent.templateButtons }
      );
    } catch (err) {
      // Transport failure on the follow-up: record it, keep the confirmed
      // original delivery (and any concurrent reply/opt-out) untouched.
      const msg = err instanceof Error ? err.message : String(err);
      const current = deps.store.getRecipient(recipient.id);
      const preservedStatus = current && (current.repliedAt || current.status === 'replied' || current.status === 'opted_out' || deps.store.isOptedOut(recipient.chatId))
        ? (deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : current.status)
        : (current?.status ?? recipient.status);
      deps.store.updateRecipientDelivery(recipient.id, {
        status: preservedStatus,
        nextFollowUpAt: null,
        error: `Follow-up failed: ${msg}`,
      });
      continue;
    }

    const nextCount = recipient.followUpCount + 1;
    const currentAfterSend = deps.store.getRecipient(recipient.id);
    const interruptedByCustomer = Boolean(
      currentAfterSend?.repliedAt
      || currentAfterSend?.status === 'replied'
      || currentAfterSend?.status === 'opted_out'
      || deps.store.isOptedOut(recipient.chatId)
    );
    const scheduleAnother = !interruptedByCustomer && nextCount < campaign.followUp.maxFollowUps
      ? now + campaign.followUp.delayMinutes * 60_000
      : null;
    const nextStatus = interruptedByCustomer
      ? (deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : (currentAfterSend?.status ?? 'replied'))
      : 'followed_up';

    const followedUp = deps.store.updateRecipientDelivery(recipient.id, {
      status: nextStatus,
      providerMessageId: followUpSent.messageId,
      followUpCount: nextCount,
      nextFollowUpAt: scheduleAnother,
    });
    if (followedUp) deps.publish?.('broadcast_recipient_updated', followedUp);

    try {
      deps.memoryStore.addMessage({
        id: followUpSent.messageId || randomUUID(),
        chatId: recipient.chatId,
        sender: 'me',
        text: followUpText,
        timestamp: now,
        isFromMe: true,
        type: 'text',
        status: 'sent',
      });
    } catch (err) {
      logEvent('error', 'broadcast_reconciliation_failed', {
        campaignId: campaign.id,
        recipientId: recipient.id,
        error: describeErrorDetail(err),
      });
    }

    publishBroadcastCampaign(deps, campaign.id);
    processed++;
  }

  return processed;
}
