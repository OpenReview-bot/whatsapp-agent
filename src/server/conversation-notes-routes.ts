/**
 * #905: Operator internal notes HTTP routes (sibling of chat-admin-routes.ts).
 *
 * Notes are never included in model prompts or outbound sends, and note text
 * never enters runtime logs. Actor identity comes strictly from the server-side
 * principal resolver — never from a request payload or unverified header.
 */
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import {
  DEFAULT_NOTES_LIMIT,
  MAX_NOTES_LIMIT,
  MAX_NOTE_BODY_CHARS,
  parseNoteCursor,
} from '../domain/conversation-notes-store';
import { isRecord } from '../domain/sqlite-values';
import { hashChatId, logEvent } from '../observability/safe-log';
import type { ApiDependencies } from './api';
import { boundedQueryInt } from './chat-memory-routes';

const NOTE_BODY_MAX_BYTES = 16_384;

export type ConversationNotesRouteDeps = Pick<ApiDependencies, 'memoryStore' | 'sse'> &
  Partial<Pick<ApiDependencies, 'whatsappClient'>>;

export interface ConversationNotesRouteOptions {
  /** Resolves the authenticated operator actor id for creator-only ownership. */
  resolveActor?: (c: Context) => string;
}

async function resolveChatId(c: Context, deps: ConversationNotesRouteDeps): Promise<string> {
  const raw = c.req.param('chatId') ?? '';
  if (deps.whatsappClient?.canonicalizeJid) {
    return deps.whatsappClient.canonicalizeJid(raw);
  }
  return raw;
}

async function readNoteBody(
  c: Context,
): Promise<{ ok: true; body: string } | { ok: false; status: 400 | 413; error: string }> {
  let raw: string;
  try {
    raw = await readRequestBodyTextWithCap(c.req.raw, NOTE_BODY_MAX_BYTES);
  } catch (err) {
    if (err instanceof MediaTooLargeError) {
      return { ok: false, status: 413, error: 'Request body too large' };
    }
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
  if (!isRecord(parsed) || typeof parsed.body !== 'string') {
    return { ok: false, status: 400, error: 'body must be a non-empty string' };
  }
  const trimmed = parsed.body.trim();
  if (!trimmed || trimmed.length > MAX_NOTE_BODY_CHARS) {
    return {
      ok: false,
      status: 400,
      error: `body must be between 1 and ${MAX_NOTE_BODY_CHARS} characters`,
    };
  }
  return { ok: true, body: trimmed };
}

export function registerConversationNotesRoutes(
  app: Hono,
  deps: ConversationNotesRouteDeps,
  options: ConversationNotesRouteOptions = {},
): void {
  const resolveActor = options.resolveActor ?? (() => 'owner');

  app.get('/api/chats/:chatId/notes', async (c) => {
    const chatId = await resolveChatId(c, deps);
    c.header('Cache-Control', 'no-store');
    if (!deps.memoryStore.getChat(chatId)) {
      return c.json({ error: 'Chat not found' }, 404);
    }
    const limit = boundedQueryInt(c.req.query('limit'), DEFAULT_NOTES_LIMIT, 1, MAX_NOTES_LIMIT);
    const before = c.req.query('before');
    if (before !== undefined && before !== '' && !parseNoteCursor(before)) {
      return c.json({ error: 'Invalid pagination cursor' }, 400);
    }
    const page = deps.memoryStore
      .getConversationNotesStore()
      .listNotesPage(chatId, { limit, before: before || undefined });
    return c.json({
      chatId,
      notes: page.notes,
      currentActorId: resolveActor(c),
      nextCursor: page.nextCursor,
    });
  });

  app.post('/api/chats/:chatId/notes', async (c) => {
    const chatId = await resolveChatId(c, deps);
    c.header('Cache-Control', 'no-store');
    const parsed = await readNoteBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const result = deps.memoryStore.getConversationNotesStore().createNote({
      chatId,
      authorId: resolveActor(c),
      body: parsed.body,
    });
    if (!result.ok) {
      if (result.reason === 'chat_not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: 'Invalid note request' }, 400);
    }
    logEvent('info', 'conversation_note_created', {
      chat: hashChatId(chatId),
      noteId: result.note.id,
      chars: result.note.body.length,
    });
    deps.sse.broadcast('chat_note_updated', { chatId, action: 'created', noteId: result.note.id });
    return c.json({ note: result.note }, 201);
  });

  app.patch('/api/chats/:chatId/notes/:noteId', async (c) => {
    const chatId = await resolveChatId(c, deps);
    const noteId = c.req.param('noteId') ?? '';
    c.header('Cache-Control', 'no-store');
    const parsed = await readNoteBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const result = deps.memoryStore.getConversationNotesStore().updateNote({
      chatId,
      noteId,
      actorId: resolveActor(c),
      body: parsed.body,
    });
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Note not found' }, 404);
      if (result.reason === 'forbidden') {
        return c.json({ error: 'Only the note creator can edit this note' }, 403);
      }
      return c.json({ error: 'Invalid note update' }, 400);
    }
    logEvent('info', 'conversation_note_updated', {
      chat: hashChatId(chatId),
      noteId: result.note.id,
      chars: result.note.body.length,
    });
    deps.sse.broadcast('chat_note_updated', { chatId, action: 'updated', noteId: result.note.id });
    return c.json({ note: result.note });
  });

  app.delete('/api/chats/:chatId/notes/:noteId', async (c) => {
    const chatId = await resolveChatId(c, deps);
    const noteId = c.req.param('noteId') ?? '';
    c.header('Cache-Control', 'no-store');

    const result = deps.memoryStore.getConversationNotesStore().deleteNote({
      chatId,
      noteId,
      actorId: resolveActor(c),
    });
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Note not found' }, 404);
      return c.json({ error: 'Only the note creator can delete this note' }, 403);
    }
    logEvent('info', 'conversation_note_deleted', {
      chat: hashChatId(chatId),
      noteId: result.id,
    });
    deps.sse.broadcast('chat_note_updated', { chatId, action: 'deleted', noteId: result.id });
    return c.json({ deleted: true, id: result.id });
  });
}
