import { decryptPollVote, jidNormalizedUser, proto, type WAMessage } from '@whiskeysockets/baileys';
import { isRecord } from '../domain/sqlite-values';
import type { ChatMessage } from '../domain/types';
import { describeErrorDetail, hashChatId, logEvent } from '../observability/safe-log';
import { callerPnJid, normalizeCallEvent } from './call-events';
import { normalizeJoinRequestEvent } from './group-admin';
import { normalizeLabelAssociation, normalizeLabelEdit } from './label-events';
import { readOptionalText, readStubType } from './baileys-media';
import {
  mapWhatsAppReceiptKind,
  mapStatusReceipt,
  mapStatusUpdateReceipt,
  mapWhatsAppMessageStatus,
  type WhatsAppMessageStatusEvent,
} from './baileys-receipts';
import type { BaileysParseOutcome, WhatsAppSocketPort } from './whatsapp-socket-types';
import { WhatsAppSocketCore } from './whatsapp-socket-core';

/** Baileys event handlers for receipts, calls, presence, labels and messages, with edit, delete and poll handling. */
export class WhatsAppSocketEvents extends WhatsAppSocketCore {
  /** Message status updates and participant receipts for one socket generation. */
  protected attachReceiptHandlers(sock: WhatsAppSocketPort, generation: number): void {

    const publishStatus = (remoteJid: string, messageId: string, status: NonNullable<ChatMessage['status']>, receipt?: WhatsAppMessageStatusEvent['receipt']) => {
      // #451: any receipt is a confirmation that the socket still moves.
      this.lastReceiptAt = Date.now();
      void this.canonicalizeJid(remoteJid)
        .then((chatId) => this.onMessageStatusCallback?.({ chatId, messageId, status, ...(receipt ? { receipt } : {}) }))
        .catch((error: unknown) => logEvent('warn', 'whatsapp_receipt_jid_unresolved', { error: describeErrorDetail(error) }));
    };

    sock.ev.on('messages.update', (updates) => {
      if (generation !== this.socketGeneration) return;
      for (const { key, update } of updates) {
        if (!key.id || !key.remoteJid) continue;
        // #495: Baileys surfaces REVOKE as an update with a null message
        // and the REVOKE stub, and MESSAGE_EDIT as an editedMessage
        // payload. Both apply to inbound messages too, so they are read
        // before the own-message status filter below.
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
          void this.publishMessageDelete(key, update.key ?? key, generation)
            .catch((error: unknown) => logEvent('warn', 'whatsapp_message_delete_failed', { error: describeErrorDetail(error) }));
          continue;
        }
        const editedContent = update.message?.editedMessage?.message;
        if (editedContent) {
          void this.publishMessageEdit(key, editedContent, update.messageTimestamp, generation)
            .catch((error: unknown) => logEvent('warn', 'whatsapp_message_edit_failed', { error: describeErrorDetail(error) }));
          continue;
        }
        // #497: poll votes on polls we did not create arrive with fromMe
        // false; they must reach the poll block below, so the receipt
        // filter exempts updates carrying pollUpdates.
        if (!key.id || !key.remoteJid || (key.fromMe === false && !update.pollUpdates?.length)) continue;
        // #499: status receipts belong to the status stats, never to a chat.
        if (key.remoteJid === 'status@broadcast') {
          const statusReceipt = mapStatusUpdateReceipt(key, update.status);
          if (statusReceipt) {
            this.lastReceiptAt = Date.now();
            this.onStatusReceiptCallback?.(statusReceipt);
          }
          continue;
        }
        if (!key.id || !key.remoteJid) continue;
        // #497: Baileys decrypts poll votes on receive and reports them
        // here, keyed by the poll creation message. Votes on polls we did
        // not create (fromMe false) count too, so this runs before the
        // receipt filter below.
        if (update.pollUpdates?.length) {
          const pollMessageId = key.id;
          const remoteJid = key.remoteJid;
          const pollUpdates = update.pollUpdates;
          void (async () => {
            try {
              const chatId = await this.canonicalizeJid(remoteJid, key.remoteJidAlt);
              if (generation !== this.socketGeneration || this.sock !== sock) return;
              for (const pollUpdate of pollUpdates) {
                const voteKey = pollUpdate.pollUpdateMessageKey;
                const selected = pollUpdate.vote?.selectedOptions ?? [];
                const voterRaw = voteKey?.participant
                  ?? (voteKey?.fromMe ? (sock.user?.id ?? chatId) : (voteKey?.remoteJid ?? chatId));
                const voteKeyRecord = isRecord(voteKey) ? voteKey : undefined;
                const participantAlt = typeof voteKeyRecord?.participantAlt === 'string' ? voteKeyRecord.participantAlt : undefined;
                const remoteJidAlt = typeof voteKeyRecord?.remoteJidAlt === 'string' ? voteKeyRecord.remoteJidAlt : undefined;
                const voterJid = await this.canonicalizeJid(voterRaw, participantAlt ?? remoteJidAlt);
                if (generation !== this.socketGeneration || this.sock !== sock) return;
                this.onPollVoteCallback?.({
                  chatId,
                  pollMessageId,
                  voterJid,
                  selectedHashes: selected.map((hash) => new Uint8Array(hash)),
                  votedAtMs: Number(pollUpdate.senderTimestampMs ?? Date.now()),
                });
              }
            } catch (error) {
              logEvent('warn', 'whatsapp_poll_update_failed', { error: describeErrorDetail(error) });
            }
          })();
        }
        if (key.fromMe !== true) continue;
        const status = mapWhatsAppMessageStatus(update.status);
        if (status) publishStatus(key.remoteJid, key.id, status, mapWhatsAppReceiptKind(update.status));
      }
    });

    // Participant receipts do not establish group-wide delivery or read state.
    sock.ev.on('message-receipt.update', (receipts) => {
      if (generation !== this.socketGeneration) return;
      for (const { key, receipt } of receipts) {
        if (!key.id || !key.remoteJid || key.fromMe === false || key.remoteJid.endsWith('@g.us')) continue;
        // #499: per-viewer status receipts (viewer = key.participant).
        if (key.remoteJid === 'status@broadcast') {
          const statusReceipt = mapStatusReceipt(key, receipt);
          if (statusReceipt) {
            this.lastReceiptAt = Date.now();
            this.onStatusReceiptCallback?.(statusReceipt);
          }
          continue;
        }
        const kind = receipt.playedTimestamp ? 'played' : receipt.readTimestamp ? 'read' : receipt.receiptTimestamp ? 'delivered' : undefined;
        const status = kind === 'played' || kind === 'read' ? 'read' : kind === 'delivered' ? 'delivered' : undefined;
        if (status && kind) publishStatus(key.remoteJid, key.id, status, kind);
      }
    });
  }

  /** Calls, group join requests, presence and labels for one socket generation. */
  protected attachSocketEventHandlers(sock: WhatsAppSocketPort, generation: number): void {
    // #500: inbound calls. Each payload is normalized and canonicalized
    // (LID callers resolve through callerPn/mappings like messages do);
    // malformed payloads are dropped with a log line, never a crash, and
    // never reach the handler — fail closed means no reject without a
    // well-formed offer id and caller.
    sock.ev.on('call', async (events) => {
      if (generation !== this.socketGeneration) return;
      if (!Array.isArray(events)) return;
      for (const raw of events) {
        try {
          const normalized = normalizeCallEvent(raw);
          if (!normalized) {
            logEvent('warn', 'whatsapp_call_event_malformed');
            continue;
          }
          const chatId = await this.canonicalizeJid(normalized.chatId, callerPnJid(normalized.callerPn));
          if (generation !== this.socketGeneration || this.sock !== sock) return;
          this.onCallCallback?.({ ...normalized, chatId });
        } catch (error) {
          logEvent('warn', 'whatsapp_call_event_failed', { error: describeErrorDetail(error) });
        }
      }
    });

    // #501 slice 3: group join-request events. Baileys wires this event
    // only for the non-admin-add stub today, so it is a fast path into
    // the queue — the membership_approval_requests poll stays
    // authoritative. Malformed payloads drop with a log line.
    sock.ev.on('group.join-request', (raw) => {
      if (generation !== this.socketGeneration) return;
      try {
        const normalized = normalizeJoinRequestEvent(raw);
        if (!normalized) {
          logEvent('warn', 'whatsapp_group_join_request_event_malformed');
          return;
        }
        this.onGroupJoinRequestCallback?.(normalized);
      } catch (error) {
        logEvent('warn', 'whatsapp_group_join_request_event_failed', { error: describeErrorDetail(error) });
      }
    });

    // #496: contact presence. Outbound presence was always sent; inbound
    // was never subscribed, so the agent composed over customers mid-typing.
    // Each participant's state is normalized to the canonical chat id and
    // handed to the turn-taking tracker; our own presence is not news.
    sock.ev.on('presence.update', async ({ id, presences }) => {
      if (generation !== this.socketGeneration) return;
      if (!id || !isRecord(presences)) return;
      try {
        const chatId = await this.canonicalizeJid(id);
        if (generation !== this.socketGeneration || this.sock !== sock) return;
        const ownJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined;
        for (const [participant, data] of Object.entries(presences)) {
          if (!isRecord(data)) continue;
          if (ownJid && jidNormalizedUser(participant) === ownJid) continue;
          const presence = data.lastKnownPresence;
          if (presence !== 'available' && presence !== 'unavailable' && presence !== 'composing' &&
              presence !== 'recording' && presence !== 'paused') continue;
          const lastSeen = data.lastSeen;
          this.onPresenceCallback?.({
            chatId,
            presence,
            ...(typeof lastSeen === 'number' && Number.isFinite(lastSeen) && lastSeen > 0
              ? { lastSeenAt: Math.floor(lastSeen) * 1000 } : {})
          });
        }
      } catch (error) {
        logEvent('warn', 'whatsapp_presence_event_failed', { error: describeErrorDetail(error) });
      }
    });

    // #502: WhatsApp labels arrive as app-state sync actions. Each payload
    // is normalized (malformed ones dropped with a log line, message-level
    // associations ignored) and association chat ids are canonicalized like
    // callers are, so the label registry only ever holds CRM chat ids.
    sock.ev.on('labels.edit', (raw) => {
      if (generation !== this.socketGeneration) return;
      const event = normalizeLabelEdit(raw);
      if (!event) {
        logEvent('warn', 'whatsapp_label_edit_malformed');
        return;
      }
      this.onLabelEventCallback?.(event);
    });

    sock.ev.on('labels.association', async (raw) => {
      if (generation !== this.socketGeneration) return;
      try {
        const event = normalizeLabelAssociation(raw);
        if (!event || event.kind !== 'association') return;
        const chatId = await this.canonicalizeJid(event.chatId);
        if (generation !== this.socketGeneration || this.sock !== sock) return;
        this.onLabelEventCallback?.({ ...event, chatId });
      } catch (error) {
        logEvent('warn', 'whatsapp_label_association_failed', { error: describeErrorDetail(error) });
      }
    });
  }

  /** Live and history messages for one socket generation. */
  protected attachMessageHandlers(sock: WhatsAppSocketPort, generation: number): void {
    // Handle incoming & synced messages (both real-time 'notify' and background 'append')
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (generation !== this.socketGeneration) return;
      // #451: a real-time upsert proves the inbound channel is alive, even
      // when every message in it turns out to be unparseable or a status.
      if (type === 'notify' && messages.some((raw) => raw.key?.remoteJid && raw.key.remoteJid !== 'status@broadcast')) {
        this.lastInboundAt = Date.now();
      }
      for (const raw of messages) {
        if (!raw.message) {
          if (raw.messageStubType) {
            logEvent('warn', 'whatsapp_message_without_payload', { type, stubType: raw.messageStubType, chat: hashChatId(raw.key?.remoteJid ?? 'unknown') });
          }
          if (raw.key?.remoteJid !== 'status@broadcast') this.reportDrop(raw, type !== 'notify');
          continue;
        }
        // Ignore status broadcasts
        if (raw.key?.remoteJid === 'status@broadcast') continue;

        // Cache raw message for replying/quoting (bounded, composite identity).
        // #495: correction payloads never enter the quote cache in wrapper
        // form; handleUpsertCorrection refreshes a cached original instead.
        if (raw.key?.id && raw.key.remoteJid && raw.message && !this.isCorrectionPayload(raw.message)) {
          this.boundedCacheSet(this.rawMessages, this.quoteKey(raw.key.remoteJid, raw.key.id), raw, WhatsAppSocketCore.MAX_RAW_MESSAGES);
        }

        try {
          if (await this.interceptTeamCommand(raw,type,sock,generation)) continue;
          const outcome = await this.parseIncomingMessageDetailed(raw, type !== 'notify');
          if (generation !== this.socketGeneration || this.sock !== sock) continue;
          if (outcome.message && !outcome.dropReason) {
            this.onMessageCallback?.(outcome.message, { historical: type !== "notify" });
            // #496: presence only flows for subscribed chats; a live inbound
            // message is the moment turn taking starts to matter.
            if (type === 'notify' && raw.key?.remoteJid) {
              void this.subscribePresence(sock, generation, raw.key.remoteJid);
            }
          } else if (outcome.dropReason) {
            // Unresolved-LID messages are held for replay instead of being
            // delivered under a fragmented identity.
            this.reportDrop(raw, type !== 'notify', outcome.dropReason);
          }
        } catch {
          logEvent('warn', 'whatsapp_inbound_parse_failed');
          this.reportDrop(raw, type !== 'notify', 'parse_exception');
        }
      }
    });

    // Handle continuous history harvest synced from phone
    sock.ev.on('messaging-history.set', async ({ messages: historyMessages, chats, contacts }) => {
      if (generation !== this.socketGeneration) return;
      if (!historyMessages || !Array.isArray(historyMessages)) return;
      // #580: the sync carries chat names (group subjects, contact names)
      // that name history-only chats without overwriting owner-set names.
      const nameHints = new Map<string, string>();
      for (const chat of chats ?? []) {
        if (chat.id && chat.name) nameHints.set(jidNormalizedUser(chat.id), chat.name);
      }
      for (const contact of contacts ?? []) {
        const name = contact.name ?? contact.notify;
        if (contact.id && name && !nameHints.has(jidNormalizedUser(contact.id))) {
          nameHints.set(jidNormalizedUser(contact.id), name);
        }
      }
      for (const raw of historyMessages) {
        if (raw.key?.remoteJid === 'status@broadcast') continue;
        if (!raw.message) {
          this.reportDrop(raw, true);
          continue;
        }

        if (raw.key?.id && raw.key.remoteJid && raw.message && !this.isCorrectionPayload(raw.message)) {
          this.boundedCacheSet(this.rawMessages, this.quoteKey(raw.key.remoteJid, raw.key.id), raw, WhatsAppSocketCore.MAX_RAW_MESSAGES);
        }

        try {
          const outcome = await this.parseIncomingMessageDetailed(raw, true);
          // #887: a socket that retired during the parse delivers nothing more, so a stale
          // message cannot count toward a fetch that a newer socket made.
          if (generation !== this.socketGeneration || this.sock !== sock) return;
          if (outcome.message && !outcome.dropReason) {
            // #580: results of an on-demand fetch are tagged so the store
            // records fetch provenance and the batch settles on arrival.
            const fetching = this.pendingHistoryFetches.has(outcome.message.chatId);
            const nameHint = raw.key?.remoteJid
              ? nameHints.get(jidNormalizedUser(raw.key.remoteJid)) ?? nameHints.get(outcome.message.chatId)
              : undefined;
            this.onMessageCallback?.(outcome.message, {
              historical: true,
              historySource: fetching ? 'fetch' : 'history',
              ...(nameHint ? { nameHint } : {}),
            });
            // After delivery: a settling batch must observe the ingest.
            this.noteHistoryArrival(outcome.message.chatId);
          } else if (outcome.dropReason) {
            // Dropped payloads still count toward the batch the server
            // sent: exhaustion is about what WhatsApp returned, not what
            // parsed. Unresolved-LID drops cannot be attributed safely.
            if (outcome.message) this.noteHistoryArrival(outcome.message.chatId);
            this.reportDrop(raw, true, outcome.dropReason);
          }
        } catch (err) {
          logEvent('warn', 'whatsapp_history_parse_failed', { error: describeErrorDetail(err) });
          this.reportDrop(raw, true, 'parse_exception');
        }
      }
    });
  }

  protected async publishMessageEdit(
    key: WAMessage['key'], editedContent: proto.IMessage,
    messageTimestamp: WAMessage['messageTimestamp'], generation: number,
  ): Promise<void> {
    if (!key.id || !key.remoteJid) return;
    const text = this.readEditedText(editedContent);
    if (text === undefined) {
      logEvent('warn', 'whatsapp_message_edit_unreadable', { chat: hashChatId(key.remoteJid) });
      return;
    }
    const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const sender = await this.correctionSender(key, chatId);
    if (generation !== this.socketGeneration) return;
    const editedAt = Number(messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
    this.refreshCachedRaw(key.remoteJid, key.id, editedContent);
    this.onMessageEditCallback?.({
      chatId, messageId: key.id, text, editedAt, fromMe: Boolean(key.fromMe), sender,
    }, { historical: false });
  }

  protected async publishMessageDelete(
    key: WAMessage['key'], actorKey: WAMessage['key'], generation: number,
  ): Promise<void> {
    if (!key.id || !key.remoteJid) return;
    const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const sender = await this.correctionSender(actorKey, chatId);
    if (generation !== this.socketGeneration) return;
    this.onMessageDeleteCallback?.({
      chatId, messageId: key.id, deletedAt: Date.now(),
      fromMe: Boolean(actorKey.fromMe ?? key.fromMe), sender,
    }, { historical: false });
  }

  /**
   * #495: detect an edit/delete carried by an upsert or history payload
   * (editedMessage wrapper or raw MESSAGE_EDIT/REVOKE protocolMessage)
   * before the protocol filter discards it. Returns true when handled.
   */
  protected async handleUpsertCorrection(raw: WAMessage, chatId: string, historical: boolean): Promise<boolean> {
    const rawMessage = raw.message;
    const key = raw.key;
    if (!rawMessage || !key?.id || !key.remoteJid) return false;
    const sender = await this.correctionSender(key, chatId);
    const rawTimestamp = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;

    const emitEdit = async (messageId: string, content: proto.IMessage, editedAt: number): Promise<boolean> => {
      const text = this.readEditedText(content);
      if (text === undefined) return true;
      const fallback = await this.parseIncomingMessageDetailed(
        { ...raw, key: { ...key, id: messageId }, message: content }, historical, true,
      );
      this.refreshCachedRaw(key.remoteJid ?? '', messageId, content);
      this.onMessageEditCallback?.({
        chatId, messageId, text, editedAt, fromMe: Boolean(key.fromMe), sender,
        ...(fallback.message ? { fallbackMessage: { ...fallback.message, editedAt, editCount: 1 } } : {}),
      }, { historical });
      return true;
    };

    const editedWrapper = rawMessage.editedMessage?.message;
    if (editedWrapper) {
      const protocol = editedWrapper.protocolMessage;
      // A protocolMessage carrying editedMessage content is a MESSAGE_EDIT
      // even when an archived/replayed payload lost its numeric type.
      if (protocol?.editedMessage) {
        const editedAt = protocol.timestampMs ? Number(protocol.timestampMs) : rawTimestamp;
        return emitEdit(protocol.key?.id || key.id, protocol.editedMessage, editedAt);
      }
      return emitEdit(key.id, editedWrapper, rawTimestamp);
    }
    const protocol = rawMessage.protocolMessage;
    if (protocol?.editedMessage) {
      const editedAt = protocol.timestampMs ? Number(protocol.timestampMs) : rawTimestamp;
      return emitEdit(protocol.key?.id || key.id, protocol.editedMessage, editedAt);
    }
    if (protocol?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocol.key?.id) {
      this.onMessageDeleteCallback?.({
        chatId, messageId: protocol.key.id, deletedAt: rawTimestamp,
        fromMe: Boolean(key.fromMe), sender,
      }, { historical });
      return true;
    }
    return false;
  }

  /**
   * Re-parse an archived raw WAMessage (JSON) through the live normalization
   * path. Returns the message when parseable plus the drop reason when it
   * still cannot be delivered (e.g. the LID mapping has not arrived yet).
   */
  async replayArchivedMessage(rawJson: string): Promise<BaileysParseOutcome> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { dropReason: 'malformed_archive' };
    }
    if (!isRecord(parsed) || !isRecord(parsed.key)) return { dropReason: 'malformed_archive' };
    const key = parsed.key;
    let message: proto.IMessage | undefined;
    try {
      message = isRecord(parsed.message) ? proto.Message.fromObject(parsed.message) : undefined;
    } catch {
      return { dropReason: 'malformed_archive' };
    }
    const raw: WAMessage = {
      key: {
        id: readOptionalText(key.id) ?? '',
        remoteJid: readOptionalText(key.remoteJid) ?? '',
        remoteJidAlt: readOptionalText(key.remoteJidAlt),
        participant: readOptionalText(key.participant),
        participantAlt: readOptionalText(key.participantAlt),
        fromMe: key.fromMe === true,
      },
      message,
      messageTimestamp: typeof parsed.messageTimestamp === 'number' ? parsed.messageTimestamp : undefined,
      pushName: readOptionalText(parsed.pushName),
      messageStubType: readStubType(parsed.messageStubType),
    };
    try {
      return await this.parseIncomingMessageDetailed(raw, true);
    } catch {
      return { dropReason: 'parse_exception' };
    }
  }

  /**
   * #497: fallback decryption for a pollUpdateMessage Baileys did not
   * already decrypt into messages.update. Uses the durable poll secret;
   * any failure is reported as undecryptable (counted, never tallied).
   */
  protected async handlePollUpdateMessage(
    raw: WAMessage,
    pollUpdate: NonNullable<proto.IMessage['pollUpdateMessage']>,
    chatId: string,
  ): Promise<void> {
    const pollMessageId = pollUpdate.pollCreationMessageKey?.id;
    if (!pollMessageId || !pollUpdate.vote) return;
    const key = raw.key;
    const voterRaw = key.participant
      ?? (key.fromMe ? (this.sock?.user?.id ?? chatId) : chatId);
    try {
      const voterJid = await this.canonicalizeJid(voterRaw, key.participantAlt);
      const context = await this.pollDecryptionContext?.(chatId, pollMessageId);
      if (!context) {
        this.onPollVoteUndecryptableCallback?.({ chatId, pollMessageId });
        return;
      }
      const decrypted = decryptPollVote(
        { encPayload: pollUpdate.vote.encPayload ?? undefined, encIv: pollUpdate.vote.encIv ?? undefined },
        {
          pollCreatorJid: context.creatorJid === 'me' ? (this.sock?.user?.id ?? context.creatorJid) : context.creatorJid,
          pollMsgId: pollMessageId,
          pollEncKey: context.secret,
          voterJid,
        },
      );
      this.onPollVoteCallback?.({
        chatId,
        pollMessageId,
        voterJid,
        selectedHashes: (decrypted.selectedOptions ?? []).map((hash) => new Uint8Array(hash)),
        votedAtMs: Number(pollUpdate.senderTimestampMs ?? Date.now()),
      });
    } catch (error) {
      logEvent('warn', 'whatsapp_poll_vote_decrypt_failed', { error: describeErrorDetail(error) });
      this.onPollVoteUndecryptableCallback?.({ chatId, pollMessageId });
    }
  }
}
