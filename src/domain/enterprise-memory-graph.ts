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

import { scrubCredentials } from './credential-scrubber';
import { isRecord } from './sqlite-values';
import { containsSensitiveCredentials } from './user-memory';
import {
  readEntityRow,
  canonicalizeRelation,
  readRelationshipRow,
} from './enterprise-memory-rows';
import {
  EXCLUSIVE_RELATIONS,
  type EntityType,
  type GraphNeighborhood,
  type MemoryEntity,
  type MemoryRelationship,
  type ResolveRelationshipResult,
  type UpsertRelationshipInput,
} from './enterprise-memory-types';
import { EnterpriseMemoryCore } from './enterprise-memory-core';

/** The temporal entity and relationship knowledge graph of the enterprise memory store. */
export class EnterpriseMemoryGraph extends EnterpriseMemoryCore {
  upsertEntity(input: {
    brandId?: string;
    scopeId: string;
    name: string;
    entityType?: EntityType;
    summary?: string;
    metadata?: Record<string, unknown>;
    now?: number;
  }): MemoryEntity {
    const brandId = input.brandId ?? 'default';
    const cleanName = scrubCredentials(input.name.trim());
    if (!cleanName || containsSensitiveCredentials(cleanName)) {
      throw new Error('Invalid or sensitive entity name');
    }
    const nameNormalized = this.normalizer.normalizeForSearch(cleanName);
    const now = input.now ?? Date.now();
    const entityType = input.entityType ?? 'concept';

    return this.graphWrite(() => {
      const recordedAt = this.graphRecordedAt();
      const existing = this.db.query(`
        SELECT * FROM memory_entities
        WHERE brand_id = ? AND scope_id = ? AND name_normalized = ? LIMIT 1
      `).get(brandId, input.scopeId, nameNormalized);

      if (existing) {
        const entity = readEntityRow(existing);
        this.db.run(`
          UPDATE memory_entities
          SET name = ?, entity_type = ?, summary = COALESCE(?, summary), metadata_json = ?, updated_at = ?
          WHERE id = ?
        `, [cleanName, entityType, input.summary ?? null, JSON.stringify({ ...entity.metadata, ...input.metadata }), now, entity.id]);
        const updated = this.db.query('SELECT * FROM memory_entities WHERE id = ? LIMIT 1').get(entity.id);
        this.recordGraphVersion('entity', entity.id, recordedAt);
        return readEntityRow(updated);
      }

      const id = crypto.randomUUID();
      this.db.run(`
        INSERT INTO memory_entities (id, brand_id, scope_id, name, name_normalized, entity_type, summary, metadata_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [id, brandId, input.scopeId, cleanName, nameNormalized, entityType, input.summary ?? null, JSON.stringify(input.metadata ?? {}), now, now]);
      const inserted = this.db.query('SELECT * FROM memory_entities WHERE id = ? LIMIT 1').get(id);
      this.recordGraphVersion('entity', id, recordedAt);
      return readEntityRow(inserted);
    });
  }

  resolveAndUpsertRelationship(input: UpsertRelationshipInput): ResolveRelationshipResult {
    if (input.validFrom !== undefined && !Number.isFinite(input.validFrom)) {
      throw new Error('Invalid validFrom timestamp');
    }

    const brandId = input.brandId ?? 'default';
    const relation = canonicalizeRelation(input.relation);
    const now = input.validFrom ?? Date.now();
    const confidence = Math.max(0, Math.min(1, Number.isFinite(input.confidence ?? 1) ? (input.confidence ?? 1) : 1));
    const replacesTarget = input.replacesTargetEntityId?.trim() || undefined;

    const changedIds = new Set<string>();
    const reconcile = (recordedAt: number): ResolveRelationshipResult => {
      const endpoint = this.db.query(`
        SELECT id FROM memory_entities WHERE id = ? AND brand_id = ? AND scope_id = ? LIMIT 1
      `);
      if (!endpoint.get(input.sourceEntityId, brandId, input.scopeId) ||
          !endpoint.get(input.targetEntityId, brandId, input.scopeId)) {
        throw new Error('Relationship endpoints must belong to the requested memory scope');
      }
      // Normalize only matching legacy labels within this source's authorized scope.
      const legacyLabels = this.db.query(`
        SELECT DISTINCT relation FROM memory_relationships
        WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation != ?
      `).all(brandId, input.scopeId, input.sourceEntityId, relation);
      for (const row of legacyLabels) {
        if (!isRecord(row) || typeof row.relation !== 'string') continue;
        if (row.relation.trim().replace(/\s+/g, ' ').toLowerCase() !== relation) continue;
        const normalized = this.db.query(`
          UPDATE memory_relationships SET relation = ?
          WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
          RETURNING id
        `).all(relation, brandId, input.scopeId, input.sourceEntityId, row.relation);
        for (const changed of normalized) {
          if (!isRecord(changed) || typeof changed.id !== 'string') throw new Error('Invalid graph record ID');
          changedIds.add(changed.id);
        }
      }

      // Once declared exclusive, a custom source/relation remains exclusive on redelivery.
      // No implicit downgrade when callers omit the flag.
      if (input.exclusive === true && !EXCLUSIVE_RELATIONS.has(relation)) {
        this.db.run(`
          INSERT OR IGNORE INTO memory_exclusive_relations (brand_id, scope_id, source_entity_id, relation)
          VALUES (?, ?, ?, ?)
        `, [brandId, input.scopeId, input.sourceEntityId, relation]);
      }
      const isExclusive = EXCLUSIVE_RELATIONS.has(relation) || input.exclusive === true ||
        this.db.query(`
          SELECT 1 FROM memory_exclusive_relations
          WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
        `).get(brandId, input.scopeId, input.sourceEntityId, relation) !== null;
      const hasConflictScope = isExclusive || (replacesTarget !== undefined && replacesTarget !== input.targetEntityId);

      const supersedeEligibleConflicts = (supersedingId: string): string[] => {
        if (!hasConflictScope) return [];
        const conflictRows = isExclusive
          ? this.db.query(`
              SELECT id FROM memory_relationships
              WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
                AND target_entity_id != ? AND valid_from <= ? AND (valid_until IS NULL OR valid_until > ?)
            `).all(brandId, input.scopeId, input.sourceEntityId, relation, input.targetEntityId, now, now)
          : this.db.query(`
              SELECT id FROM memory_relationships
              WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
                AND target_entity_id = ? AND valid_from <= ? AND (valid_until IS NULL OR valid_until > ?)
            `).all(brandId, input.scopeId, input.sourceEntityId, relation, replacesTarget ?? null, now, now);

        const ids: string[] = [];
        for (const row of conflictRows) {
          if (isRecord(row) && typeof row.id === 'string') {
            ids.push(row.id);
          }
        }
        if (ids.length > 0) {
          const updateStmt = this.db.prepare(`
            UPDATE memory_relationships
            SET is_valid = 0, valid_until = ?, invalidated_at = ?, superseded_by = ?
            WHERE id = ? AND (valid_until IS NULL OR valid_until > ?)
          `);
          for (const cid of ids) {
            updateStmt.run(now, now, supersedingId, cid, now);
            changedIds.add(cid);
          }
        }
        return ids;
      };

      // 1. Backdated / out-of-order guard (prevent inverted [valid_from, valid_until) intervals)
      if (hasConflictScope) {
        const newerConflictRow = isExclusive
          ? this.db.query(`
              SELECT * FROM memory_relationships
              WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
                AND target_entity_id != ? AND valid_from > ?
              ORDER BY valid_from ASC LIMIT 1
            `).get(brandId, input.scopeId, input.sourceEntityId, relation, input.targetEntityId, now)
          : this.db.query(`
              SELECT * FROM memory_relationships
              WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
                AND target_entity_id = ? AND valid_from > ?
              ORDER BY valid_from ASC LIMIT 1
            `).get(brandId, input.scopeId, input.sourceEntityId, relation, replacesTarget ?? null, now);

        if (newerConflictRow) {
          const newerConflict = readRelationshipRow(newerConflictRow);
          const priorAssertion = this.db.query(`
            SELECT * FROM memory_relationships
            WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
              AND target_entity_id = ? AND valid_from = ? AND valid_until = ?
              AND source_message_id IS ? AND confidence = ?
            LIMIT 1
          `).get(brandId, input.scopeId, input.sourceEntityId, relation, input.targetEntityId,
            now, newerConflict.validFrom, input.sourceMessageId ?? null, confidence);
          if (priorAssertion) return { relationship: readRelationshipRow(priorAssertion), supersededIds: [] };
          const historicalId = crypto.randomUUID();
          this.db.run(`
            INSERT INTO memory_relationships (
              id, brand_id, scope_id, source_entity_id, target_entity_id, relation,
              confidence, source_message_id, valid_from, valid_until, invalidated_at, superseded_by, is_valid, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
          `, [
            historicalId, brandId, input.scopeId, input.sourceEntityId, input.targetEntityId, relation,
            confidence, input.sourceMessageId ?? null, now, newerConflict.validFrom, newerConflict.validFrom, newerConflict.id, recordedAt,
          ]);
          changedIds.add(historicalId);
          const historicalRow = this.db.query('SELECT * FROM memory_relationships WHERE id = ? LIMIT 1').get(historicalId);
          return { relationship: readRelationshipRow(historicalRow), supersededIds: supersedeEligibleConflicts(historicalId) };
        }
      }

      // 2. Idempotent active-edge reuse
      const existingRow = this.db.query(`
        SELECT * FROM memory_relationships
        WHERE brand_id = ? AND scope_id = ? AND source_entity_id = ? AND relation = ?
          AND target_entity_id = ? AND is_valid = 1
        LIMIT 1
      `).get(brandId, input.scopeId, input.sourceEntityId, relation, input.targetEntityId);

      if (existingRow) {
        const existing = readRelationshipRow(existingRow);
        this.db.run(`
          UPDATE memory_relationships
          SET confidence = ?, source_message_id = COALESCE(?, source_message_id), valid_from = MIN(valid_from, ?)
          WHERE id = ?
        `, [confidence, input.sourceMessageId ?? null, now, existing.id]);
        changedIds.add(existing.id);
        const supersededIds = supersedeEligibleConflicts(existing.id);
        const updatedRow = this.db.query('SELECT * FROM memory_relationships WHERE id = ? LIMIT 1').get(existing.id);
        return { relationship: readRelationshipRow(updatedRow), supersededIds };
      }

      // 3. Standard insert + supersede
      const id = crypto.randomUUID();
      const supersededIds = supersedeEligibleConflicts(id);
      this.db.run(`
        INSERT INTO memory_relationships (
          id, brand_id, scope_id, source_entity_id, target_entity_id, relation,
          confidence, source_message_id, valid_from, valid_until, invalidated_at, superseded_by, is_valid, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?)
      `, [id, brandId, input.scopeId, input.sourceEntityId, input.targetEntityId, relation, confidence, input.sourceMessageId ?? null, now, recordedAt]);

      changedIds.add(id);
      const row = this.db.query('SELECT * FROM memory_relationships WHERE id = ? LIMIT 1').get(id);
      return { relationship: readRelationshipRow(row), supersededIds };
    };

    return this.graphWrite(() => {
      const recordedAt = this.graphRecordedAt();
      const result = reconcile(recordedAt);
      for (const id of changedIds) this.recordGraphVersion('relationship', id, recordedAt);
      return result;
    });
  }

  upsertRelationship(input: UpsertRelationshipInput): MemoryRelationship {
    return this.resolveAndUpsertRelationship(input).relationship;
  }

  addRelationship(input: UpsertRelationshipInput): MemoryRelationship {
    return this.resolveAndUpsertRelationship(input).relationship;
  }

  invalidateRelationship(brandId: string, scopeId: string, relationshipId: string, validUntil = Date.now()): boolean {
    if (!Number.isFinite(validUntil)) throw new Error('Invalid validUntil timestamp');
    return this.graphWrite(() => {
      const row = this.db.query(`
        SELECT valid_from FROM memory_relationships
        WHERE id = ? AND brand_id = ? AND scope_id = ? AND is_valid = 1
      `).get(relationshipId, brandId, scopeId);
      if (!isRecord(row) || typeof row.valid_from !== 'number') return false;
      if (validUntil < row.valid_from) throw new Error('validUntil must not precede validFrom');
      const res = this.db.run(`
        UPDATE memory_relationships SET is_valid = 0, valid_until = ?, invalidated_at = ?
        WHERE id = ? AND brand_id = ? AND scope_id = ? AND is_valid = 1
      `, [validUntil, validUntil, relationshipId, brandId, scopeId]);
      if (res.changes > 0) this.recordGraphVersion('relationship', relationshipId, this.graphRecordedAt());
      return res.changes > 0;
    });
  }

  /**
   * asOf is the effective-time axis; knownAt optionally limits transaction-time
   * knowledge. Omitted knownAt uses the current, possibly corrected history.
   */
  getEntityNeighbors(
    brandId: string,
    scopeId: string,
    query: string,
    depth = 2,
    limit = 30,
    asOf?: number,
    knownAt?: number
  ): GraphNeighborhood {
    if (asOf !== undefined && !Number.isFinite(asOf)) {
      throw new Error('Invalid asOf timestamp');
    }
    if (knownAt !== undefined && !Number.isFinite(knownAt)) {
      throw new Error('Invalid knownAt timestamp');
    }

    const boundedDepth = Math.max(1, Math.min(3, Math.floor(depth)));
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const tokens = this.normalizer.tokenizeForSearch(query);
    if (tokens.length === 0) return { entities: [], relationships: [] };

    const effectiveAt = asOf ?? Date.now();
    const allEntities = knownAt === undefined
      ? this.db.query(`
          SELECT * FROM memory_entities WHERE brand_id = ? AND scope_id = ? AND created_at <= ? LIMIT 200
        `).all(brandId, scopeId, effectiveAt).map(readEntityRow)
      : this.db.query(`
          SELECT v.snapshot_json FROM memory_entities e
          JOIN memory_graph_versions v ON v.sequence = (
            SELECT sequence FROM memory_graph_versions
            WHERE kind = 'entity' AND brand_id = e.brand_id AND scope_id = e.scope_id
              AND record_id = e.id AND recorded_at <= ?
            ORDER BY recorded_at DESC, sequence DESC LIMIT 1
          )
          WHERE e.brand_id = ? AND e.scope_id = ? AND e.created_at <= ?
          LIMIT 200
        `).all(knownAt, brandId, scopeId, effectiveAt).map(row => readEntityRow(this.readGraphVersion(row)));

    const seedEntities = allEntities.filter((e) =>
      tokens.some((tok) => e.nameNormalized.includes(tok) || tok.includes(e.nameNormalized))
    );
    if (seedEntities.length === 0) return { entities: [], relationships: [] };

    const entityById = new Map(allEntities.map((e) => [e.id, e]));
    const visitedIds = new Set<string>(seedEntities.map((e) => e.id));
    const collectedRels = new Map<string, MemoryRelationship>();
    let frontier = seedEntities.map((e) => e.id);

    for (let d = 0; d < boundedDepth && frontier.length > 0 && visitedIds.size < boundedLimit; d++) {
      const nextFrontier: string[] = [];
      for (const eid of frontier) {
        const rels = knownAt === undefined
          ? this.db.query(`
              SELECT * FROM memory_relationships
              WHERE brand_id = ? AND scope_id = ? AND valid_from <= ? AND (valid_until IS NULL OR valid_until > ?)
                AND (source_entity_id = ? OR target_entity_id = ?)
              LIMIT 25
            `).all(brandId, scopeId, effectiveAt, effectiveAt, eid, eid).map(readRelationshipRow)
          : this.db.query(`
              SELECT v.snapshot_json FROM memory_relationships r
              JOIN memory_graph_versions v ON v.sequence = (
                SELECT sequence FROM memory_graph_versions
                WHERE kind = 'relationship' AND brand_id = r.brand_id AND scope_id = r.scope_id
                  AND record_id = r.id AND recorded_at <= ?
                ORDER BY recorded_at DESC, sequence DESC LIMIT 1
              )
              WHERE r.brand_id = ? AND r.scope_id = ?
                AND (r.source_entity_id = ? OR r.target_entity_id = ?)
                AND json_extract(v.snapshot_json, '$.valid_from') <= ?
                AND (json_extract(v.snapshot_json, '$.valid_until') IS NULL
                  OR json_extract(v.snapshot_json, '$.valid_until') > ?)
              LIMIT 25
            `).all(knownAt, brandId, scopeId, eid, eid, effectiveAt, effectiveAt)
            .map(row => readRelationshipRow(this.readGraphVersion(row)));

        for (const rel of rels) {
          if (!entityById.has(rel.sourceEntityId) || !entityById.has(rel.targetEntityId)) continue;
          const neighborId = rel.sourceEntityId === eid ? rel.targetEntityId : rel.sourceEntityId;
          if (!visitedIds.has(neighborId) && entityById.has(neighborId) && visitedIds.size < boundedLimit) {
            visitedIds.add(neighborId);
            nextFrontier.push(neighborId);
          }
          if (visitedIds.has(neighborId)) collectedRels.set(rel.id, rel);
        }
      }
      frontier = nextFrontier;
    }

    const entities: MemoryEntity[] = [];
    for (const id of visitedIds) {
      const ent = entityById.get(id);
      if (ent) entities.push(ent);
    }
    return { entities, relationships: Array.from(collectedRels.values()) };
  }
}
