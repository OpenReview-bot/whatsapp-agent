import { MediaRetrievalError } from '../../domain/media-descriptor';
import {
  requireService,
  requiredString,
  type McpToolDefinition,
} from '../tool-registry';

// #579: lazy media retrieval for external agents. The tool returns
// metadata plus a scoped, expiring download reference — never a host
// path, never retrieval material (media keys/CDN paths stay server-side).
//
// Channel classification (decision recorded for #579): the tool is
// read-only for channel purposes — it sends nothing and changes no
// conversation state, so the read-only MCP channel permits it. For the
// #581 lethal-trifecta tiers it is exfil-adjacent: it materializes
// private customer media bytes for an external host, so once #618
// lands this tool registers as tier `exfil` and tainted sessions need
// owner approval before the bytes move. The two compose: read-only
// channel + tainted session = approval hold, never silent exfiltration.
export const mediaTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_download_media',
    description: 'Fetch a message\'s media on demand by (chatId, messageId) — use the media affordance from whatsapp_get_messages/search results. Downloads lazily through the durable descriptor (cache-hit dedupe, per-kind size caps, SHA-256 integrity) and returns metadata plus a scoped, expiring download reference (path + expiresAt) for the bytes. Typed failures return status not_media | expired | too_large | transport_unavailable | revoked | view_once | integrity_failed instead of an error. Media keys and CDN URLs are never returned.',
    readOnly: true,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp Chat JID the message belongs to' },
        messageId: { type: 'string', description: 'Message id carrying the media (from the media affordance)' },
      },
      required: ['chatId', 'messageId'],
    },
    handler: async (args, ctx) => {
      const chatId = requiredString(args.chatId, 'chatId').trim();
      const messageId = requiredString(args.messageId, 'messageId').trim();
      if (!chatId || chatId.length > 256) throw new Error('chatId must be 1-256 characters');
      if (!messageId || messageId.length > 256) throw new Error('messageId must be 1-256 characters');
      const service = requireService(ctx.mediaRetrieval, 'Media retrieval');
      const canonicalChatId = ctx.whatsappClient.canonicalizeJid
        ? await ctx.whatsappClient.canonicalizeJid(chatId)
        : chatId;
      try {
        const result = await service.downloadMessageMedia(canonicalChatId, messageId);
        const reference = service.issueReference(canonicalChatId, messageId);
        return {
          status: 'ready',
          chatId: canonicalChatId,
          messageId,
          kind: result.descriptor.kind,
          ...(result.descriptor.mimetype ? { mimetype: result.descriptor.mimetype } : {}),
          ...(result.descriptor.fileName ? { fileName: result.descriptor.fileName } : {}),
          sizeBytes: result.bytes,
          sha256: result.sha256,
          fromCache: result.fromCache,
          download: { path: reference.path, expiresAt: reference.expiresAt },
        };
      } catch (error) {
        if (error instanceof MediaRetrievalError) {
          return { status: error.code, chatId: canonicalChatId, messageId, message: error.message };
        }
        throw error;
      }
    },
  },
];
