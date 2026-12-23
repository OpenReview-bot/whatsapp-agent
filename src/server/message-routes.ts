/**
 * Message read routes, moved out of api.ts (#270) with no behavior change: a chat's messages with
 * outstanding sends and rule traces, the continuous-rule windows (#321), cross-chat message search
 * and message-anchored context (#578).
 */
import type { Hono } from 'hono';
import { rulesFromEnforcedRules } from '../domain/conditional-rules';
import { renderInteractiveSummary } from '../domain/interactive-message';
import {
  MESSAGE_TYPES,
  MessageSearchError,
  type MessageSearchFilters,
  type MessageType,
} from '../domain/message-search';
import { renderPollSummary } from '../domain/poll-message';
import { attachClaimGateTraces, attachRuleTraces } from '../domain/rule-trace-pairing';
import type { ChatMessage } from '../domain/types';
import type { ApiDependencies } from './api';

export type MessageRouteDeps = Pick<ApiDependencies, 'whatsappClient' | 'memoryStore' | 'sse' | 'dualMemoryManager' | 'moderatorAgent'>;

// #578: query parsing for the message-search routes. Typed errors map to
// HTTP statuses in the handlers; these helpers only narrow raw strings.
function searchErrorStatus(error: MessageSearchError): 400 | 404 | 409 {
  return error.code === 'message_not_found' ? 404 : error.code === 'ambiguous_message_id' ? 409 : 400;
}

function searchTimestamp(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new MessageSearchError('invalid_filter', `${field} must be a ms epoch timestamp or ISO date`);
  return parsed;
}

function searchBoolean(raw: string | undefined, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new MessageSearchError('invalid_filter', `${field} must be 1, 0, true, or false`);
}

function searchCount(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new MessageSearchError('invalid_filter', `${field} must be a non-negative integer`);
  return Number(raw);
}

function searchMatchMode(raw: string | undefined): MessageSearchFilters['matchMode'] {
  if (raw !== undefined && raw !== 'all' && raw !== 'any') {
    throw new MessageSearchError('invalid_filter', "matchMode must be 'all' or 'any'");
  }
  return raw;
}

function searchMessageType(raw: string | undefined): MessageType | undefined {
  if (raw === undefined) return undefined;
  const found = MESSAGE_TYPES.find((type) => type === raw);
  if (!found) throw new MessageSearchError('invalid_filter', `type must be one of ${MESSAGE_TYPES.join(', ')}`);
  return found;
}

export function registerMessageRoutes(app: Hono, deps: MessageRouteDeps): void {
  app.get('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 50;
    const messages = deps.memoryStore.getMessages(chatId, limit);
    const outstandingIntents = deps.memoryStore.getSendLedger().getOutstanding(chatId);
    const lastAttemptMap = outstandingIntents.length > 0
      ? deps.memoryStore.getSendLedger().getLastAttempts(outstandingIntents.map((i) => i.id))
      : new Map<string, number>();

    const outstanding: ChatMessage[] = outstandingIntents.map((intent): ChatMessage => {
      const message: ChatMessage = {
        id: `intent:${intent.id}`,
        sendIntentId: intent.id,
        chatId: intent.chatId,
        sender: 'me',
        text: intent.actionKind === 'interactive' && intent.interactive
          ? renderInteractiveSummary(intent.interactive)
          : intent.actionKind === 'poll' && intent.poll
            ? renderPollSummary(intent.poll)
            : intent.text,
        timestamp: intent.createdAt,
        isFromMe: true,
        type: intent.actionKind === 'voice' ? 'audio'
          : intent.actionKind === 'poll' ? 'poll'
            : intent.actionKind === 'location' ? 'location'
              : intent.actionKind === 'contact' ? 'contact' : 'text',
        replyToId: intent.replyToMessageId,
        status: 'pending',
        deliveryState: intent.state === 'queued' || intent.state === 'attempting' || intent.state === 'uncertain' || intent.state === 'failed' ? intent.state : undefined,
        lastAttemptAt: lastAttemptMap.get(intent.id),
        nativeMessageId: intent.nativeMessageId
      };
      if (intent.actionKind === 'interactive' && intent.interactive) message.interactive = intent.interactive;
      if (intent.actionKind === 'poll' && intent.poll) {
        message.poll = {
          question: intent.poll.question,
          options: intent.poll.options,
          selectableCount: intent.poll.selectableCount,
          state: 'open',
          tallies: intent.poll.options.map((name, index) => ({ index, name, votes: 0 })),
          totalVoters: 0,
          createdAt: intent.createdAt,
        };
      }
      if (intent.actionKind === 'location' && intent.location) message.location = intent.location;
      if (intent.actionKind === 'contact' && intent.contact) message.contact = intent.contact;
      return message;
    });
    messages.push(...outstanding);
    messages.sort((a, b) => a.timestamp - b.timestamp);
    // #321: each sent reply carries the rule trace of the turn that produced it.
    const withTraces = attachClaimGateTraces(
      attachRuleTraces(messages, deps.memoryStore.getRuleTraces(chatId, limit * 2)),
      deps.memoryStore.getClaimGateTraces(chatId, limit * 2)
    );
    messages.splice(0, messages.length, ...withTraces);
    deps.memoryStore.markChatRead(chatId);
    deps.sse.broadcast('chat_updated', { chatId, unreadCount: 0 });
    return c.json({ messages });
  });

  // #321: the continuous-rule windows currently governing a chat, with the rule text each one
  // carries, so the owner can see why a rule keeps applying to follow-up turns.
  app.get('/api/chats/:chatId/rule-windows', (c) => {
    const chatId = c.req.param('chatId');
    const memoryManager = deps.dualMemoryManager || deps.moderatorAgent.getDualMemoryManager();
    const rules = memoryManager ? rulesFromEnforcedRules(memoryManager.getWorkbook().enforcedRules) : [];
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const windows = [...deps.memoryStore.getRuleWindows(chatId).entries()]
      .flatMap(([ruleId, window]) => {
        const rule = byId.get(ruleId);
        return rule ? [{ ruleId, action: rule.action, turnsRemaining: window.turnsRemaining, continuousTurns: window.continuousTurns, lastFiredAt: window.lastFiredAt }] : [];
      });
    return c.json({ windows });
  });

  // #578: cross-chat message search + message-anchored context. Owner-session
  // surfaces like the chat routes above; read-only, and search never marks a
  // chat read (unlike GET /api/chats/:chatId/messages, which is the owner
  // opening the thread). Text is verbatim here: the dashboard is the owner's
  // own surface, and provenance rides along for rendering.
  app.get('/api/messages/search', async (c) => {
    try {
      const direction = c.req.query('direction');
      if (direction !== undefined && direction !== 'incoming' && direction !== 'outgoing') {
        throw new MessageSearchError('invalid_filter', "direction must be 'incoming' or 'outgoing'");
      }
      const type = searchMessageType(c.req.query('type'));
      const isFromMe = searchBoolean(c.req.query('isFromMe'), 'isFromMe');
      const fromDirection = direction === undefined ? undefined : direction === 'outgoing';
      if (fromDirection !== undefined && isFromMe !== undefined && fromDirection !== isFromMe) {
        throw new MessageSearchError('invalid_filter', 'direction and isFromMe disagree');
      }
      let chatId = c.req.query('chatId');
      if (chatId && deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      const filters: MessageSearchFilters = {
        query: c.req.query('q'),
        matchMode: searchMatchMode(c.req.query('matchMode')),
        chatId,
        senderJid: c.req.query('senderJid'),
        senderPhone: c.req.query('senderPhone'),
        after: searchTimestamp(c.req.query('after'), 'after'),
        before: searchTimestamp(c.req.query('before'), 'before'),
        isFromMe: fromDirection ?? isFromMe,
        type,
        hasMedia: searchBoolean(c.req.query('hasMedia'), 'hasMedia'),
        limit: searchCount(c.req.query('limit'), 'limit'),
        cursor: c.req.query('cursor'),
        includeContext: searchBoolean(c.req.query('includeContext'), 'includeContext'),
        contextBefore: searchCount(c.req.query('contextBefore'), 'contextBefore'),
        contextAfter: searchCount(c.req.query('contextAfter'), 'contextAfter'),
      };
      const page = deps.memoryStore.searchMessages(filters);
      c.header('Cache-Control', 'no-store');
      return c.json(page);
    } catch (error) {
      if (error instanceof MessageSearchError) {
        return c.json({ error: error.message, code: error.code, ...error.details }, searchErrorStatus(error));
      }
      throw error;
    }
  });

  app.get('/api/messages/:messageId/context', async (c) => {
    try {
      let chatId = c.req.query('chatId');
      if (chatId && deps.whatsappClient?.canonicalizeJid) chatId = await deps.whatsappClient.canonicalizeJid(chatId);
      const result = deps.memoryStore.getMessageContext(c.req.param('messageId'), {
        chatId,
        before: searchCount(c.req.query('before'), 'before'),
        after: searchCount(c.req.query('after'), 'after'),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(result);
    } catch (error) {
      if (error instanceof MessageSearchError) {
        return c.json({ error: error.message, code: error.code, ...error.details }, searchErrorStatus(error));
      }
      throw error;
    }
  });
}
