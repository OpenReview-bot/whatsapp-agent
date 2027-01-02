import { isNativeChoiceReceipt } from './interactive-message';
import {
  validateContactCardPayload,
  validateLiveLocationPayload,
  validateLocationPayload,
} from './location-contact-message';
import type { MediaCache } from './media-cache';
import { MEDIA_CAPS, mediaAffordance, type MediaDescriptor } from './media-descriptor';
import type { MediaDescriptorStore } from './media-descriptor-store';
import { toPollSnapshot } from './poll-message';
import {
  type ResolvedMessageRow,
} from './message-search';
import type {
  ChatMessage,
  HistoryCoverage,
  HistoryCoverageRollup,
  MessageIngestProvenance,
} from './types';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

import {
  advancedStatus,
  sqliteRow,
  textColumn,
  numberColumn,
  optionalText,
  enumColumn,
  phoneFromChatId,
  DELETED_MESSAGE_PREVIEW,
  supportsNativeChoice,
  decodeMessage,
  type MessageEditRecord,
  type MessageCorrectionResult,
} from './db-decoders';

import { SqliteStoreChats } from './db-chats';

/** Messages and history coverage of the SQLite store. */
export abstract class SqliteStoreMessages extends SqliteStoreChats {
  // --- Messages ---
  saveMessage(
    msg: ChatMessage,
    trackLifecycle = false,
    provenance: MessageIngestProvenance = 'live'
  ): {
    reopened: boolean; firstInboundClaimed: boolean;
    /** #495: a buffered edit/delete that landed on this save, for event emission. */
    correction?: { kind: 'edit' | 'delete'; message: ChatMessage; previousText?: string };
  } {
    if (!msg.text?.trim() && msg.type === 'text') return { reopened: false, firstInboundClaimed: false };
    if (msg.text === '[رسالة]') return { reopened: false, firstInboundClaimed: false };

    if (msg.nativeChoice !== undefined && (!isNativeChoiceReceipt(msg.nativeChoice) || !supportsNativeChoice(msg))) {
      throw new TypeError('Invalid native choice receipt');
    }
    const pendingKey = `${msg.chatId}::${msg.id}`;
    const previous = msg.isFromMe ? this.getMessage(msg.chatId, msg.id)?.status : undefined;
    const buffered = this.pendingStatuses.get(pendingKey);
    const messageStatus = msg.isFromMe
      ? advancedStatus(advancedStatus(previous, msg.status ?? 'sent'), buffered)
      : (msg.status ?? 'delivered');
    this.pendingStatuses.delete(pendingKey);

    const stmt = this.db.prepare(`
      INSERT INTO messages (
        id, chat_id, sender, sender_name, text, timestamp, is_from_me,
        type, reply_to_id, quoted_json, reactions_json, transcription, status, native_choice_json,
        media_kind, media_mimetype, media_file_name, media_size_bytes, duration_seconds, waveform_present, provenance,
        location_json, contact_json, live_location_json
      ) VALUES (
        $id, $chat_id, $sender, $sender_name, $text, $timestamp, $is_from_me,
        $type, $reply_to_id, $quoted_json, $reactions_json, $transcription, $status, $native_choice_json,
        $media_kind, $media_mimetype, $media_file_name, $media_size_bytes, $duration_seconds, $waveform_present, $provenance,
        $location_json, $contact_json, $live_location_json
      )
      ON CONFLICT(id) DO UPDATE SET
        reactions_json = excluded.reactions_json,
        status = excluded.status,
        transcription = COALESCE(excluded.transcription, messages.transcription),
        media_kind = COALESCE(excluded.media_kind, messages.media_kind),
        media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
        media_file_name = COALESCE(excluded.media_file_name, messages.media_file_name),
        media_size_bytes = COALESCE(excluded.media_size_bytes, messages.media_size_bytes),
        duration_seconds = COALESCE(excluded.duration_seconds, messages.duration_seconds),
        waveform_present = COALESCE(excluded.waveform_present, messages.waveform_present),
        location_json = COALESCE(excluded.location_json, messages.location_json),
        contact_json = COALESCE(excluded.contact_json, messages.contact_json),
        live_location_json = COALESCE(excluded.live_location_json, messages.live_location_json),
        sender_name = COALESCE(messages.sender_name, excluded.sender_name),
        provenance = CASE
          WHEN messages.provenance = 'live' OR excluded.provenance = 'live' THEN 'live'
          WHEN messages.provenance = 'fetch' OR excluded.provenance = 'fetch' THEN 'fetch'
          ELSE COALESCE(excluded.provenance, messages.provenance)
        END;
    `);

    stmt.run({
      $id: msg.id,
      $chat_id: msg.chatId,
      $sender: msg.sender,
      $sender_name: msg.senderName ?? null,
      $text: msg.text,
      $timestamp: msg.timestamp,
      $is_from_me: msg.isFromMe ? 1 : 0,
      $type: msg.type ?? 'text',
      $reply_to_id: msg.replyToId ?? null,
      $quoted_json: msg.quotedMessage ? JSON.stringify(msg.quotedMessage) : null,
      $reactions_json: msg.reactions && msg.reactions.length > 0 ? JSON.stringify(msg.reactions) : null,
      $transcription: msg.transcription ?? null,
      $status: messageStatus ?? null,
      $native_choice_json: msg.nativeChoice ? JSON.stringify(msg.nativeChoice) : null,
      $media_kind: msg.mediaKind ?? null,
      $media_mimetype: msg.mediaMimetype ?? null,
      $media_file_name: msg.mediaFileName ?? null,
      $media_size_bytes: msg.mediaSizeBytes ?? null,
      $duration_seconds: msg.durationSeconds ?? null,
      $waveform_present: msg.waveformPresent === undefined ? null : msg.waveformPresent ? 1 : 0,
      $provenance: provenance,
      $location_json: msg.location && validateLocationPayload(msg.location).ok ? JSON.stringify(msg.location) : null,
      $contact_json: (() => {
        const cards = (msg.sharedContacts ?? (msg.contact ? [msg.contact] : []))
          .filter((card) => validateContactCardPayload(card).ok);
        return cards.length > 0 ? JSON.stringify(cards) : null;
      })(),
      $live_location_json: msg.liveLocation && validateLiveLocationPayload(msg.liveLocation).ok
        ? JSON.stringify(msg.liveLocation) : null,
    });

    // #495: an edit/delete that beat its original here applies now, so the
    // stored row, the chat preview, and every later read start corrected.
    const correction = this.messageCorrectionStore.applyBufferedCorrection(msg);

    // #578: keep the search index in step with the stored row, including a
    // transcription merged in by the conflict update above and any correction
    // just applied (the re-read sees the corrected text).
    const stored = this.db.query<{ rowid: number; text: string; transcription: string | null }, [string]>(
      'SELECT rowid, text, transcription FROM messages WHERE id = ?;',
    ).get(msg.id);
    if (stored) this.indexMessageSearchRow(stored.rowid, msg.chatId, stored.text, stored.transcription ?? undefined);

    // #579: persist the durable media descriptor beside its message. Bytes the
    // transport already downloaded eagerly (voice notes) seed the cache so a
    // later lazy fetch is a hit; a descriptor whose eager download failed
    // stays `available` for on-demand retrieval.
    if (msg.media) {
      try {
        this.mediaDescriptors.upsert(msg.chatId, msg.id, msg.media, msg.timestamp);
        if (msg.media.thumbnail && msg.media.thumbnail.length > 0 && this.mediaCache) {
          const thumb = this.mediaCache.putSync(msg.media.thumbnail);
          this.mediaDescriptors.setThumbnail(msg.chatId, msg.id, thumb.sha256, msg.timestamp);
        }
        if (msg.mediaBuffer && msg.mediaBuffer.length > 0 && this.mediaCache) {
          const bytes = Buffer.isBuffer(msg.mediaBuffer) ? msg.mediaBuffer : Buffer.from(msg.mediaBuffer);
          if (bytes.length <= MEDIA_CAPS[msg.media.kind]) {
            const cached = this.mediaCache.putSync(bytes);
            if (!msg.media.sha256 || msg.media.sha256.toLowerCase() === cached.sha256) {
              this.mediaDescriptors.markCached(msg.chatId, msg.id, cached.sha256, cached.bytes, msg.timestamp);
            } else if (!this.mediaDescriptors.isReferenced(cached.sha256)) {
              this.mediaCache.remove(cached.sha256);
            }
          }
        }
      } catch (error) {
        // Descriptor persistence must never lose the message itself.
        logEvent('warn', 'media_descriptor_persist_failed', { error: describeErrorDetail(error) });
      }
    }

    // Automatically update or create chat summary
    const formattedPhone = phoneFromChatId(msg.chatId);
    const existing = this.getChat(msg.chatId);

    // #1187: a real chat name (dossier, synced subject, a name captured earlier) is not
    // replaced by a later push name, and a participant's push name never names a group.
    // A push name may only fill a name that is still a fallback (the id or the phone).
    const storedName = existing?.name?.trim();
    const storedNameIsFallback = !storedName || storedName === msg.chatId || storedName === formattedPhone;
    const pushName = !msg.chatId.endsWith('@g.us') && !msg.isFromMe ? msg.senderName?.trim() : undefined;
    const chatName = storedNameIsFallback
      ? (pushName || storedName || formattedPhone || msg.chatId)
      : storedName;

    const unread = (!msg.isFromMe ? (existing?.unreadCount ?? 0) + 1 : 0);
    const storedText = correction?.message.text ?? msg.text;

    // #580: a late-arriving older message must not move the chat list
    // backwards; the preview follows only the newest stored message.
    const isNewest = !existing || existing.lastTimestamp === undefined || msg.timestamp >= existing.lastTimestamp;
    this.saveChat({
      id: msg.chatId,
      name: chatName,
      phoneNumber: formattedPhone || existing?.phoneNumber,
      unreadCount: unread,
      isGroup: msg.chatId.endsWith('@g.us'),
      agentMode: existing?.agentMode ?? 'autopilot',
      lastMessage: isNewest
        ? (correction?.message.deletedAt !== undefined
          ? DELETED_MESSAGE_PREVIEW
          : storedText || (msg.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${msg.type}]`))
        : existing?.lastMessage,
      lastTimestamp: isNewest ? msg.timestamp : existing?.lastTimestamp
    });
    this.historyCoverageStore.refreshHistoryCoverage(msg.chatId, provenance, Date.now());

    if (!trackLifecycle || msg.isFromMe) return { reopened: false, firstInboundClaimed: false, correction };
    // The live inbound wrapper commits the message, lifecycle audit, webhook and job together.
    const firstInboundClaimed = this.claimFirstInbound(msg.chatId, msg.timestamp);
    const reopened = this.reopenResolvedConversation(msg.chatId, msg.timestamp, undefined, msg.id);
    return { reopened, firstInboundClaimed, correction };
  }

  applyMessageEdit(
    chatId: string, messageId: string,
    input: { text: string; editedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    return this.messageCorrectionStore.applyMessageEdit(chatId, messageId, input);
  }

  applyMessageDelete(
    chatId: string, messageId: string,
    input: { deletedAt: number; actor?: string; fromMe?: boolean },
  ): MessageCorrectionResult {
    return this.messageCorrectionStore.applyMessageDelete(chatId, messageId, input);
  }

  getMessageEditHistory(chatId: string, messageId: string): MessageEditRecord[] {
    return this.messageCorrectionStore.getMessageEditHistory(chatId, messageId);
  }

  expireDraftsForAnsweredMessage(chatId: string, messageId: string): string[] {
    return this.draftStore.expireDraftsForAnsweredMessage(chatId, messageId);
  }

  // --- #580 history coverage ---

  getHistoryCoverage(chatId: string): HistoryCoverage | undefined {
    return this.historyCoverageStore.getHistoryCoverage(chatId);
  }

  getHistoryCoverageRollup(limit = 100): HistoryCoverageRollup {
    return this.historyCoverageStore.getHistoryCoverageRollup(limit);
  }

  getOldestMessage(chatId: string): { id: string; timestamp: number; isFromMe: boolean; sender: string } | undefined {
    return this.historyCoverageStore.getOldestMessage(chatId);
  }

  /**
   * #580: the dedicated side-effect-free historical ingest. Inserts or
   * merges by message id, never bumps unread, never creates a job, never
   * touches the conversation lifecycle, and moves the chat preview only
   * when the message is newer than everything stored.
   */
  ingestHistoricalMessage(
    msg: ChatMessage,
    source: 'history' | 'fetch',
    options: { nameHint?: string; now?: number } = {}
  ): { message?: ChatMessage; isNew: boolean; coverage: HistoryCoverage; coverageChanged: boolean } {
    const now = options.now ?? Date.now();
    const before = this.getHistoryCoverage(msg.chatId);
    let result: { message?: ChatMessage; isNew: boolean; coverage: HistoryCoverage; coverageChanged: boolean } | undefined;
    this.db.transaction(() => {
      if ((!msg.text?.trim() && msg.type === 'text') || msg.text === '[رسالة]') {
        const coverage = this.historyCoverageStore.refreshHistoryCoverage(msg.chatId, source, now);
        result = { isNew: false, coverage, coverageChanged: false };
        return;
      }
      const existing = this.getMessage(msg.chatId, msg.id);
      this.db.prepare(`
        INSERT INTO messages (
          id, chat_id, sender, sender_name, text, timestamp, is_from_me,
          type, reply_to_id, quoted_json, reactions_json, transcription, status, native_choice_json, provenance
        ) VALUES (
          $id, $chat_id, $sender, $sender_name, $text, $timestamp, $is_from_me,
          $type, $reply_to_id, $quoted_json, $reactions_json, $transcription, $status, $native_choice_json, $provenance
        )
        ON CONFLICT(id) DO UPDATE SET
          sender_name = COALESCE(messages.sender_name, excluded.sender_name),
          transcription = COALESCE(messages.transcription, excluded.transcription),
          provenance = CASE
            WHEN messages.provenance = 'live' OR excluded.provenance = 'live' THEN 'live'
            WHEN messages.provenance = 'fetch' OR excluded.provenance = 'fetch' THEN 'fetch'
            ELSE COALESCE(excluded.provenance, messages.provenance)
          END;
      `).run({
        $id: msg.id,
        $chat_id: msg.chatId,
        $sender: msg.sender,
        $sender_name: msg.senderName ?? null,
        $text: msg.text,
        $timestamp: msg.timestamp,
        $is_from_me: msg.isFromMe ? 1 : 0,
        $type: msg.type ?? 'text',
        $reply_to_id: msg.replyToId ?? null,
        $quoted_json: msg.quotedMessage ? JSON.stringify(msg.quotedMessage) : null,
        $reactions_json: msg.reactions && msg.reactions.length > 0 ? JSON.stringify(msg.reactions) : null,
        $transcription: msg.transcription ?? null,
        $status: msg.status ?? (msg.isFromMe ? 'sent' : 'delivered'),
        $native_choice_json: msg.nativeChoice ? JSON.stringify(msg.nativeChoice) : null,
        $provenance: source,
      });

      const chat = this.getChat(msg.chatId);
      const formattedPhone = phoneFromChatId(msg.chatId);
      const isNewest = !chat || chat.lastTimestamp === undefined || msg.timestamp >= chat.lastTimestamp;
      const preview = msg.text || (msg.type === 'audio' ? '🎵 [رسالة صوتية]' : `[${msg.type}]`);
      if (!chat) {
        // Name fallback chain: dossier name, then the sync's chat name
        // (group subject / contact name), then the sender push name on
        // direct chats, then the JID. A participant push name never names
        // a group.
        const dossierName = this.getDossier(msg.chatId)?.name;
        const pushName = !msg.chatId.endsWith('@g.us') && !msg.isFromMe ? msg.senderName : undefined;
        const name = dossierName || options.nameHint || pushName || formattedPhone || msg.chatId;
        this.db.prepare(`
          INSERT INTO chats (id, name, phone_number, unread_count, last_message, last_timestamp, is_group, agent_mode, group_policy)
          VALUES (?, ?, ?, 0, ?, ?, ?, 'autopilot', CASE WHEN ? LIKE '%@g.us' THEN 'mentions_only' END);
        `).run(msg.chatId, name, formattedPhone ?? null, preview, msg.timestamp, msg.chatId.endsWith('@g.us') ? 1 : 0, msg.chatId);
      } else if (isNewest) {
        this.db.prepare('UPDATE chats SET last_message = ?, last_timestamp = ? WHERE id = ?;')
          .run(preview, msg.timestamp, msg.chatId);
      }

      const coverage = this.historyCoverageStore.refreshHistoryCoverage(msg.chatId, source, now);
      const coverageChanged = !before
        || before.oldestMessageId !== coverage.oldestMessageId
        || before.messageCount !== coverage.messageCount
        || before.state !== coverage.state;
      result = { message: this.getMessage(msg.chatId, msg.id), isNew: !existing, coverage, coverageChanged };
    }).immediate();
    if (result === undefined) throw new Error('Historical ingest transaction did not run');
    return result;
  }

  beginHistoryBackfill(chatId: string, now = Date.now()): HistoryCoverage {
    return this.historyCoverageStore.beginHistoryBackfill(chatId, now);
  }

  recordHistoryBackfillBatch(
    chatId: string,
    batch: { received: number; exhausted: boolean; now?: number }
  ): HistoryCoverage {
    return this.historyCoverageStore.recordHistoryBackfillBatch(chatId, batch);
  }

  interruptHistoryBackfill(chatId: string, reason: string, now = Date.now()): HistoryCoverage {
    return this.historyCoverageStore.interruptHistoryBackfill(chatId, reason, now);
  }

  updateMessageStatus(chatId: string, messageId: string, status: NonNullable<ChatMessage['status']>): ChatMessage['status'] | undefined {
    const existing = this.getMessage(chatId, messageId);
    if (!existing) {
      const key = `${chatId}::${messageId}`;
      const pending = advancedStatus(this.pendingStatuses.get(key), status);
      if (pending) this.pendingStatuses.set(key, pending);
      if (this.pendingStatuses.size > 256) {
        const oldest = this.pendingStatuses.keys().next().value;
        if (oldest) this.pendingStatuses.delete(oldest);
      }
      return undefined;
    }
    if (!existing.isFromMe) return undefined;
    const next = advancedStatus(existing.status, status);
    if (!next || next === existing.status) return undefined;
    this.db.run('UPDATE messages SET status = ? WHERE chat_id = ? AND id = ? AND is_from_me = 1;', [next, chatId, messageId]);
    return next;
  }

  /** #579: attaches descriptor affordances (metadata only) to media messages in place. */
  protected attachMediaAffordances(messages: ChatMessage[]): ChatMessage[] {
    const mediaIds = messages.filter((m) => m.type !== 'text' && m.type !== 'call').map((m) => m.id);
    if (mediaIds.length === 0) return messages;
    const chatId = messages[0]?.chatId;
    if (!chatId) return messages;
    const descriptors = this.mediaDescriptors.listForChat(chatId, mediaIds);
    for (const message of messages) {
      const descriptor = descriptors.get(message.id);
      if (descriptor) message.mediaAffordance = mediaAffordance(descriptor);
    }
    return messages;
  }

  getMessages(chatId: string, limit = 50, asOfTimestamp?: number): ChatMessage[] {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const rows = hasCutoff
      ? this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, asOfTimestamp, limit)
      : this.db.query(
          'SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT ?;'
        ).all(chatId, limit);
    const messages = rows.toReversed().map(decodeMessage).map((message) => this.withPollSnapshot(message));
    // #495: an as-of read reconstructs each message's text as it stood at
    // the cutoff, walking the audit trail; live reads show current truth.
    // #579: media affordances attach last so both paths carry descriptors.
    return this.attachMediaAffordances(hasCutoff ? this.reconstructMessagesAsOf(chatId, messages, asOfTimestamp) : messages);
  }

  protected reconstructMessagesAsOf(chatId: string, messages: ChatMessage[], asOf: number): ChatMessage[] {
    const corrected = messages.filter((message) => message.editedAt !== undefined || message.deletedAt !== undefined);
    if (corrected.length === 0) return messages;
    const placeholders = corrected.map(() => '?').join(', ');
    const rows = this.db.query(
      `SELECT * FROM message_edits WHERE chat_id = ? AND message_id IN (${placeholders}) ORDER BY edited_at ASC, created_at ASC, rowid ASC;`
    ).all(chatId, ...corrected.map((message) => message.id));
    const byMessage = new Map<string, MessageEditRecord[]>();
    for (const value of rows) {
      const row = sqliteRow(value);
      const record: MessageEditRecord = {
        id: textColumn(row, 'id'), chatId, messageId: textColumn(row, 'message_id'),
        kind: enumColumn(row, 'kind', 'edit', 'delete'),
        previousText: textColumn(row, 'previous_text'), newText: optionalText(row, 'new_text'),
        actor: optionalText(row, 'actor'), editedAt: numberColumn(row, 'edited_at'),
        createdAt: numberColumn(row, 'created_at'),
      };
      const list = byMessage.get(record.messageId) ?? [];
      list.push(record);
      byMessage.set(record.messageId, list);
    }
    return messages.map((message) => {
      const history = byMessage.get(message.id);
      if (!history || history.length === 0) return message;
      const applied = history.filter((record) => record.editedAt <= asOf);
      if (applied.length === 0) {
        return { ...message, text: history[0]?.previousText ?? message.text, editedAt: undefined, editCount: 0, deletedAt: undefined };
      }
      const edits = applied.filter((record) => record.kind === 'edit');
      const last = applied.at(-1);
      if (last?.kind === 'delete') {
        return {
          ...message, text: '', transcription: undefined, deletedAt: last.editedAt,
          editedAt: edits.at(-1)?.editedAt, editCount: edits.length,
        };
      }
      return {
        ...message, text: last?.newText ?? message.text, deletedAt: undefined,
        editedAt: last?.editedAt, editCount: edits.length,
      };
    });
  }

  /** #497: a poll message renders its live tally from the poll store, never a stale copy. */
  protected withPollSnapshot(message: ChatMessage): ChatMessage {
    if (message.type !== 'poll') return message;
    const results = this.pollStore.getResults(message.chatId, message.id);
    return results ? { ...message, poll: toPollSnapshot(results) } : message;
  }

  getMessage(chatId: string, messageId: string): ChatMessage | undefined {
    const row = this.db.query('SELECT * FROM messages WHERE chat_id = ? AND id = ?;').get(chatId, messageId);
    if (row === null) return undefined;
    return this.attachMediaAffordances([this.withPollSnapshot(decodeMessage(row))])[0];
  }

  /** #579: the durable media descriptor store beside the messages table. */
  getMediaDescriptorStore(): MediaDescriptorStore {
    return this.mediaDescriptors;
  }

  getMediaCache(): MediaCache | undefined {
    return this.mediaCache;
  }

  getMediaDescriptor(chatId: string, messageId: string): MediaDescriptor | undefined {
    return this.mediaDescriptors.get(chatId, messageId);
  }

  /** #579/#495: a deleted message's media becomes unretrievable. */
  revokeMediaDescriptor(chatId: string, messageId: string): void {
    this.mediaDescriptors.revoke(chatId, messageId);
  }

  /** Batch-loads the chat/dossier facts hit shaping needs, two queries per page. */
  protected resolveMessageRows(messages: ChatMessage[]): ResolvedMessageRow[] {
    const chatIds = [...new Set(messages.map((m) => m.chatId))];
    const chats = new Map<string, { name: string; isGroup: boolean }>();
    const dossiers = new Map<string, string>();
    if (chatIds.length > 0) {
      const placeholders = chatIds.map(() => '?').join(', ');
      for (const row of this.db.query<{ id: string; name: string; is_group: number }, string[]>(
        `SELECT id, name, is_group FROM chats WHERE id IN (${placeholders});`,
      ).all(...chatIds)) {
        chats.set(row.id, { name: row.name, isGroup: row.is_group === 1 });
      }
      for (const row of this.db.query<{ chat_id: string; name: string }, string[]>(
        `SELECT chat_id, name FROM contact_dossiers WHERE chat_id IN (${placeholders});`,
      ).all(...chatIds)) {
        dossiers.set(row.chat_id, row.name);
      }
    }
    return messages.map((message) => {
      const chat = chats.get(message.chatId);
      const row: ResolvedMessageRow = {
        message,
        chatIsGroup: chat?.isGroup ?? message.chatId.endsWith('@g.us'),
      };
      if (chat?.name) row.chatName = chat.name;
      const dossierName = dossiers.get(message.chatId);
      if (dossierName) row.dossierName = dossierName;
      return row;
    });
  }
}
