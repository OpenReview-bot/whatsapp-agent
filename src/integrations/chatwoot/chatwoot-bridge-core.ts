import { ChatwootClient, MAX_ATTACHMENT_BYTES } from './chatwoot-client';
import {
  chatwootChatKind, chatwootKindEnabled, 
  type ChatwootSettings, 
} from './chatwoot-types';
import {
  haversineMeters, validateContactCardPayload, validateLiveLocationUpdate, validateLocationPayload,
  type ContactCardPayload, type LiveLocationUpdate, type LocationPayload,
} from '../../domain/location-contact-message';
import {
  type ChatwootBridgeDeps,
  type ChatwootStatus,
  LIVE_HEARTBEAT_MS,
  LIVE_INACTIVITY_END_MS,
  LIVE_MIN_INTERVAL_MS,
  LIVE_MIN_MOVE_M,
  type MirrorInstruction,
  STAGEABLE_MEDIA_KINDS,
  stableKey,
} from './chatwoot-bridge-support';

/** Settings, client, status and media/location staging of the Chatwoot bridge. */
export class ChatwootBridgeCore {
  constructor(protected readonly deps: ChatwootBridgeDeps) {}

  protected settings(): ChatwootSettings {
    return this.deps.store.getSettings();
  }

  protected settingsComplete(settings: ChatwootSettings): boolean {
    return settings.baseUrl.length > 0 && settings.accountId >= 1 && settings.inboxId >= 1;
  }

  protected client(settings: ChatwootSettings): ChatwootClient | null {
    if (!this.deps.apiToken || !this.settingsComplete(settings)) return null;
    return new ChatwootClient({
      baseUrl: settings.baseUrl,
      accountId: settings.accountId,
      apiToken: this.deps.apiToken,
      fetchImpl: this.deps.fetchImpl,
      senderImpl: this.deps.senderImpl,
      lookupImpl: this.deps.lookupImpl,
    });
  }

  status(now = Date.now()): ChatwootStatus {
    const settings = this.settings();
    const state = this.deps.store.getState();
    const configured = this.settingsComplete(settings) && Boolean(this.deps.apiToken);
    return {
      enabled: settings.enabled,
      configured,
      tokenPresent: Boolean(this.deps.apiToken),
      webhookSecretPresent: Boolean(this.deps.webhookSecret),
      replyBackEnabled: settings.enabled && configured && Boolean(this.deps.webhookSecret),
      pausedReason: state.pausedReason,
      lastError: state.lastError,
      lastSyncAt: state.lastSyncAt,
      botSenderId: state.botSenderId,
      settings,
      health: this.deps.store.health(now),
      sync: this.deps.store.syncCounts(),
    };
  }

  /**
   * #504 depth: stage inbound media bytes captured at parse time so the
   * mirror drain can upload them. No-ops (returns false) when the bridge
   * or media mirroring is off, the kind is not stageable, or the bytes
   * exceed the shared media cap — the message then mirrors as text with
   * an explicit unavailable note instead of failing.
   */
  stageInboundMedia(
    input: { chatId: string; waMessageId: string; kind: string; mimeType: string; fileName: string; bytes: Uint8Array },
    now = Date.now(),
  ): boolean {
    return this.stageMediaBytes(input, now);
  }

  /**
   * #504 final: stage the exact bytes of an accepted outbound send
   * (SendIntentService stageSentMedia hook) so the mirror uploads the
   * real voice note / document / video / sticker instead of a
   * placeholder. Same gates as inbound staging.
   */
  stageOutboundMedia(
    input: { chatId: string; waMessageId: string; kind: string; mimeType: string; fileName: string; bytes: Uint8Array },
    now = Date.now(),
  ): boolean {
    return this.stageMediaBytes(input, now);
  }

  /**
   * #504 remainder: stage an accepted outbound location payload for the
   * mirror. Coordinates never ride the catalog (location.sent is
   * metadata-only), so the exact validated payload enqueues here at
   * acceptance — before the catalog emission, whose metadata-only
   * instruction then dedupes on the same idempotency key. Chatwoot-
   * originated sends (reply-back) never stage: loop prevention.
   */
  stageOutboundLocation(
    input: { chatId: string; waMessageId: string; sourceId: string; location: LocationPayload },
    now = Date.now(),
  ): boolean {
    const settings = this.settings();
    if (!settings.enabled || !settings.mediaMirror || !this.settingsComplete(settings)) return false;
    if (input.sourceId.startsWith('chatwoot:')) return false;
    const chatKind = chatwootChatKind(input.chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind)) return false;
    const validated = validateLocationPayload(input.location);
    if (!validated.ok) return false;
    const location = validated.value;
    return this.deps.store.enqueueOutbox({
      idempotencyKey: stableKey(['location.sent', input.chatId, input.waMessageId]),
      event: 'location.sent', chatId: input.chatId,
      payload: {
        kind: 'location', direction: 'outgoing', waMessageId: input.waMessageId,
        latitude: location.latitude, longitude: location.longitude,
        ...(location.name ? { name: location.name } : {}),
        ...(location.address ? { address: location.address } : {}),
      } satisfies MirrorInstruction,
    }, now);
  }

  /**
   * #504 inbound pins: stage a customer's validated location payload at
   * ingest, before the message.received emission — the inbound twin of
   * stageOutboundLocation. Coordinates never ride the catalog (it
   * carries only the hasLocation fact), so the exact payload enqueues
   * here and the catalog fallback dedupes on the shared key. Invalid
   * coordinates never stage: the fallback mirrors an honest note.
   */
  stageInboundLocation(
    input: { chatId: string; waMessageId: string; location: LocationPayload; senderName?: string },
    now = Date.now(),
  ): boolean {
    const settings = this.settings();
    if (!settings.enabled || !settings.mediaMirror || !this.settingsComplete(settings)) return false;
    const chatKind = chatwootChatKind(input.chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind)) return false;
    const validated = validateLocationPayload(input.location);
    if (!validated.ok) return false;
    const location = validated.value;
    return this.deps.store.enqueueOutbox({
      idempotencyKey: stableKey(['location.received', input.chatId, input.waMessageId]),
      event: 'message.received', chatId: input.chatId,
      payload: {
        kind: 'location', direction: 'incoming', waMessageId: input.waMessageId,
        latitude: location.latitude, longitude: location.longitude,
        ...(location.name ? { name: location.name } : {}),
        ...(location.address ? { address: location.address } : {}),
        ...(input.senderName ? { senderName: input.senderName } : {}),
      } satisfies MirrorInstruction,
    }, now);
  }

  /**
   * #504 inbound cards: stage a customer's validated contact cards at
   * ingest, before the message.received emission. Only fields the
   * #498 validator accepts ever stage — the raw vCard (with any extra
   * properties it carried) never crosses into the mirror. Cards that
   * fail validation count into the honesty note; when none validate,
   * nothing stages and the catalog fallback mirrors the blocked note.
   * Card mirroring is structured content, not media: staging does not
   * require mediaMirror (the .vcf attachment does, at delivery).
   */
  stageInboundContactCards(
    input: { chatId: string; waMessageId: string; contacts: ContactCardPayload[]; droppedCount?: number; senderName?: string },
    now = Date.now(),
  ): boolean {
    const settings = this.settings();
    if (!settings.enabled || !this.settingsComplete(settings)) return false;
    const chatKind = chatwootChatKind(input.chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind)) return false;
    const cards: ContactCardPayload[] = [];
    for (const candidate of input.contacts.slice(0, 10)) {
      const validated = validateContactCardPayload(candidate);
      if (validated.ok) cards.push(validated.value);
    }
    if (cards.length === 0) return false;
    const droppedCount = (input.droppedCount ?? 0) + (input.contacts.length - cards.length);
    return this.deps.store.enqueueOutbox({
      idempotencyKey: stableKey(['contact.received', input.chatId, input.waMessageId]),
      event: 'message.received', chatId: input.chatId,
      payload: {
        kind: 'contact-card', direction: 'incoming', waMessageId: input.waMessageId, cards,
        ...(droppedCount > 0 ? { droppedCount } : {}),
        ...(input.senderName ? { senderName: input.senderName } : {}),
      } satisfies MirrorInstruction,
    }, now);
  }

  /**
   * #504 live location: stage one sequenced update against the
   * sender's mirror session. The session (persisted in the store)
   * enforces ordering — a sequence at or below the last accepted one
   * drops as stale — and the bounded update rate: an update mirrors
   * only when a minute passed and the pin moved, or as a five-minute
   * heartbeat; anything else coalesces into the session state. A
   * final update settles the share. Returns false when nothing
   * staged (bridge off, invalid coordinates, or a stale update);
   * coalesced updates return true — they were accepted into state.
   */
  stageLiveLocationUpdate(
    input: { chatId: string; waMessageId: string; senderId: string; senderName?: string; live: LiveLocationUpdate; updatedAt: number },
    now = Date.now(),
  ): boolean {
    return this.stageLiveUpdate({ ...input, direction: 'incoming' }, now);
  }

  /**
   * #504 remainder: stage one accepted owner live update. Same session
   * discipline as inbound (ordering, bounded rate, settlement), mirrored
   * as outgoing so agents see the owner's share move beside the
   * conversation it belongs to. The owner session keys on senderId
   * 'owner' so a customer share and an owner share in the same chat
   * never collide.
   */
  stageOwnerLiveLocationUpdate(
    input: { chatId: string; waMessageId: string; live: LiveLocationUpdate; updatedAt: number },
    now = Date.now(),
  ): boolean {
    return this.stageLiveUpdate({ ...input, senderId: 'owner', direction: 'outgoing' }, now);
  }

  protected stageLiveUpdate(
    input: { chatId: string; waMessageId: string; senderId: string; senderName?: string; live: LiveLocationUpdate; updatedAt: number; direction: 'incoming' | 'outgoing' },
    now: number,
  ): boolean {
    const startKey = input.direction === 'incoming' ? 'live.received' : 'live.sent';
    const updateKey = input.direction === 'incoming' ? 'live.update' : 'live.sent.update';
    const endKey = input.direction === 'incoming' ? 'live.end' : 'live.sent.end';
    const settings = this.settings();
    if (!settings.enabled || !settings.mediaMirror || !this.settingsComplete(settings)) return false;
    const chatKind = chatwootChatKind(input.chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind)) return false;
    const store = this.deps.store;
    const validated = validateLiveLocationUpdate(input.live);
    const session = store.getLiveSession(input.chatId, input.senderId);
    const active = session && session.endedAt === undefined ? session : undefined;
    if (!validated.ok) {
      // A start with bad coordinates is the catalog fallback's honest
      // note; a bad update mid-share is audited here so it never hides.
      if (active) {
        store.recordAudit({ chatId: input.chatId, kind: 'live-location', origin: 'whatsapp', detail: 'blocked:invalid_live_location' }, now);
      }
      return false;
    }
    const live = validated.value;
    const expiresAt = live.durationSeconds !== undefined
      ? (active?.startedAt ?? input.updatedAt) + live.durationSeconds * 1000
      : active?.expiresAt;
    const basePayload = {
      kind: 'live-location' as const, direction: input.direction, waMessageId: active?.anchorWaMessageId ?? input.waMessageId,
      sequenceNumber: live.sequenceNumber, latitude: live.latitude, longitude: live.longitude,
      ...(live.caption ? { caption: live.caption } : {}),
      ...(live.accuracyInMeters !== undefined ? { accuracyInMeters: live.accuracyInMeters } : {}),
      ...(live.speedInMps !== undefined ? { speedInMps: live.speedInMps } : {}),
      ...(live.durationSeconds !== undefined ? { durationSeconds: live.durationSeconds } : {}),
      startedAt: active?.startedAt ?? input.updatedAt, updatedAt: input.updatedAt,
      ...(input.senderName ? { senderName: input.senderName } : {}),
    };

    if (!active) {
      // New share (or a settlement replay): a final with no active
      // session and a settled one on record is stale, not a new pin.
      if (live.final && session?.endedAt !== undefined) {
        store.recordAudit({ chatId: input.chatId, kind: 'live-location', origin: 'whatsapp', detail: 'stale:live_update' }, now);
        return false;
      }
      store.upsertLiveSession({
        chatId: input.chatId, senderId: input.senderId, direction: input.direction,
        ...(input.senderName ? { senderName: input.senderName } : {}),
        anchorWaMessageId: input.waMessageId,
        lastSequence: live.sequenceNumber,
        mirroredLatitude: live.latitude, mirroredLongitude: live.longitude,
        lastLatitude: live.latitude, lastLongitude: live.longitude,
        lastMirroredAt: now, lastUpdateAt: input.updatedAt, startedAt: input.updatedAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(live.final ? { endedAt: input.updatedAt } : {}),
      }, now);
      store.enqueueOutbox({
        idempotencyKey: stableKey([startKey, input.chatId, input.waMessageId]),
        event: 'message.received', chatId: input.chatId,
        payload: { ...basePayload, phase: 'start' } satisfies MirrorInstruction,
      }, now);
      if (live.final) {
        store.enqueueOutbox({
          idempotencyKey: stableKey([endKey, input.chatId, input.waMessageId]),
          event: 'message.received', chatId: input.chatId,
          payload: { ...basePayload, phase: 'end' } satisfies MirrorInstruction,
        }, now);
      }
      return true;
    }

    if (live.sequenceNumber <= active.lastSequence) {
      store.recordAudit({ chatId: input.chatId, kind: 'live-location', origin: 'whatsapp', detail: 'stale:live_update' }, now);
      return false;
    }

    const anchor = active.anchorWaMessageId;
    if (live.final) {
      store.upsertLiveSession({
        ...active, lastSequence: live.sequenceNumber,
        mirroredLatitude: live.latitude, mirroredLongitude: live.longitude,
        lastLatitude: live.latitude, lastLongitude: live.longitude,
        lastMirroredAt: now, lastUpdateAt: input.updatedAt, endedAt: input.updatedAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      }, now);
      store.enqueueOutbox({
        idempotencyKey: stableKey([endKey, input.chatId, anchor]),
        event: 'message.received', chatId: input.chatId,
        payload: { ...basePayload, phase: 'end' } satisfies MirrorInstruction,
      }, now);
      return true;
    }

    const sinceMirrored = now - active.lastMirroredAt;
    const moved = haversineMeters(
      { latitude: active.mirroredLatitude, longitude: active.mirroredLongitude },
      { latitude: live.latitude, longitude: live.longitude },
    );
    const mirrorWorthy = sinceMirrored >= LIVE_HEARTBEAT_MS
      || (sinceMirrored >= LIVE_MIN_INTERVAL_MS && moved >= LIVE_MIN_MOVE_M);
    store.upsertLiveSession({
      ...active, lastSequence: live.sequenceNumber,
      lastLatitude: live.latitude, lastLongitude: live.longitude,
      lastUpdateAt: input.updatedAt,
      ...(mirrorWorthy
        ? { mirroredLatitude: live.latitude, mirroredLongitude: live.longitude, lastMirroredAt: now }
        : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }, now);
    if (!mirrorWorthy) {
      store.recordAudit({ chatId: input.chatId, kind: 'live-location', origin: 'whatsapp', detail: 'coalesced:live_update' }, now);
      return true;
    }
    store.enqueueOutbox({
      idempotencyKey: stableKey([updateKey, input.chatId, anchor, String(live.sequenceNumber)]),
      event: 'message.received', chatId: input.chatId,
      payload: { ...basePayload, phase: 'update' } satisfies MirrorInstruction,
    }, now);
    return true;
  }

  /**
   * #504 live settlement sweep: shares whose window elapsed — or that
   * went silent past the inactivity bound without a final update —
   * settle with their last known position, so an agent never reads a
   * dead pin as live. Runs inside drain beside the snooze sweep.
   */
  protected sweepLiveSessions(now: number): void {
    const store = this.deps.store;
    for (const session of store.listExpirableLiveSessions(now, now - LIVE_INACTIVITY_END_MS)) {
      const expired = session.expiresAt !== undefined && session.expiresAt <= now;
      store.upsertLiveSession({ ...session, endedAt: now }, now);
      store.enqueueOutbox({
        idempotencyKey: stableKey([session.direction === 'outgoing' ? 'live.sent.end' : 'live.end', session.chatId, session.anchorWaMessageId]),
        event: 'message.received', chatId: session.chatId,
        payload: {
          kind: 'live-location', direction: session.direction, phase: 'end',
          waMessageId: session.anchorWaMessageId, sequenceNumber: session.lastSequence,
          latitude: session.lastLatitude, longitude: session.lastLongitude,
          startedAt: session.startedAt, updatedAt: session.lastUpdateAt, expired,
          ...(expired ? {} : { inactive: true }),
          ...(session.senderName ? { senderName: session.senderName } : {}),
        } satisfies MirrorInstruction,
      }, now);
    }
  }

  protected stageMediaBytes(
    input: { chatId: string; waMessageId: string; kind: string; mimeType: string; fileName: string; bytes: Uint8Array },
    now: number,
  ): boolean {
    const settings = this.settings();
    if (!settings.enabled || !settings.mediaMirror || !this.settingsComplete(settings)) return false;
    const chatKind = chatwootChatKind(input.chatId);
    if (!chatKind || !chatwootKindEnabled(settings, chatKind) || !STAGEABLE_MEDIA_KINDS.has(input.kind)) return false;
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_ATTACHMENT_BYTES) return false;
    return this.deps.store.stageMedia(input, now);
  }

  // --- Mirror enqueue (durable catalog sink) ---
}
