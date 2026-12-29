import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
} from './sqlite-values';

export type MetaAnalyticsCacheKind = 'pricing' | 'template' | 'messaging' | 'currency';

export interface MetaAnalyticsCacheEntry<T = unknown> {
  readonly payload: T;
  readonly granularity: string | null;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * SQLite-backed TTL cache for read-only Meta Cloud analytics responses (#904).
 * Entries are keyed by `(waba_id, kind, cache_key)` so one WABA can never read
 * another WABA's cached metrics or billing currency. Callers must never store
 * fallback currencies or failed/unavailable responses here.
 */
export class MetaAnalyticsCache {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.meta-analytics-cache', [
      { version: 1, name: 'baseline', up: (target) => this.init(target) },
    ]);
  }

  private init(db: Database): void {
    db.run(`
      CREATE TABLE IF NOT EXISTS meta_analytics_cache (
        waba_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        granularity TEXT,
        fetched_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (waba_id, kind, cache_key)
      );
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_meta_analytics_cache_expiry ON meta_analytics_cache(expires_at);');
  }

  get(wabaId: string, kind: MetaAnalyticsCacheKind, cacheKey: string, nowMs: number): MetaAnalyticsCacheEntry | undefined {
    const raw = this.db.query<unknown, [string, string, string]>(
      `SELECT payload_json, granularity, fetched_at, expires_at
       FROM meta_analytics_cache
       WHERE waba_id = ? AND kind = ? AND cache_key = ?`
    ).get(wabaId, kind, cacheKey);
    if (!raw) return undefined;
    const row = readSqliteRow(raw);
    const expiresAtMs = readSqliteNumber(row, 'expires_at');
    if (expiresAtMs <= nowMs) {
      this.delete(wabaId, kind, cacheKey);
      return undefined;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(readSqliteText(row, 'payload_json'));
    } catch {
      this.delete(wabaId, kind, cacheKey);
      return undefined;
    }
    return {
      payload,
      granularity: readNullableSqliteText(row, 'granularity'),
      fetchedAtMs: readSqliteNumber(row, 'fetched_at'),
      expiresAtMs,
    };
  }

  set(
    wabaId: string,
    kind: MetaAnalyticsCacheKind,
    cacheKey: string,
    payload: unknown,
    granularity: string | null,
    fetchedAtMs: number,
    expiresAtMs: number,
  ): void {
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= fetchedAtMs) return;
    this.db.query(`
      INSERT INTO meta_analytics_cache (waba_id, kind, cache_key, payload_json, granularity, fetched_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(waba_id, kind, cache_key) DO UPDATE SET
        payload_json = excluded.payload_json,
        granularity = excluded.granularity,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at
    `).run(wabaId, kind, cacheKey, JSON.stringify(payload), granularity, fetchedAtMs, expiresAtMs);
  }

  delete(wabaId: string, kind: MetaAnalyticsCacheKind, cacheKey: string): void {
    this.db.query(
      'DELETE FROM meta_analytics_cache WHERE waba_id = ? AND kind = ? AND cache_key = ?'
    ).run(wabaId, kind, cacheKey);
  }

  pruneExpired(nowMs: number): number {
    return this.db.query('DELETE FROM meta_analytics_cache WHERE expires_at <= ?').run(nowMs).changes;
  }
}
