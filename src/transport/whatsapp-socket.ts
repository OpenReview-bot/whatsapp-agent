import { jidNormalizedUser, type WAMessage, type WAUrlInfo } from '@whiskeysockets/baileys';
import type { ResolvedLinkPreview } from '../agent/link-preview';
import type { PollPayload } from '../domain/poll-message';
import { randomBytes } from 'node:crypto';
import {
  buildBaileysContactsContent,
  buildBaileysLiveLocationMessage,
  buildBaileysLocationContent,
  type ContactCardPayload,
  type LiveLocationUpdate,
  type LocationPayload,
} from '../domain/location-contact-message';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

import { type WhatsAppSocketPort, missingMessageIdError } from './whatsapp-socket-types';
export { MAX_QR_CYCLES, MAX_RECONNECT_ATTEMPTS, classifyDisconnect } from './whatsapp-socket-types';
export type {
  BaileysParseOutcome,
  DisconnectClass,
  TeamProviderMessage,
  TransportLiveness,
  WhatsAppDeliveryMetadata,
  WhatsAppMessageDeleteEvent,
  WhatsAppMessageEditEvent,
  WhatsAppPollMessageEvent,
  WhatsAppPollVoteEvent,
  WhatsAppPresenceEvent,
  WhatsAppReactionEvent,
  WhatsAppSocketOptions,
  WhatsAppSocketPort,
} from './whatsapp-socket-types';
export {
  mapWhatsAppReceiptKind,
  mapStatusReceipt,
  mapStatusUpdateReceipt,
  mapWhatsAppMessageStatus,
} from './baileys-receipts';
export type { WhatsAppMessageStatusEvent, WhatsAppStatusReceiptEvent } from './baileys-receipts';

export { extractBaileysMediaDescriptor, sanitizeBaileysRawMessage } from './baileys-media';

import { WhatsAppSocketOps } from './whatsapp-socket-ops';
import { WhatsAppSocketCore } from './whatsapp-socket-core';
export class WhatsAppSocketClient extends WhatsAppSocketOps {
  async sendMessage(
    chatId: string,
    text: string,
    options: {
      replyToMessageId?: string;
      simulatedDelayMs?: number;
      /** #503: caller-resolved preview; explicit null means "no preview". */
      linkPreview?: ResolvedLinkPreview | null;
    } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);

    const targetJid = this.transportJids.get(chatId) || chatId;

    // #503: resolve the guarded preview alongside the presence/delay work
    // below. Baileys fetches previews itself only when linkPreview is
    // undefined, so the content always carries an explicit value — our
    // SSRF-guarded preview or null, never Baileys' own fetcher.
    const previewPromise = options.linkPreview !== undefined
      ? Promise.resolve(options.linkPreview)
      : this.resolveLinkPreview
        ? this.resolveLinkPreview(text)
          .then((outcome) => (outcome.kind === 'attached' ? outcome.preview : null))
          .catch(() => null)
        : Promise.resolve(null);

    await this.sendAvailability(socketAtEntry, targetJid, true);
    // Emit composing presence indicator
    try {
      await socketAtEntry.sendPresenceUpdate('composing', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'composing', error: describeErrorDetail(err) });
    }

    if (options.simulatedDelayMs && options.simulatedDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.simulatedDelayMs));
    }

    // WA-013: re-check after the delay - the socket may have been replaced or disconnected meanwhile
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }
    await this.sendAvailability(socketAtEntry, targetJid, false);

    // Safely resolve quoted message: only pass if raw message is cached with authentic proto.IMessage
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const preview = await previewPromise;
    const linkPreview: WAUrlInfo | null = preview
      ? {
        'matched-text': preview.matchedText,
        'canonical-url': preview.canonicalUrl,
        title: preview.title,
        ...(preview.description ? { description: preview.description } : {}),
        ...(preview.jpegThumbnail ? { jpegThumbnail: preview.jpegThumbnail } : {}),
      }
      : null;
    const sent = await socketAtEntry.sendMessage(targetJid, { text, linkPreview }, quoted ? { quoted } : undefined);

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * Sends a native WhatsApp PTT voice note (recording audio)
   */
  async sendVoiceNote(
    chatId: string,
    audioBuffer: Buffer | Uint8Array,
    options: { replyToMessageId?: string; simulatedRecordingDurationMs?: number; seconds?: number; waveform?: Uint8Array } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);

    const targetJid = this.transportJids.get(chatId) || chatId;

    await this.sendAvailability(socketAtEntry, targetJid, true);
    // Emit recording audio presence indicator
    try {
      await socketAtEntry.sendPresenceUpdate('recording', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'recording', error: describeErrorDetail(err) });
    }

    const recordingDelay = options.simulatedRecordingDurationMs ?? 2500;
    if (recordingDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, recordingDelay));
    }

    // WA-013: re-check after the recording delay
    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }
    await this.sendAvailability(socketAtEntry, targetJid, false);

    // Safely resolve quoted message if available
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);

    // #584: real duration + waveform ride the PTT content. Baileys' media
    // preparation honors a supplied waveform/seconds verbatim (it only
    // computes its own when they are undefined), on 7.1.x and 7.2.4 alike.
    const seconds = options.seconds !== undefined && Number.isFinite(options.seconds)
      ? Math.min(300, Math.max(1, Math.round(options.seconds))) : undefined;
    const waveform = options.waveform && options.waveform.length === 64
      ? Buffer.from(options.waveform) : undefined;
    const sent = await socketAtEntry.sendMessage(
      targetJid,
      {
        audio: buf,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        ...(seconds !== undefined ? { seconds } : {}),
        ...(waveform ? { waveform } : {})
      },
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * Reacts to a message with an emoji (e.g. 👍, ❤️, 🙏)
   */
  /**
   * #497: sends a native WhatsApp poll. The socket generates the poll's
   * 32-byte message secret itself (Baileys accepts a caller-provided
   * secret) so the caller can persist it durably for vote decryption
   * instead of depending on the returned message shape.
   */
  async sendPoll(
    chatId: string,
    payload: PollPayload,
  ): Promise<{ messageId: string; messageSecret: Uint8Array; creatorJid: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    const targetJid = this.transportJids.get(chatId) || chatId;
    const messageSecret = randomBytes(32);
    const sent = await socketAtEntry.sendMessage(targetJid, {
      poll: {
        name: payload.question,
        values: payload.options,
        selectableCount: payload.selectableCount,
        messageSecret,
      },
    });
    const messageId = sent?.key?.id;
    if (!messageId) throw missingMessageIdError();
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return {
      messageId,
      messageSecret,
      creatorJid: socketAtEntry.user?.id ? jidNormalizedUser(socketAtEntry.user.id) : 'me',
    };
  }

  async sendReaction(chatId: string, messageId: string, emoji: string): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    const sent = await socket.sendMessage(targetJid, {
      react: {
        text: emoji,
        key: {
          remoteJid: targetJid,
          id: messageId
        }
      }
    });
    const reactionId = sent?.key?.id;
    if (!reactionId) throw missingMessageIdError();
    return { messageId: reactionId };
  }

  /**
   * Sends a WebP sticker to a WhatsApp chat
   */
  async sendSticker(
    chatId: string,
    stickerBuffer: Buffer | Uint8Array,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    if (!this.sock) {
      throw this.notConnectedError();
    }

    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(stickerBuffer) ? stickerBuffer : Buffer.from(stickerBuffer);
    const sent = await this.sock.sendMessage(
      targetJid,
      {
        sticker: buf
      },
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #498: sends a native WhatsApp location message (static pin, not live).
   */
  async sendLocation(
    chatId: string,
    payload: LocationPayload,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }
    const sent = await socket.sendMessage(
      targetJid,
      buildBaileysLocationContent(payload),
      quoted ? { quoted } : undefined
    );
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #498: sends a native WhatsApp contact card (vCard built from the
   * validated, owner-selected fields only).
   */
  async sendContact(
    chatId: string,
    payload: ContactCardPayload,
    options: { replyToMessageId?: string } = {}
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    const targetJid = this.transportJids.get(chatId) || chatId;
    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }
    const sent = await socket.sendMessage(
      targetJid,
      buildBaileysContactsContent(payload),
      quoted ? { quoted } : undefined
    );
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #504: sends one sequenced owner live-location update. Baileys has
   * no typed live-location send content, so the proto message rides
   * `relayMessage` directly; the returned id is the update's own
   * message id (the start's id becomes the session anchor). Wire
   * caveat, stated honestly: live framing could not be exercised
   * against a live phone here — the sequence discipline mirrors the
   * inbound model, and our own echoes fold stale against the anchor.
   */
  async sendLiveLocation(
    chatId: string,
    update: LiveLocationUpdate
  ): Promise<{ messageId: string }> {
    const socket = this.assertCurrentSocket(this.sock, this.socketGeneration);
    if (!socket.relayMessage) throw this.notConnectedError();
    const targetJid = this.transportJids.get(chatId) || chatId;
    const messageId = await socket.relayMessage(
      targetJid,
      buildBaileysLiveLocationMessage(update),
      {}
    );
    if (!messageId) {
      throw missingMessageIdError();
    }
    return { messageId };
  }

  /**
   * Sends a rich media message (image, video, or document) to a WhatsApp chat.
   */
  async sendRichMedia(
    chatId: string,
    media:
      | { kind: 'image'; buffer: Buffer | Uint8Array; caption?: string; mimetype?: string }
      | { kind: 'video'; buffer: Buffer | Uint8Array; caption?: string; mimetype?: string }
      | { kind: 'audio'; buffer: Buffer | Uint8Array; mimetype: string; seconds?: number }
      | { kind: 'document'; buffer: Buffer | Uint8Array; fileName: string; mimetype: string; caption?: string },
    options: { replyToMessageId?: string; simulatedDelayMs?: number } = {}
  ): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    const targetJid = this.transportJids.get(chatId) || chatId;

    try {
      await socketAtEntry.sendPresenceUpdate('composing', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'composing', error: describeErrorDetail(err) });
    }

    if (options.simulatedDelayMs && options.simulatedDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.simulatedDelayMs));
    }

    this.assertCurrentSocket(socketAtEntry, generationAtEntry);

    try {
      await socketAtEntry.sendPresenceUpdate('paused', targetJid);
    } catch (err) {
      logEvent('warn', 'whatsapp_presence_failed', { presence: 'paused', error: describeErrorDetail(err) });
    }

    let quoted: WAMessage | undefined = undefined;
    if (options.replyToMessageId) {
      const cached = this.rawMessages.get(this.quoteKey(targetJid, options.replyToMessageId));
      if (cached && cached.message) {
        quoted = cached;
      }
    }

    const buf = Buffer.isBuffer(media.buffer) ? media.buffer : Buffer.from(media.buffer);
    const content: Parameters<WhatsAppSocketPort['sendMessage']>[1] =
      media.kind === 'image'
        ? { image: buf, ...(media.mimetype ? { mimetype: media.mimetype } : {}), ...(media.caption ? { caption: media.caption } : {}) }
        : media.kind === 'video'
        ? { video: buf, ...(media.mimetype ? { mimetype: media.mimetype } : {}), ...(media.caption ? { caption: media.caption } : {}) }
        : media.kind === 'audio'
        ? { audio: buf, mimetype: media.mimetype, ptt: false, ...(media.seconds !== undefined ? { seconds: media.seconds } : {}) }
        : { document: buf, fileName: media.fileName, mimetype: media.mimetype, ...(media.caption ? { caption: media.caption } : {}) };

    const sent = await socketAtEntry.sendMessage(
      targetJid,
      content,
      quoted ? { quoted } : undefined
    );

    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey(targetJid, messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /**
   * #499: post to WhatsApp Status (status@broadcast) for an explicit
   * audience. Baileys requires the statusJidList — without it the post
   * reaches nobody — so an empty list is refused here as well as in the
   * service (defense in depth against a silent no-op post).
   */
  async sendStatusPost(input: {
    kind: 'text' | 'image' | 'video';
    text: string;
    media?: { bytes: Buffer | Uint8Array; mimetype: string };
    backgroundColor?: string;
    font?: number;
    statusJidList: string[];
  }): Promise<{ messageId: string }> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (input.statusJidList.length === 0) {
      throw Object.assign(new Error('Status post requires a non-empty audience'), { code: 'WHATSAPP_NOT_SENT' });
    }
    let content: Parameters<WhatsAppSocketPort['sendMessage']>[1];
    if (input.kind === 'text') {
      content = {
        text: input.text,
        ...(input.backgroundColor !== undefined ? { backgroundColor: input.backgroundColor } : {}),
        ...(input.font !== undefined ? { font: input.font } : {}),
      };
    } else {
      if (!input.media) throw new Error('Status media post requires prepared media bytes');
      const buf = Buffer.isBuffer(input.media.bytes) ? input.media.bytes : Buffer.from(input.media.bytes);
      content = input.kind === 'image'
        ? { image: buf, mimetype: input.media.mimetype, ...(input.text ? { caption: input.text } : {}) }
        : { video: buf, mimetype: input.media.mimetype, ...(input.text ? { caption: input.text } : {}) };
    }
    const sent = await socketAtEntry.sendMessage('status@broadcast', content, {
      statusJidList: input.statusJidList,
    });
    const messageId = sent?.key?.id;
    if (!messageId) {
      throw missingMessageIdError();
    }
    if (sent.message) this.boundedCacheSet(this.rawMessages, this.quoteKey('status@broadcast', messageId), sent, WhatsAppSocketCore.MAX_RAW_MESSAGES);
    return { messageId };
  }

  /** #499: delete our own live Status post by its native message id. */
  async deleteStatusPost(messageId: string): Promise<void> {
    const generationAtEntry = this.socketGeneration;
    const socketAtEntry = this.assertCurrentSocket(this.sock, generationAtEntry);
    if (!messageId.trim()) throw new Error('Status delete requires a native message ID');
    await socketAtEntry.sendMessage('status@broadcast', {
      delete: {
        remoteJid: 'status@broadcast',
        id: messageId,
        fromMe: true,
        ...(socketAtEntry.user?.id ? { participant: jidNormalizedUser(socketAtEntry.user.id) } : {}),
      },
    });
  }
}
