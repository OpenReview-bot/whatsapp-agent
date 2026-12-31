/**
 * Inbound Baileys message parsing for WhatsAppSocketClient, moved out of whatsapp-socket.ts (#270)
 * with no behavior change: turns one raw Baileys message into a ChatMessage or a drop reason,
 * routing reactions, poll votes and corrections to the client on the way.
 */
import { jidNormalizedUser, type proto, type WAMessage } from '@whiskeysockets/baileys';
import type { Readable } from 'node:stream';
import { readStreamWithCap, MediaTooLargeError } from '../agent/media-bounds';
import type { AudioTranscriber } from '../ai/audio-transcriber';
import type { ChatMessage } from '../domain/types';
import { renderPollSummary, validatePollPayload } from '../domain/poll-message';
import {
  renderContactSummary, renderLiveLocationSummary, renderLocationSummary,
  type ContactCardPayload, type LiveLocationPayload, type LocationPayload,
} from '../domain/location-contact-message';
import { parseBaileysShareable } from '../domain/shareable-sources';
import { logEvent } from '../observability/safe-log';
import { samePhoneIdentity } from '../crm/phone';
import {
  hasBaileysLegacyTapShape, parseBaileysInteractiveTap, type InteractiveSelection
} from '../domain/interactive-message';
import { extractBaileysMediaDescriptor } from './baileys-media';
import { extractForwardedNewsletterProvenance } from '../domain/group-anti-forward';
import { mapWhatsAppMessageStatus } from './baileys-receipts';
import type {
  BaileysParseOutcome,
  WhatsAppPollMessageEvent,
  WhatsAppReactionEvent,
  WhatsAppSocketPort,
} from './whatsapp-socket';

/** What parsing needs from WhatsAppSocketClient, read at call time. */
export interface BaileysInboundParserHost {
  readonly sock: WhatsAppSocketPort | null;
  readonly audioTranscriber?: AudioTranscriber;
  readonly mediaCaptureEnabled?: () => boolean;
  readonly mediaDownloader: (message: WAMessage) => Promise<Readable>;
  readonly onReactionCallback?: (reaction: WhatsAppReactionEvent) => void;
  readonly onPollMessageCallback?: (event: WhatsAppPollMessageEvent) => void;
  canonicalizeJid(jid: string, altJid?: string | null): Promise<string>;
  handleUpsertCorrection(raw: WAMessage, chatId: string, historical: boolean): Promise<boolean>;
  handlePollUpdateMessage(
    raw: WAMessage,
    pollUpdate: NonNullable<proto.IMessage['pollUpdateMessage']>,
    chatId: string,
  ): Promise<void>;
  unwrapMessage(msg: proto.IMessage | null | undefined): proto.IMessage | null;
}

export class BaileysInboundParser {
  constructor(private readonly host: BaileysInboundParserHost) {}

  /**
   * Parses a raw Baileys message into clean ChatMessage, reporting the
   * normalization drop reason when it cannot be delivered.
   */
  async parse(raw: WAMessage, historical = false, skipCorrection = false): Promise<BaileysParseOutcome> {
    const key = raw.key;
    if (!key?.remoteJid) return { dropReason: 'missing_remote_jid' };

    const chatId = await this.host.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
    const rawMessage = raw.message;
    if (!rawMessage) {
      return { dropReason: raw.messageStubType ? 'message_stub' : 'missing_message_body' };
    }

    // #495: an edit/delete payload corrects an earlier message; it never
    // becomes a new bubble. Checked before unwrapping, which would
    // otherwise erase the edit signal.
    if (!skipCorrection && await this.host.handleUpsertCorrection(raw, chatId, historical)) return {};

    const message = this.host.unwrapMessage(rawMessage);
    if (!message) return { dropReason: 'missing_message_body' };
    // #579: view-once media keeps its descriptor but refuses lazy re-download.
    const viewOnce = Boolean(rawMessage.viewOnceMessage || rawMessage.viewOnceMessageV2 ||
      rawMessage.ephemeralMessage?.message?.viewOnceMessage || rawMessage.ephemeralMessage?.message?.viewOnceMessageV2);

    // Handle reaction messages without creating phantom message bubbles
    if (message.reactionMessage) {
      const reaction = message.reactionMessage;
      const targetId = reaction.key?.id;
      const emoji = reaction.text || '';
      if (targetId) {
        this.host.onReactionCallback?.({
          chatId,
          messageId: targetId,
          emoji,
          fromMe: Boolean(key.fromMe)
        });
      }
      return {};
    }

    // #497: poll votes arrive as pollUpdateMessage. Baileys usually
    // decrypts them itself (messages.update pollUpdates), but when its
    // parent lookup missed (history sync, cache race) this fallback
    // decrypts with the durable poll secret. Downstream dedupe makes a
    // double delivery harmless; a failed decryption is counted, never
    // tallied. Either way a vote is not a message bubble.
    if (message.pollUpdateMessage) {
      await this.host.handlePollUpdateMessage(raw, message.pollUpdateMessage, chatId);
      return {};
    }

    // Filter out internal sync and protocol messages
    if (
      message.protocolMessage ||
      message.senderKeyDistributionMessage ||
      message.keepInChatMessage
    ) {
      // Expected non-customer protocol traffic: handled, not a drop.
      return {};
    }

    const isFromMe = Boolean(key.fromMe);
    const sender = isFromMe
      ? this.host.sock?.user?.id || 'me'
      : (key.participant ? await this.host.canonicalizeJid(key.participant, key.participantAlt) : chatId);

    let type: ChatMessage['type'] = 'text';
    let text = '';
    let transcription: string | undefined = undefined;
    let audioBuffer: Buffer | undefined = undefined;
    // #504: non-audio media bytes, captured only when a consumer (the
    // Chatwoot mirror) asked for them; bounded like audio (WA-017).
    let capturedMedia: { bytes: Buffer; mimeType: string; fileName: string } | undefined;
    const captureMedia = async (mimeType: string, fileName: string): Promise<void> => {
      if (!this.host.sock || this.host.mediaCaptureEnabled?.() !== true) return;
      try {
        const stream = await this.host.mediaDownloader(raw);
        const bytes = await readStreamWithCap(stream, 16 * 1024 * 1024);
        if (bytes.length > 0) capturedMedia = { bytes, mimeType, fileName };
      } catch {
        // The message still persists caption-only; the mirror notes the gap.
        logEvent('warn', 'whatsapp_media_capture_failed', { kind: type });
      }
    };
    // #584: inbound media metadata (duration/waveform/mimetype/size) surfaces
    // on the message record instead of being dropped at the transport edge.
    let mediaKind: ChatMessage['mediaKind'] = undefined;
    let mediaMimetype: string | undefined = undefined;
    let mediaFileName: string | undefined = undefined;
    let mediaSizeBytes: number | undefined = undefined;
    let durationSeconds: number | undefined = undefined;
    let waveform: number[] | undefined = undefined;
    let pollSnapshot: ChatMessage['poll'] = undefined;
    let inboundLocation: LocationPayload | undefined = undefined;
    let inboundContacts: ContactCardPayload[] | undefined = undefined;
    let inboundDroppedCards = 0;
    let inboundLive: LiveLocationPayload | undefined = undefined;
    let interactiveSelection: InteractiveSelection | undefined = undefined;
    let legacyContextInfo: proto.IContextInfo | null | undefined = undefined;

    // #461: legacy button/template/list/native-flow taps carry a typed
    // selection, not free text. The selection stays unresolved here
    // (no_prompt): Baileys prompts ride as numbered text, so resolution
    // against live state is the moderator's job, exactly like the
    // numbered-text fallback. A malformed legacy shape drops honestly.
    if (hasBaileysLegacyTapShape(message)) {
      const parsedTap = parseBaileysInteractiveTap(message);
      if (!parsedTap) return { dropReason: 'unsupported_message_type' };
      text = parsedTap.tap.selectedTitle;
      interactiveSelection = {
        status: 'no_prompt', tapKind: parsedTap.tap.tapKind,
        selectedId: parsedTap.tap.selectedId, selectedTitle: parsedTap.tap.selectedTitle,
        ...(parsedTap.tap.selectedDescription ? { selectedDescription: parsedTap.tap.selectedDescription } : {}),
        ...(parsedTap.contextMessageId ? { promptMessageId: parsedTap.contextMessageId } : {}),
      };
      legacyContextInfo =
        message.buttonsResponseMessage?.contextInfo ||
        message.templateButtonReplyMessage?.contextInfo ||
        message.listResponseMessage?.contextInfo ||
        message.interactiveResponseMessage?.contextInfo;
    } else if (message.conversation) {
      text = message.conversation;
      type = 'text';
    } else if (message.extendedTextMessage?.text) {
      text = message.extendedTextMessage.text;
      type = 'text';
    } else if (message.audioMessage) {
      type = 'audio';
      mediaKind = message.audioMessage.ptt ? 'voice' : 'audio';
      mediaMimetype = message.audioMessage.mimetype || undefined;
      const declaredSeconds = message.audioMessage.seconds ?? 0;
      durationSeconds = Number.isFinite(declaredSeconds) && declaredSeconds > 0 ? declaredSeconds : undefined;
      const declaredWaveform = message.audioMessage.waveform;
      waveform = declaredWaveform && declaredWaveform.length > 0
        ? [...declaredWaveform].slice(0, 128).map((value) => Math.min(100, Math.max(0, Math.round(value || 0))))
        : undefined;
      const fileLength = Number(message.audioMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(fileLength) && fileLength > 0 ? fileLength : undefined;
      const MAX_AUDIO_BYTES = 16 * 1024 * 1024; // 16 MB limit to prevent low-spec VPS OOM
      if (fileLength > MAX_AUDIO_BYTES) {
        logEvent('warn', 'whatsapp_audio_too_large', { declaredBytes: fileLength, capBytes: MAX_AUDIO_BYTES });
        text = '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]';
      } else if (historical) {
        // #1056: a history sync can bring hundreds of old voice notes. Downloading and transcribing
        // them would spend before anything decided the agent should act on them, so a historical
        // voice note keeps its plain label; the cockpit still fetches the audio on demand.
        text = '🎵 [رسالة صوتية]';
      } else {
        try {
          if (this.host.sock) {
            // WA-017: stream with a hard byte cap during transfer; a false declared
            // fileLength can never cause an unbounded download.
            const stream = await this.host.mediaDownloader(raw);
            const buffer = await readStreamWithCap(stream, MAX_AUDIO_BYTES);
            audioBuffer = buffer;
            if (this.host.audioTranscriber && buffer && buffer.length > 0) {
              const result = await this.host.audioTranscriber.transcribeAudio(buffer, message.audioMessage.mimetype || 'audio/ogg; codecs=opus');
              transcription = result.transcription;
              text = transcription ? `🎵 [صوتي: ${transcription}]` : '🎵 [رسالة صوتية]';
            } else {
              text = '🎵 [رسالة صوتية]';
            }
          }
        } catch (err) {
          if (err instanceof MediaTooLargeError) {
            logEvent('warn', 'whatsapp_audio_too_large', { capBytes: MAX_AUDIO_BYTES, duringTransfer: true });
            text = '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]';
          } else {
            text = '🎵 [رسالة صوتية]';
          }
        }
      }
    } else if (message.imageMessage) {
      type = 'image';
      mediaKind = 'image';
      mediaMimetype = message.imageMessage.mimetype || undefined;
      const imageBytes = Number(message.imageMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(imageBytes) && imageBytes > 0 ? imageBytes : undefined;
      text = message.imageMessage.caption ? `📷 ${message.imageMessage.caption}` : '📷 [صورة]';
      await captureMedia(message.imageMessage.mimetype || 'image/jpeg', 'image');
    } else if (message.videoMessage) {
      type = 'video';
      mediaKind = 'video';
      mediaMimetype = message.videoMessage.mimetype || undefined;
      const videoBytes = Number(message.videoMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(videoBytes) && videoBytes > 0 ? videoBytes : undefined;
      const videoSeconds = message.videoMessage.seconds ?? 0;
      durationSeconds = Number.isFinite(videoSeconds) && videoSeconds > 0 ? videoSeconds : undefined;
      text = message.videoMessage.caption ? `🎥 ${message.videoMessage.caption}` : '🎥 [فيديو]';
      await captureMedia(message.videoMessage.mimetype || 'video/mp4', 'video');
    } else if (message.documentMessage) {
      type = 'document';
      mediaKind = 'document';
      mediaMimetype = message.documentMessage.mimetype || undefined;
      mediaFileName = message.documentMessage.fileName || undefined;
      const documentBytes = Number(message.documentMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(documentBytes) && documentBytes > 0 ? documentBytes : undefined;
      text = message.documentMessage.caption
        ? `📄 ${message.documentMessage.caption}`
        : `📄 [ملف: ${message.documentMessage.fileName || 'مستند'}]`;
      await captureMedia(message.documentMessage.mimetype || 'application/octet-stream', message.documentMessage.fileName || 'document');
    } else if (message.stickerMessage) {
      // #504 final: stickers are conversation content, not protocol
      // traffic — persist them (with bytes staged for mirrors) instead of
      // dropping them as unsupported.
      type = 'sticker';
      mediaKind = 'sticker';
      mediaMimetype = message.stickerMessage.mimetype || 'image/webp';
      const stickerBytes = Number(message.stickerMessage.fileLength ?? 0);
      mediaSizeBytes = Number.isFinite(stickerBytes) && stickerBytes > 0 ? stickerBytes : undefined;
      text = '🏷️ [ملصق]';
      await captureMedia(mediaMimetype, 'sticker.webp');
    } else if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3) {
      // #497: native poll creation. Register it durably (with its
      // decryption secret) before the message lands so votes can decrypt
      // and the bubble renders live tallies from the store.
      const creation = message.pollCreationMessage ?? message.pollCreationMessageV2 ?? message.pollCreationMessageV3;
      const optionNames = (creation?.options ?? []).map((option) => option.optionName ?? '');
      const selectableRaw = creation?.selectableOptionsCount ?? 1;
      const validated = validatePollPayload({
        question: creation?.name ?? '',
        options: optionNames,
        // WhatsApp encodes "select all that apply" as 0.
        selectableCount: selectableRaw === 0 ? optionNames.length : selectableRaw,
      });
      if (!validated.ok || !key.id) {
        return { dropReason: 'invalid_poll_payload' };
      }
      type = 'poll';
      text = renderPollSummary(validated.value);
      const secret = rawMessage.messageContextInfo?.messageSecret ?? message.messageContextInfo?.messageSecret;
      const timestampMs = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
      this.host.onPollMessageCallback?.({
        chatId,
        pollMessageId: key.id,
        creatorJid: sender,
        payload: validated.value,
        ...(secret ? { messageSecret: new Uint8Array(secret) } : {}),
        timestampMs,
      });
      pollSnapshot = {
        question: validated.value.question,
        options: validated.value.options,
        selectableCount: validated.value.selectableCount,
        state: 'open',
        tallies: validated.value.options.map((name, index) => ({ index, name, votes: 0 })),
        totalVoters: 0,
        createdAt: timestampMs,
      };
    } else if (message.locationMessage || message.liveLocationMessage || message.contactMessage || message.contactsArrayMessage) {
      // #622: pins and cards parse into typed payloads with the outbound
      // summary text; an invalid payload keeps a generic marker, never a drop.
      // #504: live shares parse into sequenced updates; the store folds
      // them into the sender's anchor pin.
      const shareable = parseBaileysShareable(message, {
        durationSeconds: typeof raw.duration === 'number' ? raw.duration : undefined,
        finalLiveLocation: raw.finalLiveLocation ?? undefined,
      });
      if (shareable?.kind === 'location') {
        type = 'location';
        inboundLocation = shareable.location;
        text = shareable.location ? renderLocationSummary(shareable.location) : '📍 [موقع]';
      } else if (shareable?.kind === 'live-location') {
        type = 'live-location';
        if (shareable.live) {
          const ts = Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000;
          const { final, ...update } = shareable.live;
          inboundLive = {
            ...update, startedAt: ts, updatedAt: ts,
            ...(final ? { endedAt: ts } : {}),
          };
          text = renderLiveLocationSummary(shareable.live);
        } else {
          text = '📍 [موقع مباشر]';
        }
      } else if (shareable?.kind === 'contact') {
        type = 'contact';
        inboundContacts = shareable.contacts;
        inboundDroppedCards = shareable.droppedCount;
        text = shareable.contacts[0] ? renderContactSummary(shareable.contacts[0]) : '👤 [بطاقة تواصل]';
      }
    }

    // Do NOT generate phantom bubbles for empty / unsupported messages
    if (!text.trim() && type === 'text') {
      return { dropReason: 'unsupported_message_type' };
    }

    const contextInfo =
      legacyContextInfo ||
      message.extendedTextMessage?.contextInfo ||
      message.imageMessage?.contextInfo ||
      message.videoMessage?.contextInfo ||
      message.audioMessage?.contextInfo ||
      message.documentMessage?.contextInfo ||
      message.stickerMessage?.contextInfo ||
      message.locationMessage?.contextInfo ||
      message.liveLocationMessage?.contextInfo ||
      message.contactMessage?.contextInfo ||
      message.contactsArrayMessage?.contextInfo;

    const replyToId = contextInfo?.stanzaId || undefined;
    let quotedMessage: ChatMessage['quotedMessage'] = undefined;
    // #292: the connected number is known by its phone JID and, in groups, by its linked id.
    const ownPhoneJid = this.host.sock?.user?.id;
    // Only a message that mentions or quotes someone needs the linked-id lookup.
    const addressesSomeone = Boolean(contextInfo?.mentionedJid?.length || (replyToId && contextInfo?.participant));
    const ownLid = this.host.sock?.user?.lid ?? (addressesSomeone && ownPhoneJid
      ? await this.host.sock?.signalRepository?.lidMapping.getLIDForPN(jidNormalizedUser(ownPhoneJid))
      : undefined);
    const ownIds = new Set([ownPhoneJid, ownLid].flatMap((id) => (id ? [jidNormalizedUser(id)] : [])));
    const isOwnJid = (jid: string | null | undefined) =>
      Boolean(jid) && (ownIds.has(jidNormalizedUser(jid ?? '')) || [...ownIds].some((own) => samePhoneIdentity(jid ?? '', own)));
    const mentionsMe = (contextInfo?.mentionedJid ?? []).some(isOwnJid);
    const quotesMe = Boolean(replyToId) && isOwnJid(contextInfo?.participant);

    if (replyToId && contextInfo) {
      const qMsg = this.host.unwrapMessage(contextInfo.quotedMessage);
      let quotedText = '';
      let quotedType = 'text';

      if (qMsg) {
        if (qMsg.conversation) {
          quotedText = qMsg.conversation;
        } else if (qMsg.extendedTextMessage?.text) {
          quotedText = qMsg.extendedTextMessage.text;
        } else if (qMsg.imageMessage) {
          quotedText = qMsg.imageMessage.caption ? `📷 ${qMsg.imageMessage.caption}` : '📷 صورة';
          quotedType = 'image';
        } else if (qMsg.videoMessage) {
          quotedText = qMsg.videoMessage.caption ? `🎥 ${qMsg.videoMessage.caption}` : '🎥 فيديو';
          quotedType = 'video';
        } else if (qMsg.audioMessage) {
          quotedText = '🎵 رسالة صوتية';
          quotedType = 'audio';
        } else if (qMsg.documentMessage) {
          quotedText = `📄 ${qMsg.documentMessage.fileName || 'مستند'}`;
          quotedType = 'document';
        } else if (qMsg.stickerMessage) {
          quotedText = '🏷️ ملصق';
          quotedType = 'sticker';
        } else if (qMsg.locationMessage || qMsg.liveLocationMessage || qMsg.contactMessage || qMsg.contactsArrayMessage) {
          const quotedShareable = parseBaileysShareable(qMsg);
          if (quotedShareable?.kind === 'location') {
            quotedText = quotedShareable.location ? renderLocationSummary(quotedShareable.location) : '📍 موقع';
            quotedType = 'location';
          } else if (quotedShareable?.kind === 'live-location') {
            quotedText = quotedShareable.live ? renderLiveLocationSummary(quotedShareable.live) : '📍 موقع مباشر';
            quotedType = 'live-location';
          } else if (quotedShareable?.kind === 'contact') {
            quotedText = quotedShareable.contacts[0] ? renderContactSummary(quotedShareable.contacts[0]) : '👤 بطاقة تواصل';
            quotedType = 'contact';
          }
        } else if (qMsg.buttonsMessage) {
          quotedText = qMsg.buttonsMessage.contentText || '🔘 أزرار';
        } else if (qMsg.listMessage) {
          quotedText = qMsg.listMessage.description || qMsg.listMessage.title || '📋 قائمة';
        } else if (qMsg.templateMessage) {
          const hydrated = qMsg.templateMessage.hydratedTemplate;
          quotedText = hydrated?.hydratedContentText || hydrated?.hydratedTitleText || '📋 قالب';
        }
      }

      quotedMessage = {
        id: replyToId,
        sender: contextInfo.participant ? await this.host.canonicalizeJid(contextInfo.participant) : chatId,
        senderName: quotesMe ? 'أنت' : (raw.pushName || undefined),
        text: quotedText,
        type: quotedType
      };
    }

    const parsed: ChatMessage = {
      id: key.id || `msg_${Date.now()}`, 
      chatId,
      sender,
      senderName: raw.pushName || undefined,
      text,
      timestamp: Number(raw.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000,
      isFromMe,
      type,
      ...(type === 'poll' && pollSnapshot ? { poll: pollSnapshot } : {}),
      transcription,
      mediaBuffer: audioBuffer ?? capturedMedia?.bytes,
      mediaKind,
      mediaMimetype,
      mediaFileName: mediaFileName ?? capturedMedia?.fileName ?? (audioBuffer ? 'voice-note.ogg' : undefined),
      mediaSizeBytes,
      durationSeconds,
      waveformPresent: waveform !== undefined ? true : type === 'audio' ? false : undefined,
      waveform,
      // #579: the durable descriptor travels with the message into the store;
      // bytes stay lazy (audio already downloaded above seeds the cache).
      media: extractBaileysMediaDescriptor(message, { viewOnce }),
      ...(capturedMedia ? { mediaMimeType: capturedMedia.mimeType } : {}),
      ...(audioBuffer ? { mediaMimeType: message.audioMessage?.mimetype || 'audio/ogg; codecs=opus' } : {}),
      replyToId: replyToId || undefined,
      quotedMessage,
      ...(interactiveSelection ? { interactiveSelection } : {}),
      // #961: forwarded-newsletter provenance, bounded walk over the raw
      // payload (wrappers included, quoted subtree excluded). Absent field
      // stays absent: ordinary forwards carry no signal.
      ...(() => {
        const provenance = extractForwardedNewsletterProvenance(rawMessage);
        return provenance ? { forwardedNewsletter: provenance } : {};
      })(),
      ...(mentionsMe ? { mentionsMe } : {}),
      ...(quotesMe ? { quotesMe } : {}),
      ...(inboundLocation ? { location: inboundLocation } : {}),
      ...(inboundContacts?.[0] ? { contact: inboundContacts[0] } : {}),
      ...(inboundContacts && inboundContacts.length > 1 ? { sharedContacts: inboundContacts } : {}),
      ...(inboundDroppedCards > 0 ? { droppedContactCards: inboundDroppedCards } : {}),
      ...(inboundLive ? { liveLocation: inboundLive } : {}),
      status: isFromMe ? (mapWhatsAppMessageStatus(raw.status) ?? 'sent') : 'delivered'
    };
    if (chatId.endsWith('@lid')) {
      return { message: parsed, dropReason: 'unresolved_lid' };
    }
    return { message: parsed };
  }
}
