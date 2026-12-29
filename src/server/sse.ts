import type { CatalogEventName } from '../domain/event-catalog';

/**
 * SSE carries two families: internal cockpit events (underscored names,
 * never sent to webhook endpoints) and #492 catalog events (dotted names,
 * broadcast with the same versioned envelope webhooks receive).
 */
export type SSEEventType =
  | CatalogEventName
  | 'state_change'
  | 'new_message'
  // #504: a live-location anchor pin moved; the cockpit replaces it by id.
  | 'message_updated'
  | 'message_status'
  | 'message_delivery_failed'
  | 'meta_phone_health_transition'
  | 'unsupported_content'
  | 'send_intent'
  | 'agent_thought'
  | 'new_draft'
  | 'draft_updated'
  | 'chat_updated'
  // #905: metadata-only internal-note change signal (never carries note text).
  | 'chat_note_updated'
  | 'contact_agreements_updated'
  | 'group_anti_forward_flag'
  | 'message_reaction'
  | 'inbound_archive_alert'
  | 'dossier_updated'
  | 'chat_deleted'
  | 'messages_cleared'
  | 'workspace_reset'
  | 'broadcast_updated'
  | 'broadcast_recipient_updated'
  | 'template_status_updated'
  | 'template_quality_updated'
  | 'retention_sweep'
  | 'mcp_updated'
  | 'webhook_queue_updated'
  | 'security_alert'
  | 'transport_alert'
  | 'proactive_updated'
  | 'agenda_updated'
  | 'assignment_settings_updated'
  | 'transport_alert_resolved'
  // #453: CRM webhook operator alerts reach the owner live, mirroring
  // transport_alert; internal cockpit events, never webhook payloads.
  | 'crm_webhook_alert'
  | 'crm_webhook_alert_resolved'
  | 'automation_standdown'
  // #504: a Chatwoot mirror delivery dead-lettered; the cockpit refreshes bridge health.
  | 'chatwoot_mirror_dead'
  // #500: call status transitions are internal cockpit events; the
  // catalog carries call.received (dotted) for integrators.
  | 'call_updated'
  // #495: sender edits/deletes correct the cockpit bubble in place; the
  // catalog carries message.edited / message.deleted (dotted).
  | 'message_edited'
  | 'message_deleted'
  // #624: a delivered agent reply's answered message was corrected; the
  // catalog carries reply.correction_flagged (dotted, ids only).
  | 'reply_correction'
  // #499: status post lifecycle for the cockpit; the catalog carries the
  // dotted status.* events for integrators.
  | 'status_post_updated'
  // #497: live poll tallies for the cockpit; the catalog carries
  // poll.voted/poll.closed (dotted) for integrators.
  | 'poll_updated'
  // #502: label sync state for the cockpit; label.* catalog events carry
  // the integrator-facing changes.
  | 'label_sync'
  // #900: WhatsApp Flow nfm_reply ingestion metadata (no raw form values).
  | 'meta_flow_submitted';

export interface SSEMessage {
  event: SSEEventType | SSEControlEventType;
  data: unknown;
  /** #213: resume cursor (`<epoch>:<seq>`); only broadcast events carry one. */
  id?: string;
}

/** #213: stream control events, never broadcast and never replayed. */
export type SSEControlEventType = 'connected' | 'resync_required';

export type SSEResyncReason = 'expired' | 'unknown_cursor' | 'malformed_cursor';

export type SSEDisconnectReason = 'overflow' | 'write_error' | 'closed';

export interface SSEStreamSubscriberOptions {
  /** Per-subscriber bound on queued-but-unwritten messages. */
  maxQueueSize?: number;
  /** Invoked when the broadcaster disconnects this subscriber. */
  onDisconnect?: (reason: SSEDisconnectReason) => void;
  /** #213: control messages queued ahead of any replay or live event. */
  prelude?: SSEMessage[];
  /**
   * #213: the client's `Last-Event-ID`. Events after it are replayed from the
   * ring buffer before live delivery; a cursor that fell out of the buffer,
   * belongs to another process, or does not parse yields `resync_required`.
   */
  lastEventId?: string;
}

interface StreamSubscriber {
  writer: (msg: SSEMessage) => Promise<void>;
  queue: SSEMessage[];
  draining: boolean;
  disconnected: boolean;
  maxQueueSize: number;
  onDisconnect?: (reason: SSEDisconnectReason) => void;
}

const DEFAULT_MAX_CLIENTS = 50;
const DEFAULT_MAX_QUEUED_PER_CLIENT = 256;
const DEFAULT_REPLAY_EVENTS = 512;
const DEFAULT_REPLAY_WINDOW_MS = 10 * 60_000;

interface ReplayEntry {
  seq: number;
  at: number;
  message: SSEMessage;
}

export class SSEBroadcaster {
  private subscribers: Set<(msg: SSEMessage) => void> = new Set();
  private streamSubscribers: Set<StreamSubscriber> = new Set();
  private readonly maxClients: number;
  private readonly maxQueuedPerClient: number;
  // #213: bounded replay ring for reconnecting streams.
  private readonly replay: ReplayEntry[] = [];
  private readonly replayEvents: number;
  private readonly replayWindowMs: number;
  private readonly now: () => number;
  private readonly epoch: string;
  private seq = 0;

  constructor(options: {
    maxClients?: number;
    maxQueuedPerClient?: number;
    replayEvents?: number;
    replayWindowMs?: number;
    now?: () => number;
    epoch?: string;
  } = {}) {
    this.maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
    this.maxQueuedPerClient = options.maxQueuedPerClient ?? DEFAULT_MAX_QUEUED_PER_CLIENT;
    this.replayEvents = Math.max(0, options.replayEvents ?? DEFAULT_REPLAY_EVENTS);
    this.replayWindowMs = options.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
    this.now = options.now ?? Date.now;
    // A cursor from a previous process can never be honored: its events are gone.
    this.epoch = options.epoch ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  /** The id the next broadcast will carry follows this one. */
  get lastEventId(): string {
    return `${this.epoch}:${this.seq}`;
  }

  private pruneReplay(): void {
    const cutoff = this.now() - this.replayWindowMs;
    while (this.replay.length > 0 && ((this.replay[0]?.at ?? 0) < cutoff || this.replay.length > this.replayEvents)) {
      this.replay.shift();
    }
  }

  /**
   * Messages a reconnecting client missed, or a resync signal when the gap
   * can no longer be filled. Never a partial replay presented as whole.
   */
  private resumeFrom(lastEventId: string | undefined): SSEMessage[] {
    if (lastEventId === undefined || lastEventId === '') return [];
    const match = /^([0-9a-z]{1,32}):(\d{1,15})$/.exec(lastEventId);
    if (!match) return [this.resync('malformed_cursor')];
    if (match[1] !== this.epoch) return [this.resync('unknown_cursor')];
    const after = Number(match[2]);
    if (after > this.seq) return [this.resync('unknown_cursor')];
    if (after === this.seq) return [];
    this.pruneReplay();
    const oldest = this.replay[0]?.seq;
    // The event right after the cursor must still be buffered.
    if (oldest === undefined || oldest > after + 1) return [this.resync('expired')];
    return this.replay.filter((entry) => entry.seq > after).map((entry) => entry.message);
  }

  private resync(reason: SSEResyncReason): SSEMessage {
    return { event: 'resync_required', data: { reason, lastEventId: this.lastEventId } };
  }

  /** Fire-and-forget subscription for internal (non-stream) consumers. */
  subscribe(callback: (msg: SSEMessage) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  /**
   * WA-019: bounded subscription for real SSE streams. Writes are serialized
   * and awaited per subscriber; pending messages are capped at maxQueueSize
   * and a subscriber that falls behind is disconnected (it reconnects and
   * resumes from its Last-Event-ID, or resyncs from the authoritative
   * snapshot when the gap is gone, #213). Returns null at capacity.
   */
  subscribeStream(
    writer: (msg: SSEMessage) => Promise<void>,
    options: SSEStreamSubscriberOptions = {}
  ): (() => void) | null {
    if (this.streamSubscribers.size >= this.maxClients) {
      return null;
    }
    // Built synchronously with the subscription, so no broadcast can slip
    // between the replayed gap and live delivery (no loss, no duplicate).
    const maxQueueSize = options.maxQueueSize ?? this.maxQueuedPerClient;
    let resumed = this.resumeFrom(options.lastEventId);
    // A gap larger than the client's queue would overflow at once: resync instead.
    if (resumed.length >= maxQueueSize) resumed = [this.resync('expired')];
    const initial = [...(options.prelude ?? []), ...resumed];
    const sub: StreamSubscriber = {
      writer,
      queue: initial,
      draining: false,
      disconnected: false,
      maxQueueSize,
      onDisconnect: options.onDisconnect
    };
    this.streamSubscribers.add(sub);
    if (sub.queue.length > 0) void this.drain(sub);
    return () => {
      this.removeStream(sub);
    };
  }

  get maxStreamClients(): number {
    return this.maxClients;
  }

  get streamClientCount(): number {
    return this.streamSubscribers.size;
  }

  broadcast(event: SSEEventType, data: unknown) {
    this.seq += 1;
    const payload: SSEMessage = { event, data, id: `${this.epoch}:${this.seq}` };
    if (this.replayEvents > 0) {
      this.replay.push({ seq: this.seq, at: this.now(), message: payload });
      this.pruneReplay();
    }
    // Internal consumers keep the plain envelope; the cursor is stream-only.
    const plain: SSEMessage = { event, data };
    for (const sub of this.subscribers) {
      try {
        sub(plain);
      } catch {
        this.subscribers.delete(sub);
      }
    }
    for (const sub of this.streamSubscribers) {
      if (sub.disconnected) continue;
      if (sub.queue.length >= sub.maxQueueSize) {
        this.disconnectStream(sub, 'overflow');
        continue;
      }
      sub.queue.push(payload);
      void this.drain(sub);
    }
  }

  private async drain(sub: StreamSubscriber): Promise<void> {
    if (sub.draining) return;
    sub.draining = true;
    try {
      while (sub.queue.length > 0 && !sub.disconnected) {
        const msg = sub.queue[0];
        if (!msg) break;
        try {
          await sub.writer(msg);
          sub.queue.shift();
        } catch {
          this.disconnectStream(sub, 'write_error');
          return;
        }
      }
    } finally {
      sub.draining = false;
    }
  }

  private removeStream(sub: StreamSubscriber): void {
    sub.disconnected = true;
    sub.queue.length = 0;
    this.streamSubscribers.delete(sub);
  }

  private disconnectStream(sub: StreamSubscriber, reason: SSEDisconnectReason): void {
    if (sub.disconnected) return;
    this.removeStream(sub);
    try {
      sub.onDisconnect?.(reason);
    } catch {
      // Disconnect hooks must never break broadcast for other clients.
    }
  }

  get clientCount(): number {
    return this.subscribers.size + this.streamSubscribers.size;
  }

  close(): void {
    this.subscribers.clear();
    // disconnectStream mutates the set; drain via the first element.
    let sub = this.streamSubscribers.values().next().value;
    while (sub) {
      this.disconnectStream(sub, 'closed');
      sub = this.streamSubscribers.values().next().value;
    }
  }
}

export { SSEBroadcaster as SSEManager };

