import { nextWebhookRetryDelayMs } from '../../crm/webhook-dispatcher';
import { hashChatId, logEvent } from '../../observability/safe-log';
import type { ChatwootClient, ChatwootResult } from './chatwoot-client';
import type { ChatwootDelivery, ChatwootMapping } from './chatwoot-store';
import {
  chatwootChatKind, normalizeLabelSet, 
  type ChatwootSettings, 
} from './chatwoot-types';
import {
  fetchGuardedImage,
} from '../../agent/media-bounds';
import {
  buildVCard, validateContactCardPayload, validateLocationPayload,
} from '../../domain/location-contact-message';
import {
  type ChatwootDrainSummary,
  LIVE_HEARTBEAT_MS,
  contactCardLines,
  digitsOf,
  isRecordPayload,
  liveAgeLabel,
  liveDurationLabel,
  mappingInbox,
  str,
} from './chatwoot-bridge-support';

import { ChatwootBridgeEnqueue } from './chatwoot-bridge-enqueue';

/** Mirror drain: delivers queued mirror instructions to Chatwoot with retries. */
export class ChatwootBridgeDrain extends ChatwootBridgeEnqueue {
  protected async ensureMapping(
    client: ChatwootClient,
    settings: ChatwootSettings,
    chatId: string,
    now: number,
  ): Promise<{ ok: true; mapping: ChatwootMapping } | { ok: false; result: Extract<ChatwootResult<unknown>, { ok: false }> }> {
    const store = this.deps.store;
    const chatKind = chatwootChatKind(chatId) ?? 'direct';
    // #504 final: the routed inbox is decided once, at conversation
    // creation; an existing mapping's inbox is authoritative forever
    // (Chatwoot cannot move conversations between inboxes).
    const routedInbox = mappingInbox(store.getMapping(chatId), settings, chatId, this.deps.getContactTags?.(chatId) ?? []);
    let mapping = store.getMapping(chatId);
    if (!mapping?.contactId) {
      const digits = digitsOf(chatId);
      const search = await client.searchContacts(chatKind === 'direct' ? digits : chatId);
      if (!search.ok) return { ok: false, result: search };
      const found = search.data.find((c) => c.identifier === chatId
        || (chatKind === 'direct' && (c.phoneNumber ?? '').replace(/\D/g, '') === digits));
      if (found) {
        mapping = store.upsertMapping(chatId, { contactId: found.id }, now);
      } else {
        const name = this.deps.contactName(chatId)?.trim()
          || (chatKind === 'direct' ? `+${digits}` : chatKind === 'group' ? 'WhatsApp group' : 'Hidden-number contact');
        const created = await client.createContact({
          name,
          ...(chatKind === 'direct' ? { phoneNumber: `+${digits}` } : {}),
          identifier: chatId, inboxId: routedInbox,
        });
        if (!created.ok) return { ok: false, result: created };
        mapping = store.upsertMapping(chatId, { contactId: created.data.id }, now);
      }
    }
    if (!mapping.conversationId) {
      const contactId = mapping.contactId;
      if (contactId === undefined) return { ok: false, result: { ok: false, error: 'Contact mapping missing after ensure', failureClass: 'transient' } };
      const existing = await client.listContactConversations(contactId);
      if (!existing.ok) return { ok: false, result: existing };
      const found = existing.data.find((c) => c.sourceId === chatId);
      if (found) {
        mapping = store.upsertMapping(chatId, {
          conversationId: found.id,
          inboxId: found.inboxId ?? routedInbox,
          lastStatus: found.status === 'resolved' ? 'resolved' : found.status === 'pending' ? 'pending' : 'open',
        }, now);
      } else {
        const created = await client.createConversation({ inboxId: routedInbox, contactId, sourceId: chatId });
        if (!created.ok) return { ok: false, result: created };
        mapping = store.upsertMapping(chatId, { conversationId: created.data.id, inboxId: routedInbox, lastStatus: 'open' }, now);
        if (routedInbox !== settings.inboxId) {
          store.recordAudit({ chatId, kind: 'route', origin: 'whatsapp', detail: `inbox:${routedInbox}` }, now);
        }
      }
    }
    return { ok: true, mapping };
  }

  protected settleFailure(
    delivery: ChatwootDelivery,
    failure: Extract<ChatwootResult<unknown>, { ok: false }>,
    now: number,
    random: () => number,
  ): 'failed' | 'dead' {
    const store = this.deps.store;
    const token = delivery.claimToken ?? '';
    store.recordError(failure.error, now);
    if (failure.failureClass === 'auth') {
      // A bad token is a configuration error, not a dead letter: pause
      // the bridge and keep the row queued for the fix.
      store.setPaused('auth_failed', now, failure.error);
      // Due immediately once unpaused: the pause flag, not the schedule,
      // is what holds the row back.
      store.settleFailed(delivery.id, token, { state: 'failed', nextAttemptAt: now, error: failure.error }, now);
      logEvent('warn', 'chatwoot_bridge_auth_failed', { chat: hashChatId(delivery.chatId) });
      return 'failed';
    }
    if (failure.failureClass === 'permanent') {
      store.settleFailed(delivery.id, token, { state: 'dead', error: failure.error }, now);
      this.dropStagedFor(delivery);
      this.deps.onMirrorDead?.(delivery);
      logEvent('warn', 'chatwoot_mirror_dead', { chat: hashChatId(delivery.chatId), event: delivery.event });
      return 'dead';
    }
    const delay = nextWebhookRetryDelayMs(delivery.attemptCount, { retryAfterMs: failure.retryAfterMs, random });
    if (delay === undefined) {
      store.settleFailed(delivery.id, token, { state: 'dead', error: failure.error }, now);
      this.dropStagedFor(delivery);
      this.deps.onMirrorDead?.(delivery);
      logEvent('warn', 'chatwoot_mirror_dead', { chat: hashChatId(delivery.chatId), event: delivery.event });
      return 'dead';
    }
    store.settleFailed(delivery.id, token, { state: 'failed', nextAttemptAt: now + delay, error: failure.error }, now);
    return 'failed';
  }

  /** Staged bytes never outlive a dead-lettered mirror delivery. */
  protected dropStagedFor(delivery: ChatwootDelivery): void {
    const waMessageId = str(delivery.payload.waMessageId);
    if (!waMessageId) return;
    const staged = this.deps.store.getStagedMedia(waMessageId);
    if (staged) this.deps.store.deleteStagedMedia(staged.id);
  }

  protected async deliver(
    client: ChatwootClient,
    settings: ChatwootSettings,
    delivery: ChatwootDelivery,
    now: number,
    random: () => number,
  ): Promise<'delivered' | 'failed' | 'dead'> {
    const store = this.deps.store;
    const token = delivery.claimToken ?? '';
    const payload = delivery.payload;
    const kind = payload.kind;

    if (kind === 'message' || kind === 'reaction' || kind === 'location' || kind === 'contact-card'
      || (kind === 'live-location' && payload.phase === 'start')) {
      const waMessageId = str(payload.waMessageId);
      // Delivery-time dedupe: covers the reply-back race where the
      // mapping lands between enqueue and drain. Live updates and
      // settlements share the anchor id with the mapped start, so
      // only the start dedupes — their idempotency keys are per-phase.
      if (waMessageId && store.findByWaMessageId(waMessageId)) {
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
    }

    const ensured = await this.ensureMapping(client, settings, delivery.chatId, now);
    if (!ensured.ok) return this.settleFailure(delivery, ensured.result, now, random);
    let mapping = ensured.mapping;

    if (kind === 'ensure') {
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    const conversationId = mapping.conversationId;
    if (conversationId === undefined) {
      return this.settleFailure(delivery, { ok: false, error: 'Conversation mapping missing after ensure', failureClass: 'transient' }, now, random);
    }

    if (kind === 'status') {
      const status = payload.status === 'resolved' ? 'resolved' : payload.status === 'pending' ? 'pending' : 'open';
      // Loop prevention: an inbound apply already recorded this status.
      if (mapping.lastStatus === status) {
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
      const toggled = await client.toggleStatus(conversationId, status);
      if (!toggled.ok) return this.settleFailure(delivery, toggled, now, random);
      store.upsertMapping(delivery.chatId, {
        lastStatus: status, statusOrigin: 'whatsapp',
        ...(status !== 'pending' ? { snoozeUntil: null } : {}),
      }, now);
      store.recordAudit({ chatId: delivery.chatId, kind: 'status', origin: 'whatsapp', detail: `applied:${status}` }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'labels') {
      if (!this.deps.getContactTags) {
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
      // Snapshot semantics: the drain reads the current tag set, so bursts
      // of tag events converge to one Chatwoot write (last writer wins).
      const labels = normalizeLabelSet(this.deps.getContactTags(delivery.chatId));
      const known = mapping.labels ?? [];
      if (labels.length === known.length && labels.every((label, i) => label === known[i])) {
        store.recordAudit({ chatId: delivery.chatId, kind: 'labels', origin: 'whatsapp', detail: 'echo-suppressed' }, now);
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
      const pushed = await client.setLabels(conversationId, labels);
      if (!pushed.ok) return this.settleFailure(delivery, pushed, now, random);
      store.upsertMapping(delivery.chatId, { labels, labelsOrigin: 'whatsapp' }, now);
      store.recordAudit({ chatId: delivery.chatId, kind: 'labels', origin: 'whatsapp', detail: `applied:${labels.length}` }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'assignment') {
      const assignee = typeof payload.assignee === 'string' ? payload.assignee : null;
      if (mapping.assigneeOrigin !== undefined && mapping.assigneeLocal === assignee) {
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
      const agentId = assignee === null
        ? null
        : settings.agentMap[assignee] ?? (assignee === 'owner' && settings.defaultAgentId >= 1 ? settings.defaultAgentId : undefined);
      if (agentId === undefined) {
        // Guessing an agent would misroute a customer conversation; the
        // delivery dead-letters so the operator maps the assignee and
        // redrives, with the audit naming the gap.
        store.recordAudit({ chatId: delivery.chatId, kind: 'assignment', origin: 'whatsapp', detail: `unmapped:${assignee}` }, now);
        return this.settleFailure(delivery, { ok: false, error: `unmapped_assignee:${assignee}`, failureClass: 'permanent' }, now, random);
      }
      const assigned = await client.assignConversation(conversationId, agentId);
      if (!assigned.ok) return this.settleFailure(delivery, assigned, now, random);
      store.upsertMapping(delivery.chatId, { assigneeLocal: assignee, assigneeOrigin: 'whatsapp' }, now);
      store.recordAudit({ chatId: delivery.chatId, kind: 'assignment', origin: 'whatsapp', detail: `applied:${agentId ?? 'unassigned'}` }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'reaction') {
      // #504 final: Chatwoot has no reaction API, so a reaction mirrors
      // as a private note naming the emoji and the reacted-to message —
      // visible to agents, never sent to the customer. #504 remainder:
      // a removal mirrors the same honest way — the note says the
      // reaction was removed, since there is no surface to retract.
      const emoji = str(payload.emoji) ?? '';
      const removed = payload.removed === true;
      const targetWaMessageId = str(payload.targetWaMessageId);
      const targetMapping = targetWaMessageId ? store.findByWaMessageId(targetWaMessageId) : undefined;
      const targetRef = targetMapping ? ` (mirrored message #${targetMapping.chatwootMessageId})` : '';
      const actor = payload.direction === 'outgoing'
        ? 'You'
        : (str(payload.senderName) ?? 'Customer').slice(0, 80);
      const content = removed
        ? `WhatsApp bridge: ${actor} removed ${payload.direction === 'outgoing' ? 'your' : 'their'} reaction from an earlier message${targetRef}.`
        : `WhatsApp bridge: ${actor} reacted ${emoji} to an earlier message${targetRef}.`;
      const created = await client.createMessage(conversationId, {
        content,
        messageType: 'outgoing',
        isPrivate: true,
      });
      if (!created.ok) return this.settleFailure(delivery, created, now, random);
      const reactionWaId = str(payload.waMessageId);
      if (reactionWaId) store.recordMessageMapping(reactionWaId, created.data.id, delivery.chatId, 'mirror', now);
      store.recordAudit({ chatId: delivery.chatId, kind: 'reaction', origin: 'whatsapp', detail: removed ? 'mirrored:reaction_removed' : 'mirrored:reaction' }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'location') {
      // #504: a pin mirrors as a message carrying the staged
      // coordinates and a maps link agents can open — outgoing for our
      // sends, incoming for a customer's pin. The catalog-only fallback
      // (no staged payload) never invents coordinates: outbound it
      // says a pin was sent, inbound it mirrors the summary text, and
      // an inbound pin whose coordinates failed validation mirrors an
      // honest note instead of silence.
      const incoming = payload.direction === 'incoming';
      if (incoming && (mapping.lastStatus === 'resolved' || mapping.snoozeUntil !== undefined)) {
        const reopened = await client.toggleStatus(conversationId, 'open');
        if (!reopened.ok) return this.settleFailure(delivery, reopened, now, random);
        mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open', statusOrigin: 'whatsapp', snoozeUntil: null }, now);
      }
      const latitude = typeof payload.latitude === 'number' && Number.isFinite(payload.latitude) ? payload.latitude : undefined;
      const longitude = typeof payload.longitude === 'number' && Number.isFinite(payload.longitude) ? payload.longitude : undefined;
      const name = str(payload.name);
      const address = str(payload.address);
      const invalid = incoming && payload.invalid === true;
      const groupPrefix = incoming && chatwootChatKind(delivery.chatId) === 'group'
        ? `[${(str(payload.senderName) ?? 'Participant').slice(0, 80)}] `
        : '';
      const pinLines = latitude !== undefined && longitude !== undefined
        ? [
          name ? `Location: ${name}` : 'Location pin',
          ...(address ? [address] : []),
          `Coordinates: ${latitude}, ${longitude}`,
          `https://maps.google.com/?q=${latitude},${longitude}`,
        ].join('\n')
        : undefined;
      const content = pinLines !== undefined
        ? `${groupPrefix}${pinLines}`
        : invalid
          ? `${groupPrefix}📍 Location pin shared on WhatsApp, but its coordinates could not be validated.`
          : incoming
            ? (str(payload.text) ?? `${groupPrefix}📍 Location pin shared on WhatsApp.`)
            : `Location pin sent on WhatsApp${payload.hasName === true || payload.hasAddress === true ? ' (name/address attached on WhatsApp)' : ''}.`;
      const locationWaId = str(payload.waMessageId);
      const created = await client.createMessage(conversationId, {
        content, messageType: incoming ? 'incoming' : 'outgoing', sourceId: locationWaId,
      });
      if (!created.ok) return this.settleFailure(delivery, created, now, random);
      if (locationWaId) store.recordMessageMapping(locationWaId, created.data.id, delivery.chatId, 'mirror', now);
      if (!incoming && created.data.senderId !== undefined) store.setBotSenderId(created.data.senderId, now);
      store.recordAudit({
        chatId: delivery.chatId, kind: 'location', origin: 'whatsapp',
        detail: invalid ? 'blocked:invalid_location' : incoming ? 'mirrored:inbound_location' : 'mirrored:location',
      }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'contact-card') {
      // #504 inbound cards: the structured mirror. Validated fields
      // render as labeled lines agents can act on, and a regenerated
      // .vcf (built from those same fields, never the raw card) rides
      // as the attachment when media mirroring is on. A card whose
      // fields failed validation mirrors an honest note instead.
      if (mapping.lastStatus === 'resolved' || mapping.snoozeUntil !== undefined) {
        const reopened = await client.toggleStatus(conversationId, 'open');
        if (!reopened.ok) return this.settleFailure(delivery, reopened, now, random);
        mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open', statusOrigin: 'whatsapp', snoozeUntil: null }, now);
      }
      const rawCards = Array.isArray(payload.cards) ? payload.cards : [];
      const cards = rawCards.flatMap((candidate) => {
        const validated = validateContactCardPayload(candidate);
        return validated.ok ? [validated.value] : [];
      });
      const invalid = payload.invalid === true || (rawCards.length > 0 && cards.length === 0);
      const groupPrefix = chatwootChatKind(delivery.chatId) === 'group'
        ? `[${(str(payload.senderName) ?? 'Participant').slice(0, 80)}] `
        : '';
      const cardWaId = str(payload.waMessageId);
      if (invalid) {
        const created = await client.createMessage(conversationId, {
          content: `${groupPrefix}👤 Contact card shared on WhatsApp, but its details could not be validated.`,
          messageType: 'incoming', sourceId: cardWaId,
        });
        if (!created.ok) return this.settleFailure(delivery, created, now, random);
        if (cardWaId) store.recordMessageMapping(cardWaId, created.data.id, delivery.chatId, 'mirror', now);
        store.recordAudit({ chatId: delivery.chatId, kind: 'contact', origin: 'whatsapp', detail: 'blocked:invalid_contact_card' }, now);
        store.settleDelivered(delivery.id, token, now);
        store.markSynced(now);
        return 'delivered';
      }
      let content: string;
      let upload: { bytes: Uint8Array; fileName: string; mimeType: string } | undefined;
      if (cards.length > 0) {
        const lines = cards.flatMap((card, index) => [
          ...(index > 0 ? [''] : []),
          ...contactCardLines(card, index, cards.length),
        ]);
        const dropped = typeof payload.droppedCount === 'number' && payload.droppedCount > 0
          ? Math.trunc(payload.droppedCount) : 0;
        if (dropped > 0) lines.push(`Note: ${dropped} shared card(s) could not be validated and were not mirrored.`);
        content = `${groupPrefix}${lines.join('\n')}`;
        if (settings.mediaMirror) {
          upload = {
            bytes: new TextEncoder().encode(cards.map((card) => buildVCard(card)).join('\r\n')),
            fileName: 'contact-card.vcf', mimeType: 'text/vcard',
          };
        } else {
          content = `${content}\n[contact-card file not attached: media mirroring is off]`;
        }
      } else {
        // Catalog-only fallback: the summary text the catalog carried.
        content = str(payload.text) ?? `${groupPrefix}👤 Contact card shared on WhatsApp.`;
      }
      let created = upload
        ? await client.createMessageWithAttachment(conversationId, { content, messageType: 'incoming', sourceId: cardWaId, attachment: upload })
        : await client.createMessage(conversationId, { content, messageType: 'incoming', sourceId: cardWaId });
      if (!created.ok && upload && created.failureClass === 'permanent' && created.status !== 404) {
        // Chatwoot refused the file itself: the structured fields
        // still mirror as text, with the refusal named.
        created = await client.createMessage(conversationId, {
          content: `${content}\n[contact-card file not attached: Chatwoot refused the upload]`,
          messageType: 'incoming', sourceId: cardWaId,
        });
      }
      if (!created.ok) return this.settleFailure(delivery, created, now, random);
      if (cardWaId) store.recordMessageMapping(cardWaId, created.data.id, delivery.chatId, 'mirror', now);
      store.recordAudit({ chatId: delivery.chatId, kind: 'contact', origin: 'whatsapp', detail: 'mirrored:inbound_contact_card' }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind === 'live-location') {
      // #504 live shares: start / bounded update / settlement, each a
      // message carrying the position as of its update time — agents
      // always see how old the pin is, and a settled share says so
      // instead of leaving a dead pin looking live. Owner shares
      // mirror as outgoing and never reopen a resolved conversation:
      // the owner sharing a pin is not customer activity.
      const phase = payload.phase === 'update' ? 'update' : payload.phase === 'end' ? 'end' : 'start';
      const outgoing = payload.direction === 'outgoing';
      if (!outgoing && phase === 'start' && (mapping.lastStatus === 'resolved' || mapping.snoozeUntil !== undefined)) {
        const reopened = await client.toggleStatus(conversationId, 'open');
        if (!reopened.ok) return this.settleFailure(delivery, reopened, now, random);
        mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open', statusOrigin: 'whatsapp', snoozeUntil: null }, now);
      }
      const latitude = typeof payload.latitude === 'number' && Number.isFinite(payload.latitude) ? payload.latitude : undefined;
      const longitude = typeof payload.longitude === 'number' && Number.isFinite(payload.longitude) ? payload.longitude : undefined;
      const coordsValid = latitude !== undefined && longitude !== undefined
        && validateLocationPayload({ latitude, longitude }).ok;
      const invalid = payload.invalid === true
        || (latitude !== undefined && longitude !== undefined && !coordsValid);
      const groupPrefix = !outgoing && chatwootChatKind(delivery.chatId) === 'group'
        ? `[${(str(payload.senderName) ?? 'Participant').slice(0, 80)}] `
        : '';
      const liveWaId = str(payload.waMessageId);
      const updatedAt = typeof payload.updatedAt === 'number' && Number.isFinite(payload.updatedAt) ? payload.updatedAt : now;
      const ageMs = Math.max(0, now - updatedAt);
      const age = liveAgeLabel(ageMs);
      const clock = new Date(updatedAt).toISOString().slice(11, 19);
      const staleWarning = ageMs > LIVE_HEARTBEAT_MS || payload.inactive === true
        ? 'This position may be stale.'
        : undefined;
      let content: string;
      if (invalid) {
        content = `${groupPrefix}📍 Live location shared on WhatsApp, but its coordinates could not be validated.`;
      } else if (!coordsValid) {
        content = str(payload.text) ?? `${groupPrefix}📍 Live location shared on WhatsApp.`;
      } else {
        const pin = [
          `Coordinates: ${latitude}, ${longitude}`,
          `https://maps.google.com/?q=${latitude},${longitude}`,
        ];
        const extras = [
          ...(str(payload.caption) ? [`Caption: ${str(payload.caption)}`] : []),
          ...(typeof payload.accuracyInMeters === 'number' ? [`Accuracy: ±${Math.round(payload.accuracyInMeters)} m`] : []),
          ...(typeof payload.speedInMps === 'number' ? [`Speed: ${payload.speedInMps.toFixed(1)} m/s`] : []),
        ];
        if (phase === 'start') {
          content = `${groupPrefix}${[
            outgoing ? '📍 Live location shared from WhatsApp.' : '📍 Live location shared on WhatsApp.',
            ...pin, ...extras,
            ...(typeof payload.durationSeconds === 'number' ? [`Sharing for about ${liveDurationLabel(payload.durationSeconds)}.`] : []),
            'Position updates will follow here as it moves.',
          ].join('\n')}`;
        } else if (phase === 'update') {
          content = `${groupPrefix}${[
            `📍 Live location update — position as of ${clock} UTC (${age}).`,
            ...pin, ...extras,
            ...(staleWarning ? [staleWarning] : []),
          ].join('\n')}`;
        } else {
          const header = payload.expired === true
            ? '📍 Live location ended — the sharing window elapsed.'
            : payload.inactive === true
              ? '📍 Live location ended — no further updates were received.'
              : '📍 Live location ended on WhatsApp.';
          content = `${groupPrefix}${[
            header,
            `Last known position as of ${clock} UTC (${age}).`,
            ...pin, ...extras,
            ...(staleWarning ? [staleWarning] : []),
          ].join('\n')}`;
        }
      }
      const created = await client.createMessage(conversationId, {
        content, messageType: outgoing ? 'outgoing' : 'incoming', sourceId: liveWaId,
      });
      if (!created.ok) return this.settleFailure(delivery, created, now, random);
      if (phase === 'start' && liveWaId) store.recordMessageMapping(liveWaId, created.data.id, delivery.chatId, 'mirror', now);
      store.recordAudit({
        chatId: delivery.chatId, kind: 'live-location', origin: 'whatsapp',
        detail: invalid ? 'blocked:invalid_live_location' : outgoing ? `mirrored:live_sent_${phase}` : `mirrored:live_${phase}`,
      }, now);
      store.settleDelivered(delivery.id, token, now);
      store.markSynced(now);
      return 'delivered';
    }

    if (kind !== 'message') {
      return this.settleFailure(delivery, { ok: false, error: `Unknown mirror instruction: ${String(kind)}`, failureClass: 'permanent' }, now, random);
    }

    const direction = payload.direction === 'outgoing' ? 'outgoing' : 'incoming';
    const text = str(payload.text) ?? '';
    const waMessageId = str(payload.waMessageId);

    if (direction === 'incoming' && (mapping.lastStatus === 'resolved' || mapping.snoozeUntil !== undefined)) {
      // A customer message reopens a resolved or snoozed conversation;
      // the snooze ends with the activity that broke it.
      const reopened = await client.toggleStatus(conversationId, 'open');
      if (!reopened.ok) return this.settleFailure(delivery, reopened, now, random);
      mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open', statusOrigin: 'whatsapp', snoozeUntil: null }, now);
    }

    // #504 depth: resolve attachment bytes. Inbound media comes from the
    // staging buffer (captured at parse time); outbound images re-fetch
    // the URL the send pipeline used, under the same guard + sniff. A
    // missing or unfetchable attachment degrades to text with an explicit
    // note — the transcript never silently drops the media fact.
    const attachment = isRecordPayload(payload.attachment) ? payload.attachment : undefined;
    let upload: { bytes: Uint8Array; fileName: string; mimeType: string } | undefined;
    let stagedId: string | undefined;
    let content = text;
    if (attachment && settings.mediaMirror) {
      const mediaKind = str(attachment.mediaKind) ?? 'other';
      // #504 final: staged bytes serve both directions — inbound media
      // captured at parse time and outbound media staged at send
      // acceptance. The guarded URL fetch remains only as the fallback
      // for image sends that were never staged.
      if (waMessageId) {
        const staged = store.getStagedMedia(waMessageId);
        if (staged) {
          upload = { bytes: staged.bytes, fileName: staged.fileName, mimeType: staged.mimeType };
          stagedId = staged.id;
        }
      }
      if (!upload && direction === 'outgoing') {
        const mediaUrl = str(attachment.mediaUrl);
        if (mediaUrl) {
          try {
            const fetched = await (this.deps.fetchOutboundImage ?? fetchGuardedImage)(mediaUrl);
            upload = { bytes: fetched.bytes, fileName: str(attachment.fileName) ?? 'image', mimeType: fetched.mimetype };
          } catch {
            upload = undefined;
          }
        }
      }
      if (!upload) {
        content = `${text}\n[attachment unavailable: the ${mediaKind} media could not be mirrored]`.trim();
        store.recordAudit({ chatId: delivery.chatId, kind: 'media', origin: 'whatsapp', detail: `unavailable:${mediaKind}` }, now);
      }
    }

    let created = upload
      ? await client.createMessageWithAttachment(conversationId, { content, messageType: direction, sourceId: waMessageId, attachment: upload })
      : await client.createMessage(conversationId, { content, messageType: direction, sourceId: waMessageId });
    if (!created.ok && created.status === 404) {
      // The conversation was deleted in Chatwoot: drop the stale mapping,
      // recreate, and retry once inside this attempt.
      store.clearConversation(delivery.chatId, now);
      const reEnsured = await this.ensureMapping(client, settings, delivery.chatId, now);
      if (!reEnsured.ok) return this.settleFailure(delivery, reEnsured.result, now, random);
      const freshConversation = reEnsured.mapping.conversationId;
      if (freshConversation === undefined) {
        return this.settleFailure(delivery, { ok: false, error: 'Conversation recreation failed', failureClass: 'transient' }, now, random);
      }
      created = upload
        ? await client.createMessageWithAttachment(freshConversation, { content, messageType: direction, sourceId: waMessageId, attachment: upload })
        : await client.createMessage(freshConversation, { content, messageType: direction, sourceId: waMessageId });
    }
    if (!created.ok && upload && created.failureClass === 'permanent' && created.status !== 404) {
      // Chatwoot refused the attachment itself (e.g. file-type policy):
      // mirror the text with an explicit note rather than dead-lettering
      // the whole message, and drop the staged bytes.
      const fallbackContent = `${text}\n[attachment unavailable: Chatwoot refused the media upload]`.trim();
      created = await client.createMessage(conversationId, { content: fallbackContent, messageType: direction, sourceId: waMessageId });
      if (created.ok) {
        store.recordAudit({ chatId: delivery.chatId, kind: 'media', origin: 'whatsapp', detail: 'failed:upload_refused' }, now);
        if (stagedId) store.deleteStagedMedia(stagedId);
      }
    }
    if (!created.ok) return this.settleFailure(delivery, created, now, random);

    if (waMessageId) store.recordMessageMapping(waMessageId, created.data.id, delivery.chatId, 'mirror', now);
    if (created.data.senderId !== undefined) store.setBotSenderId(created.data.senderId, now);
    if (upload && stagedId) {
      store.deleteStagedMedia(stagedId);
      store.recordAudit({ chatId: delivery.chatId, kind: 'media', origin: 'whatsapp', detail: `mirrored:${str(attachment?.mediaKind) ?? 'media'}` }, now);
    } else if (upload) {
      store.recordAudit({ chatId: delivery.chatId, kind: 'media', origin: 'whatsapp', detail: 'mirrored:image' }, now);
    }
    if (payload.template === true) {
      store.recordAudit({ chatId: delivery.chatId, kind: 'template', origin: 'whatsapp', detail: 'mirrored:template' }, now);
    }
    store.settleDelivered(delivery.id, token, now);
    store.markSynced(now);
    return 'delivered';
  }

  async drain(opts: { now?: number; random?: () => number; limit?: number; shouldContinue?: () => boolean } = {}): Promise<ChatwootDrainSummary> {
    const now = opts.now ?? Date.now();
    const random = opts.random ?? Math.random;
    const settings = this.settings();
    const summary: ChatwootDrainSummary = { attempted: 0, delivered: 0, failed: 0, dead: 0, expired: 0 };
    if (!settings.enabled) return { ...summary, skipped: 'disabled' };
    const client = this.client(settings);
    if (!client) return { ...summary, skipped: 'not_configured' };
    if (this.deps.store.getState().pausedReason) return { ...summary, skipped: 'paused' };

    summary.expired = this.deps.store.expireStale(now);
    this.deps.store.pruneInbound(now);
    this.deps.store.expireStagedMedia(now);
    await this.sweepSnoozes(client, settings, now);
    this.sweepLiveSessions(now);
    const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);
    for (let i = 0; i < limit && (opts.shouldContinue?.() ?? true); i += 1) {
      const delivery = this.deps.store.claimDue(now);
      if (!delivery) break;
      summary.attempted += 1;
      const outcome = await this.deliver(client, settings, delivery, now, random);
      if (outcome === 'delivered') summary.delivered += 1;
      else if (outcome === 'dead') summary.dead += 1;
      else summary.failed += 1;
      if (this.deps.store.getState().pausedReason) break;
    }
    return summary;
  }

  /**
   * #504 final: snooze expiry reconciliation. Chatwoot unsnoozes on its
   * own schedule and normally reports it; this sweep covers the missed
   * webhook — the local conversation reopens as the helpdesk actor, the
   * Chatwoot side is toggled open best-effort, and the outcome is
   * audited either way so a divergence never hides.
   */
  protected async sweepSnoozes(client: ChatwootClient, settings: ChatwootSettings, now: number): Promise<void> {
    if (!settings.snoozeSync || !settings.statusSync || !this.deps.setConversationStatus) return;
    const store = this.deps.store;
    for (const mapping of store.listDueSnoozes(now)) {
      const result = this.deps.setConversationStatus(mapping.chatId, 'open', 'helpdesk');
      if (result.ok) {
        if (mapping.conversationId !== undefined) {
          const toggled = await client.toggleStatus(mapping.conversationId, 'open');
          if (!toggled.ok) {
            store.recordAudit({ chatId: mapping.chatId, kind: 'snooze', origin: 'chatwoot', detail: 'snooze_toggle_failed' }, now);
          }
        }
        store.upsertMapping(mapping.chatId, { lastStatus: 'open', statusOrigin: 'chatwoot', snoozeUntil: null }, now);
        store.recordAudit({ chatId: mapping.chatId, kind: 'snooze', origin: 'chatwoot', detail: 'snooze_expired' }, now);
        store.markSynced(now);
      } else {
        store.upsertMapping(mapping.chatId, { snoozeUntil: null }, now);
        store.recordAudit({ chatId: mapping.chatId, kind: 'snooze', origin: 'chatwoot', detail: `snooze_reopen_rejected:${result.reason ?? 'unknown'}` }, now);
      }
    }
  }

  /** Doctor-style connection probe; a success clears an auth pause. */
  async testConnection(now = Date.now()): Promise<{ ok: boolean; error?: string; inboxes?: { id: number; name?: string }[] }> {
    const settings = this.settings();
    const client = this.client(settings);
    if (!client) return { ok: false, error: 'Bridge is not configured (base URL, account, inbox, and CHATWOOT_API_TOKEN are required)' };
    const result = await client.listInboxes();
    if (!result.ok) {
      if (result.failureClass === 'auth') this.deps.store.setPaused('auth_failed', now, result.error);
      else this.deps.store.recordError(result.error, now);
      return { ok: false, error: result.error };
    }
    const requiredInboxes = [settings.inboxId, ...settings.inboxRoutes.map((route) => route.inboxId)];
    const missing = requiredInboxes.find((inboxId) => !result.data.some((inbox) => inbox.id === inboxId));
    if (missing !== undefined) {
      const error = `Inbox ${missing} was not found in Chatwoot account ${settings.accountId}`;
      this.deps.store.recordError(error, now);
      return { ok: false, error, inboxes: result.data };
    }
    this.deps.store.setPaused(undefined, now);
    this.deps.store.markSynced(now);
    return { ok: true, inboxes: result.data };
  }

  // --- Reply-back webhook ---
}
