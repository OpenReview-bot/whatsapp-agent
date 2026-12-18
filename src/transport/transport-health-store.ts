import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../persistence/sqlite/migrations';
import { readNullableSqliteNumber, readSqliteNumber, readSqliteRow } from '../domain/sqlite-values';

export type RecycleReason = 'mute' | 'stuck-connecting';

export interface TransportHealthSnapshot {
  state: string;
  stateChangedAt: number;
  lastInboundAt: number | null;
  lastReceiptAt: number | null;
  alertActiveSince: number | null;
  alertEpisodeStartedAt: number | null;
}

/**
 * #451: durable transport liveness facts. The mute watchdog's episode clock,
 * recycle cap and alert dedupe must survive process restarts — an in-memory
 * cap would let a crash-looping process recycle forever — so they live in
 * SQLite beside the send ledger, not in the socket client. Timestamps only
 * move forward: a late or out-of-order event can never rewind the episode
 * clock and resurrect a resolved alert.
 */
export class TransportHealthStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'transport.health', [{ version: 1, name: 'baseline', up: () => this.createBaselineSchema() }]);
  }

  private createBaselineSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS transport_health (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL DEFAULT 'disconnected',
        state_changed_at INTEGER NOT NULL DEFAULT 0,
        last_inbound_at INTEGER,
        last_receipt_at INTEGER,
        alert_active_since INTEGER,
        alert_episode_started_at INTEGER
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS transport_recycle_attempts (
        id TEXT PRIMARY KEY,
        attempted_at INTEGER NOT NULL,
        reason TEXT NOT NULL
      )
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_transport_recycle_attempted ON transport_recycle_attempts(attempted_at)');
  }

  private ensureRow(): void {
    this.db.prepare('INSERT OR IGNORE INTO transport_health (id) VALUES (1)').run();
  }

  recordState(state: string, at: number): void {
    this.ensureRow();
    this.db.prepare(`
      UPDATE transport_health
      SET state_changed_at = CASE WHEN state <> ? THEN ? ELSE state_changed_at END,
          state = ?
      WHERE id = 1
    `).run(state, at, state);
  }

  recordInbound(at: number): void {
    this.ensureRow();
    this.db.prepare(`
      UPDATE transport_health
      SET last_inbound_at = MAX(COALESCE(last_inbound_at, ?), ?)
      WHERE id = 1
    `).run(at, at);
  }

  recordReceipt(at: number): void {
    this.ensureRow();
    this.db.prepare(`
      UPDATE transport_health
      SET last_receipt_at = MAX(COALESCE(last_receipt_at, ?), ?)
      WHERE id = 1
    `).run(at, at);
  }

  snapshot(): TransportHealthSnapshot {
    this.ensureRow();
    const row = readSqliteRow(this.db.prepare('SELECT * FROM transport_health WHERE id = 1').get());
    return {
      state: typeof row.state === 'string' ? row.state : 'disconnected',
      stateChangedAt: readSqliteNumber(row, 'state_changed_at'),
      lastInboundAt: readNullableSqliteNumber(row, 'last_inbound_at'),
      lastReceiptAt: readNullableSqliteNumber(row, 'last_receipt_at'),
      alertActiveSince: readNullableSqliteNumber(row, 'alert_active_since'),
      alertEpisodeStartedAt: readNullableSqliteNumber(row, 'alert_episode_started_at'),
    };
  }

  recordRecycleAttempt(at: number, reason: RecycleReason): void {
    this.db.prepare('INSERT INTO transport_recycle_attempts (id, attempted_at, reason) VALUES (?, ?, ?)')
      .run(randomUUID(), at, reason);
  }

  /** Durable recycle timestamps at or after `sinceMs`, oldest first. */
  recycleAttempts(sinceMs: number): number[] {
    return this.db.prepare(
      'SELECT attempted_at FROM transport_recycle_attempts WHERE attempted_at >= ? ORDER BY attempted_at ASC'
    ).all(sinceMs).map((row) => readSqliteNumber(readSqliteRow(row), 'attempted_at'));
  }

  /** Raises the operator alert; returns false when one is already active (dedupe). */
  raiseAlert(episodeStartedAt: number, at: number): boolean {
    this.ensureRow();
    const changed = this.db.prepare(`
      UPDATE transport_health
      SET alert_active_since = ?, alert_episode_started_at = ?
      WHERE id = 1 AND alert_active_since IS NULL
    `).run(at, episodeStartedAt);
    return changed.changes === 1;
  }

  /** Clears the operator alert; returns false when none was active. */
  resolveAlert(): boolean {
    this.ensureRow();
    const changed = this.db.prepare(`
      UPDATE transport_health
      SET alert_active_since = NULL, alert_episode_started_at = NULL
      WHERE id = 1 AND alert_active_since IS NOT NULL
    `).run();
    return changed.changes === 1;
  }
}
