import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { CatalogEnvelope } from '../../domain/event-catalog';
import type { SendIntentService } from '../../domain/send-intent-service';
import type { AgentMode } from '../../domain/types';
import { nextWebhookRetryDelayMs } from '../../crm/webhook-dispatcher';
import type { DnsLookup, GuardedSender } from '../../security/ssrf-guard';
import { hashChatId, logEvent } from '../../observability/safe-log';
import { ChatwootClient, MAX_ATTACHMENT_BYTES, type ChatwootResult } from './chatwoot-client';
import type { ChatwootDelivery, ChatwootHealth, ChatwootMapping, ChatwootStore, ChatwootSyncCounts } from './chatwoot-store';
import { normalizeLabelSet, parseChatwootWebhook, type ChatwootAttachment, type ChatwootSettings, type ChatwootWebhookEvent } from './chatwoot-types';
import { decodeImageBase64, fetchGuardedImage } from '../../agent/media-bounds';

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

const DIRECT_CHAT = /^\d{5,20}@s\.whatsapp\.net$/;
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
  | { kind: 'message'; direction: 'incoming' | 'outgoing'; text: string; waMessageId?: string; attachment?: MirrorAttachment }
  | { kind: 'status'; status: 'open' | 'resolved' }
  | { kind: 'labels' }
  | { kind: 'assignment'; assignee: string | null }
  | { kind: 'ensure' };

const STAGEABLE_MEDIA_KINDS = new Set(['image', 'audio', 'video', 'document']);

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
    const settings = this.settings();
    if (!settings.enabled || !settings.mediaMirror || !this.settingsComplete(settings)) return false;
    if (!DIRECT_CHAT.test(input.chatId) || !STAGEABLE_MEDIA_KINDS.has(input.kind)) return false;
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
    if (!chatId || !DIRECT_CHAT.test(chatId)) return;
    const store = this.deps.store;

    switch (envelope.event) {
      case 'message.received': {
        const messageId = str(data.messageId);
        const text = str(data.text);
        const messageType = str(data.messageType) ?? 'text';
        const content = text ?? `[${messageType} message received on WhatsApp]`;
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
      case 'message.sent': {
        const sourceId = str(data.sourceId);
        // Loop prevention at the source: sends that originated in
        // Chatwoot (reply-back) never mirror back into Chatwoot.
        if (sourceId?.startsWith('chatwoot:')) return;
        const messageId = str(data.messageId);
        if (messageId && store.findByWaMessageId(messageId)) return;
        const text = str(data.text) ?? '[attachment sent on WhatsApp]';
        const key = stableKey(['message.sent', chatId, messageId ?? hashText(`${sourceId ?? ''}:${envelope.occurredAt}:${text}`)]);
        const mediaUrl = str(data.mediaUrl);
        const attachment: MirrorAttachment | undefined = settings.mediaMirror && str(data.actionKind) === 'image' && mediaUrl
          ? { mediaKind: 'image', mediaUrl }
          : undefined;
        store.enqueueOutbox({
          idempotencyKey: key, event: envelope.event, chatId,
          payload: {
            kind: 'message', direction: 'outgoing', text,
            ...(messageId ? { waMessageId: messageId } : {}),
            ...(attachment ? { attachment } : {}),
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
        const status = str(data.status) === 'resolved' ? 'resolved' : 'open';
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
    let mapping = store.getMapping(chatId);
    if (!mapping?.contactId) {
      const digits = digitsOf(chatId);
      const search = await client.searchContacts(digits);
      if (!search.ok) return { ok: false, result: search };
      const found = search.data.find((c) => c.identifier === chatId || (c.phoneNumber ?? '').replace(/\D/g, '') === digits);
      if (found) {
        mapping = store.upsertMapping(chatId, { contactId: found.id }, now);
      } else {
        const name = this.deps.contactName(chatId)?.trim() || `+${digits}`;
        const created = await client.createContact({ name, phoneNumber: `+${digits}`, identifier: chatId, inboxId: settings.inboxId });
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
        mapping = store.upsertMapping(chatId, { conversationId: found.id, lastStatus: found.status === 'resolved' ? 'resolved' : 'open' }, now);
      } else {
        const created = await client.createConversation({ inboxId: settings.inboxId, contactId, sourceId: chatId });
        if (!created.ok) return { ok: false, result: created };
        mapping = store.upsertMapping(chatId, { conversationId: created.data.id, lastStatus: 'open' }, now);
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

    if (kind === 'message') {
      const waMessageId = str(payload.waMessageId);
      // Delivery-time dedupe: covers the reply-back race where the
      // mapping lands between enqueue and drain.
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
      const status = payload.status === 'resolved' ? 'resolved' : 'open';
      // Loop prevention: an inbound apply already recorded this status.
      if (mapping.lastStatus === status) {
        store.settleDelivered(delivery.id, token, now);
        return 'delivered';
      }
      const toggled = await client.toggleStatus(conversationId, status);
      if (!toggled.ok) return this.settleFailure(delivery, toggled, now, random);
      store.upsertMapping(delivery.chatId, { lastStatus: status, statusOrigin: 'whatsapp' }, now);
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

    if (kind !== 'message') {
      return this.settleFailure(delivery, { ok: false, error: `Unknown mirror instruction: ${String(kind)}`, failureClass: 'permanent' }, now, random);
    }

    const direction = payload.direction === 'outgoing' ? 'outgoing' : 'incoming';
    const text = str(payload.text) ?? '';
    const waMessageId = str(payload.waMessageId);

    if (direction === 'incoming' && mapping.lastStatus === 'resolved') {
      const reopened = await client.toggleStatus(conversationId, 'open');
      if (!reopened.ok) return this.settleFailure(delivery, reopened, now, random);
      mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open', statusOrigin: 'whatsapp' }, now);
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
      if (direction === 'incoming' && waMessageId) {
        const staged = store.getStagedMedia(waMessageId);
        if (staged) {
          upload = { bytes: staged.bytes, fileName: staged.fileName, mimeType: staged.mimeType };
          stagedId = staged.id;
        }
      } else if (direction === 'outgoing') {
        const mediaUrl = str(attachment.mediaUrl);
        if (mediaUrl) {
          try {
            const fetched = await (this.deps.fetchOutboundImage ?? fetchGuardedImage)(mediaUrl);
            upload = { bytes: fetched.bytes, fileName: 'image', mimeType: fetched.mimetype };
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
    if (!result.data.some((inbox) => inbox.id === settings.inboxId)) {
      const error = `Inbox ${settings.inboxId} was not found in Chatwoot account ${settings.accountId}`;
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
    if (event.inboxId !== undefined && event.inboxId !== settings.inboxId) return ignore('inbox_mismatch');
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

    const content = event.content?.trim() ?? '';
    const attachments = settings.mediaMirror ? event.attachments.slice(0, 4) : [];
    if (!content && attachments.length === 0) return ignore('empty_content');

    const delivery = this.deps.getDelivery();
    if (!delivery) {
      this.deps.store.settleInbound(record.id, 'failed', 'delivery_unavailable', now);
      return { status: 503, outcome: 'failed', detail: 'delivery_unavailable' };
    }

    // #504 depth: attachment reply-back. Images download under guard and
    // send as bytes-carrying image intents (the ledger validates and
    // sniffs them again); kinds with no WhatsApp send surface on main
    // (document/voice/video — #584's surfaces) never fake delivery: the
    // text still goes, the agent gets a private note, and the audit
    // names the gap.
    const client = this.client(settings);
    const sentWaIds: string[] = [];
    const unsupportedKinds: string[] = [];
    let attachmentBlocked = false;
    let captionUsed = false;
    for (const [index, attachment] of attachments.entries()) {
      const outcome = await this.deliverAttachment(delivery, client, mapping, event, attachment, index, content, captionUsed, now);
      if (outcome.kind === 'sent') {
        sentWaIds.push(outcome.waMessageId);
        captionUsed = true;
      } else if (outcome.kind === 'unsupported') {
        unsupportedKinds.push(outcome.mediaKind);
      } else if (outcome.kind === 'blocked') {
        attachmentBlocked = true;
      } else {
        const detail = `attachment_send_failed:${outcome.detail}`;
        this.deps.store.settleInbound(record.id, 'failed', detail, now);
        return { status: 200, outcome: 'failed', detail };
      }
    }

    if (unsupportedKinds.length > 0 && client) {
      const note = await client.createMessage(event.conversationId, {
        content: `WhatsApp bridge: an attachment (${[...new Set(unsupportedKinds)].join(', ')}) could not be delivered to WhatsApp — this bridge sends text and images; document/voice/video sends are tracked in #504/#584. The text part of the message was delivered.`,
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
   * #504 depth: one Chatwoot attachment toward WhatsApp. Only images have
   * a send surface on main; the bytes are downloaded under the SSRF guard
   * (webhook URLs are untrusted), sniffed, and sent as a bytes-carrying
   * image intent so the ledger re-validates them at dispatch.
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
    | { kind: 'sent'; waMessageId: string }
    | { kind: 'unsupported'; mediaKind: string }
    | { kind: 'blocked' }
    | { kind: 'failed'; detail: string }
  > {
    const store = this.deps.store;
    const mediaKind = attachment.fileType ?? 'file';
    if (mediaKind !== 'image') {
      store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: `unsupported:${mediaKind}` }, now);
      return { kind: 'unsupported', mediaKind };
    }
    if (!client || !attachment.dataUrl) {
      store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: 'blocked:no_download_url' }, now);
      return { kind: 'blocked' };
    }
    if (attachment.fileSize !== undefined && attachment.fileSize > MAX_ATTACHMENT_BYTES) {
      store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: 'blocked:oversized' }, now);
      return { kind: 'blocked' };
    }
    const downloaded = await client.downloadAttachment(attachment.dataUrl);
    if (!downloaded.ok) {
      const blocked = downloaded.failureClass === 'permanent';
      store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: blocked ? 'blocked:download_refused' : 'failed:download' }, now);
      return blocked ? { kind: 'blocked' } : { kind: 'failed', detail: 'download' };
    }
    const imageBase64 = downloaded.data.bytes.toString('base64');
    if (!decodeImageBase64(imageBase64)) {
      store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: 'blocked:not_an_image' }, now);
      return { kind: 'blocked' };
    }
    let result;
    try {
      result = await delivery.sendImage({
        sourceKind: 'ui',
        sourceId: `chatwoot:${event.conversationId}:${event.messageId}:att${index}`,
        sourceRevision: 1,
        actionKind: 'image',
        chatId: mapping.chatId,
        text: captionUsed ? '' : caption.slice(0, 1024),
        imageBase64,
        policyRevision: 1,
      });
    } catch (error) {
      return { kind: 'failed', detail: error instanceof Error ? error.message : 'send_error' };
    }
    if (!SENT_STATES.has(result.intent.state)) return { kind: 'failed', detail: `send_not_accepted:${result.intent.state}` };
    const waMessageId = result.intent.nativeMessageId ?? result.message?.id;
    if (!waMessageId) return { kind: 'failed', detail: 'missing_message_id' };
    store.recordAudit({ chatId: mapping.chatId, kind: 'media', origin: 'chatwoot', detail: 'mirrored:image' }, now);
    return { kind: 'sent', waMessageId };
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
    const chatId = mapping.chatId;
    const applied: string[] = [];

    // Status: Chatwoot snoozed parks the conversation — locally that is
    // pending (snooze timing itself is not modeled; named exclusion).
    if (settings.statusSync && event.conversationStatus !== undefined && this.deps.setConversationStatus) {
      const target = event.conversationStatus === 'resolved' ? 'resolved'
        : event.conversationStatus === 'pending' || event.conversationStatus === 'snoozed' ? 'pending'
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
          store.upsertMapping(chatId, { lastStatus: target, statusOrigin: 'chatwoot' }, now);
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
