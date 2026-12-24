/**
 * MCP read tools, moved out of server.ts (#270) with no behavior change: chat lists, messages, chat
 * and enterprise memory, the memory graph and the context folds.
 */
import { attachClaimGateTraces } from '../domain/rule-trace-pairing';
import { isValidAssignee, parseConversationStatus } from '../domain/conversation-lifecycle';
import { ChatListCursorError, parseChatListSort } from '../domain/chat-list-query';
import { CONTACT_STAGES } from '../domain/types';
import {
  parseRenderArgs,
  renderCompactMessages,
  renderFoldStructured,
  renderSearchResults,
  renderStructuredMessages,
  type RenderOptions,
} from './message-rendering';
import type { ChatMessage } from '../domain/types';
import {
  type WhatsAppMcpServerDeps,
  optionalString,
  parseAsOfArg,
  requiredString,
  toolError,
  type McpToolArgs,
  type McpToolResult,
} from './server-tool-args';

/** What runMcpReadTool reads from createWhatsAppMcpServer. */
export interface RunMcpReadToolContext {
  deps: WhatsAppMcpServerDeps;
  /** Builds the message render options for a chat, sender names included. */
  renderOptionsFor: (messages: ChatMessage[], chatId: string, args: McpToolArgs, extra?: Partial<RenderOptions>) => Promise<RenderOptions>;
}

/** Runs the chat, message, memory and context fold read tools; undefined for any other name. */
export async function runMcpReadTool(name: string, args: McpToolArgs, context: RunMcpReadToolContext): Promise<McpToolResult | undefined> {
  const { deps, renderOptionsFor } = context;
    switch (name) {
      case 'whatsapp_list_chats': {
        const status = args?.status === undefined ? undefined : parseConversationStatus(args.status);
        if (args?.status !== undefined && !status) return toolError('status must be one of open, pending, resolved');
        const assignee = args?.assignee === undefined ? undefined : requiredString(args.assignee, 'assignee');
        if (assignee !== undefined && !isValidAssignee(assignee)) return toolError('assignee must be owner or a roster member id');
        const query = args?.query === undefined ? undefined : requiredString(args.query, 'query');
        if (query !== undefined && query.length > 200) return toolError('query must be at most 200 characters');
        const sortBy = args?.sortBy === undefined ? undefined : parseChatListSort(args.sortBy);
        if (args?.sortBy !== undefined && !sortBy) return toolError('sortBy must be one of last_active, name, unread');
        const stage = args?.stage === undefined ? undefined : CONTACT_STAGES.find((candidate) => candidate === args.stage);
        if (args?.stage !== undefined && !stage) return toolError(`stage must be one of ${CONTACT_STAGES.join(', ')}`);
        const tag = args?.tag === undefined ? undefined : requiredString(args.tag, 'tag');
        const cursor = args?.cursor === undefined ? undefined : requiredString(args.cursor, 'cursor');
        try {
          const page = deps.memoryStore.listChatsPage({
            status, assignee, stage, tag, cursor, sortBy,
            query,
            limit: args?.limit === undefined ? undefined : Number(args.limit),
            unreadOnly: Boolean(args?.unreadOnly ?? false) || undefined,
            isGroup: args?.isGroup === undefined ? undefined : Boolean(args.isGroup),
            includeLastMessage: args?.includeLastMessage === undefined ? undefined : Boolean(args.includeLastMessage),
            unassigned: Boolean(args?.unassigned ?? false) || undefined,
            needsAttention: Boolean(args?.needsAttention ?? false) || undefined,
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  chats: page.chats,
                  ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
                  hasMore: page.hasMore,
                  sortBy: page.sortBy,
                }, null, 2)
              }
            ]
          };
        } catch (error) {
          if (error instanceof ChatListCursorError || (error instanceof Error && error.message.startsWith('limit must'))) {
            return toolError(error.message);
          }
          throw error;
        }
      }

      case 'whatsapp_get_messages': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const limit = Number(args?.limit ?? 20);
        const asOf = parseAsOfArg(args);
        const fetched = deps.memoryStore.getMessages(chatId, limit, asOf);
        // #320: a sent reply carries its turn's claim-gate verdict (summary + per-claim
        // records), so an operator reading history sees what backed each price it states.
        const messages = attachClaimGateTraces(fetched, deps.memoryStore.getClaimGateTraces(chatId, limit * 2));
        // A historical read must not mark the chat read: the caller is
        // inspecting the past, not catching up with the present.
        if (asOf === undefined && !deps.readOnly && !deps.runtimeAttached) deps.memoryStore.markChatRead(chatId);
        const options = await renderOptionsFor(messages, chatId, args, asOf === undefined ? {} : { historical: true });
        const text = options.format === 'compact'
          ? renderCompactMessages(messages, options)
          : JSON.stringify(renderStructuredMessages(messages, options));
        return { content: [{ type: 'text', text }] };
      }

      case 'whatsapp_search_chat_memory': {
        const chatId = requiredString(args?.chatId, 'chatId').trim();
        const query = requiredString(args?.query, 'query').trim();
        if (!chatId || !query || query.length > 200) throw new Error('Valid chatId and query are required');
        const limit = Math.max(1, Math.min(50, Math.floor(Number(args?.limit ?? 25)) || 25));
        const results = deps.memoryStore.searchMemory(chatId, query, limit);
        const options = await renderOptionsFor(results.messages, chatId, args);
        const rendered = renderSearchResults(results, options);
        return {
          content: [{ type: 'text', text: typeof rendered === 'string' ? rendered : JSON.stringify(rendered) }]
        };
      }

      case 'whatsapp_search_enterprise_memory': {
        const scopeId = requiredString(args?.scopeId, 'scopeId').trim();
        const query = requiredString(args?.query, 'query').trim();
        const scope = optionalString(args?.scope, 'scope');
        const validScope = scope === 'contact' || scope === 'chat' || scope === 'agent' || scope === 'brand' ? scope : 'contact';
        const limit = Math.max(1, Math.min(50, Math.floor(Number(args?.limit ?? 10)) || 10));
        const results = await deps.memoryStore.searchEnterpriseMemory({ scope: validScope, scopeId, query, limit });
        return {
          content: [{ type: 'text', text: JSON.stringify(results) }]
        };
      }

      case 'whatsapp_consolidate_memory': {
        const scopeId = requiredString(args?.scopeId, 'scopeId').trim();
        const text = requiredString(args?.text, 'text').trim();
        const scope = optionalString(args?.scope, 'scope');
        const validScope = scope === 'contact' || scope === 'chat' || scope === 'agent' || scope === 'brand' ? scope : 'contact';
        const category = optionalString(args?.category, 'category');
        const validCategory = category === 'fact' || category === 'preference' || category === 'entity' || category === 'event' || category === 'procedure' ? category : 'fact';
        const decision = await deps.memoryStore.consolidateMemory({ scope: validScope, scopeId, text, category: validCategory });
        return {
          content: [{ type: 'text', text: JSON.stringify(decision) }]
        };
      }

      case 'whatsapp_get_memory_graph': {
        const scopeId = requiredString(args?.scopeId, 'scopeId').trim();
        const query = requiredString(args?.query, 'query').trim();
        const depth = Math.max(1, Math.min(3, Math.floor(Number(args?.depth ?? 2)) || 2));
        const asOf = args?.asOf;
        if (asOf !== undefined && (typeof asOf !== 'number' || !Number.isFinite(asOf))) {
          throw new Error('Invalid asOf timestamp');
        }
        const knownAt = args?.knownAt;
        if (knownAt !== undefined && (typeof knownAt !== 'number' || !Number.isFinite(knownAt))) {
          throw new Error('Invalid knownAt timestamp');
        }
        const neighborhood = deps.memoryStore.getMemoryGraphNeighbors('default', scopeId, query, depth, 30, asOf, knownAt);
        return {
          content: [{ type: 'text', text: JSON.stringify(neighborhood) }]
        };
      }

      case 'whatsapp_get_chat_folds': {
        const chatId = requiredString(args?.chatId, 'chatId').trim();
        if (!chatId) throw new Error('chatId is required');
        const tier = args?.tier;
        if (tier !== undefined && tier !== 1 && tier !== 2 && tier !== 3) throw new Error('tier must be 1, 2, or 3');
        const { format } = parseRenderArgs(args);
        const folds = deps.memoryStore.getFolds(chatId, tier);
        const text = format === 'compact'
          ? renderSearchResults({ messages: [], folds }, { format: 'compact' })
          : JSON.stringify(folds.map(renderFoldStructured));
        return { content: [{ type: 'text', text }] };
      }

      case 'whatsapp_get_context_status': {
        const chatId = requiredString(args?.chatId, 'chatId').trim();
        if (!chatId) throw new Error('chatId is required');
        const engine = deps.moderatorAgent.getContextFoldEngine();
        const status = engine?.getContextBudgetStatus(chatId, deps.moderatorAgent.getPersona().model);
        return {
          content: [{ type: 'text', text: JSON.stringify(status ?? { chatId, status: 'unavailable' }) }]
        };
      }

      case 'whatsapp_compress_context_now': {
        const chatId = requiredString(args?.chatId, 'chatId').trim();
        if (!chatId) throw new Error('chatId is required');
        const engine = deps.moderatorAgent.getContextFoldEngine();
        if (!engine) throw new Error('Context fold engine not available');
        const result = await engine.triggerFoldCheck(chatId);
        return {
          content: [{ type: 'text', text: JSON.stringify({ chatId, status: 'triggered', fold: result }) }]
        };
      }

      case 'whatsapp_decompress_fold': {
        const chatId = requiredString(args?.chatId, 'chatId').trim();
        const foldId = requiredString(args?.foldId, 'foldId').trim();
        const aroundId = optionalString(args?.aroundMessageId, 'aroundMessageId') || undefined;
        const fold = deps.memoryStore.getFold(foldId);
        if (!chatId || !fold || fold.chatId !== chatId) throw new Error('Fold not found in chat');
        const raw = deps.memoryStore.getFoldMessages(foldId);
        if (aroundId && !fold.directMessageIds.includes(aroundId)) throw new Error('Message outside selected fold');
        const offset = Math.max(0, Math.min(512, Math.floor(Number(args?.offset ?? 0)) || 0));
        const limit = Math.max(1, Math.min(40, Math.floor(Number(args?.limit ?? 40)) || 40));
        const messages = aroundId
          ? deps.memoryStore.getMessageWindow(chatId, aroundId, 2)
          : raw.slice(offset, offset + limit);
        const options = await renderOptionsFor(messages, chatId, args, { historical: true });
        if (options.format === 'compact') {
          return { content: [{ type: 'text', text: renderCompactMessages(messages, options) }] };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({
            foldId, chatId, total: raw.length, offset: aroundId ? undefined : offset,
            messages: renderStructuredMessages(messages, options)
          }) }]
        };
      }
      default:
        return undefined;
    }
}
