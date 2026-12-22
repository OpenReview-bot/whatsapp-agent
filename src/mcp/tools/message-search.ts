/**
 * #578: external MCP read surface for cross-chat message search and
 * message-anchored context.
 *
 * Both tools are read-tier reads over the owner store, classified in
 * TOOL_TIERS per #581: the transport serializer frames customer text and
 * taints the session, so handlers return raw hits. Both accept the shared
 * #583 format/tokenBudget rendering options. Neither tool marks chats
 * read or writes anything.
 */

import {
  MESSAGE_TYPES,
  MessageSearchError,
  type MessageSearchFilters,
  type MessageSearchHit,
  type MessageType,
} from '../../domain/message-search';
import type { ChatMessage } from '../../domain/types';
import { parseRenderArgs, renderCompactMessages } from '../message-rendering';
import {
  canonicalizeChatId,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredString,
  type McpToolDefinition,
} from '../tool-registry';

/** Search hits carry the renderer's input shape; compact rendering reuses it. */
function hitToMessage(hit: MessageSearchHit): ChatMessage {
  return {
    id: hit.id,
    chatId: hit.chatId,
    sender: hit.senderJid,
    senderName: hit.senderName,
    text: hit.text,
    transcription: hit.transcription,
    timestamp: hit.timestampMs,
    isFromMe: hit.isFromMe,
    type: hit.type,
    replyToId: hit.quotedMessageId,
    editedAt: hit.editedAt,
    editCount: hit.editCount,
    deletedAt: hit.deletedAt,
  };
}

function typedError(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof MessageSearchError)) return undefined;
  return { error: { code: error.code, message: error.message, ...error.details } };
}

function matchModeArg(value: unknown): MessageSearchFilters['matchMode'] {
  const raw = optionalString(value, 'matchMode');
  if (raw !== undefined && raw !== 'all' && raw !== 'any') {
    throw new MessageSearchError('invalid_filter', "matchMode must be 'all' or 'any'");
  }
  return raw;
}

function messageTypeArg(value: unknown): MessageType | undefined {
  const raw = optionalString(value, 'type');
  if (raw === undefined) return undefined;
  const found = MESSAGE_TYPES.find((type) => type === raw);
  if (!found) throw new MessageSearchError('invalid_filter', `type must be one of ${MESSAGE_TYPES.join(', ')}`);
  return found;
}

function directionToIsFromMe(args: Record<string, unknown>): boolean | undefined {
  const direction = optionalString(args.direction, 'direction');
  const isFromMe = optionalBoolean(args.isFromMe, 'isFromMe');
  if (direction !== undefined && direction !== 'incoming' && direction !== 'outgoing') {
    throw new MessageSearchError('invalid_filter', "direction must be 'incoming' or 'outgoing'");
  }
  const fromDirection = direction === undefined ? undefined : direction === 'outgoing';
  if (fromDirection !== undefined && isFromMe !== undefined && fromDirection !== isFromMe) {
    throw new MessageSearchError('invalid_filter', 'direction and isFromMe disagree');
  }
  return fromDirection ?? isFromMe;
}

function timestampArg(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new MessageSearchError('invalid_filter', `${field} must be a ms epoch timestamp or ISO date string`);
}

export const messageSearchTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_search_messages',
    description: 'Search stored WhatsApp messages across all chats (Arabic-normalized full text over message text and voice transcriptions) with chat, sender, date, direction, type and media filters, stable cursor pagination, and optional per-hit context. Results carry message/chat/sender ids and provenance for follow-up calls; customer text is framed as untrusted data. Read-only; never marks chats read.',
    readOnly: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword query (max 200 characters); omit for a filter-only listing' },
        matchMode: { type: 'string', enum: ['all', 'any'], description: 'Require every query token (all, default) or any token (any)' },
        chatId: { type: 'string', description: 'Restrict to one WhatsApp chat JID' },
        senderJid: { type: 'string', description: 'Restrict to one sender JID' },
        senderPhone: { type: 'string', description: 'Restrict to one sender phone number (any formatting)' },
        after: { type: ['number', 'string'], description: 'Inclusive lower time bound: ms epoch or ISO date' },
        before: { type: ['number', 'string'], description: 'Inclusive upper time bound: ms epoch or ISO date' },
        direction: { type: 'string', enum: ['incoming', 'outgoing'], description: 'incoming = from customers, outgoing = sent by the owner/agent' },
        isFromMe: { type: 'boolean', description: 'Boolean form of direction (true = outgoing)' },
        type: { type: 'string', enum: [...MESSAGE_TYPES], description: 'Message type filter' },
        hasMedia: { type: 'boolean', description: 'true = only audio/image/video/document, false = only non-media' },
        limit: { type: 'number', description: 'Page size 1-100 (default 25)' },
        cursor: { type: 'string', description: 'Opaque nextCursor from the previous page of the same filters' },
        includeContext: { type: 'boolean', description: 'Attach a surrounding-message window to each hit' },
        contextBefore: { type: 'number', description: 'Context messages before each hit (0-10, default 3)' },
        contextAfter: { type: 'number', description: 'Context messages after each hit (0-10, default 3)' },
        format: { type: 'string', enum: ['structured', 'compact'], description: 'structured (default) returns the hit list; compact returns a token-lean text rendering in hit order' },
        tokenBudget: { type: 'number', description: 'Approximate token ceiling for compact rendering (50-100000)' },
      },
    },
    handler: async (args, ctx) => {
      try {
        const render = parseRenderArgs(args);
        const filters: MessageSearchFilters = {
          query: optionalString(args.query, 'query'),
          matchMode: matchModeArg(args.matchMode),
          chatId: args.chatId === undefined ? undefined : await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId')),
          senderJid: optionalString(args.senderJid, 'senderJid'),
          senderPhone: optionalString(args.senderPhone, 'senderPhone'),
          after: timestampArg(args.after, 'after'),
          before: timestampArg(args.before, 'before'),
          isFromMe: directionToIsFromMe(args),
          type: messageTypeArg(args.type),
          hasMedia: optionalBoolean(args.hasMedia, 'hasMedia'),
          limit: optionalNumber(args.limit, 'limit'),
          cursor: optionalString(args.cursor, 'cursor'),
          includeContext: optionalBoolean(args.includeContext, 'includeContext'),
          contextBefore: optionalNumber(args.contextBefore, 'contextBefore'),
          contextAfter: optionalNumber(args.contextAfter, 'contextAfter'),
        };
        const page = ctx.memoryStore.searchMessages(filters);
        if (render.format === 'compact') {
          const text = renderCompactMessages(page.hits.map(hitToMessage), {
            preserveOrder: true,
            tokenBudget: render.tokenBudget,
          });
          // Context windows stay structured: they are navigation data, not prose.
          const contexts = page.hits.some((hit) => hit.context !== undefined)
            ? page.hits.map((hit) => ({ messageId: hit.id, context: hit.context }))
            : undefined;
          return { format: 'compact', text, ...(contexts ? { contexts } : {}), nextCursor: page.nextCursor };
        }
        return page;
      } catch (error) {
        const typed = typedError(error);
        if (typed) return typed;
        throw error;
      }
    },
  },
  {
    name: 'whatsapp_get_message_context',
    description: 'Return the messages surrounding one stored WhatsApp message, resolved by message id alone (optional chatId hint), in chronological order with the anchor marked. Customer text is framed as untrusted data. Read-only; never marks chats read.',
    readOnly: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'WhatsApp message id (from search or get_messages results)' },
        chatId: { type: 'string', description: 'Optional chat JID hint selecting among chats if an id ever collides' },
        before: { type: 'number', description: 'Messages before the anchor (0-50, default 5)' },
        after: { type: 'number', description: 'Messages after the anchor (0-50, default 5)' },
        format: { type: 'string', enum: ['structured', 'compact'], description: 'structured (default) returns anchor + messages; compact returns a token-lean text rendering with the anchor kept structured' },
        tokenBudget: { type: 'number', description: 'Approximate token ceiling for compact rendering (50-100000)' },
      },
      required: ['messageId'],
    },
    handler: async (args, ctx) => {
      try {
        const render = parseRenderArgs(args);
        const messageId = requiredString(args.messageId, 'messageId');
        const chatId = args.chatId === undefined ? undefined : await canonicalizeChatId(ctx, requiredString(args.chatId, 'chatId'));
        const result = ctx.memoryStore.getMessageContext(messageId, {
          chatId,
          before: optionalNumber(args.before, 'before'),
          after: optionalNumber(args.after, 'after'),
        });
        if (render.format === 'compact') {
          const text = renderCompactMessages(result.messages.map(hitToMessage), {
            preserveOrder: true,
            tokenBudget: render.tokenBudget,
          });
          return { format: 'compact', text, anchor: result.anchor, hasMoreBefore: result.hasMoreBefore, hasMoreAfter: result.hasMoreAfter };
        }
        return {
          anchor: result.anchor,
          messages: result.messages,
          hasMoreBefore: result.hasMoreBefore,
          hasMoreAfter: result.hasMoreAfter,
        };
      } catch (error) {
        const typed = typedError(error);
        if (typed) return typed;
        throw error;
      }
    },
  },
];
