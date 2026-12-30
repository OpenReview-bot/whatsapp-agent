import type { SendIntentService } from '../domain/send-intent-service';
import { fetchGuardedImage } from './media-bounds';
import type { LiveLocationUpdate } from '../domain/location-contact-message';
import type { MetaCloudApi } from '../transport/meta-cloud-api';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import { recordingIndicatorMs } from '../domain/voice-reply-plan';

/**
 * The send adapters SendIntentService uses on each transport: text, polls, templates, location
 * and contacts, live location, stickers, images, voice notes and media files. Meta Cloud sends
 * through the Cloud API with the chat's last inbound time for its service window; Baileys sends
 * through the socket. Split out of src/index.ts for #270.
 */

type SendIntentOptions = ConstructorParameters<typeof SendIntentService>[0];

export type TransportSendAdapters = Pick<SendIntentOptions,
  | 'pollTransport' | 'sendTemplate' | 'sendText' | 'locationContactSource' | 'sendLocation' | 'sendContact'
  | 'sendLiveLocation' | 'sendSticker' | 'prepareImage' | 'sendImage' | 'sendVoice' | 'catalogSource'
  | 'sendDocument' | 'sendAudioFile' | 'sendVideoFile'>;

export interface TransportSendAdapterDeps {
  readonly metaClient: MetaCloudApi | undefined;
  readonly whatsappClient: WhatsAppSocketClient | undefined;
  readonly transportMode: string;
  readonly voiceTransportReady: boolean;
  readonly lastInboundAtMs: (chatId: string) => number;
}

export function createTransportSendAdapters(deps: TransportSendAdapterDeps): TransportSendAdapters {
  const { metaClient, whatsappClient, transportMode, voiceTransportReady, lastInboundAtMs } = deps;
  return {
  // #497: native polls ride the Baileys socket; Meta-only deployments
  // leave this unset and poll sends refuse with the capability reason.
  pollTransport: whatsappClient ? {
    send: (chatId, payload) => {
      if (!whatsappClient) throw new Error('WhatsApp client unavailable');
      return whatsappClient.sendPoll(chatId, payload);
    }
  } : undefined,
  sendTemplate: metaClient ? (request) => metaClient.sendTemplate(request) : undefined,
  sendText: (chatId, text, sendOptions) => {
    if (!metaClient) {
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendMessage(chatId, text, sendOptions);
    }
    return metaClient.sendText({
      to: chatId, text, lastInboundAtMs: lastInboundAtMs(chatId),
      previewUrl: sendOptions?.previewUrl === true,
    });
  },
  // #498: location/contact ride both transports; Meta enforces its 24-hour
  // service window inside the transport, Baileys sends natively.
  locationContactSource: metaClient ? 'meta-cloud' : 'baileys',
  sendLocation: (chatId, payload, sendOptions) => {
    if (!metaClient) {
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendLocation(chatId, payload, sendOptions);
    }
    return metaClient.sendLocation({ to: chatId, payload, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId) });
  },
  sendContact: (chatId, payload, sendOptions) => {
    if (!metaClient) {
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendContact(chatId, payload, sendOptions);
    }
    return metaClient.sendContacts({ to: chatId, payload, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId) });
  },
  // #504: owner live shares are Baileys-only — Meta has no live
  // surface, so meta mode leaves the adapter unwired and the
  // capability row says so honestly.
  ...(metaClient ? {} : {
    sendLiveLocation: (chatId: string, update: LiveLocationUpdate) => {
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendLiveLocation(chatId, update);
    },
  }),
  sendSticker: metaClient
    ? (chatId, bytes, sendOptions) => metaClient.sendSticker({
      to: chatId, bytes, replyToMessageId: sendOptions?.replyToMessageId,
      lastInboundAtMs: lastInboundAtMs(chatId),
    })
    : transportMode === 'baileys' && whatsappClient
      ? (chatId, bytes, sendOptions) => whatsappClient.sendSticker(chatId, bytes, sendOptions)
      : undefined,
  // Send the exact inspected bytes. Catalog URL images stay Baileys-only;
  // #584 media-ref images upload by media ID on Meta.
  prepareImage: transportMode === 'baileys' && whatsappClient ? (mediaUrl) => fetchGuardedImage(mediaUrl) : undefined,
  sendImage: metaClient
    ? (chatId, bytes, sendOptions) => {
        if (sendOptions?.mediaUrl) throw new Error('Catalog URL image delivery requires Baileys transport');
        return metaClient.sendMediaByUpload({
          to: chatId, kind: 'image', bytes, mimeType: sendOptions?.mimetype ?? 'image/jpeg',
          caption: sendOptions?.caption, replyToMessageId: sendOptions?.replyToMessageId,
          lastInboundAtMs: lastInboundAtMs(chatId)
        });
      }
    : transportMode === 'baileys' && whatsappClient
    ? (chatId, bytes, sendOptions) => whatsappClient.sendRichMedia(chatId, {
      kind: 'image', buffer: bytes, caption: sendOptions?.caption, mimetype: sendOptions?.mimetype
    }, { replyToMessageId: sendOptions?.replyToMessageId })
    : undefined,
  sendVoice: voiceTransportReady
    ? (chatId, audio, sendOptions) => {
      // #259: Meta Cloud uploads the synthesized OGG/Opus and sends it by media ID.
      if (metaClient) {
        return metaClient.sendVoiceNote({
          to: chatId, audio, replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
        });
      }
      if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
      return whatsappClient.sendVoiceNote(chatId, audio, {
        replyToMessageId: sendOptions?.replyToMessageId, seconds: sendOptions?.seconds, waveform: sendOptions?.waveform,
        // #1040: "recording audio" lasts about as long as a person would need to record the note.
        simulatedRecordingDurationMs: recordingIndicatorMs(sendOptions?.seconds)
      });
    }
    : undefined,
  // #584: allowlisted file/voice media sends on both transports.
  catalogSource: metaClient ? 'meta-cloud' : 'baileys',
  sendDocument: (chatId, prepared, sendOptions) => {
    if (metaClient) {
      return metaClient.sendMediaByUpload({
        to: chatId, kind: 'document', bytes: prepared.bytes, mimeType: prepared.mimetype,
        fileName: prepared.fileName, caption: sendOptions?.caption,
        replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
      });
    }
    if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
    return whatsappClient.sendRichMedia(chatId, {
      kind: 'document', buffer: prepared.bytes, fileName: prepared.fileName,
      mimetype: prepared.mimetype, caption: sendOptions?.caption
    }, { replyToMessageId: sendOptions?.replyToMessageId });
  },
  sendAudioFile: (chatId, prepared, sendOptions) => {
    if (metaClient) {
      return metaClient.sendMediaByUpload({
        to: chatId, kind: 'audio', bytes: prepared.bytes, mimeType: prepared.mimetype,
        replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
      });
    }
    if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
    return whatsappClient.sendRichMedia(chatId, {
      kind: 'audio', buffer: prepared.bytes, mimetype: prepared.mimetype
    }, { replyToMessageId: sendOptions?.replyToMessageId });
  },
  // #504 final: video file sends on both transports.
  sendVideoFile: (chatId, prepared, sendOptions) => {
    if (metaClient) {
      return metaClient.sendMediaByUpload({
        to: chatId, kind: 'video', bytes: prepared.bytes, mimeType: prepared.mimetype,
        caption: sendOptions?.caption,
        replyToMessageId: sendOptions?.replyToMessageId, lastInboundAtMs: lastInboundAtMs(chatId)
      });
    }
    if (!whatsappClient) throw new Error('Baileys transport is not enabled in this runtime profile');
    return whatsappClient.sendRichMedia(chatId, {
      kind: 'video', buffer: prepared.bytes, caption: sendOptions?.caption, mimetype: prepared.mimetype
    }, { replyToMessageId: sendOptions?.replyToMessageId });
  },
  };
}
