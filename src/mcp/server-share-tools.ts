/**
 * MCP share tools, moved out of server.ts (#270) with no behavior change: owner live location
 * sessions and the configured shareable locations and contact cards.
 */
import type { SendIntentService } from '../domain/send-intent-service';
import type { LiveShareService } from '../domain/live-share-service';
import {
  renderContactSummary,
  renderLocationSummary,
  validateLiveShareStart,
  validateLiveShareUpdate,
} from '../domain/location-contact-message';
import {
  parseShareSelection,
  resolveSharePayload,
  shareSourceMetadata,
} from '../domain/shareable-sources';
import {
  type WhatsAppMcpServerDeps,
  optionalString,
  requiredString,
  type McpToolArgs,
  type McpToolResult,
} from './server-tool-args';

/** What runMcpShareTool reads from createWhatsAppMcpServer. */
export interface RunMcpShareToolContext {
  deps: WhatsAppMcpServerDeps;
  /** The send-intent service, built on first use. */
  getDelivery: () => SendIntentService;
  /** The owner live-share sessions, built on first use. */
  getLiveShares: () => LiveShareService;
}

/** Runs the live location and shareable source tools; undefined for any other name. */
export async function runMcpShareTool(name: string, args: McpToolArgs, context: RunMcpShareToolContext): Promise<McpToolResult | undefined> {
  const { deps, getDelivery, getLiveShares } = context;
    switch (name) {
      case 'whatsapp_live_location_start': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validateLiveShareStart({
          latitude: args?.latitude, longitude: args?.longitude, caption: args?.caption,
          accuracyInMeters: args?.accuracyInMeters, speedInMps: args?.speedInMps,
          durationSeconds: args?.durationSeconds, clientSequence: args?.clientSequence,
        });
        if (!validated.ok) {
          throw new Error(`Invalid live-location start: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const started = await getLiveShares().start(chatId, validated.value, { sourceKind: 'mcp', sourceId: mutationId });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              sessionId: started.session.id, state: started.session.state,
              anchorMessageId: started.session.anchorMessageId ?? null,
              expiresAt: started.session.expiresAt,
              ...(started.superseded ? { supersededSessionId: started.superseded.id } : {}),
            })
          }]
        };
      }

      case 'whatsapp_live_location_update': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const validated = validateLiveShareUpdate({
          latitude: args?.latitude, longitude: args?.longitude,
          accuracyInMeters: args?.accuracyInMeters, speedInMps: args?.speedInMps,
          clientSequence: args?.clientSequence,
        });
        if (!validated.ok) {
          throw new Error(`Invalid live-location update: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
        }
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getLiveShares().update(chatId, validated.value);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              outcome: result.outcome,
              sessionId: result.session?.id ?? null,
              state: result.session?.state ?? null,
              lastSequence: result.session?.lastSequence ?? null,
            })
          }]
        };
      }

      case 'whatsapp_live_location_stop': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getLiveShares().stop(chatId);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              outcome: result.outcome,
              sessionId: result.session?.id ?? null,
              state: result.session?.state ?? null,
              endReason: result.session?.endReason ?? null,
            })
          }]
        };
      }

      case 'whatsapp_list_shareable_sources': {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ sources: shareSourceMetadata(deps.moderatorAgent.getPersona()) })
          }]
        };
      }

      case 'whatsapp_send_shareable_location': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const selection = parseShareSelection({ kind: 'location', sourceId: args?.sourceId });
        if (!selection || Object.keys(args ?? {}).some((key) => !['chatId', 'sourceId', 'replyToMessageId', 'mutationId'].includes(key))) {
          throw new Error('Only a configured source id is accepted; coordinates come from settings');
        }
        const payload = resolveSharePayload(deps.moderatorAgent.getPersona(), selection);
        if (!payload || !('location' in payload)) throw new Error(`Share source ${selection.sourceId} is not configured`);
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendLocation({
          sourceKind: 'mcp',
          sourceId: `${chatId}:mcp:share:${selection.sourceId}:${mutationId}`,
          sourceRevision: 1,
          actionKind: 'location',
          chatId,
          text: renderLocationSummary(payload.location),
          location: payload.location,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              sourceId: selection.sourceId,
              messageId: result.intent.nativeMessageId ?? null,
              needsReconciliation: result.intent.state === 'uncertain'
            })
          }]
        };
      }

      case 'whatsapp_send_shareable_contact': {
        const requestedChatId = requiredString(args?.chatId, 'chatId');
        const selection = parseShareSelection({ kind: 'contact', sourceId: args?.sourceId });
        if (!selection || Object.keys(args ?? {}).some((key) => !['chatId', 'sourceId', 'replyToMessageId', 'mutationId'].includes(key))) {
          throw new Error('Only a configured source id is accepted; card fields come from settings');
        }
        const payload = resolveSharePayload(deps.moderatorAgent.getPersona(), selection);
        if (!payload || !('contact' in payload)) throw new Error(`Share source ${selection.sourceId} is not configured`);
        const replyToMessageId = optionalString(args?.replyToMessageId, 'replyToMessageId') || undefined;
        const mutationId = optionalString(args?.mutationId, 'mutationId') || crypto.randomUUID();
        const chatId = deps.whatsappClient.canonicalizeJid
          ? await deps.whatsappClient.canonicalizeJid(requestedChatId)
          : requestedChatId;
        const result = await getDelivery().sendContact({
          sourceKind: 'mcp',
          sourceId: `${chatId}:mcp:share:${selection.sourceId}:${mutationId}`,
          sourceRevision: 1,
          actionKind: 'contact',
          chatId,
          text: renderContactSummary(payload.contact),
          contact: payload.contact,
          replyToMessageId,
          policyRevision: 1
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              intentId: result.intent.id,
              state: result.intent.state,
              sourceId: selection.sourceId,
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
