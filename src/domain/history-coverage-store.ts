/**
 * #580 history coverage storage for SqliteStore, moved out of db.ts (#270) with no behavior change:
 * the per-chat coverage watermarks, the rollup across chats, the oldest-message anchor, and the
 * backfill begin, batch and interrupt steps.
 */
import type { Database } from 'bun:sqlite';
import { numberColumn, optionalNumber, optionalText, sqliteRow, textColumn } from './db-decoders';
import type { HistoryCoverage, HistoryCoverageRollup, MessageIngestProvenance } from './types';

export class HistoryCoverageStore {
  constructor(
    private readonly db: Database,
    /** Whether SqliteStore knows the chat; coverage for an unknown chat reads as undefined. */
    private readonly chatExists: (chatId: string) => boolean,
  ) {}

  /**
   * Recompute the watermark aggregates from the messages table (the truth)
   * and upsert the coverage row in the same write. State only moves toward
   * proven: live ingest never claims completeness, a history/fetch sync
   * proves `partial`, and only an exhausted fetch proves `complete`.
   */
  refreshHistoryCoverage(chatId: string, source: MessageIngestProvenance, now: number): HistoryCoverage {
    const aggregate = this.db.query(`
      SELECT COUNT(*) AS c, MIN(timestamp) AS oldest_at, MAX(timestamp) AS newest_at,
        (SELECT id FROM messages WHERE chat_id = ? ORDER BY timestamp ASC, id ASC LIMIT 1) AS oldest_id
      FROM messages WHERE chat_id = ?;
    `).get(chatId, chatId);
    const row = aggregate === null ? undefined : sqliteRow(aggregate);
    const count = row ? numberColumn(row, 'c') : 0;
    this.db.prepare(`
      INSERT INTO history_coverage (chat_id, oldest_message_id, oldest_message_at, newest_message_at, message_count, state, last_sync_at, last_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        oldest_message_id = excluded.oldest_message_id,
        oldest_message_at = excluded.oldest_message_at,
        newest_message_at = excluded.newest_message_at,
        message_count = excluded.message_count,
        state = CASE
          WHEN history_coverage.state = 'complete' THEN 'complete'
          WHEN excluded.last_source IN ('history', 'fetch') THEN 'partial'
          ELSE history_coverage.state
        END,
        last_sync_at = excluded.last_sync_at,
        last_source = excluded.last_source;
    `).run(
      chatId,
      row ? optionalText(row, 'oldest_id') ?? null : null,
      row ? optionalNumber(row, 'oldest_at') ?? null : null,
      row ? optionalNumber(row, 'newest_at') ?? null : null,
      count,
      source === 'live' ? 'unknown' : 'partial',
      now,
      source
    );
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after refresh');
    return coverage;
  }

  private decodeHistoryCoverage(value: unknown): HistoryCoverage {
    const row = sqliteRow(value);
    const state = row.state;
    const status = row.backfill_status;
    const source = row.last_source;
    return {
      chatId: textColumn(row, 'chat_id'),
      oldestMessageId: optionalText(row, 'oldest_message_id'),
      oldestMessageAt: optionalNumber(row, 'oldest_message_at'),
      newestMessageAt: optionalNumber(row, 'newest_message_at'),
      messageCount: optionalNumber(row, 'message_count') ?? 0,
      state: state === 'complete' || state === 'partial' || state === 'unknown' ? state : 'unknown',
      lastSyncAt: optionalNumber(row, 'last_sync_at'),
      lastSource: source === 'live' || source === 'history' || source === 'fetch' ? source : undefined,
      backfill: {
        status: status === 'running' || status === 'interrupted' || status === 'complete' || status === 'failed' || status === 'idle'
          ? status : 'idle',
        anchorMessageId: optionalText(row, 'backfill_anchor_id'),
        anchorAt: optionalNumber(row, 'backfill_anchor_at'),
        batchesCompleted: optionalNumber(row, 'backfill_batches') ?? 0,
        messagesFetched: optionalNumber(row, 'backfill_fetched') ?? 0,
        updatedAt: optionalNumber(row, 'backfill_updated_at'),
        lastError: optionalText(row, 'backfill_error'),
      },
    };
  }

  /** Coverage for one chat; undefined only when the chat itself is unknown. */
  getHistoryCoverage(chatId: string): HistoryCoverage | undefined {
    const row = this.db.query('SELECT * FROM history_coverage WHERE chat_id = ? LIMIT 1;').get(chatId);
    if (row !== null) return this.decodeHistoryCoverage(row);
    if (!this.chatExists(chatId)) return undefined;
    return {
      chatId, messageCount: 0, state: 'unknown',
      backfill: { status: 'idle', batchesCompleted: 0, messagesFetched: 0 },
    };
  }

  getHistoryCoverageRollup(limit = 100): HistoryCoverageRollup {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit) || 100), 500);
    const totals = sqliteRow(this.db.query(`
      SELECT
        (SELECT COUNT(*) FROM chats) AS total_chats,
        (SELECT COUNT(*) FROM history_coverage WHERE message_count > 0) AS with_messages,
        (SELECT COUNT(*) FROM history_coverage WHERE state = 'complete') AS complete,
        (SELECT COUNT(*) FROM history_coverage WHERE state = 'partial') AS partial,
        (SELECT COALESCE(SUM(message_count), 0) FROM history_coverage) AS total_messages,
        (SELECT MIN(oldest_message_at) FROM history_coverage) AS oldest_at;
    `).get());
    const totalChats = numberColumn(totals, 'total_chats');
    const complete = numberColumn(totals, 'complete');
    const gapRows = this.db.query(`
      SELECT c.id AS id FROM chats c
      LEFT JOIN history_coverage h ON h.chat_id = c.id
      WHERE COALESCE(h.state, 'unknown') != 'complete'
      ORDER BY COALESCE(h.oldest_message_at, 0) ASC, c.id ASC
      LIMIT ?;
    `).all(safeLimit);
    return {
      totalChats,
      chatsWithMessages: numberColumn(totals, 'with_messages'),
      complete,
      partial: numberColumn(totals, 'partial'),
      unknown: totalChats - complete - numberColumn(totals, 'partial'),
      totalMessages: numberColumn(totals, 'total_messages'),
      oldestCoverageAt: optionalNumber(totals, 'oldest_at'),
      gapChatIds: gapRows.map((gap) => textColumn(sqliteRow(gap), 'id')),
      gapCount: totalChats - complete,
    };
  }

  /** The oldest stored message: the anchor an older-history fetch starts from. */
  getOldestMessage(chatId: string): { id: string; timestamp: number; isFromMe: boolean; sender: string } | undefined {
    const row = this.db.query(
      'SELECT id, timestamp, is_from_me, sender FROM messages WHERE chat_id = ? ORDER BY timestamp ASC, id ASC LIMIT 1;'
    ).get(chatId);
    if (row === null) return undefined;
    const decoded = sqliteRow(row);
    return {
      id: textColumn(decoded, 'id'),
      timestamp: numberColumn(decoded, 'timestamp'),
      isFromMe: Boolean(numberColumn(decoded, 'is_from_me')),
      sender: textColumn(decoded, 'sender'),
    };
  }

  /** Mark a backfill batch as started; the persisted anchor is the resume point. */
  beginHistoryBackfill(chatId: string, now = Date.now()): HistoryCoverage {
    const anchor = this.getOldestMessage(chatId);
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    this.db.prepare(`
      UPDATE history_coverage SET backfill_status = 'running', backfill_anchor_id = ?, backfill_anchor_at = ?,
        backfill_updated_at = ?, backfill_error = NULL WHERE chat_id = ?;
    `).run(anchor?.id ?? null, anchor?.timestamp ?? null, now, chatId);
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill begin');
    return coverage;
  }

  /**
   * Record a settled batch. `exhausted` (the transport returned fewer
   * messages than requested) is the only proof of `complete`; otherwise
   * the chat stays `partial` with the new oldest message as resume anchor.
   */
  recordHistoryBackfillBatch(
    chatId: string,
    batch: { received: number; exhausted: boolean; now?: number }
  ): HistoryCoverage {
    const now = batch.now ?? Date.now();
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    const anchor = this.getOldestMessage(chatId);
    this.db.prepare(`
      UPDATE history_coverage SET
        state = CASE WHEN ? THEN 'complete' ELSE state END,
        backfill_status = CASE WHEN ? THEN 'complete' ELSE 'idle' END,
        backfill_anchor_id = ?, backfill_anchor_at = ?,
        backfill_batches = backfill_batches + 1,
        backfill_fetched = backfill_fetched + ?,
        backfill_updated_at = ?, backfill_error = NULL
      WHERE chat_id = ?;
    `).run(
      batch.exhausted ? 1 : 0, batch.exhausted ? 1 : 0,
      anchor?.id ?? null, anchor?.timestamp ?? null,
      Math.max(0, Math.trunc(batch.received) || 0), now, chatId
    );
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill batch');
    return coverage;
  }

  /** A batch that stopped mid-flight keeps its anchor so the next fetch resumes. */
  interruptHistoryBackfill(chatId: string, reason: string, now = Date.now()): HistoryCoverage {
    this.refreshHistoryCoverage(chatId, 'fetch', now);
    const anchor = this.getOldestMessage(chatId);
    this.db.prepare(`
      UPDATE history_coverage SET backfill_status = 'interrupted', backfill_anchor_id = ?,
        backfill_anchor_at = ?, backfill_updated_at = ?, backfill_error = ? WHERE chat_id = ?;
    `).run(anchor?.id ?? null, anchor?.timestamp ?? null, now, reason.slice(0, 200), chatId);
    const coverage = this.getHistoryCoverage(chatId);
    if (!coverage) throw new Error('History coverage row missing after backfill interrupt');
    return coverage;
  }
}
