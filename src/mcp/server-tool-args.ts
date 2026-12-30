import type { SendIntentService } from '../domain/send-intent-service';
import { validateInteractivePayload } from '../domain/interactive-message';
import { isRecord, isStringRecord } from './records';
import { extendedMcpToolMap } from './tools';
import type { McpToolContext, McpToolTransport } from './tool-registry';
import type { McpTrifectaState } from './trifecta-guard';

/** Argument readers, the read-only tool list and the error shape shared by the MCP tool handlers. */

export const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(field + ' must be a string');
  return value;
};

export function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredString(value, field);
}

/**
 * #581: mirrors the core exfil tools' argument validation so a malformed
 * gated call still fails with its field error instead of an approval hold.
 */
export function validateGatedArgs(name: string, args: Record<string, unknown>, runtimeAttached: boolean): void {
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
export function toolError(text: string): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Tools with no persistent or outbound effect. `whatsapp_get_messages` skips its mark-as-read side effect in read-only mode. */
export const READ_ONLY_TOOLS = new Set([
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
  /** #1056: the named tool profile's tools (MCP_TOOL_PROFILE); unset keeps every tool. Narrows, never widens. */
  toolProfile?: ReadonlySet<string>;
  /** #206: tools/list page size; unset reads MCP_TOOLS_PAGE_SIZE, and no value means one full page. */
  toolsPageSize?: number;
  /** Attached delivery calls need an explicit idempotency key; reads never mutate state. */
  runtimeAttached?: boolean;
  /** #581: shared lethal-trifecta session state (taint + approvals). Defaults to a per-server state. */
  trifectaState?: McpTrifectaState;
};

export const isReadOnlyTool = (name: string): boolean =>
  READ_ONLY_TOOLS.has(name) || extendedMcpToolMap.get(name)?.readOnly === true;

/**
 * #583: optional as-of cutoff for historical message reads. Accepts epoch
 * milliseconds or an ISO 8601 timestamp (the shape rendered records emit);
 * the store reconstructs each message's state as of the cutoff (#495).
 */
export function parseAsOfArg(args: Record<string, unknown> | undefined): number | undefined {
  const value = args?.asOf;
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('asOf must be epoch milliseconds or an ISO 8601 timestamp');
  return parsed;
}

/** The arguments of one MCP tool call, as the client sent them. */
export type McpToolArgs = Record<string, unknown> | undefined;

/** What an MCP tool handler returns before result framing. */
export type McpToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
