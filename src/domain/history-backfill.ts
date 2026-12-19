import type { MemoryStore } from './memory-store';
import type { HistoryCoverage, HistoryCoverageRollup } from './types';

/**
 * #580: on-demand older-history fetch orchestration.
 *
 * One call fetches one bounded batch (≤100) anchored at the oldest stored
 * message. Results stream back through the transport's history handler and
 * land via the side-effect-free historical ingest; this service owns the
 * durable backfill state machine around that stream: single-flight per
 * chat, paced batches, exhaustion proof, and a persisted resume anchor so
 * an interrupted run continues where it stopped instead of restarting.
 */

export interface HistoryFetchAnchor {
  id: string;
  /** Message timestamp in milliseconds (Baileys wants oldestMsgTimestampMs). */
  timestamp: number;
  fromMe: boolean;
  participant?: string;
}

export interface HistoryFetchBatch {
  requested: number;
  /** Raw history messages the transport delivered for the chat in this batch. */
  received: number;
  outcome: 'settled' | 'timeout' | 'generation_changed';
}

export type HistoryFetcher = (
  chatId: string,
  count: number,
  anchor: HistoryFetchAnchor
) => Promise<HistoryFetchBatch>;

export type HistoryBackfillResultStatus =
  | 'fetched' | 'complete' | 'interrupted' | 'already_running'
  | 'no_anchor' | 'unsupported' | 'failed';

export interface HistoryBackfillResult {
  status: HistoryBackfillResultStatus;
  chatId: string;
  requested: number;
  received: number;
  /** New message rows this batch actually stored. */
  stored: number;
  coverage?: HistoryCoverage;
  reason?: string;
}

export interface HistoryBackfillServiceOptions {
  store: MemoryStore;
  transportMode: 'baileys' | 'meta-cloud';
  /** Absent when the transport cannot fetch (Meta, or no socket composed). */
  fetcher?: HistoryFetcher;
  onCoverageUpdated?: (coverage: HistoryCoverage) => void;
  /** Minimum gap between batch starts per chat. Default 1000ms. */
  paceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const MAX_HISTORY_FETCH_BATCH = 100;

const META_UNSUPPORTED_REASON =
  'Meta Cloud API has no history backfill endpoint; messages from before pairing cannot be fetched';

export class HistoryBackfillService {
  private readonly store: MemoryStore;
  private readonly transportMode: 'baileys' | 'meta-cloud';
  private readonly fetcher?: HistoryFetcher;
  private readonly onCoverageUpdated?: (coverage: HistoryCoverage) => void;
  private readonly paceMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly inFlight = new Set<string>();
  private readonly lastFetchAt = new Map<string, number>();

  constructor(options: HistoryBackfillServiceOptions) {
    this.store = options.store;
    this.transportMode = options.transportMode;
    this.fetcher = options.fetcher;
    this.onCoverageUpdated = options.onCoverageUpdated;
    this.paceMs = options.paceMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Honest capability answer for status surfaces. */
  capability(): { supported: boolean; reason: string } {
    if (this.transportMode === 'meta-cloud') return { supported: false, reason: META_UNSUPPORTED_REASON };
    if (!this.fetcher) return { supported: false, reason: 'No WhatsApp socket is composed in this runtime' };
    return { supported: true, reason: 'Baileys fetchMessageHistory anchored at the oldest stored message' };
  }

  getCoverage(chatId: string): HistoryCoverage | undefined {
    return this.store.getHistoryCoverage(chatId);
  }

  getRollup(limit?: number): HistoryCoverageRollup {
    return this.store.getHistoryCoverageRollup(limit);
  }

  isRunning(chatId: string): boolean {
    return this.inFlight.has(chatId);
  }

  async fetchOlderHistory(chatId: string, count: number = MAX_HISTORY_FETCH_BATCH): Promise<HistoryBackfillResult> {
    if (!Number.isInteger(count) || count < 1) {
      throw new RangeError('count must be a positive integer');
    }
    const requested = Math.min(count, MAX_HISTORY_FETCH_BATCH);
    const capability = this.capability();
    if (!capability.supported || !this.fetcher) {
      return {
        status: 'unsupported', chatId, requested, received: 0, stored: 0,
        coverage: this.store.getHistoryCoverage(chatId), reason: capability.reason,
      };
    }
    if (this.inFlight.has(chatId)) {
      return {
        status: 'already_running', chatId, requested, received: 0, stored: 0,
        coverage: this.store.getHistoryCoverage(chatId),
        reason: 'A history fetch for this chat is already running',
      };
    }
    const anchor = this.store.getOldestMessage(chatId);
    if (!anchor) {
      return {
        status: 'no_anchor', chatId, requested, received: 0, stored: 0,
        coverage: this.store.getHistoryCoverage(chatId),
        reason: 'No stored message to anchor an older-history fetch at',
      };
    }

    this.inFlight.add(chatId);
    try {
      const last = this.lastFetchAt.get(chatId);
      if (last !== undefined && this.paceMs > 0) {
        const waitMs = last + this.paceMs - this.now();
        if (waitMs > 0) await this.sleep(waitMs);
      }
      this.lastFetchAt.set(chatId, this.now());
      const before = this.store.getHistoryCoverage(chatId);
      this.store.beginHistoryBackfill(chatId, this.now());
      let batch: HistoryFetchBatch;
      try {
        batch = await this.fetcher(chatId, requested, {
          id: anchor.id,
          timestamp: anchor.timestamp,
          fromMe: anchor.isFromMe,
          ...(chatId.endsWith('@g.us') && !anchor.isFromMe && anchor.sender !== chatId
            ? { participant: anchor.sender }
            : {}),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const coverage = this.store.interruptHistoryBackfill(chatId, reason, this.now());
        this.onCoverageUpdated?.(coverage);
        return {
          status: 'failed', chatId, requested, received: 0,
          stored: Math.max(0, coverage.messageCount - (before?.messageCount ?? 0)),
          coverage, reason,
        };
      }
      const storedBefore = before?.messageCount ?? 0;
      if (batch.outcome !== 'settled') {
        const coverage = this.store.interruptHistoryBackfill(
          chatId, batch.outcome === 'timeout' ? 'history fetch timed out' : 'socket generation changed mid-fetch', this.now()
        );
        this.onCoverageUpdated?.(coverage);
        return {
          status: 'interrupted', chatId, requested, received: batch.received,
          stored: Math.max(0, coverage.messageCount - storedBefore), coverage,
          reason: batch.outcome === 'timeout'
            ? 'The history fetch timed out; the persisted anchor resumes it'
            : 'The socket generation changed mid-fetch; the persisted anchor resumes it',
        };
      }
      const exhausted = batch.received < requested;
      const coverage = this.store.recordHistoryBackfillBatch(chatId, {
        received: batch.received, exhausted, now: this.now(),
      });
      this.onCoverageUpdated?.(coverage);
      return {
        status: exhausted ? 'complete' : 'fetched', chatId, requested,
        received: batch.received,
        stored: Math.max(0, coverage.messageCount - storedBefore), coverage,
      };
    } finally {
      this.inFlight.delete(chatId);
    }
  }
}
