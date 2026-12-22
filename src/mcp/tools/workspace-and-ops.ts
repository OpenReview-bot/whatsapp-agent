import { resolveDataDir } from '../../domain/data-dir';
import { sendOperationView } from '../../domain/send-operation';
import { cleanWorkspaceData } from '../../server/workspace-cleaner';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalNumber,
  optionalRecord,
  requireService,
  requiredString,
} from '../tool-registry';

export const workspaceAndOpsTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_ceo_settings',
    description: 'Get CEO Executive Autopilot settings, active follow-up threads, team roster, and conflicts.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const store = requireService(ctx.ceoSettings, 'CEO executive settings store');
      return {
        ...store.getSettings(),
        activeThreads: store.listFollowUpThreads(),
        roster: store.listRoster(),
        conflicts: store.listConflicts(),
      };
    },
  },
  {
    name: 'whatsapp_update_ceo_settings',
    description: 'Update CEO Executive Autopilot settings (ceoPhone, executionMode, autoFollowUpEnabled, quietStartHour, quietEndHour, nudgeIntervalsMinutes, digestTimes).',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        settings: { type: 'object', description: 'Partial CeoExecutiveSettings fields to update' },
      },
      required: ['settings'],
    },
    handler: async (args, ctx) => {
      const store = requireService(ctx.ceoSettings, 'CEO executive settings store');
      const settings = optionalRecord(args.settings, 'settings');
      if (!settings) throw new Error('settings object is required');
      const ceoPhone = settings.ceoPhone === null || typeof settings.ceoPhone === 'string' ? settings.ceoPhone : undefined;
      const executionMode = settings.executionMode === 'approval' || settings.executionMode === 'direct'
        ? settings.executionMode
        : undefined;
      const autoFollowUpEnabled = typeof settings.autoFollowUpEnabled === 'boolean' ? settings.autoFollowUpEnabled : undefined;
      const quietStartHour = typeof settings.quietStartHour === 'number' ? settings.quietStartHour : undefined;
      const quietEndHour = typeof settings.quietEndHour === 'number' ? settings.quietEndHour : undefined;
      const nudgeIntervalsMinutes = Array.isArray(settings.nudgeIntervalsMinutes)
        ? settings.nudgeIntervalsMinutes.filter((n): n is number => typeof n === 'number')
        : undefined;
      const digestTimes = Array.isArray(settings.digestTimes)
        ? settings.digestTimes.filter((s): s is string => typeof s === 'string')
        : undefined;
      return store.updateSettings({
        ceoPhone,
        executionMode,
        autoFollowUpEnabled,
        quietStartHour,
        quietEndHour,
        nudgeIntervalsMinutes,
        digestTimes,
      });
    },
  },
  {
    name: 'whatsapp_get_workspace_stats',
    description: 'Get workspace database storage statistics, connection state, transport mode, and egress proxy state (credential-free).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const stats = ctx.memoryStore.getStorageStats();
      const wsState = ctx.whatsappClient.getState();
      return {
        ...stats,
        connectionState: wsState.state,
        connectedUser: wsState.connectedUser ?? null,
        transportMode: ctx.transportMode ?? 'baileys',
        // #494: same credential-free proxy facts readiness reports.
        egressProxy: ctx.whatsappClient.getEgressProxyStatus?.() ?? { configured: false, state: 'none' },
      };
    },
  },
  {
    name: 'whatsapp_clean_workspace',
    description: 'Clean temporary workspace caches and vacuum the SQLite database.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const dir = ctx.dataDir ?? ctx.memoryStore.getDataDir?.() ?? resolveDataDir();
      const cleanResult = cleanWorkspaceData(dir);
      ctx.memoryStore.checkpointAndVacuum();
      return cleanResult;
    },
  },
  {
    name: 'whatsapp_reset_workspace',
    description: 'Reset a specific workspace data scope (cache, drafts, learning, memories, chats, session, or all). Requires confirm: true.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['cache', 'drafts', 'learning', 'memories', 'chats', 'session', 'all'],
          description: 'Target scope to reset',
        },
        confirm: { type: 'boolean', description: 'Must be true to execute reset' },
      },
      required: ['target', 'confirm'],
    },
    handler: async (args, ctx) => {
      const target = requiredString(args.target, 'target');
      const confirm = optionalBoolean(args.confirm, 'confirm');
      if (confirm !== true) {
        throw new Error('confirm: true is required to execute workspace reset');
      }
      const dir = ctx.dataDir ?? ctx.memoryStore.getDataDir?.() ?? resolveDataDir();
      if (target === 'cache') {
        const cleanResult = cleanWorkspaceData(dir);
        ctx.memoryStore.checkpointAndVacuum();
        return { success: true, target, freedBytes: cleanResult.freedBytes };
      }
      if (target === 'drafts') {
        const deleted = ctx.memoryStore.clearAllDrafts();
        ctx.sse?.broadcast('draft_updated', {});
        return { success: true, target, deleted };
      }
      if (target === 'learning') {
        ctx.dualMemoryManager?.resetLearning();
        const details = ctx.memoryStore.clearAllLearning();
        ctx.sse?.broadcast('workspace_reset', { target });
        return { success: true, target, details };
      }
      if (target === 'memories') {
        const details = ctx.memoryStore.clearAllMemories();
        ctx.sse?.broadcast('workspace_reset', { target });
        return { success: true, target, details };
      }
      if (target === 'chats') {
        const details = ctx.memoryStore.clearAllChats();
        ctx.sse?.broadcast('workspace_reset', { target });
        ctx.sse?.broadcast('chat_updated', {});
        return { success: true, target, details };
      }
      if (target === 'session') {
        await ctx.whatsappClient.disconnect?.(true);
        ctx.sse?.broadcast('workspace_reset', { target });
        return { success: true, target };
      }
      if (target === 'all') {
        await ctx.whatsappClient.disconnect?.(true);
        const resetResult = ctx.memoryStore.resetAll();
        ctx.dualMemoryManager?.resetLearning();
        const cleanResult = cleanWorkspaceData(dir);
        ctx.sse?.broadcast('workspace_reset', { target });
        return { success: true, target, clearedTables: resetResult.clearedTables, freedBytes: cleanResult.freedBytes };
      }
      throw new Error(`Unknown reset target: ${target}`);
    },
  },
  {
    name: 'whatsapp_list_funnel_methods',
    description: 'List registered Fable Funnel scatter-gather methods and stats.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const funnel = requireService(ctx.funnelEngine, 'Funnel engine');
      const rawMethods = funnel.registry ? funnel.registry.listMethods() : [];
      const methods = rawMethods.map((m) => Object.assign({}, m, {
        targets: (m.targets ?? []).map(({ authHeader, headers, ...safe }) => Object.assign({}, safe, {
          hasAuthHeader: Boolean(authHeader),
          headerNames: Object.keys(headers ?? {}),
        })),
      }));
      return {
        methods,
        stats: funnel.getCircuitBreakerStats ? funnel.getCircuitBreakerStats() : null,
      };
    },
  },
  {
    name: 'whatsapp_reset_funnel_circuit_breaker',
    description: 'Reset a tripped circuit breaker for a Fable Funnel target.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { targetId: { type: 'string', description: 'Funnel target ID' } },
      required: ['targetId'],
    },
    handler: async (args, ctx) => {
      const funnel = requireService(ctx.funnelEngine, 'Funnel engine');
      if (!funnel.resetCircuitBreaker) throw new Error('Funnel circuit breaker reset is unavailable');
      const targetId = requiredString(args.targetId, 'targetId');
      return { success: funnel.resetCircuitBreaker(targetId), targetId };
    },
  },
  {
    name: 'whatsapp_list_external_mcp',
    description: 'List connected external MCP servers and their available tools.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      servers: ctx.mcpClientManager?.getHealthReport() ?? [],
      tools: ctx.mcpClientManager?.listAvailableTools() ?? [],
    }),
  },
  {
    name: 'whatsapp_call_external_mcp_tool',
    description: 'Invoke a tool on a connected external MCP server by namespacedName. Tools flagged as requiring human approval refuse unless approved is true.',
    readOnly: false,
    annotations: { readOnlyHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        namespacedName: { type: 'string', description: 'Namespaced external MCP tool name' },
        args: { type: 'object', description: 'Tool arguments object' },
        approved: { type: 'boolean', description: 'Explicit human approval for tools that require it (#222)' },
      },
      required: ['namespacedName'],
    },
    handler: async (args, ctx) => {
      const manager = requireService(ctx.mcpClientManager, 'External MCP client manager');
      const namespacedName = requiredString(args.namespacedName, 'namespacedName');
      const toolArgs = optionalRecord(args.args, 'args') ?? {};
      return manager.callTool(namespacedName, toolArgs, { approvalSatisfied: args.approved === true });
    },
  },
  {
    name: 'whatsapp_get_ai_traffic',
    description: 'Inspect AI traffic radar telemetry and recent detections.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max events to return' } },
    },
    handler: async (args, ctx) => {
      const radar = requireService(ctx.trafficRadar, 'AI traffic radar');
      const limit = optionalNumber(args.limit, 'limit');
      return typeof (radar as { getSummary?: (l?: number) => unknown }).getSummary === 'function'
        ? (radar as { getSummary: (l?: number) => unknown }).getSummary(limit)
        : { available: true };
    },
  },
  {
    name: 'whatsapp_get_operation',
    description: 'Durable handle for one send operation (send intent): state, terminal flag, whether it can still be cancelled, last attempt, recent state history, and a verdict saying why it is held (with the time it resumes) or stopped. Payload-free: message text and media are never returned.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { operationId: { type: 'string', description: 'Send intent ID returned when the send was queued' } },
      required: ['operationId'],
    },
    handler: async (args, ctx) => {
      const view = sendOperationView(ctx.memoryStore.getSendLedger(), requiredString(args.operationId, 'operationId').trim());
      if (!view) throw new Error('Operation not found');
      return { operation: view };
    },
  },
  {
    name: 'whatsapp_cancel_operation',
    description: 'Cancel a send operation that is still queued. An operation a send already claimed runs to an outcome and cannot be cancelled. Requires confirm: true.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        operationId: { type: 'string', description: 'Send intent ID' },
        confirm: { type: 'boolean', description: 'Must be true to cancel' },
      },
      required: ['operationId', 'confirm'],
    },
    handler: async (args, ctx) => {
      const operationId = requiredString(args.operationId, 'operationId').trim();
      if (optionalBoolean(args.confirm, 'confirm') !== true) throw new Error('confirm: true is required to cancel an operation');
      const result = ctx.getDelivery().cancelQueued(operationId);
      const view = sendOperationView(ctx.memoryStore.getSendLedger(), operationId);
      if (!view) throw new Error('Operation not found');
      return { cancelled: result.cancelled, operation: view };
    },
  },
];
