import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import { isRecord } from './sqlite-values';

/** Records a graph row's current snapshot; the baseline migration backfills history with it. */
export type RecordGraphVersion = (kind: 'entity' | 'relationship', id: string, recordedAt: number) => void;

/** Versioned schema of the enterprise memory store: memories, events, entities and relationships. */
export function migrateEnterpriseMemorySchema(db: Database, recordGraphVersion: RecordGraphVersion): void {
  runMigrations(db, 'memory.enterprise', [{ version: 1, name: 'baseline', up: () => initSchema(db, recordGraphVersion) }]);
}

function initSchema(db: Database, recordGraphVersion: RecordGraphVersion): void {
  db.run(`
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
  addColumnIfMissing(db, 'enterprise_memories', 'agent_id', 'agent_id TEXT');
  addColumnIfMissing(db, 'enterprise_memories', 'run_id', 'run_id TEXT');
  db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_scope ON enterprise_memories(brand_id, scope, scope_id, is_deleted);');
  db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_hash ON enterprise_memories(brand_id, scope, scope_id, content_hash);');

  db.run(`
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
  db.run('CREATE INDEX IF NOT EXISTS idx_ent_mem_events_lookup ON enterprise_memory_events(brand_id, scope, scope_id, memory_id, created_at);');

  db.run(`
    CREATE TABLE IF NOT EXISTS memory_embeddings (
      memory_id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      vector_json TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.run(`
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
  db.run('CREATE INDEX IF NOT EXISTS idx_mem_entities_lookup ON memory_entities(brand_id, scope_id, name_normalized);');

  db.run(`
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
  addColumnIfMissing(db, 'memory_relationships', 'invalidated_at', 'invalidated_at INTEGER');
  addColumnIfMissing(db, 'memory_relationships', 'superseded_by', 'superseded_by TEXT');
  db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_source ON memory_relationships(brand_id, scope_id, source_entity_id, is_valid);');
  db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_target ON memory_relationships(brand_id, scope_id, target_entity_id, is_valid);');
  db.run('CREATE INDEX IF NOT EXISTS idx_mem_rel_temporal ON memory_relationships(brand_id, scope_id, source_entity_id, relation, is_valid, valid_from, valid_until);');
  db.run(`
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
  const historyExists = db.query(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_graph_versions'"
  ).get() !== null;
  db.run(`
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
        const rows = db.query(`SELECT id FROM ${table} WHERE id > ? ORDER BY id LIMIT 200`).all(cursor);
        if (rows.length === 0) break;
        for (const row of rows) {
          if (!isRecord(row) || typeof row.id !== 'string') throw new Error('Invalid graph record ID');
          recordGraphVersion(kind, row.id, recordedAt);
          cursor = row.id;
        }
      }
    }
  }
  // Explicit physical removal must not leave a copy of a deleted graph record.
  db.run(`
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
