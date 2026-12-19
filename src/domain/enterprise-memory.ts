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
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import {
  type ArabicNormalizer,
  type ArabicDialect,
  consonantSkeleton,
  defaultArabicNormalizer,
  extractTokenBigrams,
  hasRecencyIntent,
  isSearchStopword,
  stemBilingualToken,
} from './arabic-normalizer';
import { scrubCredentials } from './credential-scrubber';
import { RedisMemoryCache } from './redis-cache';
import { isRecord } from './sqlite-values';
import { containsSensitiveCredentials } from './user-memory';
import { neutralizeUntrustedInlineText, sanitizeUntrustedPromptLabel } from '../ai/context-tiers';

export type MemoryScope = 'contact' | 'chat' | 'agent' | 'brand';
export type FactCategory = 'fact' | 'preference' | 'entity' | 'event' | 'procedure';
export type EntityType = 'person' | 'place' | 'org' | 'product' | 'concept' | 'event';
export type AUDNAction = 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP';
export type MemoryEventType = 'ADD' | 'UPDATE' | 'DELETE';

export interface EnterpriseMemoryRecord {
  id: string;
  brandId: string;
  scope: MemoryScope;
  scopeId: string;
  agentId?: string;
  runId?: string;
  text: string;
  textOriginal: string;
  contentHash: string;
  category: FactCategory;
  dialect: ArabicDialect;
  confidence: number;
  sourceMessageId?: string;
  metadata: Record<string, unknown>;
  accessCount: number;
  lastAccessedAt?: number;
  expiresAt?: number;
  isDeleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface EnterpriseMemoryEvent {
  id: string;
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
}

export interface FederatedScopeTarget {
  scope: MemoryScope;
  scopeId: string;
  weight?: number;
}

export interface FederatedSearchResult extends HybridSearchResult {
  originScope: MemoryScope;
  originScopeId: string;
}

export interface ConsolidateBatchResult {
  decisions: AUDNDecision[];
  added: number;
  updated: number;
  deleted: number;
  noop: number;
}

export interface MemoryEntity {
  id: string;
  brandId: string;
  scopeId: string;
  name: string;
  nameNormalized: string;
  entityType: EntityType;
  summary?: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryRelationship {
  id: string;
  brandId: string;
  scopeId: string;
  sourceEntityId: string;
  targetEntityId: string;
  relation: string;
  confidence: number;
  sourceMessageId?: string;
  validFrom: number;
  validUntil?: number;
  invalidatedAt?: number;
  supersededBy?: string;
  isValid: boolean;
  createdAt: number;
}

export const EXCLUSIVE_RELATIONS: ReadonlySet<string> = new Set([
  'works_at',
  'lives_in',
  'status_is',
  'assigned_to',
  'reports_to',
  'role_is',
  'preferred_branch',
  'preferred_payment',
  'current_plan',
  'uses_model',
  'current_phase',
]);

export interface UpsertRelationshipInput {
  brandId?: string;
  scopeId: string;
  sourceEntityId: string;
  targetEntityId: string;
  relation: string;
  confidence?: number;
  sourceMessageId?: string;
  validFrom?: number;
  exclusive?: boolean;
  replacesTargetEntityId?: string;
}

export interface ResolveRelationshipResult {
  relationship: MemoryRelationship;
  supersededIds: string[];
}

export interface AUDNDecision {
  action: AUDNAction;
  targetId?: string;
  mergedText?: string;
  reason: string;
  usedLlm: boolean;
  memory?: EnterpriseMemoryRecord;
}

export interface ConsolidateMemoryInput {
  brandId?: string;
  scope?: MemoryScope;
  scopeId: string;
  agentId?: string;
  runId?: string;
  actorId?: string;
  role?: string;
  text: string;
  category?: FactCategory;
  confidence?: number;
  sourceMessageId?: string;
  expiresAt?: number;
  metadata?: Record<string, unknown>;
}

export type AUDNResolver = (
  newFact: string,
  candidates: Array<{ id: string; text: string; similarity: number }>
) => Promise<{ action: AUDNAction; targetId?: string; mergedText?: string; reason?: string }>;

export type EmbeddingProvider = (text: string) => Promise<number[]> | number[];

export interface HybridSearchResult {
  record: EnterpriseMemoryRecord;
  score: number;
  sources: Array<'bm25' | 'graph' | 'vector' | 'spread'>;
}

export interface GraphNeighborhood {
  entities: MemoryEntity[];
  relationships: MemoryRelationship[];
}

export interface SemanticCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Bounded O(1) FIFO/LRU semantic cache for extraction and consolidation calls.
 */
export class SemanticMemoryCache<T = unknown> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(options: SemanticCacheOptions = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 512);
    this.ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60 * 1000);
  }

  private makeKey(input: string): string {
    return createHash('sha256').update(input).digest('hex');
  }

  get(input: string, now = Date.now()): T | undefined {
    const key = this.makeKey(input);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for O(1) LRU
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(input: string, value: T, now = Date.now()): void {
    const key = this.makeKey(input);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface BM25ScoredItem<T> {
  item: T;
  score: number;
}

function buildDocumentFeatureCounts(tokens: ReadonlyArray<string>): Map<string, number> {
  const tfMap = new Map<string, number>();
  const bump = (key: string) => {
    tfMap.set(key, (tfMap.get(key) ?? 0) + 1);
  };

  for (const token of tokens) {
    bump(`e:${token}`);
    const stem = stemBilingualToken(token);
    bump(`s:${stem}`);
    const skel = consonantSkeleton(stem);
    if (skel) {
      bump(`c:${skel}`);
    }
  }

  for (const bigram of extractTokenBigrams(tokens)) {
    bump(`b:${bigram}`);
  }

  return tfMap;
}

/**
 * Stateless Arabic-aware multi-layer BM25+ ranker over arbitrary document collections.
 */
export function scoreBM25Plus<T>(
  query: string,
  documents: ReadonlyArray<T>,
  extractText: (doc: T) => string,
  normalizer: ArabicNormalizer = defaultArabicNormalizer,
  k1 = 1.5,
  b = 0.75,
  delta = 1.0
): BM25ScoredItem<T>[] {
  const rawQueryTokens = normalizer.tokenizeForLexicalSearch(query);
  if (rawQueryTokens.length === 0 || documents.length === 0) return [];

  const nonStopQueryTokens = rawQueryTokens.filter((t) => !isSearchStopword(t));
  const useStopwordFilter = nonStopQueryTokens.length > 0;
  const queryTokens = useStopwordFilter ? nonStopQueryTokens : rawQueryTokens;

  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  const queryTerms = uniqueQueryTokens.map((token) => {
    const stem = stemBilingualToken(token);
    return {
      exactKey: `e:${token}`,
      stemKey: `s:${stem}`,
      skelKey: (() => {
        const skel = consonantSkeleton(stem);
        return skel ? `c:${skel}` : null;
      })(),
    };
  });
  const uniqueQueryBigramKeys = Array.from(
    new Set(extractTokenBigrams(queryTokens).map((bg) => `b:${bg}`))
  );

  const trackedKeys = new Set<string>(uniqueQueryBigramKeys);
  for (const term of queryTerms) {
    trackedKeys.add(term.exactKey);
    trackedKeys.add(term.stemKey);
    if (term.skelKey) trackedKeys.add(term.skelKey);
  }

  const docEntries = documents.map((doc) => {
    const rawTokens = normalizer.tokenizeForLexicalSearch(extractText(doc));
    const tokens = useStopwordFilter ? rawTokens.filter((t) => !isSearchStopword(t)) : rawTokens;
    const tfMap = tokens.length > 0 ? buildDocumentFeatureCounts(tokens) : new Map<string, number>();
    return { len: tokens.length, tfMap };
  });

  const totalLen = docEntries.reduce((acc, entry) => acc + entry.len, 0);
  const avgDocLen = totalLen > 0 ? totalLen / docEntries.length : 1;

  const docFreq = new Map<string, number>();
  for (const entry of docEntries) {
    if (entry.len === 0) continue;
    for (const key of trackedKeys) {
      if (entry.tfMap.has(key)) {
        docFreq.set(key, (docFreq.get(key) ?? 0) + 1);
      }
    }
  }

  const N = documents.length;
  const scored: BM25ScoredItem<T>[] = [];

  const bm25TermScore = (tf: number, df: number, lenNorm: number): number => {
    const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
    const tfComponent = ((tf * (k1 + 1)) / (tf + k1 * lenNorm)) + delta;
    return idf * tfComponent;
  };

  for (let i = 0; i < documents.length; i++) {
    const entry = docEntries[i];
    if (!entry || entry.len === 0) continue;

    let score = 0;
    let matchedDistinctQueryTerms = 0;
    const lenNorm = 1 - b + b * (entry.len / avgDocLen);

    for (const term of queryTerms) {
      const exactTf = entry.tfMap.get(term.exactKey) ?? 0;
      if (exactTf > 0) {
        score += 1.0 * bm25TermScore(exactTf, docFreq.get(term.exactKey) ?? 0, lenNorm);
        matchedDistinctQueryTerms++;
        continue;
      }

      const stemTf = entry.tfMap.get(term.stemKey) ?? 0;
      if (stemTf > 0) {
        score += 0.72 * bm25TermScore(stemTf, docFreq.get(term.stemKey) ?? 0, lenNorm);
        matchedDistinctQueryTerms++;
        continue;
      }

      if (term.skelKey) {
        const skelTf = entry.tfMap.get(term.skelKey) ?? 0;
        if (skelTf > 0) {
          score += 0.45 * bm25TermScore(skelTf, docFreq.get(term.skelKey) ?? 0, lenNorm);
          matchedDistinctQueryTerms++;
        }
      }
    }

    for (const bigramKey of uniqueQueryBigramKeys) {
      const bgTf = entry.tfMap.get(bigramKey) ?? 0;
      if (bgTf > 0) {
        score += 1.5 * bm25TermScore(bgTf, docFreq.get(bigramKey) ?? 0, lenNorm);
      }
    }

    if (score > 0) {
      score *= 1 + 0.45 * (matchedDistinctQueryTerms / queryTerms.length);
      const doc = documents[i];
      if (doc !== undefined) {
        scored.push({ item: doc, score });
      }
    }
  }

  scored.sort((a, bItem) => bItem.score - a.score);
  return scored;
}

/**
 * Fast lexical similarity (token Jaccard + character trigram Dice) in [0, 1].
 */
export function computeLexicalSimilarity(
  a: string,
  b: string,
  normalizer: ArabicNormalizer = defaultArabicNormalizer
): number {
  const normA = normalizer.normalizeForSearch(a);
  const normB = normalizer.normalizeForSearch(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = new Set(normalizer.tokenizeForSearch(normA));
  const tokensB = new Set(normalizer.tokenizeForSearch(normB));

  let tokenIntersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) tokenIntersection++;
  }
  const tokenUnion = tokensA.size + tokensB.size - tokenIntersection;
  const jaccard = tokenUnion > 0 ? tokenIntersection / tokenUnion : 0;

  const trigramsA = extractTrigrams(normA);
  const trigramsB = extractTrigrams(normB);
  let trigramIntersection = 0;
  for (const g of trigramsA) {
    if (trigramsB.has(g)) trigramIntersection++;
  }
  const trigramTotal = trigramsA.size + trigramsB.size;
  const dice = trigramTotal > 0 ? (2 * trigramIntersection) / trigramTotal : 0;

  return 0.55 * jaccard + 0.45 * dice;
}

function extractTrigrams(text: string): Set<string> {
  const padded = `  ${text}  `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

const NEGATION_TOKENS = new Set([
  'لا', 'لم', 'لن', 'ليس', 'ليست', 'غير', 'مش', 'مفيش', 'بدون', 'الغاء',
  'not', 'no', 'never', 'neither', 'without', 'cancel', 'cancelled', 'canceled',
]);

function countNegations(tokens: ReadonlyArray<string>): number {
  let count = 0;
  for (const t of tokens) {
    if (NEGATION_TOKENS.has(t)) count++;
  }
  return count;
}

function cosineSimilarity(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function asMemoryScope(value: unknown): MemoryScope {
  if (value === 'contact' || value === 'chat' || value === 'agent' || value === 'brand') return value;
  return 'contact';
}

function asFactCategory(value: unknown): FactCategory {
  if (value === 'fact' || value === 'preference' || value === 'entity' || value === 'event' || value === 'procedure') return value;
  return 'fact';
}

function asEntityType(value: unknown): EntityType {
  if (value === 'person' || value === 'place' || value === 'org' || value === 'product' || value === 'concept' || value === 'event') return value;
  return 'concept';
}

function asArabicDialect(value: unknown): ArabicDialect {
  const allowed: ArabicDialect[] = ['MSA', 'Gulf', 'Egyptian', 'Levantine', 'Maghrebi', 'English', 'Mixed', 'Unknown'];
  return allowed.find((d) => d === value) ?? 'Unknown';
}

const RESERVED_IDENTITY_KEYS = new Set([
  'brandId', 'brand_id',
  'scope', 'scopeId', 'scope_id',
  'agentId', 'agent_id',
  'runId', 'run_id',
]);

export function stripReservedIdentityKeys(metadata?: Record<string, unknown>): Record<string, unknown> {
  if (!metadata) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (!RESERVED_IDENTITY_KEYS.has(k)) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

const SINGLE_VALUED_SLOT_TOKENS = new Set([
  'email', 'phone', 'mobile', 'address', 'city', 'country', 'price', 'budget', 'deadline', 'name', 'role', 'status',
  'ايميل', 'بريد', 'رقم', 'تليفون', 'موبايل', 'هاتف', 'عنوان', 'مدينه', 'سعر', 'ميزانيه', 'موعد', 'اسم', 'وظيفه',
]);

function hasSingleValuedSlotConflict(tokensA: string[], tokensB: string[]): boolean {
  const setA = new Set(tokensA);
  for (const tok of tokensB) {
    if (SINGLE_VALUED_SLOT_TOKENS.has(tok) && setA.has(tok)) {
      return true;
    }
  }
  return false;
}

function computeSalienceMultiplier(record: EnterpriseMemoryRecord, now: number): number {
  const ageDays = Math.max(0, (now - record.updatedAt) / 86_400_000);
  const recencyFactor = Math.exp(-ageDays / 90);
  const accessBoost = 1 + 0.08 * Math.log1p(Math.max(0, record.accessCount));
  return (0.7 + 0.3 * record.confidence) * (0.35 + 0.65 * recencyFactor) * accessBoost;
}

function readEventRow(row: unknown): EnterpriseMemoryEvent {
  if (!isRecord(row)) throw new Error('Invalid enterprise_memory_events row');
  const {
    id, memory_id, brand_id, scope, scope_id, event,
    old_text, new_text, actor_id, role, run_id, reason, source_message_id, created_at,
  } = row;
  if (
    typeof id !== 'string' || typeof memory_id !== 'string' || typeof brand_id !== 'string' ||
    typeof scope_id !== 'string' || (event !== 'ADD' && event !== 'UPDATE' && event !== 'DELETE') ||
    typeof created_at !== 'number'
  ) {
    throw new Error('Corrupt enterprise_memory_events row');
  }
  return {
    id,
    memoryId: memory_id,
    brandId: brand_id,
    scope: asMemoryScope(scope),
    scopeId: scope_id,
    event,
    oldText: typeof old_text === 'string' ? old_text : undefined,
    newText: typeof new_text === 'string' ? new_text : undefined,
    actorId: typeof actor_id === 'string' ? actor_id : undefined,
    role: typeof role === 'string' ? role : undefined,
    runId: typeof run_id === 'string' ? run_id : undefined,
    reason: typeof reason === 'string' ? reason : undefined,
    sourceMessageId: typeof source_message_id === 'string' ? source_message_id : undefined,
    createdAt: created_at,
  };
}

function readMemoryRow(row: unknown): EnterpriseMemoryRecord {
  if (!isRecord(row)) throw new Error('Invalid enterprise_memories row');
  const {
    id, brand_id, scope, scope_id, agent_id, run_id, text_normalized, text_original, content_hash,
    category, dialect, confidence, source_message_id, metadata_json,
    access_count, last_accessed_at, expires_at, is_deleted, created_at, updated_at,
  } = row;
  if (
    typeof id !== 'string' || typeof brand_id !== 'string' || typeof scope_id !== 'string' ||
    typeof text_normalized !== 'string' || typeof text_original !== 'string' || typeof content_hash !== 'string' ||
    typeof confidence !== 'number' || typeof access_count !== 'number' ||
    typeof is_deleted !== 'number' || typeof created_at !== 'number' || typeof updated_at !== 'number'
  ) {
    throw new Error('Corrupt enterprise_memories row');
  }
  return {
    id,
    brandId: brand_id,
    scope: asMemoryScope(scope),
    scopeId: scope_id,
    agentId: typeof agent_id === 'string' ? agent_id : undefined,
    runId: typeof run_id === 'string' ? run_id : undefined,
    text: text_normalized,
    textOriginal: text_original,
    contentHash: content_hash,
    category: asFactCategory(category),
    dialect: asArabicDialect(dialect),
    confidence,
    sourceMessageId: typeof source_message_id === 'string' ? source_message_id : undefined,
    metadata: parseJsonRecord(metadata_json),
    accessCount: access_count,
    lastAccessedAt: typeof last_accessed_at === 'number' ? last_accessed_at : undefined,
    expiresAt: typeof expires_at === 'number' ? expires_at : undefined,
    isDeleted: is_deleted === 1,
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

function readEntityRow(row: unknown): MemoryEntity {
  if (!isRecord(row)) throw new Error('Invalid memory_entities row');
  const { id, brand_id, scope_id, name, name_normalized, entity_type, summary, metadata_json, created_at, updated_at } = row;
  if (
    typeof id !== 'string' || typeof brand_id !== 'string' || typeof scope_id !== 'string' ||
    typeof name !== 'string' || typeof name_normalized !== 'string' ||
    typeof created_at !== 'number' || typeof updated_at !== 'number'
  ) {
    throw new Error('Corrupt memory_entities row');
  }
  return {
    id,
    brandId: brand_id,
    scopeId: scope_id,
    name,
    nameNormalized: name_normalized,
    entityType: asEntityType(entity_type),
    summary: typeof summary === 'string' ? summary : undefined,
    metadata: parseJsonRecord(metadata_json),
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

function canonicalizeRelation(rawRelation: string): string {
  const trimmed = rawRelation.trim();
  if (!trimmed) {
    throw new Error('Relation cannot be empty');
  }
  if (containsSensitiveCredentials(trimmed)) {
    throw new Error('Relation contains sensitive credentials');
  }
  const scrubbed = scrubCredentials(trimmed);
  if (scrubbed.includes('[REDACTED_CREDENTIAL]')) {
    throw new Error('Relation contains redacted credential pattern');
  }
  const canonical = scrubbed.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!canonical) {
    throw new Error('Relation cannot be empty');
  }
  return canonical;
}

function readRelationshipRow(row: unknown): MemoryRelationship {
  if (!isRecord(row)) throw new Error('Invalid memory_relationships row');
  const {
    id, brand_id, scope_id, source_entity_id, target_entity_id, relation,
    confidence, source_message_id, valid_from, valid_until, invalidated_at, superseded_by, is_valid, created_at,
  } = row;
  if (
    typeof id !== 'string' || typeof brand_id !== 'string' || typeof scope_id !== 'string' ||
    typeof source_entity_id !== 'string' || typeof target_entity_id !== 'string' || typeof relation !== 'string' ||
    typeof confidence !== 'number' || typeof valid_from !== 'number' || typeof is_valid !== 'number' ||
    typeof created_at !== 'number'
  ) {
    throw new Error('Corrupt memory_relationships row');
  }
  return {
    id,
    brandId: brand_id,
    scopeId: scope_id,
    sourceEntityId: source_entity_id,
    targetEntityId: target_entity_id,
    relation,
    confidence,
    sourceMessageId: typeof source_message_id === 'string' ? source_message_id : undefined,
    validFrom: valid_from,
    validUntil: typeof valid_until === 'number' ? valid_until : undefined,
    invalidatedAt: typeof invalidated_at === 'number' ? invalidated_at : undefined,
    supersededBy: typeof superseded_by === 'string' ? superseded_by : undefined,
    isValid: is_valid === 1,
    createdAt: created_at,
  };
}

export class EnterpriseMemoryStore {
  private readonly normalizer: ArabicNormalizer;
  private readonly cache: SemanticMemoryCache<AUDNDecision>;
  private readonly redisCache: RedisMemoryCache;
  private readonly similarityThreshold = 0.45;
  private readonly duplicateThreshold = 0.90;

  constructor(private readonly db: Database, normalizer?: ArabicNormalizer, redisCache?: RedisMemoryCache) {
    this.normalizer = normalizer ?? defaultArabicNormalizer;
    this.cache = new SemanticMemoryCache<AUDNDecision>();
    this.redisCache = redisCache ?? new RedisMemoryCache();
    runMigrations(db, 'memory.enterprise', [{ version: 1, name: 'baseline', up: () => this.initSchema() }]);
  }

  private initSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS enterprise_memories (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        agent_id TEXT,
        run_id TEXT,
        text_normalized TEXT NOT NULL,
        text_original TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        dialect TEXT NOT NULL DEFAULT 'Unknown',
        confidence REAL NOT NULL DEFAULT 1.0,
        source_message_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        expires_at INTEGER,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    addColumnIfMissing(this.db, 'enterprise_memories', 'agent_id', 'agent_id TEXT');
    addColumnIfMissing(this.db, 'enterprise_memories', 'run_id', 'run_id TEXT');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_scope ON enterprise_memories(brand_id, scope, scope_id, is_deleted);');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_hash ON enterprise_memories(brand_id, scope, scope_id, content_hash);');

    this.db.run(`
      CREATE TABLE IF NOT EXISTS enterprise_memory_events (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL,
        brand_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        event TEXT NOT NULL,
        old_text TEXT,
        new_text TEXT,
        actor_id TEXT,
        role TEXT,
        run_id TEXT,
        reason TEXT,
        source_message_id TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_events_lookup ON enterprise_memory_events(brand_id, scope, scope_id, memory_id, created_at);');

    this.db.run(`
      CREATE TABLE IF NOT EXISTS memory_embeddings (
        memory_id TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS memory_entities (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        name TEXT NOT NULL,
        name_normalized TEXT NOT NULL,
        entity_type TEXT NOT NULL DEFAULT 'concept',
        summary TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(brand_id, scope_id, name_normalized)
      );
    `);
    this.db.run('CREATE INDEX IF NOT EXISTS idx_mem_entities_lookup ON memory_entities(brand_id, scope_id, name_normalized);');

    this.db.run(`
      CREATE TABLE IF NOT EXISTS memory_relationships (
        id TEXT PRIMARY KEY,
        brand_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        source_entity_id TEXT NOT NULL REFERENCES memory_entities(id),
        target_entity_id TEXT NOT NULL REFERENCES memory_entities(id),
        relation TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 1.0,
        source_message_id TEXT,
        valid_from INTEGER NOT NULL,
        valid_until INTEGER,
        invalidated_at INTEGER,
        superseded_by TEXT,
        is_valid INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
    `);
    addColumnIfMissing(this.db, 'memory_relationships', 'invalidated_at', 'invalidated_at INTEGER');
    addColumnIfMissing(this.db, 'memory_relationships', 'superseded_by', 'superseded_by TEXT');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_source ON memory_relationships(brand_id, scope_id, source_entity_id, is_valid);');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_target ON memory_relationships(brand_id, scope_id, target_entity_id, is_valid);');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_temporal ON memory_relationships(brand_id, scope_id, source_entity_id, relation, is_valid, valid_from, valid_until);');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS memory_exclusive_relations (
        brand_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        source_entity_id TEXT NOT NULL REFERENCES memory_entities(id),
        relation TEXT NOT NULL,
        PRIMARY KEY (brand_id, scope_id, source_entity_id, relation)
      );
    `);
    // Transaction-time versions are independent of the graph's effective dates.
    // Legacy rows have no reliable transaction history; start at this migration.
    const historyExists = this.db.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_graph_versions'"
    ).get() !== null;
    this.db.run(`
      CREATE TABLE IF NOT EXISTS memory_graph_versions (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('entity', 'relationship')),
        record_id TEXT NOT NULL,
        brand_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mem_graph_version_lookup
        ON memory_graph_versions(kind, brand_id, scope_id, record_id, recorded_at DESC, sequence DESC);
      CREATE INDEX IF NOT EXISTS idx_mem_graph_recorded_at ON memory_graph_versions(recorded_at DESC);
    `);
    if (!historyExists) {
      const recordedAt = Date.now();
      for (const kind of ['entity', 'relationship'] as const) {
        const table = kind === 'entity' ? 'memory_entities' : 'memory_relationships';
        // Bound migration memory even when upgrading large graph tables.
        let cursor = '';
        for (;;) {
          const rows = this.db.query(`SELECT id FROM ${table} WHERE id > ? ORDER BY id LIMIT 200`).all(cursor);
          if (rows.length === 0) break;
          for (const row of rows) {
            if (!isRecord(row) || typeof row.id !== 'string') throw new Error('Invalid graph record ID');
            this.recordGraphVersion(kind, row.id, recordedAt);
            cursor = row.id;
          }
        }
      }
    }
    // Explicit physical removal must not leave a copy of a deleted graph record.
    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS memory_entity_history_delete AFTER DELETE ON memory_entities
      BEGIN
        DELETE FROM memory_graph_versions WHERE kind = 'entity' AND record_id = OLD.id
          AND brand_id = OLD.brand_id AND scope_id = OLD.scope_id;
      END;
      CREATE TRIGGER IF NOT EXISTS memory_relationship_history_delete AFTER DELETE ON memory_relationships
      BEGIN
        DELETE FROM memory_graph_versions WHERE kind = 'relationship' AND record_id = OLD.id
          AND brand_id = OLD.brand_id AND scope_id = OLD.scope_id;
      END;
    `);
  }

  private graphWrite<T>(action: () => T): T {
    // Bun's pinned SQLite types declare immediate() as void.
    const result: { value?: T } = {};
    this.db.transaction(() => { result.value = action(); }).immediate();
    if (result.value === undefined) throw new Error('Graph transaction did not return a result');
    return result.value;
  }

  private graphRecordedAt(): number {
    const latest = this.db.query('SELECT recorded_at FROM memory_graph_versions ORDER BY recorded_at DESC LIMIT 1').get();
    // All rows affected by a transaction share its monotonic recorded-time cutoff.
    return Math.max(Date.now(), isRecord(latest) && typeof latest.recorded_at === 'number' ? latest.recorded_at : 0);
  }

  private recordGraphVersion(kind: 'entity' | 'relationship', id: string, recordedAt: number): void {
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

  private readGraphVersion(row: unknown): unknown {
    if (!isRecord(row) || typeof row.snapshot_json !== 'string') throw new Error('Invalid graph version');
    const snapshot: unknown = JSON.parse(row.snapshot_json);
    return snapshot;
  }

  private hashContent(brandId: string, scope: MemoryScope, scopeId: string, normalized: string): string {
    return createHash('sha256').update(`${brandId}:${scope}:${scopeId}:${normalized}`).digest('hex');
  }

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

  private deterministicMidBandDecision(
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

  private applyAudnDecision(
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

  private insertMemory(ctx: {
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

  private recordEvent(input: {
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
