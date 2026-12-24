/**
 * Row readers and value guards for EnterpriseMemoryStore, moved out of enterprise-memory.ts (#270)
 * with no behavior change: scope, category and entity coercion, reserved identity keys, slot
 * conflict and salience helpers, and the memory, event, entity and relationship row decoders.
 */
import type { ArabicDialect } from './arabic-normalizer';
import { scrubCredentials } from './credential-scrubber';
import type {
  EnterpriseMemoryEvent,
  EnterpriseMemoryRecord,
  EntityType,
  FactCategory,
  MemoryEntity,
  MemoryRelationship,
  MemoryScope,
} from './enterprise-memory-types';
import { isRecord } from './sqlite-values';
import { containsSensitiveCredentials } from './user-memory';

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

export function hasSingleValuedSlotConflict(tokensA: string[], tokensB: string[]): boolean {
  const setA = new Set(tokensA);
  for (const tok of tokensB) {
    if (SINGLE_VALUED_SLOT_TOKENS.has(tok) && setA.has(tok)) {
      return true;
    }
  }
  return false;
}

export function computeSalienceMultiplier(record: EnterpriseMemoryRecord, now: number): number {
  const ageDays = Math.max(0, (now - record.updatedAt) / 86_400_000);
  const recencyFactor = Math.exp(-ageDays / 90);
  const accessBoost = 1 + 0.08 * Math.log1p(Math.max(0, record.accessCount));
  return (0.7 + 0.3 * record.confidence) * (0.35 + 0.65 * recencyFactor) * accessBoost;
}

export function readEventRow(row: unknown): EnterpriseMemoryEvent {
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

export function readMemoryRow(row: unknown): EnterpriseMemoryRecord {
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

export function readEntityRow(row: unknown): MemoryEntity {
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

export function canonicalizeRelation(rawRelation: string): string {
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

export function readRelationshipRow(row: unknown): MemoryRelationship {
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
