/**
 * MCP send tools, moved out of server.ts (#270) with no behavior change: text, reactions, Meta
 * interactive prompts, native polls, location pins and contact cards, each through the send ledger.
 */
import { normalizePhoneToChatId } from '../crm/phone';
import type { SendIntentService } from '../domain/send-intent-service';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import { mapPollClosed } from '../domain/event-catalog';
import {
  renderContactSummary,
  renderLocationSummary,
  validateContactCardPayload,
  validateLocationPayload,
} from '../domain/location-contact-message';
import {
  type WhatsAppMcpServerDeps,
  optionalString,
  requiredString,
  type McpToolArgs,
  type McpToolResult,
} from './server-tool-args';

/** What runMcpSendTool reads from createWhatsAppMcpServer. */
export interface RunMcpSendToolContext {
  deps: WhatsAppMcpServerDeps;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
}

/** Runs the text, reaction, interactive, poll, location and contact send tools; undefined for any other name. */
export async function runMcpSendTool(name: string, args: McpToolArgs, context: RunMcpSendToolContext): Promise<McpToolResult | undefined> {
  const { deps, getDelivery } = context;
    switch (name) {
      case 'whatsapp_send_message': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const text = requiredString(args?.text, 'text');
        if (!text.trim()) throw new Error('Message text is required');
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const suppliedMutationId = optionalString(args?.mutationId, 'mutationId');
        if (deps.runtimeAttached && !suppliedMutationId?.trim()) throw new Error('mutationId is required for attached sends');
        const mutationId = suppliedMutationId || crypto.randomUUID();
        const normalizedChatId = requestedChatId.includes('@')
          ? requestedChatId
          : normalizePhoneToChatId(requestedChatId)?.chatId;
        if (!normalizedChatId) throw new Error('chatId must be a WhatsApp JID or a valid phone number');
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(normalizedChatId)
          : normalizedChatId;
        const result = await getDelivery().sendText({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'text',
          chatId,
          text,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              messageId: result.intent.nativeMessageId ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_send_reaction': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const messageId = requiredString(args?.messageId, 'messageId');
        const emoji = requiredString(args?.emoji, 'emoji');
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const result = await getDelivery().sendReaction({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'reaction',
          chatId,
          text: emoji,
          replyToMessageId: messageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_send_interactive': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validateInteractivePayload(args?.interactive);
        if (!validated.ok) {
          throw new Error(`Invalid interactive payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendInteractive({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'interactive',
          chatId,
          text: validated.value.body,
          interactive: validated.value,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              messageId: result.intent.nativeMessageId ?? null,
              deliveryMode: result.interactiveDelivery ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_send_poll': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validatePollPayload(args?.poll);
        if (!validated.ok) {
          throw new Error(`Invalid poll payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendPoll({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'poll',
          chatId,
          text: validated.value.question,
          poll: validated.value,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              pollMessageId: result.intent.nativeMessageId ?? null,
              deliveryMode: result.pollDelivery?.deliveryMode ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_get_poll_results': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const pollMessageId = requiredString(args?.pollMessageId, 'pollMessageId');
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const results = deps.memoryStore.getPollStore().getResults(chatId, pollMessageId);
        if (!results) throw new Error('Poll not found');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(results, null, 2)
          }]
        };
      }

      case 'whatsapp_close_poll': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const pollMessageId = requiredString(args?.pollMessageId, 'pollMessageId');
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const pollStore = deps.memoryStore.getPollStore();
        const existing = pollStore.getResults(chatId, pollMessageId);
        if (!existing) throw new Error('Poll not found');
        const closed = pollStore.closePoll(chatId, pollMessageId, Date.now(), 'owner');
        const results = closed ?? existing;
        if (closed) {
          deps.sse?.broadcast('poll_updated', { chatId, pollMessageId, results: closed });
          try {
            const emission = mapPollClosed({
              chatId, pollMessageId, reason: 'owner',
              totalVoters: closed.totalVoters,
              tallies: closed.options.map((option) => ({ index: option.index, votes: option.votes })),
              closedAt: closed.closedAt,
            });
            deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
          } catch {
            // The close persisted; a catalog emit failure must not un-close it.
          }
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ poll: results, alreadyClosed: !closed }, null, 2)
          }]
        };
      }

      case 'whatsapp_send_location': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validateLocationPayload({
          latitude: args?.latitude, longitude: args?.longitude, name: args?.name, address: args?.address,
        });
        if (!validated.ok) {
          throw new Error(`Invalid location payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendLocation({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'location',
          chatId,
          text: renderLocationSummary(validated.value),
          location: validated.value,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              messageId: result.intent.nativeMessageId ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_send_contact': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validateContactCardPayload({
          displayName: args?.displayName, firstName: args?.firstName, lastName: args?.lastName,
          organization: args?.organization, title: args?.title, phones: args?.phones,
          emails: args?.emails, url: args?.url, address: args?.address,
        });
        if (!validated.ok) {
          throw new Error(`Invalid contact card payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendContact({
          sourceKind: 'mcp',
          sourceId: mutationId,
          sourceRevision: 1,
          actionKind: 'contact',
          chatId,
          text: renderContactSummary(validated.value),
          contact: validated.value,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              messageId: result.intent.nativeMessageId ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }
      default:
        return undefined;
    }
}
