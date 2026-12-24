/**
 * Enterprise Agentic Memory Engine
 *
 * Inspired by Dhakira (https://github.com/h9-tec/Dhakira).
 * Combines:
 *  - Dialect-aware Arabic normalization & token compression
 *  - AUDN consolidation cycle (Add / Update / Delete / Noop) with zero-LLM fast path
 *  - Temporal Entity-Relationship Knowledge Graph
 *  - Zero-LLM Hybrid Retrieval (BM25+ + Graph + optional Vector) with RRF Fusion
 *  - Bounded O(1) Semantic Extraction Cache
 *  - Fail-closed credential screening & brand/scope isolation
 */

import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { migrateEnterpriseMemorySchema } from './enterprise-memory-schema';
import {
  type ArabicNormalizer,
  type ArabicDialect,
  defaultArabicNormalizer,
} from './arabic-normalizer';
import { RedisMemoryCache } from './redis-cache';
import { isRecord } from './sqlite-values';
import {
  SemanticMemoryCache,
} from './memory-ranking';
import {
  readMemoryRow,
} from './enterprise-memory-rows';
import {
  type AUDNDecision,
  type EnterpriseMemoryRecord,
  type FactCategory,
  type MemoryEventType,
  type MemoryScope,
} from './enterprise-memory-types';

/**
 * Shared state of the enterprise memory store: the database, caches, graph
 * version history, memory rows and the event log. The graph, consolidation and
 * search layers build on it.
 */
export class EnterpriseMemoryCore {
  protected readonly normalizer: ArabicNormalizer;
  protected readonly cache: SemanticMemoryCache<AUDNDecision>;
  protected readonly redisCache: RedisMemoryCache;
  protected readonly similarityThreshold = 0.45;
  protected readonly duplicateThreshold = 0.90;

  constructor(protected readonly db: Database, normalizer?: ArabicNormalizer, redisCache?: RedisMemoryCache) {
    this.normalizer = normalizer ?? defaultArabicNormalizer;
    this.cache = new SemanticMemoryCache<AUDNDecision>();
    this.redisCache = redisCache ?? new RedisMemoryCache();
    migrateEnterpriseMemorySchema(db, (kind, id, recordedAt) => this.recordGraphVersion(kind, id, recordedAt));
  }

  protected graphWrite<T>(action: () => T): T {
    // Bun's pinned SQLite types declare immediate() as void.
    const result: { value?: T } = {};
    this.db.transaction(() => { result.value = action(); }).immediate();
    if (result.value === undefined) throw new Error('Graph transaction did not return a result');
    return result.value;
  }

  protected graphRecordedAt(): number {
    const latest = this.db.query('SELECT recorded_at FROM memory_graph_versions ORDER BY recorded_at DESC LIMIT 1').get();
    // All rows affected by a transaction share its monotonic recorded-time cutoff.
    return Math.max(Date.now(), isRecord(latest) && typeof latest.recorded_at === 'number' ? latest.recorded_at : 0);
  }

  protected recordGraphVersion(kind: 'entity' | 'relationship', id: string, recordedAt: number): void {
    const table = kind === 'entity' ? 'memory_entities' : 'memory_relationships';
    const row = this.db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (!isRecord(row) || typeof row.brand_id !== 'string' || typeof row.scope_id !== 'string') {
      throw new Error('Invalid graph version record');
    }
    const snapshot = JSON.stringify(row);
    const previous = this.db.query(`
      SELECT recorded_at, snapshot_json FROM memory_graph_versions
      WHERE kind = ? AND brand_id = ? AND scope_id = ? AND record_id = ?
      ORDER BY recorded_at DESC, sequence DESC LIMIT 1
    `).get(kind, row.brand_id, row.scope_id, id);
    if (isRecord(previous) && previous.snapshot_json === snapshot) return;
    // Preserve commit order even if the host clock is adjusted backward.
    const timestamp = isRecord(previous) && typeof previous.recorded_at === 'number'
      ? Math.max(recordedAt, previous.recorded_at) : recordedAt;
    this.db.run(`
      INSERT INTO memory_graph_versions (kind, record_id, brand_id, scope_id, recorded_at, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [kind, id, row.brand_id, row.scope_id, timestamp, snapshot]);
  }

  protected readGraphVersion(row: unknown): unknown {
    if (!isRecord(row) || typeof row.snapshot_json !== 'string') throw new Error('Invalid graph version');
    const snapshot: unknown = JSON.parse(row.snapshot_json);
    return snapshot;
  }

  protected hashContent(brandId: string, scope: MemoryScope, scopeId: string, normalized: string): string {
    return createHash('sha256').update(`${brandId}:${scope}:${scopeId}:${normalized}`).digest('hex');
  }

  protected insertMemory(ctx: {
    brandId: string;
    scope: MemoryScope;
    scopeId: string;
    agentId?: string;
    runId?: string;
    textNormalized: string;
    textOriginal: string;
    contentHash: string;
    category: FactCategory;
    dialect: ArabicDialect;
    confidence: number;
    sourceMessageId?: string;
    expiresAt?: number;
    metadata: Record<string, unknown>;
    now: number;
  }): EnterpriseMemoryRecord {
    const id = crypto.randomUUID();
    const confidence = Math.max(0, Math.min(1, Number.isFinite(ctx.confidence) ? ctx.confidence : 1));
    this.db.run(`
      INSERT INTO enterprise_memories (
        id, brand_id, scope, scope_id, agent_id, run_id, text_normalized, text_original, content_hash,
        category, dialect, confidence, source_message_id, metadata_json,
        access_count, last_accessed_at, expires_at, is_deleted, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, 0, ?, ?)
    `, [
      id, ctx.brandId, ctx.scope, ctx.scopeId, ctx.agentId ?? null, ctx.runId ?? null,
      ctx.textNormalized, ctx.textOriginal, ctx.contentHash,
      ctx.category, ctx.dialect, confidence, ctx.sourceMessageId ?? null, JSON.stringify(ctx.metadata),
      ctx.expiresAt ?? null, ctx.now, ctx.now,
    ]);
    const inserted = this.getMemoryById(id);
    if (!inserted) throw new Error('Failed to read back inserted enterprise memory');
    return inserted;
  }

  protected recordEvent(input: {
    memoryId: string;
    brandId: string;
    scope: MemoryScope;
    scopeId: string;
    event: MemoryEventType;
    oldText?: string;
    newText?: string;
    actorId?: string;
    role?: string;
    runId?: string;
    reason?: string;
    sourceMessageId?: string;
    createdAt: number;
  }): void {
    this.db.run(`
      INSERT INTO enterprise_memory_events (
        id, memory_id, brand_id, scope, scope_id, event,
        old_text, new_text, actor_id, role, run_id, reason, source_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      crypto.randomUUID(),
      input.memoryId,
      input.brandId,
      input.scope,
      input.scopeId,
      input.event,
      input.oldText ?? null,
      input.newText ?? null,
      input.actorId ?? null,
      input.role ?? null,
      input.runId ?? null,
      input.reason ?? null,
      input.sourceMessageId ?? null,
      input.createdAt,
    ]);
  }

  getMemoryById(id: string): EnterpriseMemoryRecord | undefined {
    const row = this.db.query('SELECT * FROM enterprise_memories WHERE id = ? LIMIT 1').get(id);
    return row ? readMemoryRow(row) : undefined;
  }

  getMemories(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    limit?: number;
    now?: number;
  }): EnterpriseMemoryRecord[] {
    const brandId = params.brandId ?? 'default';
    const scope = params.scope ?? 'contact';
    const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? 100)));
    const now = params.now ?? Date.now();
    const rows = this.db.query(`
      SELECT * FROM enterprise_memories
      WHERE brand_id = ? AND scope = ? AND scope_id = ? AND is_deleted = 0
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY updated_at DESC, created_at DESC LIMIT ?
    `).all(brandId, scope, params.scopeId, now, limit);
    return rows.map(readMemoryRow);
  }
}
