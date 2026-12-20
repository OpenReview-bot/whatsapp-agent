/**
 * #584: MCP file/voice sends. Media is referenced only by allowlisted
 * mediaRef (owner-configured roots), never by arbitrary host path — the
 * lharries send_file arbitrary-path design is the anti-pattern. Sends ride
 * the send ledger with the same guards as whatsapp_send_message (pacing,
 * opt-out/budget gates at dispatch, mutationId idempotency), and both tools
 * are mutating, so read-only sessions never see them.
 */
import { admitMedia, MediaRefusalError, resolveMediaRoots } from '../../media/media-store';
import { FfmpegUnavailableError } from '../../media/audio-prep';
import {
  canonicalizeChatId,
  optionalString,
  requiredString,
  type McpToolContext,
  type McpToolDefinition,
} from '../tool-registry';

function refusalMessage(error: unknown): string {
  if (error instanceof MediaRefusalError) return `Media refused (${error.code}): ${error.message}`;
  if (error instanceof FfmpegUnavailableError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

async function resolveChatId(ctx: McpToolContext, raw: string): Promise<string> {
  return canonicalizeChatId(ctx, raw);
}

function mutationIdOf(args: Record<string, unknown>): string {
  const supplied = optionalString(args.mutationId, 'mutationId')?.trim();
  return supplied || crypto.randomUUID();
}

export const mediaSendTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_send_file',
    description: 'Send a file (document, image, audio file, or video) from the allowlisted media store to a WhatsApp chat. mediaRef is a relative path inside an owner-configured media root (see the media outbox upload route) — arbitrary host paths, traversal, and symlink escapes are refused. Content is sniffed and size-capped per WhatsApp limits (video: MP4/3GPP up to 16 MiB; Meta Cloud accepts MP4/3GPP only); the send rides the send ledger with pacing and idempotency (mutationId).',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp Chat JID' },
        mediaRef: { type: 'string', description: 'Allowlisted media reference (relative path inside a configured media root)' },
        caption: { type: 'string', description: 'Optional caption (document/image/video; audio files ignore captions)' },
        replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
        mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' },
      },
      required: ['chatId', 'mediaRef'],
    },
    handler: async (args, ctx) => {
      const chatId = await resolveChatId(ctx, requiredString(args.chatId, 'chatId'));
      const mediaRef = requiredString(args.mediaRef, 'mediaRef');
      const caption = optionalString(args.caption, 'caption') ?? '';
      if (caption.length > 1024) throw new Error('caption must be at most 1024 characters');
      const replyToMessageId = optionalString(args.replyToMessageId, 'replyToMessageId') || undefined;
      let media;
      try {
        media = await admitMedia(mediaRef, resolveMediaRoots(ctx.dataDir));
      } catch (error) {
        throw new Error(refusalMessage(error), { cause: error });
      }
      const result = await ctx.getDelivery().sendDocument({
        sourceKind: 'mcp',
        sourceId: mutationIdOf(args),
        sourceRevision: 1,
        actionKind: 'document',
        chatId,
        text: caption,
        media,
        replyToMessageId,
        policyRevision: 1,
      });
      return {
        intentId: result.intent.id,
        state: result.intent.state,
        messageId: result.intent.nativeMessageId ?? null,
        mediaKind: result.media?.mediaKind ?? media.kind,
        mimetype: result.media?.mimetype ?? media.mimetype,
        sizeBytes: result.media?.sizeBytes ?? media.sizeBytes,
        needsReconciliation: result.intent.state === 'uncertain',
      };
    },
  },
  {
    name: 'whatsapp_send_voice_note',
    description: 'Send a WhatsApp voice note (PTT) with real duration and waveform. Provide mediaRef (allowlisted audio, converted to Opus PTT when needed) or text (synthesized in the configured voice). Exactly one of mediaRef/text. Rides the send ledger with pacing and idempotency (mutationId).',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp Chat JID' },
        mediaRef: { type: 'string', description: 'Allowlisted audio reference (relative path inside a configured media root)' },
        text: { type: 'string', description: 'Text to synthesize as a voice note when no mediaRef is given' },
        replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
        mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await resolveChatId(ctx, requiredString(args.chatId, 'chatId'));
      const mediaRef = optionalString(args.mediaRef, 'mediaRef')?.trim() || undefined;
      const text = optionalString(args.text, 'text')?.trim() || undefined;
      if ((mediaRef === undefined) === (text === undefined)) {
        throw new Error('Provide exactly one of mediaRef or text');
      }
      if (text && text.length > 2000) throw new Error('text must be at most 2000 characters');
      const replyToMessageId = optionalString(args.replyToMessageId, 'replyToMessageId') || undefined;
      let media;
      if (mediaRef) {
        try {
          media = await admitMedia(mediaRef, resolveMediaRoots(ctx.dataDir), { forVoice: true });
        } catch (error) {
          throw new Error(refusalMessage(error), { cause: error });
        }
      }
      const result = await ctx.getDelivery().sendVoice({
        sourceKind: 'mcp',
        sourceId: mutationIdOf(args),
        sourceRevision: 1,
        actionKind: 'voice',
        chatId,
        text: text ?? '',
        ...(media ? { media } : {}),
        replyToMessageId,
        policyRevision: 1,
      });
      return {
        intentId: result.intent.id,
        state: result.intent.state,
        messageId: result.intent.nativeMessageId ?? null,
        durationSeconds: result.media?.durationSeconds ?? null,
        waveformPresent: result.media?.waveformPresent ?? false,
        needsReconciliation: result.intent.state === 'uncertain',
      };
    },
  },
];
