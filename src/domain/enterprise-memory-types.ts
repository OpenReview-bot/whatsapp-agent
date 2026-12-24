import type { ArabicDialect } from './arabic-normalizer';

/** Records, inputs, results and resolver types of the enterprise memory store. */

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
