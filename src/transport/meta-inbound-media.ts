import { MEDIA_LIMITS, type MediaLimiter } from '../agent/media-bounds';
import type { MediaDescriptorInput } from '../domain/media-descriptor';
import type { ChatMessage } from '../domain/types';
import type { MetaCloudDownloadedMedia, MetaCloudInboundMedia } from './meta-cloud-api';
import { MetaCloudMediaError } from './meta-cloud-api';

/**
 * #259: turns a Meta Cloud inbound media event into the same ChatMessage the Baileys
 * transport builds, so both transports feed one pipeline. Voice notes are downloaded
 * and transcribed; image, video and document messages carry their caption or a label,
 * exactly as on Baileys, without downloading the file.
 */
export interface MetaInboundMediaDeps {
  download: (mediaId: string, capBytes: number) => Promise<MetaCloudDownloadedMedia>;
  transcriber?: { transcribeAudio(audio: Buffer, mimeType?: string): Promise<{ transcription: string }> };
  limiter?: MediaLimiter;
  /** A webhook retry for a message that is already stored skips the download. */
  alreadyStored?: boolean;
  /** #504: download image/video/document bytes too (Chatwoot mirror staging). */
  captureMedia?: boolean;
}

export interface MetaInboundMediaEvent {
  chatId: string;
  nativeMessageId: string;
  timestampMs: number;
  media: MetaCloudInboundMedia;
}

export type MetaAudioOutcome = 'transcribed' | 'not_transcribed' | 'too_large' | 'download_failed' | 'skipped_duplicate';

const VOICE_LABEL = '🎵 [رسالة صوتية]';
const VOICE_TOO_LARGE_LABEL = '🎵 [رسالة صوتية - الحجم يتجاوز 16 ميجابايت]';
const DEFAULT_AUDIO_MIME = 'audio/ogg; codecs=opus';

function labelFor(media: MetaCloudInboundMedia): { type: ChatMessage['type']; text: string } {
  if (media.kind === 'image') return { type: 'image', text: media.caption ? `📷 ${media.caption}` : '📷 [صورة]' };
  if (media.kind === 'video') return { type: 'video', text: media.caption ? `🎥 ${media.caption}` : '🎥 [فيديو]' };
  if (media.kind === 'sticker') return { type: 'sticker', text: '🏷️ [ملصق]' };
  if (media.kind === 'document') {
    return { type: 'document', text: media.caption ? `📄 ${media.caption}` : `📄 [ملف: ${media.fileName || 'مستند'}]` };
  }
  return { type: 'audio', text: VOICE_LABEL };
}

/**
 * #579: the durable descriptor for a Meta media event — the media id is
 * the retrieval material; bytes stay on Meta until an agent asks.
 */
function descriptorFor(media: MetaCloudInboundMedia): MediaDescriptorInput {
  return {
    kind: media.kind,
    transport: 'meta-cloud',
    ...(media.mimeType ? { mimetype: media.mimeType } : {}),
    ...(media.fileName ? { fileName: media.fileName } : {}),
    ...(media.sha256 ? { sha256: media.sha256 } : {}),
    retrieval: { transport: 'meta-cloud', mediaId: media.mediaId },
  };
}

/** #504 final: the persisted media kind, at parity with the Baileys parse. */
function mediaKindFor(media: MetaCloudInboundMedia): ChatMessage['mediaKind'] {
  if (media.kind === 'audio') return media.voice ? 'voice' : 'audio';
  return media.kind;
}

export async function metaInboundMediaMessage(
  event: MetaInboundMediaEvent,
  deps: MetaInboundMediaDeps
): Promise<{ message: ChatMessage; audio?: MetaAudioOutcome }> {
  const base = {
    id: event.nativeMessageId,
    chatId: event.chatId,
    sender: event.chatId,
    timestamp: event.timestampMs,
    isFromMe: false,
    // #579: every Meta media message carries its durable descriptor, so a
    // failed or skipped eager audio download still leaves a retrievable one.
    media: descriptorFor(event.media)
  };
  const label = labelFor(event.media);
  const mediaMeta = {
    mediaKind: mediaKindFor(event.media),
    ...(event.media.mimeType ? { mediaMimetype: event.media.mimeType } : {}),
    mediaFileName: event.media.fileName ?? (event.media.kind === 'sticker' ? 'sticker.webp' : event.media.kind),
  };
  if (event.media.kind !== 'audio') {
    // #504: with capture on, non-audio media downloads under the shared
    // budget and byte cap; any failure keeps the caption-only message.
    if (deps.captureMedia && !deps.alreadyStored) {
      const fetchMedia = async (): Promise<ChatMessage> => {
        try {
          const downloaded = await deps.download(event.media.mediaId, MEDIA_LIMITS.maxAudioBytes);
          if (downloaded.bytes.length === 0) return { ...base, ...label, ...mediaMeta };
          return {
            ...base, ...label, ...mediaMeta,
            mediaBuffer: downloaded.bytes,
            mediaMimeType: event.media.mimeType ?? downloaded.mimeType ?? 'application/octet-stream',
          };
        } catch {
          return { ...base, ...label, ...mediaMeta };
        }
      };
      const message = deps.limiter ? await deps.limiter.run(fetchMedia).catch(() => ({ ...base, ...label, ...mediaMeta })) : await fetchMedia();
      return { message };
    }
    return { message: { ...base, ...label, ...mediaMeta } };
  }
  if (deps.alreadyStored) {
    return { message: { ...base, ...label }, audio: 'skipped_duplicate' };
  }

  const fetchAndTranscribe = async (): Promise<{ message: ChatMessage; audio: MetaAudioOutcome }> => {
    let downloaded: MetaCloudDownloadedMedia;
    try {
      downloaded = await deps.download(event.media.mediaId, MEDIA_LIMITS.maxAudioBytes);
    } catch (error) {
      const tooLarge = error instanceof MetaCloudMediaError && error.reason === 'too_large';
      return {
        message: { ...base, type: 'audio', text: tooLarge ? VOICE_TOO_LARGE_LABEL : VOICE_LABEL, ...mediaMeta },
        audio: tooLarge ? 'too_large' : 'download_failed'
      };
    }
    const mimeType = event.media.mimeType ?? downloaded.mimeType ?? DEFAULT_AUDIO_MIME;
    if (!deps.transcriber || downloaded.bytes.length === 0) {
      return {
        message: { ...base, type: 'audio', text: VOICE_LABEL, ...mediaMeta, mediaBuffer: downloaded.bytes, mediaMimeType: mimeType, mediaFileName: 'voice-note.ogg' },
        audio: 'not_transcribed'
      };
    }
    try {
      const { transcription } = await deps.transcriber.transcribeAudio(downloaded.bytes, mimeType);
      const text = transcription ? `🎵 [صوتي: ${transcription}]` : VOICE_LABEL;
      return {
        message: {
          ...base, type: 'audio', text, ...mediaMeta, mediaBuffer: downloaded.bytes,
          mediaMimeType: mimeType, mediaFileName: 'voice-note.ogg',
          ...(transcription ? { transcription } : {})
        },
        audio: transcription ? 'transcribed' : 'not_transcribed'
      };
    } catch {
      return {
        message: { ...base, type: 'audio', text: VOICE_LABEL, ...mediaMeta, mediaBuffer: downloaded.bytes, mediaMimeType: mimeType, mediaFileName: 'voice-note.ogg' },
        audio: 'not_transcribed'
      };
    }
  };

  if (!deps.limiter) return fetchAndTranscribe();
  try {
    return await deps.limiter.run(fetchAndTranscribe);
  } catch {
    // The shared media budget is full: keep the message, without the transcript.
    return { message: { ...base, type: 'audio', text: VOICE_LABEL, ...mediaMeta }, audio: 'download_failed' };
  }
}
