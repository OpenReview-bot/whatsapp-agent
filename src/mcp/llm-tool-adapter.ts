import {
  toolCallTurn,
  type LlmContentPart,
  type LlmGenerateOptions,
  type LlmMessage,
  type LlmProvider,
  type LlmToolDeclaration,
} from '../ai/providers/llm-provider';
import { executeWithModelFallback } from '../ai/model-fallback';
import { aggregateTokenUsage, type AggregatedTokenUsage, type ProviderTokenUsage } from '../ai/usage-ledger';
import { evaluateMcpToolPermission } from '../domain/permission-engine';
import type { AgentMode } from '../domain/types';
import type { DiscoveredMcpTool, McpClientManager, McpToolCallResult } from './client-manager';
import { isRecord } from './records';
import { DISCOVER_TOOLS_NAME, searchMcpToolsByQuery } from './tool-retriever';

/**
 * Converts discovered MCP tools into neutral tool declarations. Schema
 * rewriting is the provider's job (`sanitizeToolParameters`); providers
 * without schema restrictions receive the MCP schema unchanged.
 */
export function toLlmToolDeclarations(provider: LlmProvider, tools: DiscoveredMcpTool[]): LlmToolDeclaration[] {
  return tools.map((tool) => ({
    name: tool.namespacedName,
    description: tool.description.slice(0, 1024),
    parameters: provider.sanitizeToolParameters
      ? provider.sanitizeToolParameters(tool.inputSchema)
      : isRecord(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
  }));
}

export interface ToolLoopTraceEntry {
  namespacedName: string;
  serverName: string;
  rawToolName: string;
  args: Record<string, unknown>;
  risk: 'readOnly' | 'mutating';
  decision: 'execute' | 'require_approval' | 'deny' | 'dry_run_skipped';
  ok?: boolean;
  error?: string;
  durationMs?: number;
  /** False when an executed decision was refused before the call reached the server. */
  dispatched?: false;
}

export interface PendingMcpToolApproval {
  namespacedName: string;
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  risk: 'readOnly' | 'mutating';
  reason: string;
}

export interface LlmToolLoopResult {
  status: 'completed' | 'approval_required' | 'blocked_human';
  text: string;
  activeModel: string;
  iterations: number;
  toolTrace: ToolLoopTraceEntry[];
  pendingApproval?: PendingMcpToolApproval;
  /** #459: provider token usage aggregated over every model call the loop made. */
  usage: AggregatedTokenUsage;
}

export interface LlmToolLoopOptions {
  provider: LlmProvider;
  mcpManager: Pick<McpClientManager, 'callTool'>;
  tools: DiscoveredMcpTool[];
  messages: LlmMessage[];
  agentMode: AgentMode;
  generateOptions?: Omit<LlmGenerateOptions, 'tools' | 'groundedSearch'>;
  preferredModel?: string;
  fallbackModels?: string[];
  maxIterations?: number;
  dryRun?: boolean;
  brandId?: string;
  /** #439: the current chat on customer-triggered turns; scopes every read tool. */
  customerChatId?: string;
  /** Owner-forced MCP tool names: iteration 1 uses `toolChoice: { mode: 'any', allowedToolNames }`. */
  forcedToolNames?: string[];
  /** Hidden catalog tools searchable on demand via `mcp__discover_tools`. */
  discoverableTools?: DiscoveredMcpTool[];
  /**
   * #316: when set, a final answer this rejects is asked for again once, in JSON mode and
   * without tools, so the caller gets its structured contract instead of free text.
   */
  acceptFinalText?: (text: string) => boolean;
  /**
   * Called as soon as a tool call reached its server, before the loop asks the model again, so a
   * later provider failure cannot leave a one-time override that already ran waiting to run twice.
   */
  onToolDispatched?: (namespacedName: string) => void;
}

const CUSTOMER_ID_KEYS = new Set(['chatId', 'chat_id', 'contactId', 'contact_id', 'scopeId', 'scope_id', 'recipientChatId', 'customerChatId']);
/** #439: true when tool arguments name a contact other than the current chat. */
function namesForeignContact(value: unknown, chatId: string, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => namesForeignContact(item, chatId, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, entry]) =>
    (CUSTOMER_ID_KEYS.has(key) && typeof entry === 'string' && entry.trim() !== '' && entry !== chatId) ||
    namesForeignContact(entry, chatId, depth + 1)
  );
}

const DEFAULT_MAX_TOOL_HOPS = 5;
const FINAL_FORMAT_CORRECTION =
  'That answer was not in the required format. Reply again with only the JSON object described in the instructions above.';

/**
 * Executes a multi-step provider tool-calling loop against external MCP tools,
 * enforcing permission boundaries and bounded hop counts.
 */
function handleDiscoverToolsCall(input: {
  /** The name the model called, so the result pairs with that call (both aliases are accepted). */
  callName: string;
  fcArgs: Record<string, unknown> | undefined;
  hiddenPool: Map<string, DiscoveredMcpTool>;
  toolMap: Map<string, DiscoveredMcpTool>;
  toolDeclarations: LlmToolDeclaration[];
  provider: LlmProvider;
  toolTrace: ToolLoopTraceEntry[];
  responseParts: LlmContentPart[];
}): void {
  const query = typeof input.fcArgs?.query === 'string' ? input.fcArgs.query : '';
  const matches = searchMcpToolsByQuery(query, [...input.hiddenPool.values()], 5);
  for (const matched of matches) {
    input.hiddenPool.delete(matched.namespacedName);
    input.toolMap.set(matched.namespacedName, matched);
    input.toolDeclarations.push(...toLlmToolDeclarations(input.provider, [matched]));
  }
  input.toolTrace.push({
    namespacedName: DISCOVER_TOOLS_NAME,
    serverName: 'mcp_meta',
    rawToolName: 'discover_tools',
    args: input.fcArgs ?? {},
    risk: 'readOnly',
    decision: 'execute',
    ok: true,
  });
  input.responseParts.push({
    type: 'toolResult',
    name: input.callName,
    result: {
      unlockedTools: matches.map((m) => ({
        name: m.namespacedName,
        server: m.serverName,
        description: m.description,
        risk: m.risk,
      })),
      remainingHiddenCount: input.hiddenPool.size,
    },
  });
}

function buildTurnGenerateOptions(
  base: LlmGenerateOptions | undefined,
  model: string,
  tools: LlmToolDeclaration[],
  iterations: number,
  forcedInMap: string[],
): LlmGenerateOptions {
  const opts: LlmGenerateOptions = { ...base, model, tools };
  if (iterations === 1 && forcedInMap.length > 0) {
    opts.toolChoice = { mode: 'any', allowedToolNames: forcedInMap };
  }
  return opts;
}

function initToolLoopState(options: LlmToolLoopOptions) {
  const toolMap = new Map(options.tools.map((t) => [t.namespacedName, t]));
  const hiddenPool = new Map((options.discoverableTools ?? []).map((t) => [t.namespacedName, t]));
  const toolDeclarations = toLlmToolDeclarations(options.provider, options.tools);
  const forcedInMap = (options.forcedToolNames ?? []).filter((name) => toolMap.has(name));
  const conversation: LlmMessage[] = options.messages.map((m) => ({ role: m.role, parts: [...m.parts] }));
  const preferred = options.preferredModel || options.generateOptions?.model || options.provider.models.defaultModel;
  return { toolMap, hiddenPool, toolDeclarations, forcedInMap, conversation, preferred };
}

export async function executeLlmToolLoop(options: LlmToolLoopOptions): Promise<LlmToolLoopResult> {
  const maxIterations = Math.max(1, options.maxIterations ?? DEFAULT_MAX_TOOL_HOPS);
  const { toolMap, hiddenPool, toolDeclarations, forcedInMap, conversation, preferred } = initToolLoopState(options);
  const modelChain = options.fallbackModels?.length
    ? options.fallbackModels
    : options.provider.fallbackChainFor(preferred, options.provider.models.envFallbackModels);

  const toolTrace: ToolLoopTraceEntry[] = [];
  // #459: every model call's provider usage, folded into the result so the
  // turn's ledger entry carries real counts instead of a fabricated zero.
  const usages: Array<ProviderTokenUsage | undefined> = [];
  let activeModel = preferred;
  let iterations = 0;

  while (iterations < maxIterations) {
    iterations++;
    const fallbackRes = await executeWithModelFallback(
      modelChain,
      (model) => options.provider.generate(
        conversation,
        buildTurnGenerateOptions(options.generateOptions, model, toolDeclarations, iterations, forcedInMap),
      ),
      { preferredModel: preferred, provider: options.provider.id, lane: 'interactive' }
    );
    activeModel = fallbackRes.activeModel;
    const response = fallbackRes.result;
    usages.push(response.usage);
    const calls = response.toolCalls ?? [];

    if (calls.length === 0) {
      if (!options.acceptFinalText || options.acceptFinalText(response.text)) {
        return { status: 'completed', text: response.text, activeModel, iterations, toolTrace, usage: aggregateTokenUsage(usages) };
      }
      conversation.push(
        { role: 'assistant', parts: [{ type: 'text', text: response.text }] },
        { role: 'user', parts: [{ type: 'text', text: FINAL_FORMAT_CORRECTION }] }
      );
      break;
    }

    conversation.push(toolCallTurn(calls));

    const responseParts: LlmContentPart[] = [];

    for (const fc of calls) {
      // Discovery is always answered here, even once the hidden pool is empty, so it never reaches
      // an external server or comes back as an unknown tool.
      if (fc.name === DISCOVER_TOOLS_NAME || fc.name === 'mcp__discover_tools') {
        handleDiscoverToolsCall({ callName: fc.name, fcArgs: fc.args, hiddenPool, toolMap, toolDeclarations, provider: options.provider, toolTrace, responseParts });
        continue;
      }

      const tool = toolMap.get(fc.name);
      if (!tool) {
        toolTrace.push({
          namespacedName: fc.name,
          serverName: 'unknown',
          rawToolName: fc.name,
          args: fc.args ?? {},
          risk: 'mutating',
          decision: 'deny',
          ok: false,
          error: 'Unknown external tool'
        });
        responseParts.push({
          type: 'toolResult',
          name: fc.name,
          result: { error: `Unknown tool '${fc.name}'` }
        });
        continue;
      }

      const evaluated = evaluateMcpToolPermission({
        agentMode: options.agentMode,
        risk: tool.risk,
        requiresHumanApproval: tool.requiresHumanApproval,
        // #439: customer-triggered turns scope reads; unproven external reads hold for approval.
        ...(options.customerChatId
          ? { lane: 'customer' as const, readScope: tool.customerLaneScope ?? 'unknown' }
          : {})
      });
      // #439: an external tool's schema cannot be bound by the registry, so a read
      // naming a foreign contact holds for owner approval instead of executing.
      const perm = evaluated.decision === 'execute' && tool.risk === 'readOnly' && options.customerChatId &&
        namesForeignContact(fc.args ?? {}, options.customerChatId)
        ? { decision: 'require_approval' as const, reason: 'customer_lane_foreign_identifier' }
        : evaluated;

      if (perm.decision === 'deny') {
        toolTrace.push({
          namespacedName: tool.namespacedName,
          serverName: tool.serverName,
          rawToolName: tool.rawToolName,
          args: fc.args ?? {},
          risk: tool.risk,
          decision: 'deny'
        });
        return {
          status: 'blocked_human',
          text: response.text || '',
          activeModel,
          iterations,
          toolTrace,
          usage: aggregateTokenUsage(usages)
        };
      }

      if (perm.decision === 'require_approval') {
        toolTrace.push({
          namespacedName: tool.namespacedName,
          serverName: tool.serverName,
          rawToolName: tool.rawToolName,
          args: fc.args ?? {},
          risk: tool.risk,
          decision: options.dryRun ? 'dry_run_skipped' : 'require_approval'
        });

        if (options.dryRun) {
          responseParts.push({
            type: 'toolResult',
            name: tool.namespacedName,
            result: {
              dryRun: true,
              wouldRequireApproval: true,
              tool: tool.namespacedName,
              args: fc.args ?? {}
            }
          });
          continue;
        }

        return {
          status: 'approval_required',
          text: response.text || '',
          activeModel,
          iterations,
          toolTrace,
          usage: aggregateTokenUsage(usages),
          pendingApproval: {
            namespacedName: tool.namespacedName,
            serverName: tool.serverName,
            toolName: tool.rawToolName,
            args: fc.args ?? {},
            risk: tool.risk,
            reason: perm.reason
          }
        };
      }

      // Permitted to execute: the permission engine above is the approval
      // gate for this call (#222 defense-in-depth assertion).
      const callResult: McpToolCallResult = await options.mcpManager.callTool(
        tool.namespacedName,
        fc.args ?? {},
        { brandId: options.brandId, approvalSatisfied: true, ...(options.customerChatId ? { customerChatId: options.customerChatId } : {}) }
      );

      toolTrace.push({
        namespacedName: tool.namespacedName,
        serverName: tool.serverName,
        rawToolName: tool.rawToolName,
        args: fc.args ?? {},
        risk: tool.risk,
        decision: 'execute',
        ok: callResult.ok,
        error: callResult.error,
        durationMs: callResult.durationMs,
        ...(callResult.dispatched === false ? { dispatched: false as const } : {}),
      });
      if (callResult.dispatched !== false) options.onToolDispatched?.(tool.namespacedName);

      const toolTrust = tool.trust === 'official' ? 'official' : 'untrusted';
      const toolTier = tool.tier ?? (toolTrust === 'official' ? 2 : 5);

      responseParts.push({
        type: 'toolResult',
        name: tool.namespacedName,
        result: callResult.ok
          ? {
              content: callResult.content,
              tool: tool.namespacedName,
              server: tool.serverName,
              tier: toolTier,
              trust: toolTrust
            }
          : {
              error: callResult.error ?? 'Tool execution failed',
              tool: tool.namespacedName,
              server: tool.serverName,
              tier: toolTier,
              trust: toolTrust
            }
      });
    }

    conversation.push({
      role: 'user',
      parts: responseParts
    });
  }

  // Max tool hops reached, or the final answer was rejected: synthesize one without tools.
  const finalRes = await executeWithModelFallback(
    modelChain,
    (model) =>
      options.provider.generate(conversation, {
        ...options.generateOptions,
        model,
        ...(options.acceptFinalText ? { responseMimeType: 'application/json' } : {})
      }),
    { preferredModel: preferred, provider: options.provider.id, lane: 'interactive' }
  );

  usages.push(finalRes.result.usage);
  return {
    status: 'completed',
    text: finalRes.result.text,
    activeModel: finalRes.activeModel,
    iterations,
    toolTrace,
    usage: aggregateTokenUsage(usages)
  };
}
