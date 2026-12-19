import { randomUUID } from 'node:crypto';
import { isAudienceFilter, type BroadcastStore } from '../domain/broadcast-store';
import type { BroadcastAudienceFilter, EligibleContact } from '../domain/broadcast-types';
import type { CatalogEmission } from '../domain/event-catalog';
import type { SendIntent, SendIntentInput, SendLedger } from '../domain/send-ledger';
import type { SendResult, StatusAudienceResolution } from '../domain/send-intent-service';

export type { StatusAudienceResolution };
import {
  STATUS_VISIBILITY_MS,
  type StatusPost,
  type StatusPostInput,
  type StatusPostStats,
  type StatusPostView,
  type StatusStore,
} from '../domain/status-store';
import { describeError, logEvent } from '../observability/safe-log';

/**
 * #499: WhatsApp Status posting service. Owns the post lifecycle above the
 * store: creation/scheduling, the 30s tick (restart recovery, ledger
 * reconciliation, 24h expiry sweep, due dispatch under a min-interval),
 * audience resolution at network time, receipt intake, and stats.
 *
 * The send itself rides the SendLedger like every outbound message
 * (FL-064): one `status` intent per post revision, chatId
 * `status@broadcast`. The ledger claim lease + network fence make a
 * restart mid-dispatch resolve to exactly one outcome — accepted,
 * provably-not-sent, or uncertain held for the operator — never a silent
 * duplicate post. Audience, claim gate, and budget are re-checked inside
 * the ledger dispatch branch at network time (see SendIntentService),
 * through the `resolveAudience` seam wired back into this service.
 */

export const STATUS_BROADCAST_JID = 'status@broadcast';
export const STATUS_DEFAULT_MIN_INTERVAL_MS = 60_000;
/** WhatsApp status audiences are contact lists; cap one post's segment. */
export const STATUS_AUDIENCE_LIMIT = 500;

export interface StatusReceipt {
  messageId: string;
  viewerJid: string;
  kind: 'delivered' | 'viewed';
  at: number;
}

export interface StatusServiceDeps {
  store: StatusStore;
  broadcastStore: Pick<BroadcastStore, 'findEligibleAudience'>;
  ledger: Pick<SendLedger, 'getIntent' | 'getBySource' | 'getEvents' | 'recoverInterrupted'>;
  delivery: {
    sendStatus: (input: SendIntentInput, onIntentCreated?: (intent: SendIntent) => void) => Promise<SendResult>;
    dispatch: (id: string, now?: number) => Promise<SendResult>;
  };
  /** Transport delete for a live post; absent where the transport cannot delete. */
  deleteStatus?: (nativeMessageId: string) => Promise<void>;
  /** Capability truth for this runtime (Baileys yes, Meta Cloud no). */
  statusSupported: () => boolean;
  emitCatalog: (emission: CatalogEmission) => void;
  publish?: (event: 'status_post_updated', data: unknown) => void;
  policyRevision: () => number;
  minIntervalMs?: number;
  now?: () => number;
}

export interface StatusAudiencePreview {
  count: number;
  contacts: EligibleContact[];
}

export class StatusService {
  private readonly workerId = randomUUID();
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: StatusServiceDeps) {
    this.minIntervalMs = Math.max(0, deps.minIntervalMs ?? STATUS_DEFAULT_MIN_INTERVAL_MS);
    this.now = deps.now ?? Date.now;
  }

  private emit(event: CatalogEmission['event'], data: Record<string, unknown>): void {
    try {
      this.deps.emitCatalog({ event, data });
    } catch (err) {
      logEvent('warn', 'catalog_event_emit_failed', { event, error: describeError(err) });
    }
  }

  private publish(post: StatusPost): void {
    this.deps.publish?.('status_post_updated', { post });
  }

  private requireSupported(): void {
    if (!this.deps.statusSupported()) {
      throw new Error('Status posting is not supported on this transport: the Meta Cloud API has no Status endpoint');
    }
  }

  async createPost(input: StatusPostInput): Promise<StatusPost> {
    this.requireSupported();
    const post = this.deps.store.create(input, this.now());
    this.emit('status.scheduled', {
      postId: post.id, kind: post.kind, scheduledAt: post.scheduledAt,
    });
    this.publish(post);
    if (post.scheduledAt <= this.now()) await this.tick();
    return this.deps.store.get(post.id) ?? post;
  }

  getPost(id: string): StatusPost | undefined {
    return this.deps.store.get(id);
  }

  listPosts(limit = 50): StatusPost[] {
    return this.deps.store.list(limit);
  }

  stats(id: string): StatusPostStats {
    return this.deps.store.stats(id);
  }

  listViews(id: string, limit = 200): StatusPostView[] {
    return this.deps.store.listViews(id, limit);
  }

  /**
   * Segment preview with the same rules dispatch applies: opt-outs always
   * excluded (a status audience can never re-include them), capped at the
   * status audience limit.
   */
  previewAudience(filter: BroadcastAudienceFilter = {}): StatusAudiencePreview {
    if (!isAudienceFilter(filter)) throw new Error('Invalid status post audience filter');
    const contacts = this.deps.broadcastStore.findEligibleAudience(
      { ...filter, excludeOptedOut: true, limit: Math.min(filter.limit ?? STATUS_AUDIENCE_LIMIT, STATUS_AUDIENCE_LIMIT) },
      this.now(),
    );
    return { count: contacts.length, contacts };
  }

  /**
   * Network-time audience resolution for the ledger's status branch. The
   * segment is re-evaluated fresh on every dispatch attempt, so a contact
   * who opted out after scheduling is excluded, and an empty or invalid
   * segment fails closed instead of posting to nobody (or everybody).
   */
  resolveAudience(postId: string): StatusAudienceResolution {
    const post = this.deps.store.get(postId);
    if (!post) return { ok: false, reason: 'status_post_missing' };
    if (post.status !== 'posting') return { ok: false, reason: 'status_post_not_dispatching' };
    let contacts: EligibleContact[];
    try {
      contacts = this.deps.broadcastStore.findEligibleAudience(
        {
          ...post.audienceFilter,
          excludeOptedOut: true,
          limit: Math.min(post.audienceFilter.limit ?? STATUS_AUDIENCE_LIMIT, STATUS_AUDIENCE_LIMIT),
        },
        this.now(),
      );
    } catch {
      return { ok: false, reason: 'invalid_segment' };
    }
    const jids = contacts.map((contact) => contact.chatId).filter((jid) => jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'));
    if (jids.length === 0) return { ok: false, reason: 'empty_audience' };
    return { ok: true, jids };
  }

  cancelPost(id: string): StatusPost {
    const post = this.deps.store.cancel(id, this.now());
    if (!post) throw new Error(`Status post ${id} cannot be cancelled from its current state`);
    this.publish(post);
    return post;
  }

  async reschedulePost(id: string, scheduledAt: number): Promise<StatusPost> {
    const post = this.deps.store.reschedule(id, scheduledAt, this.now());
    if (!post) throw new Error(`Status post ${id} cannot be rescheduled from its current state`);
    this.emit('status.scheduled', { postId: post.id, kind: post.kind, scheduledAt: post.scheduledAt });
    this.publish(post);
    if (post.scheduledAt <= this.now()) await this.tick();
    return this.deps.store.get(id) ?? post;
  }

  async repostUncertain(id: string, scheduledAt = this.now()): Promise<StatusPost> {
    this.requireSupported();
    const post = this.deps.store.repostUncertain(id, scheduledAt, this.now());
    if (!post) throw new Error(`Status post ${id} is not uncertain`);
    this.emit('status.scheduled', { postId: post.id, kind: post.kind, scheduledAt: post.scheduledAt });
    this.publish(post);
    if (post.scheduledAt <= this.now()) await this.tick();
    return this.deps.store.get(id) ?? post;
  }

  async deletePost(id: string): Promise<StatusPost> {
    const current = this.deps.store.get(id);
    if (!current) throw new Error(`Status post ${id} not found`);
    if (current.status === 'scheduled') return this.cancelPost(id);
    if (current.status !== 'posted' && current.status !== 'expired') {
      throw new Error(`Status post ${id} cannot be deleted from state ${current.status}`);
    }
    if (!this.deps.deleteStatus || !current.nativeMessageId) {
      throw new Error('Status delete is not available on this transport');
    }
    // Transport first: a failed delete leaves the post honestly `posted`.
    await this.deps.deleteStatus(current.nativeMessageId);
    const deleted = this.deps.store.markDeleted(id, this.now());
    if (!deleted) throw new Error(`Status post ${id} changed state during delete`);
    this.emit('status.deleted', { postId: deleted.id, kind: deleted.kind });
    this.publish(deleted);
    return deleted;
  }

  onStatusReceipt(receipt: StatusReceipt): void {
    const post = this.deps.store.recordReceipt(receipt.messageId, receipt.viewerJid, receipt.kind, receipt.at);
    if (post) this.publish(post);
  }

  private intentFor(post: StatusPost): SendIntent | undefined {
    if (post.intentId) {
      const byId = this.deps.ledger.getIntent(post.intentId);
      if (byId) return byId;
    }
    return this.deps.ledger.getBySource({
      sourceKind: post.createdBy === 'agent' ? 'mcp' : 'ui',
      sourceId: post.id,
      sourceRevision: post.revision,
      actionKind: 'status',
    });
  }

  private failureReasonOf(intent: SendIntent): string {
    return this.deps.ledger.getEvents(intent.id).at(-1)?.reason ?? 'send_failed';
  }

  /** Fold a finished ledger intent back into the post row. Returns true when terminal. */
  private reconcileIntent(post: StatusPost, intent: SendIntent, audienceCount?: number): boolean {
    const now = this.now();
    if (intent.state === 'accepted' || intent.state === 'delivered' || intent.state === 'read') {
      const count = audienceCount ?? this.recoveredAudienceCount(post);
      const posted = this.deps.store.markPosted(post.id, intent.nativeMessageId ?? '', count, now);
      if (posted) {
        this.emit('status.posted', {
          postId: posted.id, kind: posted.kind, audienceCount: count,
          expiresAt: now + STATUS_VISIBILITY_MS,
        });
        this.publish(posted);
      }
      return true;
    }
    if (intent.state === 'failed' || intent.state === 'superseded') {
      const reason = this.failureReasonOf(intent);
      const failed = this.deps.store.markFailed(post.id, reason, now);
      if (failed) {
        this.emit('status.failed', { postId: failed.id, kind: failed.kind, reason });
        this.publish(failed);
      }
      return true;
    }
    if (intent.state === 'uncertain') {
      const held = this.deps.store.markUncertain(post.id, 'ambiguous_transport_failure', now);
      if (held) this.publish(held);
      return true;
    }
    return false;
  }

  /**
   * Crash-after-accept recovery: the audience the branch resolved is gone,
   * so re-resolve the segment for the count. Best-effort bookkeeping only —
   * the post already landed; per-viewer receipts stay exact.
   */
  private recoveredAudienceCount(post: StatusPost): number {
    try {
      return this.deps.broadcastStore.findEligibleAudience(
        { ...post.audienceFilter, excludeOptedOut: true, limit: STATUS_AUDIENCE_LIMIT },
        this.now(),
      ).length;
    } catch {
      return 0;
    }
  }

  private async dispatchPost(post: StatusPost): Promise<void> {
    const claimed = this.deps.store.claim(post.id, this.workerId, this.now());
    if (!claimed) return;
    const input: SendIntentInput = {
      sourceKind: claimed.createdBy === 'agent' ? 'mcp' : 'ui',
      sourceId: claimed.id,
      sourceRevision: claimed.revision,
      actionKind: 'status',
      chatId: STATUS_BROADCAST_JID,
      text: claimed.text,
      policyRevision: this.deps.policyRevision(),
      status: {
        kind: claimed.kind,
        ...(claimed.mediaUrl !== undefined ? { mediaUrl: claimed.mediaUrl } : {}),
        ...(claimed.backgroundColor !== undefined ? { backgroundColor: claimed.backgroundColor } : {}),
        ...(claimed.font !== undefined ? { font: claimed.font } : {}),
      },
    };
    let result: SendResult;
    try {
      result = await this.deps.delivery.sendStatus(input, (intent) => {
        this.deps.store.markDispatchStarted(claimed.id, intent.id, this.now());
      });
    } catch (err) {
      // The ledger could not persist an outcome after a possible network
      // call; hold for the operator rather than risking a duplicate.
      logEvent('warn', 'status_dispatch_failed', { error: describeError(err) });
      const held = this.deps.store.markUncertain(claimed.id, 'dispatch_outcome_unknown', this.now());
      if (held) this.publish(held);
      return;
    }
    const fresh = this.deps.store.get(claimed.id) ?? claimed;
    this.reconcileIntent(fresh, result.intent, result.statusAudienceCount);
  }

  /**
   * One scheduler pass: ledger + store restart recovery, reconciliation of
   * in-flight posts, the 24h expiry sweep, then due dispatch honoring the
   * min-interval between posts. Safe to call on a 30s timer and after
   * every operator action that makes a post due.
   */
  async tick(): Promise<void> {
    const now = this.now();
    this.deps.ledger.recoverInterrupted(now);

    for (const post of this.deps.store.posting()) {
      const intent = this.intentFor(post);
      if (!intent) {
        // Claimed but no intent ever persisted: provably nothing was sent.
        this.deps.store.rescheduleClaimed(post.id, now);
        continue;
      }
      if (this.reconcileIntent(post, intent)) continue;
      if (intent.state === 'queued' && intent.nextAttemptAt <= now) {
        const result = await this.deps.delivery.dispatch(intent.id, now);
        const fresh = this.deps.store.get(post.id) ?? post;
        this.reconcileIntent(fresh, result.intent, result.statusAudienceCount);
      }
    }
    this.deps.store.recoverInterrupted(now);

    for (const expired of this.deps.store.expirePosted(now)) {
      this.emit('status.expired', { postId: expired.id, kind: expired.kind });
      this.publish(expired);
    }

    for (const post of this.deps.store.due(now)) {
      const lastPostedAt = this.deps.store.lastPostedAt();
      if (lastPostedAt !== undefined && now - lastPostedAt < this.minIntervalMs) break;
      await this.dispatchPost(post);
    }
  }
}
