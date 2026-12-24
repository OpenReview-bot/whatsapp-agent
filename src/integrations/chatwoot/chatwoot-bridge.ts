import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { SendIntentService } from '../../domain/send-intent-service';
import { hashChatId, logEvent } from '../../observability/safe-log';
import { type ChatwootClient, MAX_ATTACHMENT_BYTES } from './chatwoot-client';
import type { ChatwootMapping } from './chatwoot-store';
import {
  normalizeLabelSet, parseChatwootWebhook,
  type ChatwootAttachment, type ChatwootSettings, type ChatwootWebhookEvent,
} from './chatwoot-types';
import {
  decodeImageBase64,
  decodeStickerBase64,
} from '../../agent/media-bounds';
import {
  validateLocationPayload,
} from '../../domain/location-contact-message';
import type { MediaDescriptor } from '../../media/media-store';
import {
  type ChatwootWebhookResult,
  MAX_WEBHOOK_BODY_BYTES,
  SENT_STATES,
  SIGNATURE_FRESHNESS_SECONDS,
  attachmentFileName,
} from './chatwoot-bridge-support';
export type {
  ChatwootBridgeDeps,
  ChatwootDrainSummary,
  ChatwootStatus,
  ChatwootWebhookResult,
} from './chatwoot-bridge-support';

import { ChatwootBridgeDrain } from './chatwoot-bridge-drain';

/**
 * #504 Chatwoot bridge, slice 1: outbound mirror + human reply-back.
 *
 * Mirror: catalog emissions land in the bridge outbox inside the same
 * transaction that enqueues webhook deliveries (CrmStore durable sink),
 * then drain to Chatwoot with the #453 retry ladder, claim leases, and
 * dead-letter discipline. Identity mapping (chat↔contact/conversation,
 * message↔message) makes every step idempotent across restarts.
 *
 * Reply-back: Chatwoot `message_created` webhooks are archived, HMAC
 * verified (fail closed), deduped by delivery id, loop-checked against
 * the message map and the bridge's own sender id, then delivered
 * through SendIntentService as a human ('ui') send — SendLedger rate
 * limits, duplicate suppression, and recipient canonicalization all
 * apply — after which the chat stands down to human mode (#415).
 */
export class ChatwootBridge extends ChatwootBridgeDrain {
  private verifySignature(rawBody: string, headers: Record<string, string>, now: number): boolean {
    const secret = this.deps.webhookSecret;
    if (!secret) return false;
    const signature = headers['x-chatwoot-signature'];
    const timestampRaw = headers['x-chatwoot-timestamp'];
    if (!signature || !timestampRaw) return false;
    const timestamp = Number(timestampRaw);
    if (!Number.isInteger(timestamp)) return false;
    if (Math.abs(now / 1000 - timestamp) > SIGNATURE_FRESHNESS_SECONDS) return false;
    const match = /^sha256=([0-9a-fA-F]{64})$/.exec(signature.trim());
    if (!match?.[1]) return false;
    const expected = createHmac('sha256', secret).update(`${timestampRaw}.${rawBody}`).digest();
    const provided = Buffer.from(match[1], 'hex');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  async handleWebhook(rawBody: string, headers: Record<string, string>, now = Date.now()): Promise<ChatwootWebhookResult> {
    if (!this.deps.webhookSecret) return { status: 503, outcome: 'disabled', detail: 'CHATWOOT_WEBHOOK_SECRET is not configured' };
    if (Buffer.byteLength(rawBody) > MAX_WEBHOOK_BODY_BYTES) return { status: 413, outcome: 'too_large' };

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      parsedBody = undefined;
    }
    const event = parseChatwootWebhook(parsedBody);
    const deliveryKey = headers['x-chatwoot-delivery']?.trim() || createHash('sha256').update(rawBody).digest('hex');

    // Archive → verify → accept (#468).
    const { record, duplicate } = this.deps.store.recordInbound({
      deliveryKey,
      event: event?.event,
      conversationId: event?.conversationId,
      chatwootMessageId: event?.messageId,
      bodyJson: rawBody,
    }, now);
    if (duplicate) return { status: 200, outcome: 'duplicate' };

    if (!this.verifySignature(rawBody, headers, now)) {
      this.deps.store.settleInbound(record.id, 'rejected', 'signature_verification_failed', now);
      logEvent('warn', 'chatwoot_webhook_rejected', { reason: 'signature' });
      return { status: 401, outcome: 'rejected', detail: 'signature_verification_failed' };
    }
    if (!event) {
      this.deps.store.settleInbound(record.id, 'rejected', 'unparseable_body', now);
      return { status: 400, outcome: 'rejected', detail: 'unparseable_body' };
    }

    const ignore = (detail: string): ChatwootWebhookResult => {
      this.deps.store.settleInbound(record.id, 'ignored', detail, now);
      return { status: 200, outcome: 'ignored', detail };
    };

    const settings = this.settings();
    if (!settings.enabled) return ignore('bridge_disabled');
    if (event.accountId !== undefined && event.accountId !== settings.accountId) return ignore('account_mismatch');
    // #504 final: any configured inbox (default or routed) may deliver;
    // the mapping-level check below still binds a conversation to the
    // inbox it was created in.
    const configuredInboxes = new Set([settings.inboxId, ...settings.inboxRoutes.map((route) => route.inboxId)]);
    if (event.inboxId !== undefined && !configuredInboxes.has(event.inboxId)) return ignore('inbox_mismatch');
    if (event.event === 'conversation_updated') {
      return this.handleConversationUpdated(event, settings, record.id, now);
    }
    if (event.event !== 'message_created') return ignore(`event:${event.event}`);
    if (event.messageType !== 'outgoing') return ignore('not_outgoing');
    if (event.isPrivate) return ignore('private_note');
    if (event.senderType !== undefined && event.senderType !== 'user') return ignore(`sender_type:${event.senderType}`);
    if (event.messageId === undefined || event.conversationId === undefined) return ignore('missing_ids');

    // Loop prevention: our own mirrored messages and the bridge's own
    // Chatwoot sender never come back as WhatsApp sends.
    if (this.deps.store.findByChatwootMessageId(event.messageId)) return ignore('own_mirrored_message');
    const botSenderId = this.deps.store.getState().botSenderId;
    if (botSenderId !== undefined && event.senderId === botSenderId) return ignore('own_sender');

    const mapping = this.deps.store.getMappingByConversation(event.conversationId);
    if (!mapping) return ignore('unmapped_conversation');
    if (mapping.inboxId !== undefined && event.inboxId !== undefined && mapping.inboxId !== event.inboxId) {
      return ignore('inbox_mismatch');
    }

    const content = event.content?.trim() ?? '';
    const attachments = settings.mediaMirror ? event.attachments.slice(0, 4) : [];
    if (!content && attachments.length === 0) return ignore('empty_content');

    const delivery = this.deps.getDelivery();
    if (!delivery) {
      this.deps.store.settleInbound(record.id, 'failed', 'delivery_unavailable', now);
      return { status: 503, outcome: 'failed', detail: 'delivery_unavailable' };
    }

    // #504 final: attachment reply-back composes the #584 send surfaces.
    // Images and stickers send as bytes-carrying intents; documents,
    // voice notes, and videos admit through the allowlisted media store
    // and dispatch through the same ledger guards. #504 remainder:
    // location attachments send through the #498 location surface with
    // fail-closed coordinate validation. Kinds that cannot deliver
    // never fake it: the text still goes, the agent gets a private
    // note, and the audit names the gap.
    const client = this.client(settings);
    const sentWaIds: string[] = [];
    const unsupportedKinds: string[] = [];
    const blockedKinds: string[] = [];
    let attachmentBlocked = false;
    let captionUsed = false;
    for (const [index, attachment] of attachments.entries()) {
      const outcome = await this.deliverAttachment(delivery, client, mapping, event, attachment, index, content, captionUsed, now);
      if (outcome.kind === 'sent') {
        sentWaIds.push(outcome.waMessageId);
        if (outcome.consumesCaption) captionUsed = true;
      } else if (outcome.kind === 'unsupported') {
        unsupportedKinds.push(outcome.mediaKind);
      } else if (outcome.kind === 'blocked') {
        attachmentBlocked = true;
        blockedKinds.push(outcome.mediaKind);
      } else {
        const detail = `attachment_send_failed:${outcome.detail}`;
        this.deps.store.settleInbound(record.id, 'failed', detail, now);
        return { status: 200, outcome: 'failed', detail };
      }
    }

    const undeliveredKinds = [...new Set([...unsupportedKinds, ...blockedKinds])];
    if (undeliveredKinds.length > 0 && client) {
      const note = await client.createMessage(event.conversationId, {
        content: `WhatsApp bridge: an attachment (${undeliveredKinds.join(', ')}) could not be delivered to WhatsApp — refused, oversized, or invalid attachments are audited in the bridge sync log. The text part of the message was delivered.`,
        messageType: 'outgoing',
        isPrivate: true,
      });
      if (!note.ok) logEvent('warn', 'chatwoot_attachment_note_failed', { chat: hashChatId(mapping.chatId) });
    }

    if (content && !captionUsed) {
      let result;
      try {
        result = await delivery.sendText({
          sourceKind: 'ui',
          sourceId: `chatwoot:${event.conversationId}:${event.messageId}`,
          sourceRevision: 1,
          actionKind: 'text',
          chatId: mapping.chatId,
          text: content.slice(0, 4096),
          policyRevision: 1,
        });
      } catch (error) {
        const detail = `send_error:${error instanceof Error ? error.message : 'unknown'}`;
        this.deps.store.settleInbound(record.id, 'failed', detail, now);
        return { status: 200, outcome: 'failed', detail };
      }

      if (!SENT_STATES.has(result.intent.state)) {
        const detail = `send_not_accepted:${result.intent.state}`;
        this.deps.store.settleInbound(record.id, 'failed', detail, now);
        logEvent('warn', 'chatwoot_reply_back_not_accepted', { chat: hashChatId(mapping.chatId), state: result.intent.state });
        return { status: 200, outcome: 'failed', detail };
      }
      const waMessageId = result.intent.nativeMessageId ?? result.message?.id;
      if (waMessageId) sentWaIds.push(waMessageId);
    }

    if (sentWaIds.length === 0) {
      const detail = attachmentBlocked ? 'attachment_blocked' : 'attachment_unsupported';
      this.deps.store.settleInbound(record.id, 'failed', detail, now);
      return { status: 200, outcome: 'failed', detail };
    }

    const waMessageId = sentWaIds[0];
    if (waMessageId) this.deps.store.recordMessageMapping(waMessageId, event.messageId, mapping.chatId, 'chatwoot', now);
    // #415 stand-down: a human answered from Chatwoot, so the chat is
    // human-handled now and held autopilot drafts for it are stale.
    this.deps.setChatMode(mapping.chatId, 'human');
    this.deps.expireHeldDrafts(mapping.chatId);
    this.deps.store.settleInbound(record.id, 'processed', 'sent', now);
    this.deps.store.markSynced(now);
    logEvent('info', 'chatwoot_reply_back_sent', { chat: hashChatId(mapping.chatId) });
    return { status: 200, outcome: 'sent' };
  }

  /**
   * #504 final: one Chatwoot attachment toward WhatsApp, composing the
   * #584 send surfaces. Bytes download under the SSRF guard (webhook
   * URLs are untrusted) and are sniffed by content, never by the
   * declared file_type alone: images/stickers send as bytes-carrying
   * intents; documents, voice notes, and videos admit through the
   * allowlisted media store so the ledger re-proves them at dispatch.
   * Voice notes carry no caption on WhatsApp, so a voice attachment
   * never consumes the message text.
   */
  private async deliverAttachment(
    delivery: SendIntentService,
    client: ChatwootClient | null,
    mapping: ChatwootMapping,
    event: { conversationId?: number; messageId?: number },
    attachment: ChatwootAttachment,
    index: number,
    caption: string,
    captionUsed: boolean,
    now: number,
  ): Promise<
    | { kind: 'sent'; waMessageId: string; consumesCaption: boolean }
    | { kind: 'unsupported'; mediaKind: string }
    | { kind: 'blocked'; mediaKind: string }
    | { kind: 'failed'; detail: string }
  > {
    const store = this.deps.store;
    const mediaKind = attachment.fileType ?? 'file';
    const sourceId = `chatwoot:${event.conversationId}:${event.messageId}:att${index}`;
    const audit = (detail: string) => store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail }, now);
    const blocked = (detail: string): { kind: 'blocked'; mediaKind: string } => {
      audit(`blocked:${detail}`);
      return { kind: 'blocked', mediaKind };
    };

    if (mediaKind === 'location') {
      // #504 remainder: a Chatwoot location attachment carries its
      // coordinates inline (no download). Validation is the shared
      // #498 contract and fails closed — invalid or missing coordinates
      // block the pin, the text still delivers, and the audit names it.
      // A WhatsApp pin has no caption, so the message text never rides
      // along here; it sends as its own message.
      const locationAudit = (detail: string) => store.recordAudit({ chatId: mapping.chatId, kind: 'location', origin: 'chatwoot', detail }, now);
      const title = attachment.locationTitle?.trim().slice(0, 100);
      const validated = validateLocationPayload({
        latitude: attachment.coordinatesLat,
        longitude: attachment.coordinatesLong,
        ...(title ? { name: title } : {}),
      });
      if (!validated.ok) {
        locationAudit('blocked:invalid_location');
        return { kind: 'blocked', mediaKind };
      }
      try {
        const result = await delivery.sendLocation({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'location',
          chatId: mapping.chatId, text: '', location: validated.value, policyRevision: 1,
        });
        if (!SENT_STATES.has(result.intent.state)) {
          return { kind: 'failed', detail: `send_not_accepted:${result.intent.state}` };
        }
        const waMessageId = result.intent.nativeMessageId ?? result.message?.id;
        if (!waMessageId) return { kind: 'failed', detail: 'missing_message_id' };
        locationAudit('mirrored:location');
        return { kind: 'sent', waMessageId, consumesCaption: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'send_error';
        if (message.includes('requires a location intent')) {
          locationAudit('blocked:no_location_adapter');
          return { kind: 'blocked', mediaKind };
        }
        return { kind: 'failed', detail: message };
      }
    }

    if (!['image', 'audio', 'video', 'file'].includes(mediaKind)) {
      audit(`unsupported:${mediaKind}`);
      return { kind: 'unsupported', mediaKind };
    }
    if (!client || !attachment.dataUrl) return blocked('no_download_url');
    if (attachment.fileSize !== undefined && attachment.fileSize > MAX_ATTACHMENT_BYTES) return blocked('oversized');
    const downloaded = await client.downloadAttachment(attachment.dataUrl);
    if (!downloaded.ok) {
      if (downloaded.failureClass === 'permanent') return blocked('download_refused');
      audit('failed:download');
      return { kind: 'failed', detail: 'download' };
    }
    const bytes = downloaded.data.bytes;
    const sendCaption = captionUsed ? '' : caption.slice(0, 1024);

    const settle = (result: { intent: { state: string; nativeMessageId?: string }; message?: { id: string } }, kind: string, consumesCaption: boolean) => {
      if (!SENT_STATES.has(result.intent.state)) return { kind: 'failed' as const, detail: `send_not_accepted:${result.intent.state}` };
      const waMessageId = result.intent.nativeMessageId ?? result.message?.id;
      if (!waMessageId) return { kind: 'failed' as const, detail: 'missing_message_id' };
      audit(`mirrored:${kind}`);
      return { kind: 'sent' as const, waMessageId, consumesCaption };
    };

    try {
      if (mediaKind === 'image') {
        const base64 = bytes.toString('base64');
        // A sticker-shaped WebP sends as a sticker; a transport without
        // a sticker adapter refuses before any intent exists, and the
        // same bytes then deliver as an image instead of failing.
        if (decodeStickerBase64(base64)) {
          try {
            const sticker = await delivery.sendSticker({
              sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'sticker',
              chatId: mapping.chatId, text: '[Sticker]', stickerBase64: base64, policyRevision: 1,
            });
            return settle(sticker, 'sticker', true);
          } catch {
            // fall through to the image path
          }
        }
        if (!decodeImageBase64(base64)) return blocked('not_an_image');
        const image = await delivery.sendImage({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'image',
          chatId: mapping.chatId, text: sendCaption, imageBase64: base64, policyRevision: 1,
        });
        return settle(image, 'image', true);
      }

      // document / voice / video: admission through the media store.
      if (!this.deps.admitReplyMedia) return blocked('no_media_admission');
      const fileName = attachmentFileName(attachment, mediaKind);
      let descriptor: MediaDescriptor;
      try {
        descriptor = await this.deps.admitReplyMedia({ fileName, bytes, forVoice: mediaKind === 'audio' });
      } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'admission_failed';
        return blocked(code);
      }
      if (mediaKind === 'audio') {
        const voice = await delivery.sendVoice({
          sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'voice',
          chatId: mapping.chatId, text: '', media: descriptor, policyRevision: 1,
        });
        return settle(voice, 'voice', false);
      }
      const document = await delivery.sendDocument({
        sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'document',
        chatId: mapping.chatId, text: sendCaption, media: descriptor, policyRevision: 1,
      });
      return settle(document, descriptor.kind, true);
    } catch (error) {
      return { kind: 'failed', detail: error instanceof Error ? error.message : 'send_error' };
    }
  }

  /**
   * #504 depth: conversation_updated drives labels, assignment, and
   * status sync inbound. Each surface compares against the recorded
   * sync state first (echo suppression), applies through the #419/CRM
   * surfaces as the 'helpdesk' actor, and audits the decision. Sync
   * state is recorded before the local apply so the catalog events the
   * apply emits are recognized as echoes at drain time.
   */
  private handleConversationUpdated(
    event: ChatwootWebhookEvent,
    settings: ChatwootSettings,
    recordId: string,
    now: number,
  ): ChatwootWebhookResult {
    const store = this.deps.store;
    const ignore = (detail: string): ChatwootWebhookResult => {
      store.settleInbound(recordId, 'ignored', detail, now);
      return { status: 200, outcome: 'ignored', detail };
    };
    if (event.conversationId === undefined) return ignore('missing_conversation_id');
    const mapping = store.getMappingByConversation(event.conversationId);
    if (!mapping) return ignore('unmapped_conversation');
    if (mapping.inboxId !== undefined && event.inboxId !== undefined && mapping.inboxId !== event.inboxId) {
      return ignore('inbox_mismatch');
    }
    const chatId = mapping.chatId;
    const applied: string[] = [];

    // Status: Chatwoot snoozed parks the conversation — locally that is
    // pending, and #504 final honors the snooze timing: the expiry is
    // recorded and the drain sweep reopens the conversation when due
    // (Chatwoot's own unsnooze webhook normally beats the sweep).
    if (settings.statusSync && event.conversationStatus !== undefined && this.deps.setConversationStatus) {
      const snoozed = event.conversationStatus === 'snoozed';
      const target = event.conversationStatus === 'resolved' ? 'resolved'
        : event.conversationStatus === 'pending' || snoozed ? 'pending'
        : event.conversationStatus === 'open' ? 'open'
        : undefined;
      if (target === undefined) {
        store.recordAudit({ chatId, kind: 'status', origin: 'chatwoot', detail: `unknown_status:${event.conversationStatus.slice(0, 40)}` }, now);
      } else {
        let result = this.deps.setConversationStatus(chatId, target, 'helpdesk');
        if (!result.ok && result.reason === 'invalid_transition' && target === 'pending') {
          // resolved -> pending must route via open (#419 matrix).
          const reopened = this.deps.setConversationStatus(chatId, 'open', 'helpdesk');
          if (reopened.ok) result = this.deps.setConversationStatus(chatId, 'pending', 'helpdesk');
        }
        if (result.ok) {
          const snoozeUntil = snoozed && settings.snoozeSync ? event.snoozedUntil : undefined;
          store.upsertMapping(chatId, {
            lastStatus: target, statusOrigin: 'chatwoot',
            snoozeUntil: snoozeUntil ?? null,
          }, now);
          if (snoozed) {
            store.recordAudit({
              chatId, kind: 'snooze', origin: 'chatwoot',
              detail: snoozeUntil !== undefined ? 'snoozed' : 'snoozed_no_until',
            }, now);
          }
          if (result.changed) {
            store.recordAudit({ chatId, kind: 'status', origin: 'chatwoot', detail: `applied:${target}` }, now);
            applied.push(`status:${target}`);
          }
        } else {
          store.recordAudit({ chatId, kind: 'status', origin: 'chatwoot', detail: `rejected:${result.reason ?? 'unknown'}` }, now);
        }
      }
    }

    // Labels: canonical-set compare is the loop guard; the local apply
    // writes canonical names so both sides converge on one spelling.
    if (settings.labelsSync && event.labels !== undefined && this.deps.setContactTags) {
      const labels = normalizeLabelSet(event.labels);
      const known = mapping.labels ?? [];
      if (labels.length !== known.length || labels.some((label, i) => label !== known[i])) {
        store.upsertMapping(chatId, { labels, labelsOrigin: 'chatwoot' }, now);
        this.deps.setContactTags(chatId, labels);
        store.recordAudit({ chatId, kind: 'labels', origin: 'chatwoot', detail: `applied:${labels.length}` }, now);
        applied.push(`labels:${labels.length}`);
      }
    }

    // Assignment: reverse-map the Chatwoot agent id. An unmapped agent
    // is never guessed into a local assignee.
    if (settings.assignmentSync && event.assigneeId !== undefined && this.deps.assignConversation) {
      let local: string | null | undefined;
      if (event.assigneeId === null) {
        local = null;
      } else {
        local = Object.entries(settings.agentMap).find(([, agentId]) => agentId === event.assigneeId)?.[0]
          ?? (settings.defaultAgentId === event.assigneeId && settings.defaultAgentId >= 1 ? 'owner' : undefined);
      }
      if (local === undefined) {
        store.recordAudit({ chatId, kind: 'assignment', origin: 'chatwoot', detail: `unknown_agent:${event.assigneeId}` }, now);
      } else if (mapping.assigneeOrigin === undefined || mapping.assigneeLocal !== local) {
        store.upsertMapping(chatId, { assigneeLocal: local, assigneeOrigin: 'chatwoot' }, now);
        const result = this.deps.assignConversation(chatId, local, 'helpdesk');
        if (result.ok) {
          store.recordAudit({ chatId, kind: 'assignment', origin: 'chatwoot', detail: `applied:${local ?? 'unassigned'}` }, now);
          applied.push(`assignment:${local ?? 'unassigned'}`);
        } else {
          store.recordAudit({ chatId, kind: 'assignment', origin: 'chatwoot', detail: 'rejected:assign_failed' }, now);
        }
      }
    }

    store.settleInbound(recordId, 'processed', applied.length > 0 ? `synced:${applied.join(',')}` : 'synced:no_change', now);
    if (applied.length > 0) store.markSynced(now);
    return { status: 200, outcome: 'synced', detail: applied.join(',') || 'no_change' };
  }
}
