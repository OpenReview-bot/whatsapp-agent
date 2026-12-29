/**
 * Chat list routes, moved out of api.ts (#270) with no behavior change: the paged chat list with
 * its filters, the predictive lead scores and recompute, and the chat and history deletes.
 */
import type { ApiDependencies } from './api';
import type { Hono } from 'hono';
import { ConversationWorkPendingError } from '../domain/db';
import { isRecord } from '../domain/sqlite-values';
import { CONTACT_STAGES, CONVERSATION_STATUSES, type ChatListFilter } from '../domain/types';
import { CHAT_LIST_SORTS, ChatListCursorError, parseChatListSort } from '../domain/chat-list-query';
import { isValidAssignee, parseConversationStatus } from '../domain/conversation-lifecycle';

/** Registers the chat list, predictive score and chat delete routes. */
export function registerChatListRoutes(app: Hono, deps: ApiDependencies): void {
  // Chats
  app.get('/api/chats', (c) => {
    // #419: lifecycle filters so the cockpit can ask for what needs attention.
    // #585: discovery parity with whatsapp_list_chats — query, sortBy, keyset
    // cursor, group/unread/tag/stage filters. Without limit/cursor the legacy
    // all-chats response is preserved for the dashboard.
    const filter: ChatListFilter = {};
    const statusParam = c.req.query('status');
    if (statusParam !== undefined) {
      const status = parseConversationStatus(statusParam);
      if (!status) return c.json({ error: `status must be one of ${CONVERSATION_STATUSES.join(', ')}` }, 400);
      filter.status = status;
    }
    const assigneeParam = c.req.query('assignee');
    if (assigneeParam !== undefined) {
      if (!isValidAssignee(assigneeParam)) return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
      filter.assignee = assigneeParam;
    }
    if (c.req.query('unassigned') === '1') filter.unassigned = true;
    if (c.req.query('needsAttention') === '1') filter.needsAttention = true;
    const queryParam = c.req.query('query');
    if (queryParam !== undefined) {
      if (queryParam.length > 200) return c.json({ error: 'query must be at most 200 characters' }, 400);
      filter.query = queryParam;
    }
    const sortParam = c.req.query('sortBy');
    if (sortParam !== undefined) {
      const sortBy = parseChatListSort(sortParam);
      if (!sortBy) return c.json({ error: `sortBy must be one of ${CHAT_LIST_SORTS.join(', ')}` }, 400);
      filter.sortBy = sortBy;
    }
    const stageParam = c.req.query('stage');
    if (stageParam !== undefined) {
      const stage = CONTACT_STAGES.find((candidate) => candidate === stageParam);
      if (!stage) return c.json({ error: `stage must be one of ${CONTACT_STAGES.join(', ')}` }, 400);
      filter.stage = stage;
    }
    const tagParam = c.req.query('tag');
    if (tagParam !== undefined) {
      if (tagParam.trim().length === 0 || tagParam.length > 100) return c.json({ error: 'tag must be 1-100 characters' }, 400);
      filter.tag = tagParam;
    }
    const groupParam = c.req.query('isGroup');
    if (groupParam !== undefined) {
      if (groupParam !== '1' && groupParam !== '0') return c.json({ error: 'isGroup must be 1 or 0' }, 400);
      filter.isGroup = groupParam === '1';
    }
    if (c.req.query('unreadOnly') === '1') filter.unreadOnly = true;
    if (c.req.query('includeLastMessage') === '0') filter.includeLastMessage = false;
    const cursorParam = c.req.query('cursor');
    if (cursorParam !== undefined) filter.cursor = cursorParam;
    const limitParam = c.req.query('limit');
    if (limitParam !== undefined) {
      const limit = Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return c.json({ error: 'limit must be an integer between 1 and 100' }, 400);
      }
      filter.limit = limit;
    }
    const scoreStore = deps.memoryStore.getPredictiveScoreStore();
    const slaStore = deps.memoryStore.getConversationSlaStore();
    const attachEnrichment = <T extends { id: string }>(chats: T[]): T[] => {
      const slaMap = slaStore.listSummariesForChats(chats.map((chat) => chat.id));
      return chats.map((chat) => {
        const score = scoreStore.get('default', chat.id);
        const sla = slaMap.get(chat.id);
        if (!score && !sla) return chat;
        return Object.assign(
          {},
          chat,
          score ? { predictiveClassification: score.classification, buyProbability: score.buyProbability, churnRisk: score.churnRisk } : {},
          sla ? { sla } : {},
        );
      });
    };
    if (filter.limit === undefined && filter.cursor === undefined && (filter.sortBy === undefined || filter.sortBy === 'last_active')) {
      return c.json({ chats: attachEnrichment(deps.memoryStore.listChats(filter)), hasMore: false, sortBy: filter.sortBy ?? 'last_active' });
    }
    try {
      const page = deps.memoryStore.listChatsPage(filter);
      return c.json({
        chats: attachEnrichment(page.chats),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        sortBy: page.sortBy,
      });
    } catch (error) {
      if (error instanceof ChatListCursorError) return c.json({ error: error.message, code: error.code }, 400);
      throw error;
    }
  });

  app.get('/api/predictive/scores', (c) => {
    const scores = deps.memoryStore.getPredictiveScoreStore().list('default', 200);
    const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
    const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
    c.header('Cache-Control', 'no-store');
    return c.json({ scores, summary: { hotLeads, churnRisks, total: scores.length } });
  });

  app.post('/api/predictive/recompute', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const queueDrafts = Boolean(isRecord(body) && body.queueDrafts);
    const scores = deps.memoryStore.recomputePredictiveScores({ brandId: 'default', queueDrafts });
    const hotLeads = scores.filter((s) => s.classification === 'hot_lead').length;
    const churnRisks = scores.filter((s) => s.classification === 'churn_risk').length;
    return c.json({ scores, summary: { hotLeads, churnRisks, total: scores.length } });
  });

  app.delete('/api/chats/:chatId', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const success = deps.memoryStore.deleteChat(chatId);
    deps.sse.broadcast('chat_deleted', { chatId });
    return c.json({ success, chatId });
  });

  app.delete('/api/chats/:chatId/messages', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    try {
      const success = deps.memoryStore.clearChatMessages(chatId);
      deps.sse.broadcast('messages_cleared', { chatId });
      return c.json({ success, chatId });
    } catch (error) {
      if (error instanceof ConversationWorkPendingError) return c.json({ error: error.message }, 409);
      throw error;
    }
  });
}
