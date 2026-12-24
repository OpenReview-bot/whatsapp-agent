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

import {
  extractTokenBigrams,
  hasRecencyIntent,
} from './arabic-normalizer';
import { isRecord } from './sqlite-values';
import { neutralizeUntrustedInlineText, sanitizeUntrustedPromptLabel } from '../ai/context-tiers';
import {
  scoreBM25Plus,
  cosineSimilarity,
  type BM25ScoredItem,
} from './memory-ranking';
import {
  computeSalienceMultiplier,
} from './enterprise-memory-rows';
import {
  type EmbeddingProvider,
  type EnterpriseMemoryRecord,
  type FederatedScopeTarget,
  type FederatedSearchResult,
  type GraphNeighborhood,
  type HybridSearchResult,
  type MemoryScope,
} from './enterprise-memory-types';
export { EXCLUSIVE_RELATIONS } from './enterprise-memory-types';
export type {
  AUDNAction,
  AUDNDecision,
  AUDNResolver,
  ConsolidateBatchResult,
  ConsolidateMemoryInput,
  EmbeddingProvider,
  EnterpriseMemoryEvent,
  EnterpriseMemoryRecord,
  EntityType,
  FactCategory,
  FederatedScopeTarget,
  FederatedSearchResult,
  GraphNeighborhood,
  HybridSearchResult,
  MemoryEntity,
  MemoryEventType,
  MemoryRelationship,
  MemoryScope,
  ResolveRelationshipResult,
  UpsertRelationshipInput,
} from './enterprise-memory-types';
export { stripReservedIdentityKeys } from './enterprise-memory-rows';

export { SemanticMemoryCache, scoreBM25Plus, computeLexicalSimilarity } from './memory-ranking';
export type { SemanticCacheOptions, BM25ScoredItem } from './memory-ranking';
import { EnterpriseMemoryConsolidation } from './enterprise-memory-consolidation';

/** The enterprise memory store: zero-LLM hybrid retrieval over the consolidated memories and graph. */
export class EnterpriseMemoryStore extends EnterpriseMemoryConsolidation {
  private async getOrComputeEmbedding(
    record: EnterpriseMemoryRecord,
    embedder: EmbeddingProvider,
    now: number
  ): Promise<number[]> {
    const cached = this.db.query(`
      SELECT vector_json FROM memory_embeddings
      WHERE memory_id = ? AND content_hash = ? LIMIT 1
    `).get(record.id, record.contentHash);
    if (isRecord(cached) && typeof cached.vector_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(cached.vector_json);
        if (Array.isArray(parsed) && parsed.every((n) => typeof n === 'number')) {
          return parsed;
        }
      } catch {
        // Recompute on corrupt cache row
      }
    }
    const vec = await embedder(record.text);
    this.db.run(`
      INSERT INTO memory_embeddings (memory_id, content_hash, vector_json, dimensions, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        vector_json = excluded.vector_json,
        dimensions = excluded.dimensions,
        updated_at = excluded.updated_at
    `, [record.id, record.contentHash, JSON.stringify(vec), vec.length, now]);
    return vec;
  }

  async searchFederated(params: {
    brandId?: string;
    targets: FederatedScopeTarget[];
    query: string;
    limit?: number;
    embedder?: EmbeddingProvider;
    now?: number;
  }): Promise<FederatedSearchResult[]> {
    const brandId = params.brandId ?? 'default';
    const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 10)));
    const now = params.now ?? Date.now();
    const query = params.query.trim();
    if (!query || params.targets.length === 0) return [];

    const byId = new Map<string, FederatedSearchResult>();
    for (const target of params.targets.slice(0, 6)) {
      const scopeId = target.scopeId.trim();
      if (!scopeId) continue;
      const weight = typeof target.weight === 'number' && Number.isFinite(target.weight)
        ? Math.max(0.1, Math.min(3.0, target.weight))
        : 1.0;
      const hits = await this.search({
        brandId,
        scope: target.scope,
        scopeId,
        query,
        limit,
        embedder: params.embedder,
        now,
      });
      for (const hit of hits) {
        const weightedScore = hit.score * weight;
        const existing = byId.get(hit.record.id);
        if (!existing || weightedScore > existing.score) {
          byId.set(hit.record.id, {
            ...hit,
            score: weightedScore,
            originScope: target.scope,
            originScopeId: scopeId,
          });
        }
      }
    }

    return Array.from(byId.values())
      .toSorted((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // --- Zero-LLM Hybrid Retrieval with Reciprocal Rank Fusion (RRF) ---

  async search(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    query: string;
    limit?: number;
    embedder?: EmbeddingProvider;
    now?: number;
  }): Promise<HybridSearchResult[]> {
    const brandId = params.brandId ?? 'default';
    const scope = params.scope ?? 'contact';
    const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 10)));
    const now = params.now ?? Date.now();
    const query = params.query.trim();
    if (!query) return [];

    const records = this.getMemories({ brandId, scope, scopeId: params.scopeId, limit: 300, now });
    if (records.length === 0) return [];

    const fetchLimit = limit * 2;

    // Channel 1: Arabic-aware BM25+
    const bm25Ranked = scoreBM25Plus(query, records, (r) => r.text, this.normalizer).slice(0, fetchLimit);

    // Channel 2: Knowledge Graph traversal -> linked entity names -> matching memories
    const graphNeighborhood = this.getEntityNeighbors(brandId, params.scopeId, query, 2, 20);
    const graphTokens = graphNeighborhood.entities.map((e) => e.nameNormalized).filter(Boolean);
    const graphRanked: BM25ScoredItem<EnterpriseMemoryRecord>[] = [];
    if (graphTokens.length > 0) {
      for (const rec of records) {
        let hits = 0;
        for (const gt of graphTokens) {
          if (rec.text.includes(gt)) hits++;
        }
        if (hits > 0) graphRanked.push({ item: rec, score: hits });
      }
      graphRanked.sort((a, b) => b.score - a.score);
    }

    // Channel 3: Optional Vector embedding similarity (with persisted hash-keyed cache)
    const vectorRanked: BM25ScoredItem<EnterpriseMemoryRecord>[] = [];
    if (params.embedder) {
      const normQuery = this.normalizer.normalizeForSearch(query);
      const queryVec = await params.embedder(normQuery);
      for (const rec of records) {
        const recVec = await this.getOrComputeEmbedding(rec, params.embedder, now);
        const sim = cosineSimilarity(queryVec, recVec);
        if (sim > 0.1) vectorRanked.push({ item: rec, score: sim });
      }
      vectorRanked.sort((a, b) => b.score - a.score);
    }

    // Channel 4: Bounded Rare-Bigram Bridge Graph + 1-Hop Spreading Activation
    const spreadRanked: BM25ScoredItem<EnterpriseMemoryRecord>[] = [];
    if (bm25Ranked.length > 0 && records.length >= 2) {
      const maxRareDf = Math.min(8, Math.max(3, Math.floor(records.length / 5)));
      const recordBigrams = new Map<string, string[]>();
      const bigramPostings = new Map<string, EnterpriseMemoryRecord[]>();

      for (const rec of records) {
        const uniqueBigrams = Array.from(new Set(extractTokenBigrams(this.normalizer.tokenizeForLexicalSearch(rec.text))));
        recordBigrams.set(rec.id, uniqueBigrams);
        for (const bg of uniqueBigrams) {
          const list = bigramPostings.get(bg);
          if (list) {
            list.push(rec);
          } else {
            bigramPostings.set(bg, [rec]);
          }
        }
      }

      const anchors = bm25Ranked.slice(0, 3);
      const anchorIds = new Set(anchors.map((a) => a.item.id));
      const spreadScores = new Map<string, { record: EnterpriseMemoryRecord; score: number }>();

      anchors.forEach((anchor, rank) => {
        const decay = rank === 0 ? 0.55 : 0.30;
        const activation = anchor.score * decay * 0.65;
        const anchorBigrams = recordBigrams.get(anchor.item.id) ?? [];
        for (const bg of anchorBigrams) {
          const postings = bigramPostings.get(bg);
          if (!postings || postings.length < 2 || postings.length > maxRareDf) continue;
          for (const neighbor of postings) {
            if (anchorIds.has(neighbor.id)) continue;
            const existing = spreadScores.get(neighbor.id);
            if (existing) {
              existing.score += activation;
            } else {
              spreadScores.set(neighbor.id, { record: neighbor, score: activation });
            }
          }
        }
      });

      for (const entry of spreadScores.values()) {
        if (entry.score > 0) {
          spreadRanked.push({ item: entry.record, score: entry.score });
        }
      }
      spreadRanked.sort((a, b) => b.score - a.score);
    }

    // Reciprocal Rank Fusion (k = 60)
    const k = 60;
    const fusedMap = new Map<string, { record: EnterpriseMemoryRecord; rrfScore: number; sources: Set<'bm25' | 'graph' | 'vector' | 'spread'> }>();

    const accumulate = (list: BM25ScoredItem<EnterpriseMemoryRecord>[], source: 'bm25' | 'graph' | 'vector' | 'spread', weight: number) => {
      list.slice(0, fetchLimit).forEach((entry, rank) => {
        const existing = fusedMap.get(entry.item.id);
        const contribution = weight / (k + rank + 1);
        if (existing) {
          existing.rrfScore += contribution;
          existing.sources.add(source);
        } else {
          fusedMap.set(entry.item.id, {
            record: entry.item,
            rrfScore: contribution,
            sources: new Set([source]),
          });
        }
      });
    };

    accumulate(bm25Ranked, 'bm25', 1.0);
    accumulate(graphRanked, 'graph', 0.85);
    accumulate(vectorRanked, 'vector', 1.1);
    accumulate(spreadRanked, 'spread', 0.75);

    const recencyBoostActive = hasRecencyIntent(query);
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = Number.NEGATIVE_INFINITY;
    if (recencyBoostActive) {
      for (const rec of records) {
        if (rec.updatedAt < minTs) minTs = rec.updatedAt;
        if (rec.updatedAt > maxTs) maxTs = rec.updatedAt;
      }
    }

    const results: HybridSearchResult[] = Array.from(fusedMap.values())
      .map((entry) => {
        let score = entry.rrfScore * computeSalienceMultiplier(entry.record, now);
        if (recencyBoostActive) {
          const normalizedRecency = maxTs > minTs ? (entry.record.updatedAt - minTs) / (maxTs - minTs) : 1;
          score *= 1 + 0.18 * normalizedRecency;
        }
        return {
          record: entry.record,
          score,
          sources: Array.from(entry.sources),
        };
      })
      .toSorted((a, b) => b.score - a.score)
      .slice(0, limit);

    // Track access frequency
    if (results.length > 0) {
      const updateAccess = this.db.prepare(
        'UPDATE enterprise_memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?'
      );
      for (const res of results) {
        updateAccess.run(now, res.record.id);
      }
    }

    return results;
  }

  formatForPrompt(results: HybridSearchResult[], graph?: GraphNeighborhood): string {
    const lines: string[] = [];
    if (results.length > 0) {
      lines.push('[Enterprise Memory (Hybrid Retrieved - Untrusted Context)]');
      results.forEach((r, idx) => {
        lines.push(`${idx + 1}. [${sanitizeUntrustedPromptLabel(r.record.category)}] ${neutralizeUntrustedInlineText(r.record.textOriginal)} (conf=${r.record.confidence.toFixed(2)})`);
      });
    }
    if (graph && graph.relationships.length > 0) {
      const entityName = new Map(graph.entities.map((e) => [e.id, e.name]));
      lines.push('[Entity Relationships]');
      for (const rel of graph.relationships.slice(0, 10)) {
        const src = entityName.get(rel.sourceEntityId) ?? rel.sourceEntityId;
        const tgt = entityName.get(rel.targetEntityId) ?? rel.targetEntityId;
        lines.push(`- ${neutralizeUntrustedInlineText(src)} --(${neutralizeUntrustedInlineText(rel.relation)})--> ${neutralizeUntrustedInlineText(tgt)}`);
      }
    }
    return lines.join('\n');
  }

  close(): void {
    this.redisCache.close();
  }
}
