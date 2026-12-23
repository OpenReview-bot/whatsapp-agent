/**
 * #495 message corrections for SqliteStore, moved out of db.ts (#270) with no behavior change:
 * sender edits and deletes, the bounded buffer for corrections that arrive before their message,
 * the chat preview refresh and the edit history.
 */
import type { Database } from 'bun:sqlite';
import { withLifecycleTxn } from './conversation-lifecycle-store';
import {
  DELETED_MESSAGE_PREVIEW,
  decodeMessage,
  enumColumn,
  numberColumn,
  optionalText,
  sqliteRow,
  textColumn,
  type MessageCorrectionResult,
  type MessageEditRecord,
  type PendingCorrection,
} from './db-decoders';
import type { ChatMessage } from './types';
import { hashChatId, logEvent } from '../observability/safe-log';

export class MessageCorrectionStore {
  constructor(
    private readonly db: Database,
    /** SqliteStore's message read; a correction applies to the stored row. */
    private readonly getMessage: (chatId: string, messageId: string) => ChatMessage | undefined,
    /** #578: SqliteStore keeps the search index in step with the corrected text. */
    private readonly reindexMessageSearchRow: (chatId: string, messageId: string) => void,
  ) {}

  private readonly pendingCorrections = new Map<string, PendingCorrection>();

  /** #495: only the original sender (or the owner's own phone) may correct a message. */
  private correctionActorMatches(existing: ChatMessage, actor?: string, fromMe?: boolean): boolean {
    if (existing.isFromMe) return fromMe === true;
    if (fromMe === true) return false;
    return actor === undefined || actor === existing.sender;
  }

  private bufferCorrection(chatId: string, messageId: string, correction: PendingCorrection): void {
    const key = `${chatId}::${messageId}`;
    const held = this.pendingCorrections.get(key);
    // A delete outranks an earlier edit; a later correction outranks an earlier one.
    if (!held || correction.at >= held.at || (correction.kind === 'delete' && held.kind === 'edit')) {
      this.pendingCorrections.set(key, correction);
    }
    if (this.pendingCorrections.size > 256) {
      const oldest = this.pendingCorrections.keys().next().value;
      if (oldest) this.pendingCorrections.delete(oldest);
    }
  }

  applyBufferedCorrection(msg: ChatMessage): { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string } | undefined {
    const key = `${msg.chatId}::${msg.id}`;
    const held = this.pendingCorrections.get(key);
    if (!held) return undefined;
    this.pendingCorrections.delete(key);
    if (!this.correctionActorMatches(msg, held.actor, held.fromMe)) {
      logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(msg.chatId), kind: held.kind });
      return undefined;
    }
    const result = held.kind === 'edit'
      ? this.applyMessageEdit(msg.chatId, msg.id, { text: held.text ?? '', editedAt: held.at, actor: held.actor, fromMe: held.fromMe })
      : this.applyMessageDelete(msg.chatId, msg.id, { deletedAt: held.at, actor: held.actor, fromMe: held.fromMe });
    return result.applied && result.message
      ? { kind: held.kind, message: result.message, previousText: result.previousText }
      : undefined;
  }

  private refreshChatPreview(chatId: string): void {
    const row = this.db.query(
      'SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1;'
    ).get(chatId);
    if (row === null) return;
    const latest = decodeMessage(row);
    const preview = latest.deletedAt !== undefined
      ? DELETED_MESSAGE_PREVIEW
      : latest.text || (latest.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${latest.type}]`);
    this.db.run('UPDATE chats SET last_message = ?, last_timestamp = ? WHERE id = ?;', [preview, latest.timestamp, chatId]);
  }

  private recordMessageEdit(record: Omit<MessageEditRecord, 'id' | 'createdAt'>): void {
    this.db.run(
      `INSERT INTO message_edits (id, chat_id, message_id, kind, previous_text, new_text, actor, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [crypto.randomUUID(), record.chatId, record.messageId, record.kind, record.previousText,
        record.newText ?? null, record.actor ?? null, record.editedAt, Date.now()],
    );
  }

  /**
   * #495: apply a sender edit. The corrected text replaces the live row;
   * the superseded text is retained in the audit trail only. Unknown ids
   * buffer (bounded) until the original lands; a deleted message can
   * never be edited back to life.
   */
  applyMessageEdit(
    chatId: string, messageId: string,
    input: { text: string; editedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    let result: MessageCorrectionResult = { applied: false };
    withLifecycleTxn(this.db, () => {
      const existing = this.getMessage(chatId, messageId);
      if (!existing) {
        this.bufferCorrection(chatId, messageId, { kind: 'edit', text: input.text, at: input.editedAt, actor: input.actor, fromMe: input.fromMe });
        result = { applied: false, buffered: true };
        return;
      }
      if (existing.deletedAt !== undefined) return;
      if (!this.correctionActorMatches(existing, input.actor, input.fromMe)) {
        logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(chatId), kind: 'edit' });
        return;
      }
      if (existing.text === input.text && existing.editedAt !== undefined) return;
      const previousText = existing.transcription ?? existing.text;
      this.recordMessageEdit({
        chatId, messageId, kind: 'edit', previousText, newText: input.text,
        actor: input.fromMe ? 'me' : input.actor, editedAt: input.editedAt,
      });
      this.db.run(
        'UPDATE messages SET text = ?, edited_at = ?, edit_count = edit_count + 1 WHERE chat_id = ? AND id = ?;',
        [input.text, input.editedAt, chatId, messageId],
      );
      this.reindexMessageSearchRow(chatId, messageId);
      this.refreshChatPreview(chatId);
      result = { applied: true, message: this.getMessage(chatId, messageId), previousText };
    });
    return result;
  }

  /**
   * #495: apply a sender delete ("delete for everyone"). The live row
   * becomes a tombstone with no content; the original text is retained
   * in the audit trail only.
   */
  applyMessageDelete(
    chatId: string, messageId: string,
    input: { deletedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    let result: MessageCorrectionResult = { applied: false };
    withLifecycleTxn(this.db, () => {
      const existing = this.getMessage(chatId, messageId);
      if (!existing) {
        this.bufferCorrection(chatId, messageId, { kind: 'delete', at: input.deletedAt, actor: input.actor, fromMe: input.fromMe });
        result = { applied: false, buffered: true };
        return;
      }
      if (existing.deletedAt !== undefined) return;
      if (!this.correctionActorMatches(existing, input.actor, input.fromMe)) {
        logEvent('warn', 'message_correction_actor_mismatch', { chat: hashChatId(chatId), kind: 'delete' });
        return;
      }
      const previousText = existing.transcription ?? existing.text;
      this.recordMessageEdit({
        chatId, messageId, kind: 'delete', previousText,
        actor: input.fromMe ? 'me' : input.actor, editedAt: input.deletedAt,
      });
      this.db.run(
        'UPDATE messages SET text = ?, transcription = NULL, deleted_at = ? WHERE chat_id = ? AND id = ?;',
        ['', input.deletedAt, chatId, messageId],
      );
      this.reindexMessageSearchRow(chatId, messageId);
      this.refreshChatPreview(chatId);
      result = { applied: true, message: this.getMessage(chatId, messageId), previousText };
    });
    return result;
  }

  /** #495: the audit trail for one message, oldest first. Owner/audit surface only. */
  getMessageEditHistory(chatId: string, messageId: string): MessageEditRecord[] {
    const rows = this.db.query(
      'SELECT * FROM message_edits WHERE chat_id = ? AND message_id = ? ORDER BY edited_at ASC, created_at ASC, rowid ASC;'
    ).all(chatId, messageId);
    return rows.map((value) => {
      const row = sqliteRow(value);
      return {
        id: textColumn(row, 'id'),
        chatId: textColumn(row, 'chat_id'),
        messageId: textColumn(row, 'message_id'),
        kind: enumColumn(row, 'kind', 'edit', 'delete'),
        previousText: textColumn(row, 'previous_text'),
        newText: optionalText(row, 'new_text'),
        actor: optionalText(row, 'actor'),
        editedAt: numberColumn(row, 'edited_at'),
        createdAt: numberColumn(row, 'created_at'),
      };
    });
  }
}
