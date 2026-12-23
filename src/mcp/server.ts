import { authorizeExecution, mcpPrincipal } from '../security/execution-authorization';
import { budgetStateFromLedger } from '../ai/budget-policy-store';
import { normalizePhoneToChatId } from '../crm/phone';
import { attachClaimGateTraces } from '../domain/rule-trace-pairing';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode
} from '@modelcontextprotocol/sdk/types.js';
import { createDiscoveryPager, DiscoveryCursorError, discoveryScopeFingerprint, resolveToolsPageSize } from './discovery-cursor';
import { SendIntentService } from '../domain/send-intent-service';
import { createWhatsAppVerificationService } from '../domain/whatsapp-verification';
import { LiveShareService } from '../domain/live-share-service';
import { validateInteractivePayload } from '../domain/interactive-message';
import { validatePollPayload } from '../domain/poll-message';
import { mapPollClosed } from '../domain/event-catalog';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLiveShareStart,
  validateLiveShareUpdate, validateLocationPayload,
} from '../domain/location-contact-message';
import { parseShareSelection, resolveSharePayload, shareSourceMetadata } from '../domain/shareable-sources';
import { UserMemoryManager } from '../domain/user-memory';
import { buildTemporalEnvelope, clockTruth } from '../ai/temporal-guard';
import { isRecord, isStringRecord } from './records';
import { auditKeyTransparency } from '../security/key-transparency';
import { getReplyWindowStatus } from '../crm/compliance-guard';
import { extendedMcpToolMap, extendedMcpTools } from './tools';
import { chatAndMemoryToolDefinitions } from './tool-catalog-chats';
import { operationsToolDefinitions } from './tool-catalog-operations';
import { sendToolDefinitions } from './tool-catalog-send';
import { jsonContent, type McpToolContext, type McpToolTransport } from './tool-registry';
import { recordDraftDecision } from '../agent/team-coordinator/executive/owner-preferences';
import { executeApprovedPlannerAction, PLANNER_DRAFT_SERVER } from '../agent/bounded-planner';
import { executeApprovedHarnessTool } from '../agent/approved-tool-execution';
import { isValidAssignee, parseConversationStatus } from '../domain/conversation-lifecycle';
import { ChatListCursorError, parseChatListSort } from '../domain/chat-list-query';
import { CONTACT_STAGES } from '../domain/types';
import {
  classifyMcpTool,
  consumeApproval,
  createTrifectaState,
  frameMcpResultText,
  gateDecision,
  isTrifectaDraft,
  lookupApproval,
  pendingApprovals,
  requestApproval,
  type McpTrifectaState,
  type TrifectaApprovalRecord
} from './trifecta-guard';
import {
  parseRenderArgs,
  renderCompactMessages,
  renderFoldStructured,
  renderSearchResults,
  renderStructuredMessages,
  type RenderOptions,
  type SenderLookup
} from './message-rendering';
import type { ChatMessage } from '../domain/types';
import { ChatwootBridge } from '../integrations/chatwoot/chatwoot-bridge';
import { chatwootEnvConfig } from '../integrations/chatwoot/chatwoot-types';
import { prepareMediaForSend, resolveMediaRoots } from '../media/media-store';
import { sharedAudioPrep } from '../media/audio-prep';
import { selectVoiceProfile } from '../ai/voice-synthesizer';
import { GroupAdminService, type GroupTransportPort } from '../agent/group-admin-service';

import { describeError, describeErrorDetail, logEvent } from '../observability/safe-log';
const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(field + ' must be a string');
  return value;
};

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredString(value, field);
}

/**
 * #581: mirrors the core exfil tools' argument validation so a malformed
 * gated call still fails with its field error instead of an approval hold.
 */
function validateGatedArgs(name: string, args: Record<string, unknown>, runtimeAttached: boolean): void {
  if (name === 'whatsapp_send_message') {
    requiredString(args.chatId, 'chatId');
    const text = requiredString(args.text, 'text');
    if (!text.trim()) throw new Error('Message text is required');
    optionalString(args.replyToMessageId, 'replyToMessageId');
    const mutationId = optionalString(args.mutationId, 'mutationId');
    if (runtimeAttached && !mutationId?.trim()) throw new Error('mutationId is required for attached sends');
  } else if (name === 'whatsapp_send_interactive') {
    requiredString(args.chatId, 'chatId');
    const validated = validateInteractivePayload(args.interactive);
    if (!validated.ok) {
      throw new Error(`Invalid interactive payload: ${validated.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
  } else if (name === 'whatsapp_query_sql_readonly') {
    requiredString(args.sql, 'sql');
  } else if (name === 'whatsapp_funnel_scatter_gather') {
    requiredString(args.method, 'method');
    if (args.payload !== undefined && !isRecord(args.payload)) throw new Error('payload must be an object');
    if (args.queryParams !== undefined && !isStringRecord(args.queryParams)) throw new Error('queryParams must be an object with string values');
  } else if (name === 'whatsapp_reset_workspace') {
    requiredString(args.target, 'target');
    if (args.confirm !== true) throw new Error('confirm: true is required to execute workspace reset');
  } else if (args.chatId !== undefined) {
    requiredString(args.chatId, 'chatId');
  }
}

/** #585: a typed tool-error result for caller-input validation failures. */
function toolError(text: string): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Tools with no persistent or outbound effect. `whatsapp_get_messages` skips its mark-as-read side effect in read-only mode. */
const READ_ONLY_TOOLS = new Set([
  'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_search_chat_memory',
  'whatsapp_search_enterprise_memory', 'whatsapp_get_memory_graph',
  'whatsapp_get_chat_folds', 'whatsapp_decompress_fold', 'whatsapp_get_status',
  'whatsapp_get_context_status', 'whatsapp_get_current_time', 'whatsapp_check_temporal_freshness',
  'whatsapp_get_crm_overview', 'whatsapp_get_conversation_metrics', 'whatsapp_get_conversation_lifecycle',
  'whatsapp_list_quick_replies', 'whatsapp_list_tags', 'whatsapp_list_automations', 'whatsapp_audit_key_transparency',
  'whatsapp_check_reply_window', 'whatsapp_get_usage_summary', 'whatsapp_get_budget_state', 'whatsapp_query_sql_readonly', 'whatsapp_get_poll_results',
  'whatsapp_list_shareable_sources'
]);

export type WhatsAppMcpServerDeps = Omit<McpToolContext, 'getDelivery' | 'whatsappClient'> & {
  /** The full transport stays here, behind the delivery service; tools see only McpToolConnection. */
  whatsappClient: McpToolTransport;
  sendIntents?: SendIntentService;
  /** Trusted owner-side discovery and invocation restriction, never caller supplied. */
  allowedTools?: ReadonlySet<string>;
  /** #206: tools/list page size; unset reads MCP_TOOLS_PAGE_SIZE, and no value means one full page. */
  toolsPageSize?: number;
  /** Attached delivery calls need an explicit idempotency key; reads never mutate state. */
  runtimeAttached?: boolean;
  /** #581: shared lethal-trifecta session state (taint + approvals). Defaults to a per-server state. */
  trifectaState?: McpTrifectaState;
};

const isReadOnlyTool = (name: string): boolean =>
  READ_ONLY_TOOLS.has(name) || extendedMcpToolMap.get(name)?.readOnly === true;

/**
 * #583: optional as-of cutoff for historical message reads. Accepts epoch
 * milliseconds or an ISO 8601 timestamp (the shape rendered records emit);
 * the store reconstructs each message's state as of the cutoff (#495).
 */
function parseAsOfArg(args: Record<string, unknown> | undefined): number | undefined {
  const value = args?.asOf;
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('asOf must be epoch milliseconds or an ISO 8601 timestamp');
  return parsed;
}
export function createWhatsAppMcpServer(deps: WhatsAppMcpServerDeps): Server {
  const trifecta = deps.trifectaState ?? createTrifectaState();
  // #205: every tool listing and call asks the shared execution gate.
  const principal = mcpPrincipal(deps);
  const authorizeTool = (name: string) => authorizeExecution(principal, { surface: 'mcp', tool: name, readOnlyTool: isReadOnlyTool(name) });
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

      case 'whatsapp_get_status': {
        const state = deps.whatsappClient.getState();
        const pendingDrafts = deps.memoryStore.getPendingDrafts();
        // #580: history coverage rollup — how many chats still have
        // unproven backfill, so "no results" is never read as "no history".
        const coverage = deps.memoryStore.getHistoryCoverageRollup();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  connectionState: state.state,
                  connectedUser: state.connectedUser,
                  pendingDraftsCount: pendingDrafts.length,
                  pendingMcpApprovals: pendingApprovals(deps.memoryStore),
                  persona: deps.moderatorAgent.getPersona().name,
                  historyCoverage: {
                    totalChats: coverage.totalChats,
                    complete: coverage.complete,
                    partial: coverage.partial,
                    unknown: coverage.unknown,
                    gapCount: coverage.gapCount,
                    totalMessages: coverage.totalMessages,
                    ...(coverage.oldestCoverageAt !== undefined
                      ? { oldestCoverageAt: coverage.oldestCoverageAt }
                      : {}),
                  },
                  historyBackfill: deps.historyBackfill?.capability() ?? {
                    supported: false,
                    reason: 'History backfill is not composed in this runtime',
                  },
                },
                null,
                2
              )
            }
          ]
        };
      }

      case 'whatsapp_inbound_archive_status': {
        const archive = deps.memoryStore.getWebhookArchive();
        const ledger = deps.memoryStore.getInboundJobLedger();
        const limit = Math.max(1, Math.min(50, Math.floor(Number(args?.limit ?? 10)) || 10));
        const problems = [...archive.list(limit, 'dead'), ...archive.list(limit, 'error')]
          .slice(0, limit)
          .map(row => ({
            id: row.id, provider: row.provider, status: row.status,
            reasonCode: row.reasonCode, attempts: row.attempts,
            droppedCount: row.droppedCount, receivedAt: row.receivedAt
          }));
        const failedJobs = ledger.listByState('failed', limit).map(job => ({
          id: job.id, chatId: job.chatId, messageId: job.messageId,
          attemptCount: job.attemptCount, lastError: job.lastError
        }));
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ summary: archive.summary(Date.now()), problems, failedJobs }, null, 2)
          }]
        };
      }

      case 'whatsapp_inbound_archive_requeue': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('Archive row id is required');
        const requeued = deps.memoryStore.getWebhookArchive().requeue(id, Date.now());
        if (!requeued) throw new Error(`Archive row ${id} not found or not requeueable`);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, id, status: requeued.status, note: 'Queued for the replay sweep' })
          }]
        };
      }

      case 'whatsapp_inbound_job_requeue': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('Inbound job id is required');
        const job = deps.memoryStore.getInboundJobLedger().requeue(id, Date.now());
        if (!job) throw new Error(`Inbound job ${id} not found or not failed`);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, id, state: job.state, note: 'Queued for the inbound recovery sweep' })
          }]
        };
      }

      case 'whatsapp_set_chat_mode': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const mode = args?.mode;
        if (mode !== 'autopilot' && mode !== 'copilot' && mode !== 'human') throw new Error('Invalid mode');
        if (mode === 'autopilot' && !deps.moderatorAgent.isPersonaConfigured()) {
          throw new Error('Save the assistant persona in Settings before enabling autopilot');
        }
        deps.memoryStore.setChatMode(chatId, mode);
        return {
          content: [
            {
              type: 'text',
              text: `Chat ${chatId} mode updated to ${mode}`
            }
          ]
        };
      }

      case 'whatsapp_set_conversation_status': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const status = parseConversationStatus(args?.status);
        if (!status) throw new Error('status must be one of open, pending, resolved');
        const result = deps.memoryStore.setConversationStatus(chatId, status);
        if (!result.ok) {
          throw new Error(result.reason === 'not_found' ? `Chat ${chatId} not found` : `Cannot move a ${result.from} conversation to ${result.to}`);
        }
        return { content: [{ type: 'text', text: JSON.stringify(result.chat, null, 2) }] };
      }

      case 'whatsapp_assign_conversation': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const assignee = args?.assignee === undefined || args?.assignee === null ? null : requiredString(args.assignee, 'assignee');
        const result = deps.memoryStore.assignConversation(chatId, assignee);
        if (!result.ok) {
          throw new Error(result.reason === 'not_found' ? `Chat ${chatId} not found` : 'assignee must be owner or a roster member id');
        }
        return { content: [{ type: 'text', text: JSON.stringify(result.chat, null, 2) }] };
      }

      case 'whatsapp_get_conversation_metrics': {
        return { content: [{ type: 'text', text: JSON.stringify(deps.memoryStore.getConversationMetrics(), null, 2) }] };
      }

      case 'whatsapp_get_conversation_lifecycle': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const chat = deps.memoryStore.getChat(chatId);
        if (!chat) throw new Error(`Chat ${chatId} not found`);
        const limit = Number(args?.limit ?? 50);
        const events = deps.memoryStore.listLifecycleEvents(chatId, Number.isFinite(limit) ? limit : 50);
        return { content: [{ type: 'text', text: JSON.stringify({ chat, events }, null, 2) }] };
      }

      case 'whatsapp_approve_draft': {
        const draftId = requiredString(args?.draftId, 'draftId');
        let editedText = optionalString(args?.editedText, 'editedText') || undefined;
        const draft = deps.memoryStore.getDraft(draftId);
        // #581: trifecta approvals are granted by the owner in the dashboard,
        // never through the MCP session that requested them.
        if (isTrifectaDraft(draft)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Draft ${draftId} is an MCP lethal-trifecta approval (#581). The owner approves or rejects it in the dashboard; it cannot be approved through this MCP session.` }]
          };
        }
        if (draft?.toolCall && draft.status === 'pending') {
          // #447: held customer-lane planner writes execute via the planner, not external MCP.
          if (draft.toolCall.serverName === PLANNER_DRAFT_SERVER) {
            if (!deps.capabilities?.planner) {
              throw new Error('Planner is not configured to execute the held action');
            }
            const executed = await executeApprovedPlannerAction(deps.capabilities.planner, draft);
            if (!editedText && !draft.proposedReply.trim()) editedText = executed.followUpText;
          // #439: harness tool drafts execute through the tool registry in the owner lane.
          } else if (draft.toolCall.serverName === 'harness') {
            if (!deps.capabilities?.registry) {
              throw new Error('Harness tool registry is not configured to execute tool draft');
            }
            const harnessResult = await executeApprovedHarnessTool(deps.capabilities.registry, draft.toolCall, draftId);
            if (!harnessResult.ok) {
              throw new Error(harnessResult.error || `Harness tool '${draft.toolCall.namespacedName}' failed`);
            }
          } else {
            if (!deps.mcpClientManager) {
              throw new Error('External MCP client manager is not configured to execute tool draft');
            }
            const toolResult = await deps.mcpClientManager.callTool(draft.toolCall.namespacedName, draft.toolCall.args, { approvalSatisfied: true });
            if (!toolResult.ok) {
              throw new Error(toolResult.error || `External MCP tool '${draft.toolCall.namespacedName}' failed`);
            }
          }
          if (!editedText && !draft.proposedReply.trim()) {
            editedText = draft.toolCall.proposedFollowUp?.trim() || `Done — executed ${draft.toolCall.toolName}.`;
          }
        }
        const approved = await getDelivery().approveDraft(draftId, editedText);
        if (approved.teamGoverned) {
          throw new Error(`Draft ${draftId} is for a chat that follows a project task; approve its messages on the team proposals list`);
        }
        // #495: approval fails closed when the answered message was
        // edited or deleted after the draft was written.
        if (approved.fenced) {
          throw new Error(`Draft ${draftId} expired: the message it answers was ${approved.fenced === 'answered_message_deleted' ? 'deleted' : 'edited'} after the draft was written`);
        }
        if (!approved.result) throw new Error(`Draft ${draftId} not found or already processed`);
        // #308: an edit to an executive draft teaches the executive assistant; customer drafts are
        // learned from the dashboard as before.
        if (approved.created && draft) {
          try {
            recordDraftDecision({ draft, outcome: 'approved', revisedReply: editedText ?? draft.proposedReply, preferences: deps.ceoSettings?.preferences });
          } catch (err: unknown) {
            logEvent('warn', 'draft_learning_failed', { error: describeErrorDetail(err) });
          }
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              draftId,
              approved: approved.created,
              intentId: approved.result.intent.id,
              state: approved.result.intent.state,
              messageId: approved.result.intent.nativeMessageId ?? null
            })
          }]
        };
      }

      case 'whatsapp_manage_memory': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const action = args?.action;
        if (action !== 'save' && action !== 'list' && action !== 'delete' && action !== 'clear') throw new Error('Invalid action');
        const content = optionalString(args?.content, 'content') || undefined;
        const index = args?.index ? Number(args.index) : undefined;

        const manager = new UserMemoryManager(deps.memoryStore.getSqliteStore());
        let commandText = '';
        if (action === 'save') {
          commandText = `Remember that ${content}`;
        } else if (action === 'list') {
          commandText = 'What do you remember about me?';
        } else if (action === 'delete') {
          commandText = `Forget memory #${index || 1}`;
        } else if (action === 'clear') {
          commandText = 'Clear all memories';
        }

        const brandId = 'default';
        const res = await manager.handleCommand(brandId, chatId, commandText);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(res, null, 2)
            }
          ]
        };
      }

      case 'whatsapp_set_chat_style': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const style = args?.style;
        if (style !== 'professional' && style !== 'casual' && style !== 'playful' && style !== 'assertive' && style !== 'empathetic') {
          throw new Error('Invalid style');
        }
        deps.memoryStore.setChatStyle(chatId, style);

        return {
          content: [
            {
              type: 'text',
              text: `Chat ${chatId} conversation style updated to ${style}`
            }
          ]
        };
      }

      case 'whatsapp_get_current_time': {
        const timezone = optionalString(args?.timezone, 'timezone') || 'system';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(clockTruth({ timezone }), null, 2)
            }
          ]
        };
      }

      case 'whatsapp_check_temporal_freshness': {
        const prompt = requiredString(args?.prompt, 'prompt');
        const timezone = optionalString(args?.timezone, 'timezone') || 'system';
        const mode = args?.mode === 'strict' ? 'strict' : 'balanced';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(buildTemporalEnvelope(prompt, { timezone, mode }), null, 2)
            }
          ]
        };
      }

      case 'whatsapp_get_crm_overview': {
        const crm = deps.memoryStore.getCrmStore();
        const overview = { ...crm.getOverview(deps.memoryStore.listDossiers()), conversations: deps.memoryStore.getConversationMetrics() };
        return { content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }] };
      }

      case 'whatsapp_list_quick_replies': {
        const quickReplies = deps.memoryStore.getCrmStore().listQuickReplies();
        return { content: [{ type: 'text', text: JSON.stringify({ quickReplies }, null, 2) }] };
      }

      case 'whatsapp_create_quick_reply': {
        const title = requiredString(args?.title, 'title');
        const contentText = requiredString(args?.contentText, 'contentText');
        const shortcut = optionalString(args?.shortcut, 'shortcut');
        const category = optionalString(args?.category, 'category');
        const quickReply = deps.memoryStore.getCrmStore().createQuickReply({ title, contentText, shortcut, category });
        return { content: [{ type: 'text', text: JSON.stringify({ quickReply }, null, 2) }] };
      }

      case 'whatsapp_list_tags': {
        const tags = deps.memoryStore.getCrmStore().listTags();
        return { content: [{ type: 'text', text: JSON.stringify({ tags }, null, 2) }] };
      }

      case 'whatsapp_manage_contact_tags': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const rawTags = args?.tags;
        if (!Array.isArray(rawTags) || !rawTags.every((t) => typeof t === 'string')) {
          throw new Error('tags must be an array of strings');
        }
        const crm = deps.memoryStore.getCrmStore();
        const mode = args?.mode === 'replace' ? 'replace' : 'add';
        const tags = mode === 'replace'
          ? crm.setContactTags(chatId, rawTags)
          : rawTags.map((t) => crm.addTagToContact(chatId, t));
        return { content: [{ type: 'text', text: JSON.stringify({ chatId, tags }, null, 2) }] };
      }

      case 'whatsapp_list_automations': {
        const automations = deps.memoryStore.getCrmStore().listAutomations();
        return { content: [{ type: 'text', text: JSON.stringify({ automations }, null, 2) }] };
      }

      case 'whatsapp_toggle_automation': {
        const id = requiredString(args?.id, 'id');
        if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        const updated = deps.memoryStore.getCrmStore().updateAutomation(id, { enabled: args.enabled });
        if (!updated) throw new Error(`Automation '${id}' not found`);
        return { content: [{ type: 'text', text: JSON.stringify({ automation: updated }, null, 2) }] };
      }

      case 'whatsapp_audit_key_transparency': {
        const allowFallback = args?.allowFallback !== false;
        const report = await auditKeyTransparency({ allowFallback });
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
      }

      case 'whatsapp_check_reply_window': {
        const chatId = requiredString(args?.chatId, 'chatId');
        const messages = deps.memoryStore.getMessages(chatId, 25);
        const lastInbound = messages.toReversed().find((m) => !m.isFromMe);
        const lastInboundAtMs = lastInbound?.timestamp ?? 0;
        const window = getReplyWindowStatus(lastInboundAtMs);
        return { content: [{ type: 'text', text: JSON.stringify({ chatId, lastInboundAtMs, window }, null, 2) }] };
      }

      case 'whatsapp_get_budget_state': {
        const ledger = deps.usageLedger ?? deps.memoryStore.getUsageLedger();
        const workspaceId = deps.budgetWorkspaceId ?? 'default';
        const state = budgetStateFromLedger(deps.memoryStore.getBudgetPolicyStore(), ledger, workspaceId);
        return { content: [{ type: 'text', text: JSON.stringify({ workspaceId, durable: ledger.isDurable(), state }, null, 2) }] };
      }

      case 'whatsapp_get_usage_summary': {
        const accountId = optionalString(args?.accountId, 'accountId');
        // #215: the durable ledger in the store when no live one is passed, so a standalone runner reads real usage.
        const ledger = deps.usageLedger ?? deps.memoryStore.getUsageLedger();
        const summary = ledger.summary(accountId);
        return { content: [{ type: 'text', text: JSON.stringify({ summary }, null, 2) }] };
      }

      case 'whatsapp_query_sql_readonly': {
        const sql = requiredString(args?.sql, 'sql');
        const maxRows = typeof args?.maxRows === 'number' ? args.maxRows : 50;
        const result = deps.memoryStore.queryReadOnly(sql, maxRows);
        if (!result.valid) {
          return { isError: true, content: [{ type: 'text', text: result.error ?? 'Invalid read-only SQL query' }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      case 'whatsapp_funnel_scatter_gather': {
        if (!deps.funnelEngine) {
          throw new Error('Funnel engine is not initialized');
        }
        const method = requiredString(args?.method, 'method');
        const { payload, queryParams } = args ?? {};
        if (payload !== undefined && !isRecord(payload)) throw new Error('payload must be an object');
        if (queryParams !== undefined && !isStringRecord(queryParams)) throw new Error('queryParams must be an object with string values');
        const receipt = await deps.funnelEngine.dispatch({
          method,
          payload,
          queryParams,
          timeoutMs: args?.timeoutMs ? Number(args.timeoutMs) : undefined
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(receipt, null, 2)
            }
          ]
        };
      }

      default: {
        const ext = extendedMcpToolMap.get(name);
        if (ext) {
          const result = await ext.handler(isRecord(args) ? args : {}, toolCtx);
          return jsonContent(result);
        }
        throw new Error(`Unknown tool: ${name}`);
      }
    }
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
