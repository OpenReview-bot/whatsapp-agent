/**
 * #579: SQLite store for durable media descriptors, in the main
 * database beside the messages they describe. The descriptor survives
 * byte pruning (re-download stays possible while the provider serves
 * the media) and is contact data for erasure purposes (#249): deleting
 * the rows orphans their cache files, which the cache sweep removes.
 *
 * `retrieval_json` holds the transport retrieval material (Baileys
 * media key/CDN path, Meta media id). It is secret-adjacent: the
 * privacy export redacts it (see data-subject inventory) and no log,
 * catalog event or API response ever carries it.
 */

import type { Database } from 'bun:sqlite';
import { isRecord } from './sqlite-values';
import type {
  MediaDescriptor,
  MediaDescriptorInput,
  MediaKind,
  MediaRetrievalMaterial,
  MediaState,
  MediaTransport,
  MediaUnavailableReason,
} from './media-descriptor';

export function createMediaDescriptorTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS media_descriptors (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      transport TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'available',
      mimetype TEXT,
      file_name TEXT,
      size_bytes INTEGER,
      width INTEGER,
      height INTEGER,
      duration_seconds INTEGER,
      sha256 TEXT,
      view_once INTEGER NOT NULL DEFAULT 0,
      unavailable_reason TEXT,
      thumbnail_sha256 TEXT,
      cached_sha256 TEXT,
      cached_bytes INTEGER,
      last_access_at INTEGER,
      retrieval_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    );
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_media_descriptors_chat ON media_descriptors(chat_id, created_at DESC);');
  db.run('CREATE INDEX IF NOT EXISTS idx_media_descriptors_cached ON media_descriptors(cached_sha256);');
  db.run('CREATE INDEX IF NOT EXISTS idx_media_descriptors_state ON media_descriptors(state, last_access_at);');
}

const KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'document', 'sticker'];
const STATES: readonly MediaState[] = ['available', 'cached', 'expired', 'revoked', 'too_large'];
const REASONS: readonly MediaUnavailableReason[] = ['missing_key', 'view_once', 'deleted'];

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseRetrieval(raw: unknown): MediaRetrievalMaterial | undefined {
  if (typeof raw !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.transport === 'meta-cloud' && typeof parsed.mediaId === 'string') {
    return { transport: 'meta-cloud', mediaId: parsed.mediaId };
  }
  if (parsed.transport === 'baileys') {
    return {
      transport: 'baileys',
      ...(text(parsed.directPath) ? { directPath: text(parsed.directPath) } : {}),
      ...(text(parsed.url) ? { url: text(parsed.url) } : {}),
      ...(text(parsed.mediaKey) ? { mediaKey: text(parsed.mediaKey) } : {}),
      ...(text(parsed.fileEncSha256) ? { fileEncSha256: text(parsed.fileEncSha256) } : {}),
    };
  }
  return undefined;
}

function decodeDescriptor(row: Record<string, unknown>): MediaDescriptor | undefined {
  const retrieval = parseRetrieval(row.retrieval_json);
  const kind = KINDS.find((k) => k === row.kind);
  const state = STATES.find((s) => s === row.state);
  const transport: MediaTransport | undefined =
    row.transport === 'baileys' || row.transport === 'meta-cloud' ? row.transport : undefined;
  const chatId = text(row.chat_id);
  const messageId = text(row.message_id);
  if (!retrieval || !kind || !state || !transport || !chatId || !messageId) return undefined;
  const reason = REASONS.find((r) => r === row.unavailable_reason);
  return {
    chatId,
    messageId,
    kind,
    transport,
    state,
    ...(text(row.mimetype) ? { mimetype: text(row.mimetype) } : {}),
    ...(text(row.file_name) ? { fileName: text(row.file_name) } : {}),
    ...(num(row.size_bytes) !== undefined ? { sizeBytes: num(row.size_bytes) } : {}),
    ...(num(row.width) !== undefined ? { width: num(row.width) } : {}),
    ...(num(row.height) !== undefined ? { height: num(row.height) } : {}),
    ...(num(row.duration_seconds) !== undefined ? { durationSeconds: num(row.duration_seconds) } : {}),
    ...(text(row.sha256) ? { sha256: text(row.sha256) } : {}),
    viewOnce: row.view_once === 1,
    ...(reason ? { unavailableReason: reason } : {}),
    hasThumbnail: text(row.thumbnail_sha256) !== undefined,
    ...(text(row.thumbnail_sha256) ? { thumbnailSha256: text(row.thumbnail_sha256) } : {}),
    ...(text(row.cached_sha256) ? { cachedSha256: text(row.cached_sha256) } : {}),
    ...(num(row.cached_bytes) !== undefined ? { cachedBytes: num(row.cached_bytes) } : {}),
    ...(num(row.last_access_at) !== undefined ? { lastAccessAt: num(row.last_access_at) } : {}),
    createdAt: num(row.created_at) ?? 0,
    updatedAt: num(row.updated_at) ?? 0,
    retrieval,
  };
}

export class MediaDescriptorStore {
  constructor(private readonly db: Database) {}

  /**
   * Persists (or refreshes) the descriptor for one message. A refresh
   * never resurrects a revoked/expired descriptor and never drops
   * cached-byte bookkeeping: replays and history re-syncs are safe.
   */
  upsert(chatId: string, messageId: string, input: MediaDescriptorInput, now = Date.now()): MediaDescriptor {
    const existing = this.get(chatId, messageId);
    const thumbnailSha = existing?.thumbnailSha256;
    this.db.query(`
      INSERT INTO media_descriptors (
        chat_id, message_id, kind, transport, state, mimetype, file_name, size_bytes,
        width, height, duration_seconds, sha256, view_once, unavailable_reason,
        thumbnail_sha256, cached_sha256, cached_bytes, last_access_at, retrieval_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, message_id) DO UPDATE SET
        kind = excluded.kind,
        transport = excluded.transport,
        mimetype = COALESCE(excluded.mimetype, media_descriptors.mimetype),
        file_name = COALESCE(excluded.file_name, media_descriptors.file_name),
        size_bytes = COALESCE(excluded.size_bytes, media_descriptors.size_bytes),
        width = COALESCE(excluded.width, media_descriptors.width),
        height = COALESCE(excluded.height, media_descriptors.height),
        duration_seconds = COALESCE(excluded.duration_seconds, media_descriptors.duration_seconds),
        sha256 = COALESCE(excluded.sha256, media_descriptors.sha256),
        view_once = MAX(media_descriptors.view_once, excluded.view_once),
        unavailable_reason = COALESCE(media_descriptors.unavailable_reason, excluded.unavailable_reason),
        retrieval_json = excluded.retrieval_json,
        updated_at = excluded.updated_at
    `).run(
      chatId, messageId, input.kind, input.transport,
      existing?.state ?? 'available',
      input.mimetype ?? null, input.fileName ?? null, input.sizeBytes ?? null,
      input.width ?? null, input.height ?? null, input.durationSeconds ?? null,
      input.sha256 ?? null, input.viewOnce ? 1 : 0,
      input.unavailableReason ?? (input.viewOnce ? 'view_once' : null),
      thumbnailSha ?? null,
      existing?.cachedSha256 ?? null, existing?.cachedBytes ?? null, existing?.lastAccessAt ?? null,
      JSON.stringify(input.retrieval),
      existing?.createdAt ?? now, now
    );
    const stored = this.get(chatId, messageId);
    if (!stored) throw new Error('Media descriptor could not be persisted');
    return stored;
  }

  get(chatId: string, messageId: string): MediaDescriptor | undefined {
    const row = this.db.query('SELECT * FROM media_descriptors WHERE chat_id = ? AND message_id = ?')
      .get(chatId, messageId);
    return isRecord(row) ? decodeDescriptor(row) : undefined;
  }

  /** Batch lookup for message-list enrichment, keyed by message id. */
  listForChat(chatId: string, messageIds: readonly string[]): Map<string, MediaDescriptor> {
    const found = new Map<string, MediaDescriptor>();
    if (messageIds.length === 0) return found;
    const placeholders = messageIds.map(() => '?').join(', ');
    const rows = this.db.query(`SELECT * FROM media_descriptors WHERE chat_id = ? AND message_id IN (${placeholders})`)
      .all(chatId, ...messageIds);
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const descriptor = decodeDescriptor(row);
      if (descriptor) found.set(descriptor.messageId, descriptor);
    }
    return found;
  }

  setState(chatId: string, messageId: string, state: MediaState, now = Date.now()): void {
    this.db.query('UPDATE media_descriptors SET state = ?, updated_at = ? WHERE chat_id = ? AND message_id = ?')
      .run(state, now, chatId, messageId);
  }

  /** #495 hook: a deleted message's media becomes unretrievable. */
  revoke(chatId: string, messageId: string, now = Date.now()): void {
    this.db.query(`
      UPDATE media_descriptors SET state = 'revoked', unavailable_reason = 'deleted', updated_at = ?
      WHERE chat_id = ? AND message_id = ?
    `).run(now, chatId, messageId);
  }

  markCached(chatId: string, messageId: string, sha256: string, bytes: number, now = Date.now()): void {
    this.db.query(`
      UPDATE media_descriptors
      SET state = 'cached', cached_sha256 = ?, cached_bytes = ?, sha256 = COALESCE(sha256, ?),
          last_access_at = ?, updated_at = ?
      WHERE chat_id = ? AND message_id = ?
    `).run(sha256, bytes, sha256, now, now, chatId, messageId);
  }

  /** Byte pruning: the descriptor stays, the cached-bytes claim goes. */
  clearCached(chatId: string, messageId: string, now = Date.now()): void {
    this.db.query(`
      UPDATE media_descriptors
      SET state = CASE WHEN state = 'cached' THEN 'available' ELSE state END,
          cached_sha256 = NULL, cached_bytes = NULL, updated_at = ?
      WHERE chat_id = ? AND message_id = ?
    `).run(now, chatId, messageId);
  }

  setThumbnail(chatId: string, messageId: string, thumbnailSha256: string, now = Date.now()): void {
    this.db.query('UPDATE media_descriptors SET thumbnail_sha256 = ?, updated_at = ? WHERE chat_id = ? AND message_id = ?')
      .run(thumbnailSha256, now, chatId, messageId);
  }

  touchAccess(chatId: string, messageId: string, now = Date.now()): void {
    this.db.query('UPDATE media_descriptors SET last_access_at = ? WHERE chat_id = ? AND message_id = ?')
      .run(now, chatId, messageId);
  }

  /** Deletes a chat's descriptors; returns cache hashes that may now be orphaned. */
  deleteForChat(chatId: string): string[] {
    const rows = this.db.query('SELECT cached_sha256, thumbnail_sha256 FROM media_descriptors WHERE chat_id = ?').all(chatId);
    const hashes = new Set<string>();
    for (const row of rows) {
      if (!isRecord(row)) continue;
      for (const value of [row.cached_sha256, row.thumbnail_sha256]) {
        if (typeof value === 'string' && value) hashes.add(value);
      }
    }
    this.db.query('DELETE FROM media_descriptors WHERE chat_id = ?').run(chatId);
    return [...hashes].filter((sha) => !this.isReferenced(sha));
  }

  /** True while any descriptor still claims these bytes (content-hash dedupe). */
  isReferenced(sha256: string): boolean {
    const row = this.db.query(
      'SELECT 1 AS hit FROM media_descriptors WHERE cached_sha256 = ? OR thumbnail_sha256 = ? LIMIT 1'
    ).get(sha256, sha256);
    return isRecord(row);
  }

  referencedShas(): Set<string> {
    const rows = this.db.query(
      'SELECT cached_sha256, thumbnail_sha256 FROM media_descriptors WHERE cached_sha256 IS NOT NULL OR thumbnail_sha256 IS NOT NULL'
    ).all();
    const shas = new Set<string>();
    for (const row of rows) {
      if (!isRecord(row)) continue;
      for (const value of [row.cached_sha256, row.thumbnail_sha256]) {
        if (typeof value === 'string' && value) shas.add(value);
      }
    }
    return shas;
  }

  /** Cached descriptors ordered least-recently-accessed first, for retention pruning. */
  cachedByAccess(): MediaDescriptor[] {
    const rows = this.db.query(
      "SELECT * FROM media_descriptors WHERE state = 'cached' ORDER BY COALESCE(last_access_at, updated_at) ASC"
    ).all();
    const descriptors: MediaDescriptor[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const descriptor = decodeDescriptor(row);
      if (descriptor) descriptors.push(descriptor);
    }
    return descriptors;
  }

  countByState(): Record<MediaState, number> {
    const counts: Record<MediaState, number> = { available: 0, cached: 0, expired: 0, revoked: 0, too_large: 0 };
    const rows = this.db.query('SELECT state, COUNT(*) AS n FROM media_descriptors GROUP BY state').all();
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const state = STATES.find((s) => s === row.state);
      if (state && typeof row.n === 'number') counts[state] = row.n;
    }
    return counts;
  }
}
