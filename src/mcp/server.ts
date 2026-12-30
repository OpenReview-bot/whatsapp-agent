import { authorizeExecution, mcpPrincipal, type AuthorizationDecision } from '../security/execution-authorization';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createDiscoveryPager,
  DiscoveryCursorError,
  discoveryScopeFingerprint,
  resolveToolsPageSize,
} from './discovery-cursor';
import { SendIntentService } from '../domain/send-intent-service';
import { createWhatsAppVerificationService } from '../domain/whatsapp-verification';
import { LiveShareService } from '../domain/live-share-service';
import { isRecord } from './records';
import { extendedMcpToolMap, extendedMcpTools } from './tools';
import { chatAndMemoryToolDefinitions } from './tool-catalog-chats';
import { operationsToolDefinitions } from './tool-catalog-operations';
import { sendToolDefinitions } from './tool-catalog-send';
import { jsonContent, type McpToolContext } from './tool-registry';
import {
  classifyMcpTool,
  consumeApproval,
  createTrifectaState,
  frameMcpResultText,
  gateDecision,
  lookupApproval,
  requestApproval,
  type TrifectaApprovalRecord,
} from './trifecta-guard';
import { parseRenderArgs, type RenderOptions, type SenderLookup } from './message-rendering';
import type { ChatMessage } from '../domain/types';
import { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { chatwootEnvConfig } from '../integrations/chatwoot/chatwoot-types';
import { prepareMediaForSend, resolveMediaRoots } from '../media/media-store';
import { sharedAudioPrep } from '../media/audio-prep';
import { selectVoiceProfile } from '../ai/voice-synthesizer';
import { GroupAdminService, type GroupTransportPort } from '../agent/group-admin-service';

import { describeError, describeErrorDetail, logEvent } from '../observability/safe-log';
import { runMcpAdminTool } from './server-admin-tools';
import { runMcpOpsTool } from './server-ops-tools';
import { runMcpReadTool } from './server-read-tools';
import { runMcpSendTool } from './server-send-tools';
import { runMcpShareTool } from './server-share-tools';
import {
  type WhatsAppMcpServerDeps,
  isReadOnlyTool,
  requiredString,
  validateGatedArgs,
} from './server-tool-args';
export type { WhatsAppMcpServerDeps } from './server-tool-args';

export function createWhatsAppMcpServer(deps: WhatsAppMcpServerDeps): Server {
  const trifecta = deps.trifectaState ?? createTrifectaState();
  // #205: every tool listing and call asks the shared execution gate.
  const principal = mcpPrincipal(deps);
  const authorizeTool = (name: string): AuthorizationDecision => {
    const decision = authorizeExecution(principal, { surface: 'mcp', tool: name, readOnlyTool: isReadOnlyTool(name) });
    // #1056: a tool profile only removes tools, after the principal gate has had its say.
    if (!decision.allowed || !deps.toolProfile || deps.toolProfile.has(name)) return decision;
    return { allowed: false, code: 'tool_not_granted', message: `Tool ${name} is outside this session's tool profile.` };
  };
  const permitsTool = (name: string) => authorizeTool(name).allowed;
  // #504: catalog emissions from this process (MCP sends, CRM tools) must
  // reach the Chatwoot mirror outbox too; the main runtime owns draining.
  if (!deps.memoryStore.getCrmStore().onCatalogEventDurable) {
    const env = chatwootEnvConfig();
    const bridge = new ChatwootBridge({
      store: deps.memoryStore.getChatwootStore(),
      apiToken: env.apiToken,
      webhookSecret: env.webhookSecret,
      contactName: (chatId) => deps.memoryStore.getDossier(chatId)?.name,
      getDelivery: () => undefined,
      setChatMode: () => undefined,
      expireHeldDrafts: () => [],
    });
    deps.memoryStore.getCrmStore().onCatalogEventDurable = (envelope) => bridge.enqueueCatalogEvent(envelope);
  }
  let delivery = deps.sendIntents;
  const getDelivery = () => delivery ??= new SendIntentService({
    memoryStore: deps.memoryStore,
    // #493: the standalone MCP delivery gates first sends on the same
    // verification cache; the probe exists only when the transport
    // exposes onWhatsApp (Baileys), else checks report unsupported.
    verification: createWhatsAppVerificationService({
      store: deps.memoryStore.getWhatsAppVerificationStore(),
      ...(deps.whatsappClient.verifyOnWhatsApp
        ? { probe: { verifyBatch: (digits: readonly string[]) => deps.whatsappClient.verifyOnWhatsApp?.(digits) ?? Promise.reject(new Error('onWhatsApp verification is not supported by this transport')) } }
        : {}),
      getPersona: () => deps.moderatorAgent.getPersona(),
      hasInboundHistory: (chatId) => deps.memoryStore.hasInboundMessage(chatId),
      emitCatalog: (emission) => {
        try {
          deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
        } catch (err) {
          logEvent('warn', 'catalog_event_emit_failed', { event: emission.event, error: describeError(err) });
        }
      },
    }),
    sendText: (chatId, text, options) => deps.whatsappClient.sendMessage(chatId, text, options),
    sendReaction: (chatId, messageId, emoji) => deps.whatsappClient.sendReaction(chatId, messageId, emoji),
    // #498: standalone MCP delivery sends location/contact through the
    // Baileys socket when the transport exposes them; the ledger still owns
    // rate limits, dedupe and receipts.
    sendLocation: deps.whatsappClient.sendLocation?.bind(deps.whatsappClient),
    sendContact: deps.whatsappClient.sendContact?.bind(deps.whatsappClient),
    // #504: owner live shares ride the same ledger; Baileys-only.
    sendLiveLocation: deps.whatsappClient.sendLiveLocation?.bind(deps.whatsappClient),
    // #584: media sends ride the same ledger in the standalone MCP runtime.
    prepareMedia: (media) => prepareMediaForSend(media, resolveMediaRoots(deps.dataDir)),
    prepareVoice: deps.voiceSynthesizer?.available
      ? async (text, chatId) => {
          const synth = deps.voiceSynthesizer;
          if (!synth) throw new Error('Voice synthesizer unavailable');
          const opus = await synth.synthesizeVoice(text, selectVoiceProfile(deps.moderatorAgent.getPersona(), chatId));
          const enriched = await sharedAudioPrep.enrichOpus(opus, false);
          return { bytes: enriched.bytes, seconds: enriched.seconds, durationSeconds: enriched.durationSeconds, waveform: enriched.waveform, waveformPresent: enriched.waveformPresent };
        }
      : undefined,
    sendVoice: deps.whatsappClient.sendVoiceNote
      ? (chatId, audio, options) => {
          const sendVoiceNote = deps.whatsappClient.sendVoiceNote;
          if (!sendVoiceNote) throw new Error('Voice transport unavailable');
          return sendVoiceNote.call(deps.whatsappClient, chatId, audio, {
            replyToMessageId: options?.replyToMessageId, seconds: options?.seconds, waveform: options?.waveform
          });
        }
      : undefined,
    sendDocument: deps.whatsappClient.sendRichMedia
      ? (chatId, prepared, options) => {
          const sendRichMedia = deps.whatsappClient.sendRichMedia;
          if (!sendRichMedia) throw new Error('Media transport unavailable');
          return sendRichMedia.call(deps.whatsappClient, chatId, {
            kind: 'document', buffer: prepared.bytes, fileName: prepared.fileName,
            mimetype: prepared.mimetype, caption: options?.caption
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    sendAudioFile: deps.whatsappClient.sendRichMedia
      ? (chatId, prepared, options) => {
          const sendRichMedia = deps.whatsappClient.sendRichMedia;
          if (!sendRichMedia) throw new Error('Media transport unavailable');
          return sendRichMedia.call(deps.whatsappClient, chatId, {
            kind: 'audio', buffer: prepared.bytes, mimetype: prepared.mimetype
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    sendImage: deps.whatsappClient.sendRichMedia
      ? (chatId, bytes, options) => {
          const sendRichMedia = deps.whatsappClient.sendRichMedia;
          if (!sendRichMedia) throw new Error('Media transport unavailable');
          return sendRichMedia.call(deps.whatsappClient, chatId, {
            kind: 'image', buffer: bytes, caption: options?.caption, mimetype: options?.mimetype
          }, { replyToMessageId: options?.replyToMessageId });
        }
      : undefined,
    // #497: fallback delivery wires native polls when the transport offers them.
    pollTransport: deps.whatsappClient.sendPoll
      ? {
          send: (chatId, payload) => deps.whatsappClient.sendPoll?.(chatId, payload)
            ?? Promise.reject(new Error('Poll transport unavailable'))
        }
      : undefined
  });
  // #504: owner live-share sessions over the same delivery + store.
  let liveShares: LiveShareService | undefined;
  const getLiveShares = () => liveShares ??= new LiveShareService({
    store: deps.memoryStore,
    delivery: getDelivery(),
  });
  // #246: tools get the connection only; every send goes through getDelivery and the ledger.
  const connection = deps.whatsappClient;
  // #501: group admin composes here when the transport carries group
  // operations (Baileys); a transport without them leaves the tools to fail
  // honestly as unconfigured. The main runtime passes its own service so
  // catalog emission keeps SSE parity.
  const groupTransport: GroupTransportPort | undefined =
    connection.getGroupMetadata && connection.getGroupInviteCode && connection.revokeGroupInvite
    && connection.selfJids && connection.createGroup && connection.updateGroupParticipants
    && connection.updateGroupSubject && connection.updateGroupDescription && connection.updateGroupPicture
    && connection.setGroupAnnouncement && connection.setGroupLocked && connection.setGroupMemberAddMode
    && connection.setGroupJoinApprovalMode && connection.setGroupEphemeral && connection.leaveGroup
    && connection.listGroupJoinRequests && connection.updateGroupJoinRequests
      ? {
          getGroupMetadata: connection.getGroupMetadata.bind(connection),
          getGroupInviteCode: connection.getGroupInviteCode.bind(connection),
          revokeGroupInvite: connection.revokeGroupInvite.bind(connection),
          selfJids: connection.selfJids.bind(connection),
          createGroup: connection.createGroup.bind(connection),
          updateGroupParticipants: connection.updateGroupParticipants.bind(connection),
          updateGroupSubject: connection.updateGroupSubject.bind(connection),
          updateGroupDescription: connection.updateGroupDescription.bind(connection),
          updateGroupPicture: connection.updateGroupPicture.bind(connection),
          setGroupAnnouncement: connection.setGroupAnnouncement.bind(connection),
          setGroupLocked: connection.setGroupLocked.bind(connection),
          setGroupMemberAddMode: connection.setGroupMemberAddMode.bind(connection),
          setGroupJoinApprovalMode: connection.setGroupJoinApprovalMode.bind(connection),
          setGroupEphemeral: connection.setGroupEphemeral.bind(connection),
          leaveGroup: connection.leaveGroup.bind(connection),
          listGroupJoinRequests: connection.listGroupJoinRequests.bind(connection),
          updateGroupJoinRequests: connection.updateGroupJoinRequests.bind(connection),
        }
      : undefined;
  const groupAdmin = deps.groupAdmin ?? (groupTransport
    ? new GroupAdminService({
        transport: groupTransport,
        store: deps.memoryStore.getGroupStore(),
        sendInviteText: (input) => getDelivery().sendText(input),
        isOptedOut: (chatId) => deps.memoryStore.getBroadcastStore().isOptedOut(chatId),
        policyRevision: () => deps.moderatorAgent.getPolicy().version,
        emitCatalog: (emission) => {
          try {
            deps.memoryStore.getCrmStore().enqueueWebhookEvent(emission.event, emission.data, { source: 'baileys' });
          } catch (error) {
            logEvent('warn', 'group_catalog_emit_failed', { event: emission.event, error: describeErrorDetail(error) });
          }
        },
      })
    : undefined);
  const toolCtx: McpToolContext = {
    ...deps,
    ...(groupAdmin ? { groupAdmin } : {}),
    whatsappClient: {
      getState: () => connection.getState(),
      canonicalizeJid: connection.canonicalizeJid?.bind(connection),
      start: connection.start?.bind(connection),
      disconnect: connection.disconnect?.bind(connection),
      getPairingQrText: connection.getPairingQrText?.bind(connection),
    },
    getDelivery,
  };
  const server = new Server(
    {
      name: 'fable-agentic-whatsapp',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  // Sender-name lookups read only names keyed by JIDs already present in the
  // messages being rendered; LID canonicalization is resolved once per
  // distinct sender through the transport when it offers it.
  const buildSenderLookup = async (messages: ChatMessage[]): Promise<SenderLookup> => {
    const canonical = new Map<string, string>();
    if (deps.whatsappClient.canonicalizeJid) {
      const senders = [...new Set(messages.filter((m) => !m.isFromMe).map((m) => m.sender))];
      for (const sender of senders) {
        try {
          canonical.set(sender, await deps.whatsappClient.canonicalizeJid(sender));
        } catch {
          canonical.set(sender, sender);
        }
      }
    }
    return {
      canonicalizeJid: (jid) => canonical.get(jid) ?? jid,
      dossierName: (jid) => deps.memoryStore.getDossier(jid)?.name,
      chatName: (jid) => deps.memoryStore.getChat(jid)?.name
    };
  };

  const renderOptionsFor = async (
    messages: ChatMessage[],
    chatId: string,
    args: Record<string, unknown> | undefined,
    extra: Partial<RenderOptions> = {}
  ): Promise<RenderOptions> => ({
    ...parseRenderArgs(args),
    lookup: await buildSenderLookup(messages),
    chatName: deps.memoryStore.getChat(chatId)?.name,
    ...extra
  });

  // List available tools
  // #206: one catalog for listing and for deciding what a call may name.
  const buildAllTools = () => ({
      tools: [
        ...chatAndMemoryToolDefinitions(),
        ...sendToolDefinitions(deps.runtimeAttached),
        ...operationsToolDefinitions(Boolean(deps.funnelEngine)),
        ...extendedMcpTools.map((tool) => {
          const entry: {
            name: string;
            description: string;
            inputSchema: typeof tool.inputSchema;
            annotations?: typeof tool.annotations;
          } = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (tool.annotations) entry.annotations = tool.annotations;
          return entry;
        })
      ]
    });
  const knownToolNames = new Set(buildAllTools().tools.map((tool) => tool.name));
  // #206 (decision 4A): paging is off unless configured; a cursor is bound to this session's scope.
  const toolPager = createDiscoveryPager({ pageSize: deps.toolsPageSize ?? resolveToolsPageSize(process.env.MCP_TOOLS_PAGE_SIZE) });
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const all = buildAllTools();
    // #581: every advertised tool carries its trifecta tier as annotations so
    // MCP hosts can distinguish reads from exfiltration-capable calls.
    const visible = all.tools.filter((t) => permitsTool(t.name)).map((tool) => {
      if ('annotations' in tool && tool.annotations) return tool;
      const tier = classifyMcpTool(tool.name)?.tier;
      return Object.assign({}, tool, { annotations: { readOnlyHint: tier === 'read', destructiveHint: tier === 'exfil' } });
    });
    const scope = discoveryScopeFingerprint(principal.kind, visible.map((tool) => tool.name));
    try {
      const page = toolPager.page(visible, scope, request.params?.cursor);
      return { tools: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
    } catch (error) {
      if (!(error instanceof DiscoveryCursorError)) throw error;
      logEvent('warn', 'mcp_tools_cursor_rejected', { principal: principal.kind, reason: error.reason });
      // One answer for every bad cursor; the reason stays in the server log.
      throw new McpError(ErrorCode.InvalidParams, 'Invalid cursor');
    }
  });

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    // #206 (decision 5A): a tool outside this session's scope is denied exactly like a name that does
    // not exist, so a probe learns nothing about what is hidden. The reason stays in the server log.
    const toolAuthorization = knownToolNames.has(name) ? authorizeTool(name) : undefined;
    if (!toolAuthorization?.allowed) {
      logEvent('warn', 'mcp_tool_call_denied', {
        tool: name.slice(0, 80), principal: principal.kind,
        reason: toolAuthorization ? toolAuthorization.code : 'unknown_tool',
      });
      return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name.slice(0, 80)}` }] };
    }
    if (deps.allowedTools && (name === 'whatsapp_list_chats' || name === 'whatsapp_get_messages' || name === 'whatsapp_search_messages')) {
      const limit = args?.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
        return { isError: true, content: [{ type: 'text', text: 'limit must be an integer from 1 to 100' }] };
      }
    }
    if (deps.allowedTools && (name === 'whatsapp_search_messages' || name === 'whatsapp_get_message_context')) {
      const bounds: Array<[string, number]> = name === 'whatsapp_search_messages'
        ? [['contextBefore', 10], ['contextAfter', 10]]
        : [['before', 50], ['after', 50]];
      for (const [field, max] of bounds) {
        const value = args?.[field];
        if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)) {
          return { isError: true, content: [{ type: 'text', text: `${field} must be an integer from 0 to ${max}` }] };
        }
      }
    }

    const argsRecord: Record<string, unknown> = isRecord(args) ? args : {};
    const executeTool = async (): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> => {
    // #270: the tool families run in their own modules; each answers undefined for a name it does not own.
    const handled = await runMcpReadTool(name, args, { deps, renderOptionsFor })
      ?? await runMcpSendTool(name, args, { deps, getDelivery })
      ?? await runMcpShareTool(name, args, { deps, getDelivery, getLiveShares })
      ?? await runMcpOpsTool(name, args, { deps, getDelivery })
      ?? await runMcpAdminTool(name, args, { deps });
    if (handled) return handled;
    const ext = extendedMcpToolMap.get(name);
    if (ext) {
      const result = await ext.handler(isRecord(args) ? args : {}, toolCtx);
      return jsonContent(result);
    }
    throw new Error(`Unknown tool: ${name}`);
    };

    // #581: fail closed on unclassified tools, gate exfil chains after
    // untrusted reads behind dashboard owner approval, then frame results.
    if (!classifyMcpTool(name)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Tool ${name} is not classified in the MCP trifecta registry and is refused fail-closed (#581). Classify it in src/mcp/trifecta-guard.ts before use.` }]
      };
    }
    const decision = gateDecision(trifecta, name, argsRecord);
    if (decision.action === 'approval_required') {
      validateGatedArgs(name, argsRecord, deps.runtimeAttached === true);
      // #581: an invalid SQL statement fails with its guardrail error, never an approval hold.
      if (name === 'whatsapp_query_sql_readonly') {
        const check = deps.memoryStore.validateReadOnlyQuery(requiredString(argsRecord.sql, 'sql'));
        if (!check.valid) {
          return { isError: true, content: [{ type: 'text', text: check.error ?? 'Invalid read-only SQL query' }] };
        }
      }
      const lookup = lookupApproval(deps.memoryStore, name, argsRecord);
      if (lookup.status === 'approved') {
        consumeApproval(lookup.record);
      } else if (lookup.status === 'rejected') {
        return {
          isError: true,
          content: [{ type: 'text', text: `Owner rejected the MCP approval for ${name} (#581). The call was not executed.` }]
        };
      } else {
        const record: TrifectaApprovalRecord = lookup.status === 'pending'
          ? lookup.record
          : requestApproval(deps.memoryStore, trifecta, name, argsRecord, decision.reason);
        deps.sse?.broadcast('draft_updated', { draftId: record.draftId, status: 'pending' });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              status: 'approval_required',
              approvalId: record.draftId,
              tool: name,
              reason: decision.reason,
              summary: record.summary,
              expiresAt: new Date(record.expiresAt).toISOString(),
              instructions: `Owner approval required (lethal-trifecta gate, #581). The owner approves draft ${record.draftId} in the dashboard; then retry this exact call to execute it once.`
            }, null, 2)
          }]
        };
      }
    }
    const result = await executeTool();
    if (result.isError) return result;
    return {
      ...result,
      content: result.content.map((item) => item.type === 'text'
        ? Object.assign({}, item, { text: frameMcpResultText(name, item.text, trifecta, argsRecord) })
        : item)
    };
  });

  return server;
}
