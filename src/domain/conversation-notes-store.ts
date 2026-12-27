/**
 * #905: Operator internal notes on a conversation.
 *
 * Notes are strictly internal — never injected into model prompts and never sent
 * to customers. Edit and delete operations enforce creator ownership atomically.
 * Data-subject erasure (src/persistence/data-subject/inventory.ts) owns contact
 * lifetimes; operational ledger retention does not touch this table.
 */
import type { Database } from 'bun:sqlite';
import {
  readSqliteNumber,
  readSqliteRow,
  readSqliteText,
  sqliteTransaction,
} from './sqlite-values';
import type { ChatSummary } from './types';

export const MAX_NOTE_BODY_CHARS = 4_000;
export const MAX_AUTHOR_ID_CHARS = 128;
export const DEFAULT_NOTES_LIMIT = 50;
export const MAX_NOTES_LIMIT = 200;

export interface ConversationNote {
  readonly id: string;
  readonly chatId: string;
  readonly authorId: string;
  readonly body: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type NoteMutationFailure =
  | { ok: false; reason: 'chat_not_found' | 'not_found' | 'forbidden' | 'invalid_body' | 'invalid_author' };

export type NoteMutationResult = { ok: true; note: ConversationNote } | NoteMutationFailure;
export type NoteDeleteResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'not_found' | 'forbidden' };

export function createConversationNotesTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS conversation_notes (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_conversation_notes_chat_time ON conversation_notes(chat_id, created_at DESC, id DESC);',
  );
}

function decodeNote(value: unknown): ConversationNote {
  const row = readSqliteRow(value);
  return {
    id: readSqliteText(row, 'id'),
    chatId: readSqliteText(row, 'chat_id'),
    authorId: readSqliteText(row, 'author_id'),
    body: readSqliteText(row, 'body'),
    createdAt: readSqliteNumber(row, 'created_at'),
    updatedAt: readSqliteNumber(row, 'updated_at'),
  };
}

function normalizeBody(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NOTE_BODY_CHARS) return undefined;
  return trimmed;
}

function normalizeAuthorId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AUTHOR_ID_CHARS) return undefined;
  return trimmed;
}

export interface ConversationNotePage {
  readonly notes: ConversationNote[];
  readonly nextCursor: string | null;
}

export interface ParsedNoteCursor {
  readonly createdAt: number;
  readonly id: string;
}

export function encodeNoteCursor(note: Pick<ConversationNote, 'createdAt' | 'id'>): string {
  return `${note.createdAt}:${note.id}`;
}

export function parseNoteCursor(raw: string): ParsedNoteCursor | undefined {
  const sep = raw.indexOf(':');
  if (sep <= 0 || sep === raw.length - 1) return undefined;
  const createdAtRaw = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (!/^\d+$/.test(createdAtRaw) || !id) return undefined;
  const createdAt = Number(createdAtRaw);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) return undefined;
  return { createdAt, id };
}

export class ConversationNotesStore {
  constructor(
    private readonly db: Database,
    private readonly getChat: (chatId: string) => ChatSummary | undefined,
  ) {}

  listNotesPage(
    chatId: string,
    options: { limit?: number; before?: string } = {},
  ): ConversationNotePage {
    const rawLimit = options.limit ?? DEFAULT_NOTES_LIMIT;
    const bounded = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_NOTES_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_NOTES_LIMIT;
    const cursor = options.before ? parseNoteCursor(options.before) : undefined;
    const rows = cursor
      ? this.db
        .query(
          `SELECT id, chat_id, author_id, body, created_at, updated_at
           FROM conversation_notes
           WHERE chat_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?;`,
        )
        .all(chatId, cursor.createdAt, cursor.createdAt, cursor.id, bounded + 1)
      : this.db
        .query(
          `SELECT id, chat_id, author_id, body, created_at, updated_at
           FROM conversation_notes
           WHERE chat_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?;`,
        )
        .all(chatId, bounded + 1);
    const decoded = rows.map(decodeNote);
    const hasMore = decoded.length > bounded;
    const page = hasMore ? decoded.slice(0, bounded) : decoded;
    const last = hasMore ? page[page.length - 1] : undefined;
    return {
      notes: page,
      nextCursor: last ? encodeNoteCursor(last) : null,
    };
  }

  listNotes(chatId: string, options: { limit?: number; before?: string } = {}): ConversationNote[] {
    return this.listNotesPage(chatId, options).notes;
  }

  getNote(chatId: string, noteId: string): ConversationNote | undefined {
    const row = this.db
      .query(
        `SELECT id, chat_id, author_id, body, created_at, updated_at
         FROM conversation_notes
         WHERE chat_id = ? AND id = ?;`,
      )
      .get(chatId, noteId);
    return row === null ? undefined : decodeNote(row);
  }

  createNote(input: { chatId: string; authorId: string; body: string; now?: number }): NoteMutationResult {
    const authorId = normalizeAuthorId(input.authorId);
    if (!authorId) return { ok: false, reason: 'invalid_author' };
    const body = normalizeBody(input.body);
    if (!body) return { ok: false, reason: 'invalid_body' };
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', (): NoteMutationResult => {
      if (!this.getChat(input.chatId)) return { ok: false, reason: 'chat_not_found' };
      const id = crypto.randomUUID();
      this.db.run(
        `INSERT INTO conversation_notes (id, chat_id, author_id, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?);`,
        [id, input.chatId, authorId, body, now, now],
      );
      return {
        ok: true,
        note: { id, chatId: input.chatId, authorId, body, createdAt: now, updatedAt: now },
      };
    });
  }

  updateNote(input: {
    chatId: string;
    noteId: string;
    actorId: string;
    body: string;
    now?: number;
  }): NoteMutationResult {
    const actorId = normalizeAuthorId(input.actorId);
    if (!actorId) return { ok: false, reason: 'invalid_author' };
    const body = normalizeBody(input.body);
    if (!body) return { ok: false, reason: 'invalid_body' };
    const now = input.now ?? Date.now();
    return sqliteTransaction(this.db, 'immediate', (): NoteMutationResult => {
      const existing = this.getNote(input.chatId, input.noteId);
      if (!existing) return { ok: false, reason: 'not_found' };
      if (existing.authorId !== actorId) return { ok: false, reason: 'forbidden' };
      const updated = this.db.run(
        `UPDATE conversation_notes
         SET body = ?, updated_at = ?
         WHERE id = ? AND chat_id = ? AND author_id = ?;`,
        [body, now, input.noteId, input.chatId, actorId],
      );
      if (updated.changes === 0) return { ok: false, reason: 'forbidden' };
      return {
        ok: true,
        note: { ...existing, body, updatedAt: now },
      };
    });
  }

  deleteNote(input: { chatId: string; noteId: string; actorId: string }): NoteDeleteResult {
    const actorId = normalizeAuthorId(input.actorId);
    if (!actorId) return { ok: false, reason: 'forbidden' };
    return sqliteTransaction(this.db, 'immediate', (): NoteDeleteResult => {
      const existing = this.getNote(input.chatId, input.noteId);
      if (!existing) return { ok: false, reason: 'not_found' };
      if (existing.authorId !== actorId) return { ok: false, reason: 'forbidden' };
      const deleted = this.db.run(
        'DELETE FROM conversation_notes WHERE id = ? AND chat_id = ? AND author_id = ?;',
        [input.noteId, input.chatId, actorId],
      );
      if (deleted.changes === 0) return { ok: false, reason: 'forbidden' };
      return { ok: true, id: input.noteId };
    });
  }
}
