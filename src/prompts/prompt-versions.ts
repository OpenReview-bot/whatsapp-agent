/**
 * #459 (composition half): prompt layers as immutable, versioned records with a pointer that
 * resolves per run. This module stores and composes; it does not decide anything and does not
 * own a single line of prompt text. Nothing here is wired into the moderator: changing what the
 * moderator decides is a different, off-limits piece of work.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { sqliteTransaction } from '../domain/sqlite-values';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

/** The layers compose in this order, always. A caller cannot reorder them. */
export const PROMPT_LAYERS = ['platform', 'tenant', 'campaign'] as const;
export type PromptLayer = (typeof PROMPT_LAYERS)[number];

/** The issue's cap: a layer that has grown past this is not a layer any more. */
export const MAX_LAYER_LINES = 200;

export interface PromptVersion {
  id: string;
  /** The brand or tenant the version belongs to. */
  scopeId: string;
  layer: PromptLayer;
  /** Rises by one per version within a scope and layer. */
  version: number;
  content: string;
  /** SHA-256 of the content, so two identical versions are recognisable without comparing text. */
  contentHash: string;
  createdAt: number;
  publishedAt?: number;
}

export class PromptVersionError extends Error {
  constructor(readonly code: 'too_many_lines' | 'gate_failed' | 'not_found' | 'immutable' | 'cross_scope' | 'empty', message: string) {
    super(message);
    this.name = 'PromptVersionError';
  }
}

const LAYER_NAMES = new Set<string>(PROMPT_LAYERS);
const isPromptLayer = (value: unknown): value is PromptLayer => typeof value === 'string' && LAYER_NAMES.has(value);

export const layerLineCount = (content: string): number => content.split('\n').filter((line) => line.trim().length > 0).length;

export class PromptVersionStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('promptVersions') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'prompts.versions', [
      { version: 1, name: 'prompt-versions', up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS prompt_versions (
            id TEXT PRIMARY KEY,
            scope_id TEXT NOT NULL,
            layer TEXT NOT NULL,
            version INTEGER NOT NULL,
            content TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            published_at INTEGER,
            UNIQUE (scope_id, layer, version)
          )`);
        db.run(`
          CREATE TABLE IF NOT EXISTS prompt_pointers (
            scope_id TEXT NOT NULL,
            layer TEXT NOT NULL,
            version_id TEXT NOT NULL,
            moved_at INTEGER NOT NULL,
            PRIMARY KEY (scope_id, layer)
          )`);
        // A published prompt that can be edited in place is not a version. The database, not
        // the code, is what makes that true: an UPDATE of the content aborts.
        db.run(`
          CREATE TRIGGER IF NOT EXISTS prompt_versions_immutable
          BEFORE UPDATE OF content ON prompt_versions
          WHEN OLD.content IS NOT NEW.content
          BEGIN SELECT RAISE(ABORT, 'prompt version content is immutable'); END`);
      } }
    ]);
  }

  /** Writes a new version. The content of an existing version can never be replaced. */
  createVersion(input: { scopeId: string; layer: PromptLayer; content: string; now?: number }): PromptVersion {
    if (!isPromptLayer(input.layer)) throw new PromptVersionError('not_found', `Unknown prompt layer: ${String(input.layer)}`);
    if (!input.scopeId.trim()) throw new PromptVersionError('empty', 'A prompt version needs a scope');
    if (!input.content.trim()) throw new PromptVersionError('empty', 'A prompt version needs content');
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', () => {
      const row = this.db.query('SELECT MAX(version) AS last FROM prompt_versions WHERE scope_id = ? AND layer = ?')
        .get(input.scopeId, input.layer);
      const lastRow = row === null ? undefined : asRecord(row);
      const last = typeof lastRow?.last === 'number' ? lastRow.last : 0;
      const id = randomUUID();
      const contentHash = createHash('sha256').update(input.content).digest('hex');
      this.db.run(
        `INSERT INTO prompt_versions (id, scope_id, layer, version, content, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, input.scopeId, input.layer, last + 1, input.content, contentHash, now]
      );
      return this.requireVersion(id);
    });
  }

  getVersion(id: string): PromptVersion | undefined {
    const row = this.db.query('SELECT * FROM prompt_versions WHERE id = ?').get(id);
    return row ? decodeVersion(row) : undefined;
  }

  listVersions(scopeId: string, layer: PromptLayer): PromptVersion[] {
    return this.db.query('SELECT * FROM prompt_versions WHERE scope_id = ? AND layer = ? ORDER BY version')
      .all(scopeId, layer)
      .map(decodeVersion);
  }

  /** The version the pointer resolves to right now, or undefined when the layer is unpublished. */
  pointedVersion(scopeId: string, layer: PromptLayer): PromptVersion | undefined {
    const row = this.db.query('SELECT version_id FROM prompt_pointers WHERE scope_id = ? AND layer = ?')
      .get(scopeId, layer);
    const pointerRow = row === null ? undefined : asRecord(row);
    const versionId = typeof pointerRow?.version_id === 'string' ? pointerRow.version_id : undefined;
    return versionId ? this.getVersion(versionId) : undefined;
  }

  /**
   * Moves the pointer to a version in the same scope. A pointer that could name another
   * tenant's version would let one brand publish another's prompt, so it is refused here.
   */
  movePointer(input: { scopeId: string; layer: PromptLayer; versionId: string; now?: number }): PromptVersion {
    const version = this.requireVersion(input.versionId);
    if (version.scopeId !== input.scopeId || version.layer !== input.layer) {
      throw new PromptVersionError('cross_scope', 'A pointer may only name a version from its own scope and layer');
    }
    this.db.run(
      `INSERT INTO prompt_pointers (scope_id, layer, version_id, moved_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (scope_id, layer) DO UPDATE SET version_id = excluded.version_id, moved_at = excluded.moved_at`,
      [input.scopeId, input.layer, input.versionId, input.now ?? Date.now()]
    );
    this.db.run('UPDATE prompt_versions SET published_at = COALESCE(published_at, ?) WHERE id = ?', [input.now ?? Date.now(), input.versionId]);
    return this.requireVersion(input.versionId);
  }

  close(): void {
    this.db.close();
  }

  private requireVersion(id: string): PromptVersion {
    const version = this.getVersion(id);
    if (!version) throw new PromptVersionError('not_found', 'Prompt version not found');
    return version;
  }
}

/** Narrows a driver row to plain fields without asserting a shape the driver did not promise. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('prompt version row is not an object');
  return Object.fromEntries(Object.entries(value));
}

function decodeVersion(row: unknown): PromptVersion {
  const rec = asRecord(row);
  const layer = rec.layer;
  if (!isPromptLayer(layer)) throw new Error('prompt version row has an unknown layer');
  return {
    id: typeof rec.id === 'string' ? rec.id : '',
    scopeId: typeof rec.scope_id === 'string' ? rec.scope_id : '',
    layer,
    version: typeof rec.version === 'number' ? rec.version : 0,
    content: typeof rec.content === 'string' ? rec.content : '',
    contentHash: typeof rec.content_hash === 'string' ? rec.content_hash : '',
    createdAt: typeof rec.created_at === 'number' ? rec.created_at : 0,
    ...(typeof rec.published_at === 'number' ? { publishedAt: rec.published_at } : {}),
  };
}
