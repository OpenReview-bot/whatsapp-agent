import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { CatalogEnvelope } from '../../domain/event-catalog';
import type { SendIntentService } from '../../domain/send-intent-service';
import type { AgentMode } from '../../domain/types';
import { nextWebhookRetryDelayMs } from '../../crm/webhook-dispatcher';
import type { DnsLookup, GuardedSender } from '../../security/ssrf-guard';
import { hashChatId, logEvent } from '../../observability/safe-log';
import { ChatwootClient, MAX_ATTACHMENT_BYTES, type ChatwootResult } from './chatwoot-client';
import type { ChatwootDelivery, ChatwootHealth, ChatwootMapping, ChatwootStore, ChatwootSyncCounts } from './chatwoot-store';
import {
  chatwootChatKind, chatwootKindEnabled, normalizeLabelSet, parseChatwootWebhook, resolveChatwootInbox,
  type ChatwootAttachment, type ChatwootSettings, type ChatwootWebhookEvent,
} from './chatwoot-types';
import { decodeImageBase64, decodeStickerBase64, fetchGuardedImage } from '../../agent/media-bounds';
import {
  buildVCard, haversineMeters, validateContactCardPayload, validateLiveLocationUpdate, validateLocationPayload,
  type ContactCardPayload, type LiveLocationUpdate, type LocationPayload,
} from '../../domain/location-contact-message';
import type { MediaDescriptor } from '../../media/media-store';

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

const MAX_WEBHOOK_BODY_BYTES = 262_144;
const SIGNATURE_FRESHNESS_SECONDS = 300;
const SENT_STATES = new Set(['accepted', 'delivered', 'read']);

export interface ChatwootBridgeDeps {
  store: ChatwootStore;
  apiToken?: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  senderImpl?: GuardedSender;
  lookupImpl?: DnsLookup;
  contactName: (chatId: string) => string | undefined;
  getDelivery: () => SendIntentService | undefined;
  setChatMode: (chatId: string, mode: AgentMode) => void;
  expireHeldDrafts: (chatId: string) => string[];
  onMirrorDead?: (delivery: ChatwootDelivery) => void;
  /** #504 depth: CRM tag surface for labels sync. Absent = labels sync inert. */
  getContactTags?: (chatId: string) => string[];
  setContactTags?: (chatId: string, names: string[]) => void;
  /** #504 depth: #419 lifecycle surface for assignment/status sync (actor 'helpdesk'). */
  assignConversation?: (chatId: string, assignee: string | null, actor: 'helpdesk') => { ok: boolean; changed?: boolean };
  setConversationStatus?: (chatId: string, status: 'open' | 'pending' | 'resolved', actor: 'helpdesk') => { ok: boolean; changed?: boolean; reason?: string };
  /** #504 depth: outbound image fetch for URL-carried sends (default: guarded fetch + sniff). */
  fetchOutboundImage?: (mediaUrl: string) => Promise<{ bytes: Buffer; mimetype: string }>;
  /**
   * #504 final: admit downloaded Chatwoot attachment bytes into the
   * allowlisted media store (#584) so document/voice/video reply-back
   * rides the same ledger guards as every media send. Throws a typed
   * refusal ({ code }) for unsupported content.
   */
  admitReplyMedia?: (input: { fileName: string; bytes: Uint8Array; forVoice: boolean }) => Promise<MediaDescriptor>;
}

export interface ChatwootDrainSummary {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  expired: number;
  skipped?: 'disabled' | 'not_configured' | 'paused';
}

export interface ChatwootStatus {
  enabled: boolean;
  configured: boolean;
  tokenPresent: boolean;
  webhookSecretPresent: boolean;
  replyBackEnabled: boolean;
  pausedReason?: string;
  lastError?: string;
  lastSyncAt?: number;
  botSenderId?: number;
  settings: ChatwootSettings;
  health: ChatwootHealth;
  /** #504 depth: lifetime sync counters from the audit trail. */
  sync: ChatwootSyncCounts;
}

export interface ChatwootWebhookResult {
  status: 200 | 400 | 401 | 413 | 503;
  outcome: 'sent' | 'synced' | 'duplicate' | 'ignored' | 'rejected' | 'failed' | 'disabled' | 'too_large';
  detail?: string;
}

interface MirrorAttachment {
  mediaKind: string;
  mimeType?: string;
  fileName?: string;
  /** Outbound image sends: the public URL the send pipeline fetched from. */
  mediaUrl?: string;
}

type MirrorInstruction =
  | { kind: 'message'; direction: 'incoming' | 'outgoing'; text: string; waMessageId?: string; attachment?: MirrorAttachment; template?: boolean }
  | { kind: 'reaction'; direction: 'incoming' | 'outgoing'; emoji: string; removed?: boolean; waMessageId?: string; targetWaMessageId?: string; senderName?: string }
  | { kind: 'location'; direction: 'incoming' | 'outgoing'; waMessageId?: string; latitude?: number; longitude?: number; name?: string; address?: string; hasName?: boolean; hasAddress?: boolean; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'contact-card'; direction: 'incoming'; waMessageId?: string; cards?: ContactCardPayload[]; droppedCount?: number; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'live-location'; direction: 'incoming' | 'outgoing'; phase: 'start' | 'update' | 'end'; waMessageId?: string; sequenceNumber?: number; latitude?: number; longitude?: number; caption?: string; accuracyInMeters?: number; speedInMps?: number; durationSeconds?: number; startedAt?: number; updatedAt?: number; expired?: boolean; inactive?: boolean; text?: string; invalid?: boolean; senderName?: string }
  | { kind: 'status'; status: 'open' | 'resolved' | 'pending' }
  | { kind: 'labels' }
  | { kind: 'assignment'; assignee: string | null }
  | { kind: 'ensure' };

/** #504 live mirroring bounds: updates mirror at most once a minute... */
const LIVE_MIN_INTERVAL_MS = 60_000;
/** ...when the pin moved at least this far from the last mirrored one... */
const LIVE_MIN_MOVE_M = 25;
/** ...or as a heartbeat once this long passed without a mirrored update. */
const LIVE_HEARTBEAT_MS = 300_000;
/** A share silent this long settles as ended (lost final update). */
const LIVE_INACTIVITY_END_MS = 1_800_000;

const STAGEABLE_MEDIA_KINDS = new Set(['image', 'audio', 'video', 'document', 'voice', 'sticker']);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isRecordPayload(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digitsOf(chatId: string): string {
  return chatId.replace(/@s\.whatsapp\.net$/, '');
}

function stableKey(parts: string[]): string {
  return parts.join(':');
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * The admission file name for a Chatwoot attachment: the reported name
 * or the download URL's basename, reduced to one safe segment. Content
 * sniffing decides the real type; the name only disambiguates
 * containers (zip-family documents, m4a audio).
 */
function attachmentFileName(attachment: ChatwootAttachment, mediaKind: string): string {
  const fromUrl = (() => {
    try {
      const path = new URL(attachment.dataUrl ?? '').pathname;
      return decodeURIComponent(path.split('/').at(-1) ?? '');
    } catch {
      return '';
    }
  })();
  const raw = attachment.fileName ?? fromUrl;
  const safe = raw.replace(/[^\w.\- ]/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (safe && safe.includes('.')) return safe;
  const fallback = mediaKind === 'audio' ? 'voice-note.ogg' : mediaKind === 'video' ? 'video.mp4' : 'attachment.bin';
  return safe ? `${safe}${fallback.slice(fallback.lastIndexOf('.'))}` : fallback;
}

/** Structured agent-facing lines for one validated contact card. */
function contactCardLines(card: ContactCardPayload, index: number, total: number): string[] {
  const lines = [total > 1 ? `Contact card ${index + 1} of ${total}: ${card.displayName}` : `Contact card: ${card.displayName}`];
  for (const phone of card.phones) {
    lines.push(phone.type ? `Phone (${phone.type}): ${phone.phone}` : `Phone: ${phone.phone}`);
  }
  if (card.organization) lines.push(`Organization: ${card.organization}`);
  if (card.title) lines.push(`Title: ${card.title}`);
  for (const email of card.emails ?? []) lines.push(`Email: ${email}`);
  if (card.url) lines.push(`Website: ${card.url}`);
  if (card.address) {
    const parts = [card.address.street, card.address.city, card.address.region, card.address.postalCode, card.address.country]
      .filter((part): part is string => Boolean(part));
    if (parts.length > 0) lines.push(`Address: ${parts.join(', ')}`);
  }
  return lines;
}

/** Honest position age for live mirrors: how old the pin is at delivery. */
function liveAgeLabel(ageMs: number): string {
  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m ago` : `${hours}h ago`;
}

/** Sharing-window label for live starts (900 → "15 min", 28800 → "8 h"). */
function liveDurationLabel(durationSeconds: number): string {
  if (durationSeconds < 3600) return `${Math.max(1, Math.round(durationSeconds / 60))} min`;
  const hours = durationSeconds / 3600;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

/** The inbox a chat's conversation belongs to: recorded custody wins. */
function mappingInbox(
  mapping: ChatwootMapping | undefined,
  settings: ChatwootSettings,
  chatId: string,
  tags: readonly string[],
): number {
  return mapping?.inboxId ?? resolveChatwootInbox(settings, { chatId, tags });
}

export class ChatwootBridge {
  constructor(private readonly deps: ChatwootBridgeDeps) {}

  private settings(): ChatwootSettings {
    return this.deps.store.getSettings();
  }

  private settingsComplete(settings: ChatwootSettings): boolean {
    return settings.baseUrl.length > 0 && settings.accountId >= 1 && settings.inboxId >= 1;
  }

  private client(settings: ChatwootSettings): ChatwootClient | null {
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

  private stageLiveUpdate(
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
  private sweepLiveSessions(now: number): void {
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

  private stageMediaBytes(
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

  private async ensureMapping(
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

  private settleFailure(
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
  private dropStagedFor(delivery: ChatwootDelivery): void {
    const waMessageId = str(delivery.payload.waMessageId);
    if (!waMessageId) return;
    const staged = this.deps.store.getStagedMedia(waMessageId);
    if (staged) this.deps.store.deleteStagedMedia(staged.id);
  }

  private async deliver(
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
  private async sweepSnoozes(client: ChatwootClient, settings: ChatwootSettings, now: number): Promise<void> {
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
