import {
  canonicalizeChatId,
  type McpToolDefinition,
  optionalNumber,
  requireService,
  requiredString,
} from '../tool-registry';

/**
 * #580: history coverage + on-demand older-history fetch.
 *
 * The coverage read is read-only-classified; the fetch is mutating (it
 * writes backfilled messages and coverage state) and is never part of a
 * read-only grant.
 */
export const historyTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_chat_history_coverage',
    description: 'Read how far back local history reaches for one chat: oldest stored message, message count, coverage state (complete, partial, or unknown), last sync source, and backfill progress. Use it to tell "never happened" from "never synced" before concluding a search found nothing.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const coverage = ctx.memoryStore.getHistoryCoverage(chatId);
      if (!coverage) throw new Error(`Chat ${chatId} not found`);
      return {
        coverage,
        historyBackfill: ctx.historyBackfill?.capability() ?? {
          supported: false,
          reason: 'History backfill is not composed in this runtime',
        },
      };
    },
  },
  {
    name: 'whatsapp_fetch_older_history',
    description: 'Fetch one bounded batch (count ≤ 100, default 100) of older WhatsApp history for a chat, anchored at its oldest stored message. Backfilled messages are stored side-effect-free (no replies, automations, unread changes, or lifecycle transitions). Returns complete when the batch proves the beginning of the chat was reached; interrupted fetches resume from the persisted anchor on the next call. Meta Cloud returns an honest unsupported result.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'WhatsApp chat JID' },
        count: { type: 'number', description: 'Messages to request in this batch (1-100, default 100)' },
      },
      required: ['chatId'],
    },
    handler: async (args, ctx) => {
      const chatId = await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
      const count = optionalNumber(args.count, 'count');
      const service = requireService(ctx.historyBackfill, 'History backfill');
      return service.fetchOlderHistory(chatId, count);
    },
  },
];
