/**
 * Per-chat admin routes, moved out of api.ts (#270) with no behavior change: the agent mode, the
 * group speaking policy (#292), the conversation lifecycle status, assignee and audit trail (#419),
 * and the owner's message reaction.
 */
import type { Context, Hono } from 'hono';
import { parseConversationStatus } from '../domain/conversation-lifecycle';
import { normalizeIdempotencyKey } from '../domain/idempotency-receipts';
import type { SendIntentService } from '../domain/send-intent-service';
import { isValidReaction } from '../domain/send-ledger';
import { isRecord } from '../domain/sqlite-values';
import { CONVERSATION_STATUSES, GROUP_POLICIES } from '../domain/types';
import type { ApiDependencies } from './api';
import { respondIdempotent, runIdempotent } from './idempotency';

export type ChatAdminRouteDeps = Pick<ApiDependencies, 'whatsappClient' | 'moderatorAgent' | 'memoryStore' | 'sse'>;

export interface ChatAdminRouteContext {
  idempotency: ReturnType<ApiDependencies['memoryStore']['getIdempotencyReceipts']>;
  /** The owner's idempotency scope: one key space per browser session. */
  ownerScope: (c: Context) => string;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
}

export function registerChatAdminRoutes(app: Hono, deps: ChatAdminRouteDeps, context: ChatAdminRouteContext): void {
  const { idempotency, ownerScope, getDelivery } = context;
  app.post('/api/chats/:chatId/mode', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json();
    const mode = body.mode;
    if (!['autopilot', 'copilot', 'human'].includes(mode)) {
      return c.json({ error: 'Invalid mode' }, 400);
    }
    // WA-AUDIT-09: autopilot answers customers in the assistant's voice, so it needs a saved persona.
    if (mode === 'autopilot' && !deps.moderatorAgent.isPersonaConfigured()) {
      return c.json({ error: 'persona_not_configured', message: 'Save the assistant persona in Settings before enabling autopilot.' }, 409);
    }
    deps.memoryStore.setChatMode(chatId, mode);
    deps.sse.broadcast('chat_updated', { chatId, agentMode: mode });
    return c.json({ success: true, chatId, mode });
  });

  // #292: when the assistant may speak in a group.
  app.post('/api/chats/:chatId/group-policy', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const policy = isRecord(body) ? GROUP_POLICIES.find((value) => value === body.policy) : undefined;
    if (!policy) return c.json({ error: `policy must be one of ${GROUP_POLICIES.join(', ')}` }, 400);
    if (!deps.memoryStore.getChat(chatId)?.isGroup) return c.json({ error: 'Not a known group chat' }, 400);
    deps.memoryStore.setGroupPolicy(chatId, policy);
    deps.sse.broadcast('chat_updated', { chatId, groupPolicy: policy });
    return c.json({ success: true, chatId, policy });
  });

  // #419: conversation lifecycle status (open|pending|resolved), orthogonal to agent mode.
  app.post('/api/chats/:chatId/status', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    const status = parseConversationStatus(isRecord(body) ? body.status : undefined);
    if (!status) return c.json({ error: `status must be one of ${CONVERSATION_STATUSES.join(', ')}` }, 400);
    const result = deps.memoryStore.setConversationStatus(chatId, status);
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: `Cannot move a ${result.from} conversation to ${result.to}`, from: result.from, to: result.to }, 409);
    }
    if (result.changed) {
      deps.sse.broadcast('chat_updated', { chatId, conversationStatus: status });
    }
    return c.json({ success: true, chatId, status, chat: result.chat });
  });

  // #419: assignment to the owner or a roster member; null unassigns.
  app.post('/api/chats/:chatId/assignee', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !('assignee' in body) || (body.assignee !== null && typeof body.assignee !== 'string')) {
      return c.json({ error: 'assignee must be owner, a roster member id, or null' }, 400);
    }
    const result = deps.memoryStore.assignConversation(chatId, body.assignee);
    if (!result.ok) {
      if (result.reason === 'not_found') return c.json({ error: 'Chat not found' }, 404);
      return c.json({ error: 'assignee must be owner or a roster member id' }, 400);
    }
    if (result.changed) {
      deps.sse.broadcast('chat_updated', { chatId, assignee: body.assignee });
    }
    return c.json({ success: true, chatId, assignee: body.assignee, chat: result.chat });
  });

  // #419: lifecycle state plus its audit trail for one conversation.
  app.get('/api/chats/:chatId/lifecycle', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const chat = deps.memoryStore.getChat(chatId);
    if (!chat) return c.json({ error: 'Chat not found' }, 404);
    const limitParam = Number(c.req.query('limit') ?? 50);
    const events = deps.memoryStore.listLifecycleEvents(chatId, Number.isFinite(limitParam) ? limitParam : 50);
    return c.json({ chat, events });
  });

  app.post('/api/chats/:chatId/reaction', async (c) => {
    let chatId = c.req.param('chatId');
    if (deps.whatsappClient?.canonicalizeJid) {
      chatId = await deps.whatsappClient.canonicalizeJid(chatId);
    }
    const body = await c.req.json().catch(() => ({}));
    const messageId = typeof body?.messageId === 'string' ? body.messageId : '';
    const emoji = typeof body?.emoji === 'string' ? body.emoji : '';
    if (!isValidReaction(emoji, messageId)) {
      return c.json({ error: 'messageId and a single emoji are required' }, 400);
    }
    const keyInfo = normalizeIdempotencyKey(
      typeof body?.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId
        : c.req.header('Idempotency-Key'),
    );
    const outcome = await runIdempotent(idempotency, {
      scope: `dashboard:${ownerScope(c)}:POST /api/chats/:chatId/reaction`,
      key: keyInfo.key,
      invalidKey: keyInfo.invalid,
      identity: { chatId, messageId, emoji },
      chatId,
      route: 'POST /api/chats/:chatId/reaction',
    }, async () => {
      try {
        const result = await getDelivery().sendReaction({
          sourceKind: 'ui',
          sourceId: keyInfo.key ?? crypto.randomUUID(),
          sourceRevision: 1,
          actionKind: 'reaction',
          chatId,
          text: emoji,
          replyToMessageId: messageId,
          policyRevision: 1
        });
        const { state, id } = result.intent;
        const success = ['accepted', 'delivered', 'read'].includes(state);
        const payload = { success, intentId: id, state };
        if (success) return { status: 200, body: payload };
        if (state !== 'failed') return { status: 202, body: payload };
        const reason = deps.memoryStore.getSendLedger().getEvents(id).at(-1)?.reason;
        // A rate-limit refusal is transient: release the key so the retry
        // re-executes once the window resets instead of replaying a 429.
        return reason === 'rate_limited'
          ? { status: 429, body: { ...payload, reason }, store: false }
          : { status: 502, body: { ...payload, reason } };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        const name = error instanceof Error ? error.name : '';
        if (name === 'ReplyTargetNotFoundError') {
          return { status: 422, body: { error: msg, code: 'reply_target_not_found' }, store: false };
        }
        const conflict = name === 'SendIntentConflictError' || name === 'RecipientBindingChangedError';
        return conflict
          ? { status: 409, body: { error: msg, code: 'idempotency_conflict' }, store: false }
          : { status: 503, body: { error: msg } };
      }
    });
    return respondIdempotent(c, outcome, 'dashboard');
  });
}
