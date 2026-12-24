import type { CatalogEnvelope } from '../../domain/event-catalog';
import {
  chatwootChatKind, chatwootKindEnabled, 
} from './chatwoot-types';
import {
  type MirrorAttachment,
  type MirrorInstruction,
  STAGEABLE_MEDIA_KINDS,
  hashText,
  stableKey,
  str,
} from './chatwoot-bridge-support';

import { ChatwootBridgeCore } from './chatwoot-bridge-core';

/** Mirror enqueue: turns catalog events into durable Chatwoot deliveries. */
export class ChatwootBridgeEnqueue extends ChatwootBridgeCore {
  /**
   * Catalog sink entry point. Runs inside the CrmStore enqueue
   * transaction: writes only the bridge outbox (INSERT OR IGNORE on the
   * idempotency key), so it is total and restart-safe. Disabled or
   * incomplete settings enqueue nothing — enabling mid-history mirrors
   * forward only, never backfills.
   */
  enqueueCatalogEvent(envelope: CatalogEnvelope, now = Date.now()): void {
    const settings = this.settings();
    if (!settings.enabled || !this.settingsComplete(settings)) return;
    const data = envelope.data;
    const chatId = str(data.chatId) ?? envelope.chatId;
    if (!chatId) return;
    const chatKind = chatwootChatKind(chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind)) return;
    const store = this.deps.store;

    switch (envelope.event) {
      case 'message.received': {
        const messageId = str(data.messageId);
        const text = str(data.text);
        const messageType = str(data.messageType) ?? 'text';
        let content = text ?? `[${messageType} message received on WhatsApp]`;
        // #504 final: group transcripts attribute each message to its
        // sender — Chatwoot conversations have one contact, so the
        // participant rides in the content.
        if (chatKind === 'group') {
          const senderName = str(data.senderName) ?? str(data.senderId)?.replace(/@.*$/, '') ?? 'Participant';
          content = `[${senderName.slice(0, 80)}] ${content}`;
        }
        // #504 inbound pins: a location message mirrors through the
        // location instruction, never as a bare summary beside it. The
        // staged payload (coordinates) wins on the shared key; this
        // fallback carries the summary text and the validity fact —
        // hasLocation absent means the pin's coordinates failed
        // validation at ingest and the mirror must say so honestly.
        if (messageType === 'location') {
          store.enqueueOutbox({
            idempotencyKey: stableKey(['location.received', chatId, messageId ?? hashText(`${envelope.occurredAt}:${content}`)]),
            event: envelope.event, chatId,
            payload: {
              kind: 'location', direction: 'incoming', text: content,
              ...(messageId ? { waMessageId: messageId } : {}),
              ...(data.hasLocation === true ? {} : { invalid: true }),
              ...(str(data.senderName) ? { senderName: str(data.senderName) } : {}),
            } satisfies MirrorInstruction,
          }, now);
          return;
        }
        // #504 inbound cards: same staging contract as pins — the
        // staged structured payload wins on the shared key; this
        // fallback carries the summary text and the validity fact.
        if (messageType === 'contact') {
          store.enqueueOutbox({
            idempotencyKey: stableKey(['contact.received', chatId, messageId ?? hashText(`${envelope.occurredAt}:${content}`)]),
            event: envelope.event, chatId,
            payload: {
              kind: 'contact-card', direction: 'incoming', text: content,
              ...(messageId ? { waMessageId: messageId } : {}),
              ...(data.hasContactCard === true ? {} : { invalid: true }),
              ...(str(data.senderName) ? { senderName: str(data.senderName) } : {}),
            } satisfies MirrorInstruction,
          }, now);
          return;
        }
        // #504 live starts: only the start rides the catalog; updates
        // and settlements stage directly against the mirror session.
        if (messageType === 'live-location') {
          store.enqueueOutbox({
            idempotencyKey: stableKey(['live.received', chatId, messageId ?? hashText(`${envelope.occurredAt}:${content}`)]),
            event: envelope.event, chatId,
            payload: {
              kind: 'live-location', direction: 'incoming', phase: 'start', text: content,
              ...(messageId ? { waMessageId: messageId } : {}),
              ...(data.hasLiveLocation === true ? {} : { invalid: true }),
              ...(str(data.senderName) ? { senderName: str(data.senderName) } : {}),
            } satisfies MirrorInstruction,
          }, now);
          return;
        }
        const key = stableKey(['message.received', chatId, messageId ?? hashText(`${envelope.occurredAt}:${content}`)]);
        const mediaKind = str(data.mediaKind);
        const attachment: MirrorAttachment | undefined = settings.mediaMirror && mediaKind && STAGEABLE_MEDIA_KINDS.has(mediaKind)
          ? { mediaKind, mimeType: str(data.mediaMimeType), fileName: str(data.mediaFileName) }
          : undefined;
        store.enqueueOutbox({
          idempotencyKey: key, event: envelope.event, chatId,
          payload: {
            kind: 'message', direction: 'incoming', text: content,
            ...(messageId ? { waMessageId: messageId } : {}),
            ...(attachment ? { attachment } : {}),
          } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'message.reaction': {
        const emoji = str(data.reactionEmoji);
        // #504 remainder: a removal is a fact the mirror must surface,
        // not silence — it enqueues with removed: true and no emoji.
        const removed = data.reactionRemoved === true;
        if (!emoji && !removed) return;
        const targetWaMessageId = str(data.messageId);
        store.enqueueOutbox({
          idempotencyKey: stableKey(['message.reaction', chatId, targetWaMessageId ?? '', removed ? 'removed' : emoji ?? '', envelope.occurredAt]),
          event: envelope.event, chatId,
          payload: {
            kind: 'reaction', direction: 'incoming', emoji: emoji ?? '',
            ...(removed ? { removed: true } : {}),
            ...(targetWaMessageId ? { targetWaMessageId } : {}),
            ...(str(data.senderName) ? { senderName: str(data.senderName) } : {}),
          } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'message.sent': {
        const sourceId = str(data.sourceId);
        // Loop prevention at the source: sends that originated in
        // Chatwoot (reply-back) never mirror back into Chatwoot.
        if (sourceId?.startsWith('chatwoot:')) return;
        const messageId = str(data.messageId);
        if (messageId && store.findByWaMessageId(messageId)) return;
        const actionKind = str(data.actionKind);
        // #504 remainder: location sends mirror through location.sent
        // (staged coordinates win on the shared key); the generic
        // message.sent text mirror would double-post the pin.
        if (actionKind === 'location') return;
        // #504: owner live sends mirror through the staged live session
        // (live-location.sent is the metadata fallback); the generic
        // text mirror would post one bubble per GPS tick.
        if (actionKind === 'live-location') return;
        if (actionKind === 'reaction') {
          const emoji = str(data.reactionEmoji) ?? str(data.text);
          const removed = data.reactionRemoved === true;
          if (!emoji && !removed) return;
          store.enqueueOutbox({
            idempotencyKey: stableKey(['message.sent.reaction', chatId, messageId ?? hashText(`${sourceId ?? ''}:${envelope.occurredAt}:${removed ? 'removed' : emoji ?? ''}`)]),
            event: envelope.event, chatId,
            payload: {
              kind: 'reaction', direction: 'outgoing', emoji: emoji ?? '',
              ...(removed ? { removed: true } : {}),
              ...(messageId ? { waMessageId: messageId } : {}),
              ...(str(data.reactionTargetMessageId) ? { targetWaMessageId: str(data.reactionTargetMessageId) } : {}),
            } satisfies MirrorInstruction,
          }, now);
          return;
        }
        const mediaKind = str(data.mediaKind);
        const text = str(data.text) ?? `[${mediaKind ?? 'attachment'} sent on WhatsApp]`;
        const key = stableKey(['message.sent', chatId, messageId ?? hashText(`${sourceId ?? ''}:${envelope.occurredAt}:${text}`)]);
        const mediaUrl = str(data.mediaUrl);
        // #504 final: every media send mirrors its staged bytes; the URL
        // fetch remains only as the fallback for unstaged image sends.
        const attachment: MirrorAttachment | undefined = settings.mediaMirror && mediaKind && STAGEABLE_MEDIA_KINDS.has(mediaKind)
          ? {
            mediaKind, mimeType: str(data.mimetype), fileName: str(data.mediaFileName),
            ...(mediaKind === 'image' && mediaUrl ? { mediaUrl } : {}),
          }
          : undefined;
        store.enqueueOutbox({
          idempotencyKey: key, event: envelope.event, chatId,
          payload: {
            kind: 'message', direction: 'outgoing', text,
            ...(messageId ? { waMessageId: messageId } : {}),
            ...(attachment ? { attachment } : {}),
            ...(actionKind === 'template' ? { template: true } : {}),
          } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'location.sent': {
        // #504 remainder: metadata-only fallback. When stageOutboundLocation
        // ran first, its coordinate-carrying instruction already owns this
        // key and this enqueue dedupes; otherwise the pin still mirrors,
        // honestly without coordinates the catalog never carried.
        const messageId = str(data.messageId);
        store.enqueueOutbox({
          idempotencyKey: stableKey(['location.sent', chatId, messageId ?? hashText(`${str(data.intentId) ?? ''}:${envelope.occurredAt}`)]),
          event: envelope.event, chatId,
          payload: {
            kind: 'location', direction: 'outgoing',
            ...(messageId ? { waMessageId: messageId } : {}),
            hasName: data.hasName === true, hasAddress: data.hasAddress === true,
          } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'live-location.sent': {
        // #504: metadata-only fallback, same contract as location.sent.
        // stageOwnerLiveLocationUpdate ran first at acceptance and its
        // coordinate-carrying instruction owns the start key; this
        // fallback mirrors honestly without coordinates when staging
        // was unavailable (bridge enabled mid-share, staging failure).
        const messageId = str(data.messageId);
        const phase = data.phase === 'update' ? 'update' : data.phase === 'end' ? 'end' : 'start';
        // When the staged session is tracking this share, staging owns
        // every phase (its update keys anchor on the session, which the
        // catalog cannot name) — the fallback only speaks for shares
        // staging never saw.
        const ownerSession = store.getLiveSession(chatId, 'owner');
        if (ownerSession && (phase !== 'start' || ownerSession.anchorWaMessageId === messageId)) return;
        const key = phase === 'start'
          ? stableKey(['live.sent', chatId, messageId ?? hashText(`${str(data.intentId) ?? ''}:${envelope.occurredAt}`)])
          : stableKey([phase === 'end' ? 'live.sent.end' : 'live.sent.update', chatId, messageId ?? hashText(`${str(data.intentId) ?? ''}:${envelope.occurredAt}`)]);
        store.enqueueOutbox({
          idempotencyKey: key,
          event: envelope.event, chatId,
          payload: {
            kind: 'live-location', direction: 'outgoing', phase,
            ...(messageId ? { waMessageId: messageId } : {}),
            ...(typeof data.sequenceNumber === 'number' ? { sequenceNumber: data.sequenceNumber } : {}),
            ...(typeof data.durationSeconds === 'number' ? { durationSeconds: data.durationSeconds } : {}),
            text: '📍 Live location shared on WhatsApp.',
          } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'contact.tagged':
      case 'contact.untagged': {
        if (!settings.labelsSync) return;
        store.enqueueOutbox({
          idempotencyKey: stableKey([envelope.event, chatId, envelope.occurredAt]), event: envelope.event, chatId,
          payload: { kind: 'labels' } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'conversation.assigned': {
        if (!settings.assignmentSync) return;
        const assignee = typeof data.assignee === 'string' ? data.assignee : null;
        store.enqueueOutbox({
          idempotencyKey: stableKey([envelope.event, chatId, assignee ?? 'unassigned', envelope.occurredAt]), event: envelope.event, chatId,
          payload: { kind: 'assignment', assignee } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'contact.created': {
        store.enqueueOutbox({
          idempotencyKey: stableKey(['contact.created', chatId]), event: envelope.event, chatId,
          payload: { kind: 'ensure' } satisfies MirrorInstruction,
        }, now);
        return;
      }
      case 'conversation.status_changed':
      case 'conversation.reopened': {
        if (!settings.statusSync) return;
        const reported = str(data.status);
        const status = reported === 'resolved' ? 'resolved' : reported === 'pending' ? 'pending' : 'open';
        store.enqueueOutbox({
          idempotencyKey: stableKey([envelope.event, chatId, status, envelope.occurredAt]), event: envelope.event, chatId,
          payload: { kind: 'status', status } satisfies MirrorInstruction,
        }, now);
        return;
      }
      default:
        return;
    }
  }

  // --- Mirror drain ---
}
