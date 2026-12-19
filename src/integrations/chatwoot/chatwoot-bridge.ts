import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { CatalogEnvelope } from '../../domain/event-catalog';
import type { SendIntentService } from '../../domain/send-intent-service';
import type { AgentMode } from '../../domain/types';
import { nextWebhookRetryDelayMs } from '../../crm/webhook-dispatcher';
import type { DnsLookup, GuardedSender } from '../../security/ssrf-guard';
import { hashChatId, logEvent } from '../../observability/safe-log';
import { ChatwootClient, type ChatwootResult } from './chatwoot-client';
import type { ChatwootDelivery, ChatwootHealth, ChatwootMapping, ChatwootStore } from './chatwoot-store';
import { parseChatwootWebhook, type ChatwootSettings } from './chatwoot-types';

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
}

export interface ChatwootWebhookResult {
  status: 200 | 400 | 401 | 413 | 503;
  outcome: 'sent' | 'duplicate' | 'ignored' | 'rejected' | 'failed' | 'disabled' | 'too_large';
  detail?: string;
}

type MirrorInstruction =
  | { kind: 'message'; direction: 'incoming' | 'outgoing'; text: string; waMessageId?: string }
  | { kind: 'status'; status: 'open' | 'resolved' }
  | { kind: 'ensure' };

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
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
    };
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
        store.enqueueOutbox({
          idempotencyKey: key, event: envelope.event, chatId,
          payload: { kind: 'message', direction: 'incoming', text: content, ...(messageId ? { waMessageId: messageId } : {}) } satisfies MirrorInstruction,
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
        store.enqueueOutbox({
          idempotencyKey: key, event: envelope.event, chatId,
          payload: { kind: 'message', direction: 'outgoing', text, ...(messageId ? { waMessageId: messageId } : {}) } satisfies MirrorInstruction,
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
      this.deps.onMirrorDead?.(delivery);
      logEvent('warn', 'chatwoot_mirror_dead', { chat: hashChatId(delivery.chatId), event: delivery.event });
      return 'dead';
    }
    const delay = nextWebhookRetryDelayMs(delivery.attemptCount, { retryAfterMs: failure.retryAfterMs, random });
    if (delay === undefined) {
      store.settleFailed(delivery.id, token, { state: 'dead', error: failure.error }, now);
      this.deps.onMirrorDead?.(delivery);
      logEvent('warn', 'chatwoot_mirror_dead', { chat: hashChatId(delivery.chatId), event: delivery.event });
      return 'dead';
    }
    store.settleFailed(delivery.id, token, { state: 'failed', nextAttemptAt: now + delay, error: failure.error }, now);
    return 'failed';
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
      const toggled = await client.toggleStatus(conversationId, status);
      if (!toggled.ok) return this.settleFailure(delivery, toggled, now, random);
      store.upsertMapping(delivery.chatId, { lastStatus: status }, now);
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
      mapping = store.upsertMapping(delivery.chatId, { lastStatus: 'open' }, now);
    }

    let created = await client.createMessage(conversationId, { content: text, messageType: direction, sourceId: waMessageId });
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
      created = await client.createMessage(freshConversation, { content: text, messageType: direction, sourceId: waMessageId });
    }
    if (!created.ok) return this.settleFailure(delivery, created, now, random);

    if (waMessageId) store.recordMessageMapping(waMessageId, created.data.id, delivery.chatId, 'mirror', now);
    if (created.data.senderId !== undefined) store.setBotSenderId(created.data.senderId, now);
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
    if (event.event !== 'message_created') return ignore(`event:${event.event}`);
    if (event.accountId !== undefined && event.accountId !== settings.accountId) return ignore('account_mismatch');
    if (event.inboxId !== undefined && event.inboxId !== settings.inboxId) return ignore('inbox_mismatch');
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
    if (!content) return ignore('empty_content');

    const delivery = this.deps.getDelivery();
    if (!delivery) {
      this.deps.store.settleInbound(record.id, 'failed', 'delivery_unavailable', now);
      return { status: 503, outcome: 'failed', detail: 'delivery_unavailable' };
    }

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
}
