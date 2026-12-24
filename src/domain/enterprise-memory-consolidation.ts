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
  type ArabicDialect,
} from './arabic-normalizer';
import { scrubCredentials } from './credential-scrubber';
import { isRecord } from './sqlite-values';
import { containsSensitiveCredentials } from './user-memory';
import {
  computeLexicalSimilarity,
  countNegations,
} from './memory-ranking';
import {
  stripReservedIdentityKeys,
  hasSingleValuedSlotConflict,
  readEventRow,
  readMemoryRow,
} from './enterprise-memory-rows';
import {
  type AUDNAction,
  type AUDNDecision,
  type AUDNResolver,
  type ConsolidateBatchResult,
  type ConsolidateMemoryInput,
  type EnterpriseMemoryEvent,
  type EnterpriseMemoryRecord,
  type FactCategory,
  type MemoryScope,
} from './enterprise-memory-types';
import { EnterpriseMemoryGraph } from './enterprise-memory-graph';

/** AUDN consolidation, procedural memories, history, deletion and retraction of enterprise memories. */
export class EnterpriseMemoryConsolidation extends EnterpriseMemoryGraph {
  /**
   * AUDN Consolidation Cycle (Add / Update / Delete / Noop).
   * Skips LLM calls when exact hash matches or max similarity < 0.45 or >= 0.90.
   */
  async consolidateMemory(
    input: ConsolidateMemoryInput,
    options: { resolver?: AUDNResolver; now?: number } = {}
  ): Promise<AUDNDecision> {
    const brandId = input.brandId ?? 'default';
    const scope = input.scope ?? 'contact';
    const scopeId = input.scopeId.trim();
    if (!scopeId) throw new Error('scopeId is required');

    const rawText = input.text.trim();
    if (!rawText || rawText.length > 2000) {
      throw new Error('Memory text must be between 1 and 2000 characters');
    }

    // Fail-closed credential interception
    if (containsSensitiveCredentials(rawText)) {
      return { action: 'NOOP', reason: 'Rejected: sensitive credentials detected', usedLlm: false };
    }
    const scrubbed = scrubCredentials(rawText);
    if (scrubbed.includes('[REDACTED_CREDENTIAL]')) {
      return { action: 'NOOP', reason: 'Rejected: redacted credential pattern detected', usedLlm: false };
    }

    const now = options.now ?? Date.now();
    const { dialect } = this.normalizer.detectDialect(scrubbed);
    const textOriginal = this.normalizer.normalizeForStorage(scrubbed);
    const textNormalized = this.normalizer.normalizeForSearch(scrubbed);
    const contentHash = this.hashContent(brandId, scope, scopeId, textNormalized);

    // 1. O(1) exact duplicate check
    const exactRow = this.db.query(`
      SELECT * FROM enterprise_memories
      WHERE brand_id = ? AND scope = ? AND scope_id = ? AND content_hash = ? AND is_deleted = 0
      LIMIT 1
    `).get(brandId, scope, scopeId, contentHash);
    if (exactRow) {
      return {
        action: 'NOOP',
        targetId: readMemoryRow(exactRow).id,
        reason: 'Exact normalized memory already exists',
        usedLlm: false,
      };
    }

    // 2. Semantic cache lookup (L1 in-memory -> L2 Redis if configured)
    const cacheKey = `${brandId}:${scope}:${scopeId}:${contentHash}`;
    const cached = this.cache.get(cacheKey, now);
    if (cached) return cached;
    if (this.redisCache.isConfigured) {
      const l2 = await this.redisCache.getJson(cacheKey);
      if (isRecord(l2) && (l2.action === 'ADD' || l2.action === 'UPDATE' || l2.action === 'DELETE' || l2.action === 'NOOP') && typeof l2.reason === 'string' && typeof l2.usedLlm === 'boolean') {
        const decision: AUDNDecision = {
          action: l2.action,
          targetId: typeof l2.targetId === 'string' ? l2.targetId : undefined,
          mergedText: typeof l2.mergedText === 'string' ? l2.mergedText : undefined,
          reason: l2.reason,
          usedLlm: l2.usedLlm,
        };
        this.cache.set(cacheKey, decision, now);
        return decision;
      }
    }

    // 3. Find similar existing memories in scope
    const existing = this.getMemories({ brandId, scope, scopeId, limit: 200, now });
    const scoredCandidates = existing
      .map((rec) => ({
        record: rec,
        similarity: computeLexicalSimilarity(textNormalized, rec.text, this.normalizer),
      }))
      .filter((item) => item.similarity > 0.15)
      .toSorted((a, b) => b.similarity - a.similarity)
      .slice(0, 5);

    const maxSim = scoredCandidates[0]?.similarity ?? 0;

    const safeMetadata = stripReservedIdentityKeys(input.metadata);
    const agentId = input.agentId?.trim() || undefined;
    const runId = input.runId?.trim() || undefined;
    const actorId = input.actorId?.trim() || undefined;
    const role = input.role?.trim() || undefined;

    // 4. Zero-LLM fast paths
    if (maxSim < this.similarityThreshold) {
      const created = this.insertMemory({
        brandId, scope, scopeId, agentId, runId, textNormalized, textOriginal, contentHash,
        category: input.category ?? 'fact', dialect,
        confidence: input.confidence ?? 1.0,
        sourceMessageId: input.sourceMessageId,
        expiresAt: input.expiresAt,
        metadata: safeMetadata,
        now,
      });
      this.recordEvent({
        memoryId: created.id,
        brandId, scope, scopeId,
        event: 'ADD',
        newText: created.textOriginal,
        actorId, role, runId,
        reason: `Novel fact (max similarity ${maxSim.toFixed(3)} < ${this.similarityThreshold})`,
        sourceMessageId: input.sourceMessageId,
        createdAt: now,
      });
      const decision: AUDNDecision = {
        action: 'ADD',
        targetId: created.id,
        reason: `Novel fact (max similarity ${maxSim.toFixed(3)} < ${this.similarityThreshold})`,
        usedLlm: false,
        memory: created,
      };
      this.cache.set(cacheKey, decision, now);
      if (this.redisCache.isConfigured) {
        await this.redisCache.setJson(cacheKey, decision);
      }
      return decision;
    }

    const topCandidate = scoredCandidates[0];
    const incomingTokens = this.normalizer.tokenizeForSearch(textNormalized);
    const candidateTokens = topCandidate
      ? this.normalizer.tokenizeForSearch(topCandidate.record.text)
      : [];
    const polarityMismatch = topCandidate
      ? countNegations(incomingTokens) !== countNegations(candidateTokens)
      : false;
    if (maxSim >= this.duplicateThreshold && topCandidate && !polarityMismatch) {
      const decision: AUDNDecision = {
        action: 'NOOP',
        targetId: topCandidate.record.id,
        reason: `Near-duplicate (similarity ${maxSim.toFixed(3)} >= ${this.duplicateThreshold})`,
        usedLlm: false,
      };
      this.cache.set(cacheKey, decision, now);
      if (this.redisCache.isConfigured) {
        await this.redisCache.setJson(cacheKey, decision);
      }
      return decision;
    }

    // 5. Mid-band conflict resolution (integer-ID mapped LLM resolver or complementary-fact guard)
    let resolved: { action: AUDNAction; targetId?: string; mergedText?: string; reason?: string };
    let usedLlm = false;
    if (options.resolver) {
      const indexToId = new Map<string, string>();
      const indexedCandidates = scoredCandidates.map((c, idx) => {
        const key = String(idx);
        indexToId.set(key, c.record.id);
        return { id: key, text: c.record.textOriginal, similarity: c.similarity };
      });
      try {
        usedLlm = true;
        const rawResolved = await options.resolver(textOriginal, indexedCandidates);
        const mappedTargetId = rawResolved.targetId !== undefined
          ? (indexToId.get(rawResolved.targetId) ?? (scoredCandidates.some((c) => c.record.id === rawResolved.targetId) ? rawResolved.targetId : undefined))
          : undefined;
        resolved = {
          action: rawResolved.action,
          targetId: mappedTargetId,
          mergedText: rawResolved.mergedText,
          reason: rawResolved.reason,
        };
      } catch {
        usedLlm = false;
        resolved = this.deterministicMidBandDecision(topCandidate, textOriginal, maxSim, polarityMismatch, incomingTokens, candidateTokens);
      }
    } else {
      resolved = this.deterministicMidBandDecision(topCandidate, textOriginal, maxSim, polarityMismatch, incomingTokens, candidateTokens);
    }

    const decision = this.applyAudnDecision(resolved, {
      brandId, scope, scopeId, agentId, runId, actorId, role, textNormalized, textOriginal, contentHash,
      category: input.category ?? 'fact', dialect,
      confidence: input.confidence ?? 1.0,
      sourceMessageId: input.sourceMessageId,
      expiresAt: input.expiresAt,
      metadata: safeMetadata,
      now,
      usedLlm,
    });

    this.cache.set(cacheKey, decision, now);
    return decision;
  }

  protected deterministicMidBandDecision(
    topCandidate: { record: EnterpriseMemoryRecord; similarity: number } | undefined,
    textOriginal: string,
    maxSim: number,
    polarityMismatch: boolean,
    incomingTokens: string[],
    candidateTokens: string[],
  ): { action: AUDNAction; targetId?: string; mergedText?: string; reason?: string } {
    if (!topCandidate) {
      return { action: 'ADD', reason: 'Fallback add' };
    }
    const slotConflict = hasSingleValuedSlotConflict(incomingTokens, candidateTokens);
    if (polarityMismatch || slotConflict || maxSim >= 0.78) {
      return {
        action: 'UPDATE',
        targetId: topCandidate.record.id,
        mergedText: textOriginal,
        reason: polarityMismatch
          ? `Polarity supersession (similarity ${maxSim.toFixed(3)})`
          : slotConflict
            ? `Single-valued slot update (similarity ${maxSim.toFixed(3)})`
            : `High-overlap update (similarity ${maxSim.toFixed(3)})`,
      };
    }
    return {
      action: 'ADD',
      reason: `Complementary fact preserved (similarity ${maxSim.toFixed(3)})`,
    };
  }

  protected applyAudnDecision(
    resolved: { action: AUDNAction; targetId?: string; mergedText?: string; reason?: string },
    ctx: {
      brandId: string;
      scope: MemoryScope;
      scopeId: string;
      agentId?: string;
      runId?: string;
      actorId?: string;
      role?: string;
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
      usedLlm: boolean;
    }
  ): AUDNDecision {
    if (resolved.action === 'UPDATE' && resolved.targetId) {
      const existing = this.getMemoryById(resolved.targetId);
      const mergedOrig = this.normalizer.normalizeForStorage(scrubCredentials(resolved.mergedText ?? ctx.textOriginal));
      const mergedNorm = this.normalizer.normalizeForSearch(mergedOrig);
      const mergedHash = this.hashContent(ctx.brandId, ctx.scope, ctx.scopeId, mergedNorm);
      const res = this.db.run(`
        UPDATE enterprise_memories
        SET text_normalized = ?, text_original = ?, content_hash = ?, dialect = ?, confidence = ?, updated_at = ?
        WHERE id = ? AND brand_id = ? AND scope = ? AND scope_id = ? AND is_deleted = 0
      `, [mergedNorm, mergedOrig, mergedHash, ctx.dialect, ctx.confidence, ctx.now, resolved.targetId, ctx.brandId, ctx.scope, ctx.scopeId]);

      if (res.changes > 0) {
        this.recordEvent({
          memoryId: resolved.targetId,
          brandId: ctx.brandId,
          scope: ctx.scope,
          scopeId: ctx.scopeId,
          event: 'UPDATE',
          oldText: existing?.textOriginal,
          newText: mergedOrig,
          actorId: ctx.actorId,
          role: ctx.role,
          runId: ctx.runId,
          reason: resolved.reason ?? 'Updated existing memory',
          sourceMessageId: ctx.sourceMessageId,
          createdAt: ctx.now,
        });
        const updated = this.getMemoryById(resolved.targetId);
        return {
          action: 'UPDATE',
          targetId: resolved.targetId,
          mergedText: mergedOrig,
          reason: resolved.reason ?? 'Updated existing memory',
          usedLlm: ctx.usedLlm,
          memory: updated,
        };
      }
    }

    if (resolved.action === 'DELETE' && resolved.targetId) {
      const existing = this.getMemoryById(resolved.targetId);
      const res = this.db.run(`
        UPDATE enterprise_memories SET is_deleted = 1, updated_at = ?
        WHERE id = ? AND brand_id = ? AND scope = ? AND scope_id = ? AND is_deleted = 0
      `, [ctx.now, resolved.targetId, ctx.brandId, ctx.scope, ctx.scopeId]);
      if (res.changes > 0) {
        this.recordEvent({
          memoryId: resolved.targetId,
          brandId: ctx.brandId,
          scope: ctx.scope,
          scopeId: ctx.scopeId,
          event: 'DELETE',
          oldText: existing?.textOriginal,
          actorId: ctx.actorId,
          role: ctx.role,
          runId: ctx.runId,
          reason: resolved.reason ?? 'Invalidated existing memory',
          sourceMessageId: ctx.sourceMessageId,
          createdAt: ctx.now,
        });
      }
      return {
        action: 'DELETE',
        targetId: resolved.targetId,
        reason: resolved.reason ?? 'Invalidated existing memory',
        usedLlm: ctx.usedLlm,
      };
    }

    if (resolved.action === 'NOOP') {
      return {
        action: 'NOOP',
        targetId: resolved.targetId,
        reason: resolved.reason ?? 'No operation needed',
        usedLlm: ctx.usedLlm,
      };
    }

    const created = this.insertMemory(ctx);
    this.recordEvent({
      memoryId: created.id,
      brandId: ctx.brandId,
      scope: ctx.scope,
      scopeId: ctx.scopeId,
      event: 'ADD',
      newText: created.textOriginal,
      actorId: ctx.actorId,
      role: ctx.role,
      runId: ctx.runId,
      reason: resolved.reason ?? 'Added new memory',
      sourceMessageId: ctx.sourceMessageId,
      createdAt: ctx.now,
    });
    return {
      action: 'ADD',
      targetId: created.id,
      reason: resolved.reason ?? 'Added new memory',
      usedLlm: ctx.usedLlm,
      memory: created,
    };
  }

  getMemoryHistory(params: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    memoryId?: string;
    limit?: number;
  }): EnterpriseMemoryEvent[] {
    const brandId = params.brandId ?? 'default';
    const scope = params.scope ?? 'contact';
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
    if (params.memoryId) {
      const rows = this.db.query(`
        SELECT * FROM enterprise_memory_events
        WHERE brand_id = ? AND scope = ? AND scope_id = ? AND memory_id = ?
        ORDER BY created_at ASC LIMIT ?
      `).all(brandId, scope, params.scopeId, params.memoryId, limit);
      return rows.map(readEventRow);
    }
    const rows = this.db.query(`
      SELECT * FROM enterprise_memory_events
      WHERE brand_id = ? AND scope = ? AND scope_id = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(brandId, scope, params.scopeId, limit);
    return rows.map(readEventRow);
  }

  async consolidateBatch(
    inputs: ConsolidateMemoryInput[],
    options: { resolver?: AUDNResolver; now?: number } = {}
  ): Promise<ConsolidateBatchResult> {
    const decisions: AUDNDecision[] = [];
    const seenHashes = new Set<string>();
    let added = 0;
    let updated = 0;
    let deleted = 0;
    let noop = 0;

    for (const item of inputs) {
      const brandId = item.brandId ?? 'default';
      const scope = item.scope ?? 'contact';
      const scopeId = item.scopeId.trim();
      const raw = item.text.trim();
      if (!scopeId || !raw) continue;
      const norm = this.normalizer.normalizeForSearch(scrubCredentials(raw));
      const hash = this.hashContent(brandId, scope, scopeId, norm);
      if (seenHashes.has(hash)) {
        decisions.push({ action: 'NOOP', reason: 'Intra-batch duplicate skipped', usedLlm: false });
        noop++;
        continue;
      }
      seenHashes.add(hash);
      const decision = await this.consolidateMemory(item, options);
      decisions.push(decision);
      if (decision.action === 'ADD') added++;
      else if (decision.action === 'UPDATE') updated++;
      else if (decision.action === 'DELETE') deleted++;
      else noop++;
    }
    return { decisions, added, updated, deleted, noop };
  }

  async recordProceduralMemory(input: {
    brandId?: string;
    scope?: MemoryScope;
    scopeId: string;
    agentId?: string;
    runId?: string;
    actorId?: string;
    title: string;
    steps: string[];
    outcome: string;
    sourceMessageId?: string;
    now?: number;
  }): Promise<AUDNDecision> {
    const cleanSteps = input.steps.map((s) => s.trim()).filter(Boolean).slice(0, 8);
    const summary = `[Procedure: ${input.title.trim()}] Steps: ${cleanSteps.join(' -> ')} | Outcome: ${input.outcome.trim()}`;
    return this.consolidateMemory(
      {
        brandId: input.brandId,
        scope: input.scope ?? 'agent',
        scopeId: input.scopeId,
        agentId: input.agentId,
        runId: input.runId,
        actorId: input.actorId,
        text: summary,
        category: 'procedure',
        sourceMessageId: input.sourceMessageId,
        confidence: 0.95,
      },
      { now: input.now }
    );
  }

  deleteMemory(brandId: string, scope: MemoryScope, scopeId: string, id: string, now = Date.now(), actorId?: string, reason?: string): boolean {
    const existing = this.getMemoryById(id);
    const res = this.db.run(`
      UPDATE enterprise_memories SET is_deleted = 1, updated_at = ?
      WHERE id = ? AND brand_id = ? AND scope = ? AND scope_id = ? AND is_deleted = 0
    `, [now, id, brandId, scope, scopeId]);
    if (res.changes > 0) {
      this.recordEvent({
        memoryId: id,
        brandId,
        scope,
        scopeId,
        event: 'DELETE',
        oldText: existing?.textOriginal,
        actorId,
        reason: reason ?? 'Explicit delete',
        createdAt: now,
      });
    }
    return res.changes > 0;
  }

  /**
   * #625: retract every live memory (and graph relationship) whose recorded
   * source is a message the sender edited or deleted (#495). Consolidated
   * dossier facts land here with `sourceMessageId` set, so without this the
   * retracted content would keep surfacing through memory retrieval even
   * after the dossier record tombstones. History events keep the audit.
   */
  retractBySourceMessage(params: {
    brandId?: string; scope?: MemoryScope; scopeId: string; sourceMessageId: string;
    reason: string; now?: number;
  }): { memories: number; relationships: number } {
    const brandId = params.brandId ?? 'default';
    const scope = params.scope ?? 'contact';
    const now = params.now ?? Date.now();
    const rows = this.db.query(`
      SELECT * FROM enterprise_memories
      WHERE brand_id = ? AND scope = ? AND scope_id = ? AND source_message_id = ? AND is_deleted = 0
    `).all(brandId, scope, params.scopeId, params.sourceMessageId).map(readMemoryRow);
    let memories = 0;
    for (const row of rows) {
      const res = this.db.run(`
        UPDATE enterprise_memories SET is_deleted = 1, updated_at = ?
        WHERE id = ? AND brand_id = ? AND scope = ? AND scope_id = ? AND is_deleted = 0
      `, [now, row.id, brandId, scope, params.scopeId]);
      if (res.changes > 0) {
        memories += 1;
        this.recordEvent({
          memoryId: row.id, brandId, scope, scopeId: params.scopeId, event: 'DELETE',
          oldText: row.textOriginal, reason: params.reason,
          sourceMessageId: params.sourceMessageId, createdAt: now,
        });
      }
    }
    const rel = this.db.run(`
      UPDATE memory_relationships SET is_valid = 0, valid_until = ?, invalidated_at = ?
      WHERE brand_id = ? AND scope_id = ? AND source_message_id = ? AND is_valid = 1
    `, [now, now, brandId, params.scopeId, params.sourceMessageId]);
    return { memories, relationships: rel.changes };
  }

  // --- Temporal Entity & Relationship Knowledge Graph ---
}
