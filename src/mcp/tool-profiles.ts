/**
 * #1056: named MCP tool profiles. A profile narrows what an MCP session lists and may call to a
 * bundle sized for one job, so an external host connected for support work does not receive the
 * whole tool surface. Profiles are built from the #204 categories and the trifecta tiers, so a tool
 * added later gets its profile decision from the category and tier it must already declare.
 *
 * A profile only removes tools. It never lifts a guardrail: the principal gate, trifecta approvals
 * and the send ledger still apply to every tool a profile keeps. `full` is today's behaviour.
 */

import { MCP_TOOL_CATEGORIES, type McpToolCategory } from './tool-categories';
import { classifyMcpTool } from './tool-tiers';

export const MCP_TOOL_PROFILE_NAMES = ['full', 'core', 'support', 'sales', 'readonly'] as const;
export type McpToolProfileName = (typeof MCP_TOOL_PROFILE_NAMES)[number];

/**
 * The everyday chat bundle: read the chats, look up who is writing, and work the owner's drafts.
 * No exfil-tier tool and no whole-account search or archive tool: sending a fresh message, message
 * search across every chat, media downloads and raw queries need a wider profile.
 */
export const CORE_TOOLS: readonly string[] = [
  'whatsapp_list_chats', 'whatsapp_get_messages', 'whatsapp_get_message_context',
  'whatsapp_get_conversation_lifecycle', 'whatsapp_set_conversation_status',
  'whatsapp_resolve_contact', 'whatsapp_get_last_interaction', 'whatsapp_check_reply_window',
  'whatsapp_list_drafts', 'whatsapp_approve_draft', 'whatsapp_reject_draft', 'whatsapp_send_reaction',
  'whatsapp_list_quick_replies', 'whatsapp_render_quick_reply', 'whatsapp_retrieve_brand_knowledge',
  'whatsapp_get_status', 'whatsapp_get_outbound_health', 'whatsapp_get_current_time',
  'whatsapp_list_notices', 'whatsapp_mark_notice_read',
];

function categoryTools(categories: readonly McpToolCategory[], keep: (tool: string) => boolean): string[] {
  return categories.flatMap((category) => MCP_TOOL_CATEGORIES[category]).filter(keep);
}

const isReadTier = (tool: string) => classifyMcpTool(tool)?.tier === 'read';
const isNotExfil = (tool: string) => {
  const tier = classifyMcpTool(tool)?.tier;
  return tier !== undefined && tier !== 'exfil';
};

const PROFILE_TOOLS: Readonly<Record<Exclude<McpToolProfileName, 'full'>, () => readonly string[]>> = {
  core: () => CORE_TOOLS,
  // Core plus reading who the customer is and where they stand: contacts, CRM and knowledge reads.
  support: () => [...CORE_TOOLS, ...categoryTools(['contacts', 'crm', 'knowledge'], isReadTier)],
  // Core plus the sales desk: catalog, orders, pipeline and deals, and the CRM reads that go with them.
  sales: () => [...CORE_TOOLS, ...categoryTools(['sales'], isNotExfil), ...categoryTools(['crm'], isReadTier)],
  // Every read-tier tool, nothing that writes or leaves the process.
  readonly: () => Object.values(MCP_TOOL_CATEGORIES).flat().filter(isReadTier),
};

/** The tools a profile keeps, or undefined for `full`, which keeps every tool. */
export function mcpToolProfileTools(profile: McpToolProfileName): ReadonlySet<string> | undefined {
  if (profile === 'full') return undefined;
  return new Set(PROFILE_TOOLS[profile]());
}

export class UnknownMcpToolProfileError extends Error {
  constructor(readonly value: string) {
    super(`Unknown MCP_TOOL_PROFILE "${value.slice(0, 40)}". Valid profiles: ${MCP_TOOL_PROFILE_NAMES.join(', ')}.`);
    this.name = 'UnknownMcpToolProfileError';
  }
}

function isProfileName(value: string): value is McpToolProfileName {
  return (MCP_TOOL_PROFILE_NAMES as readonly string[]).includes(value);
}

/** Reads MCP_TOOL_PROFILE. Unset or empty is `full`; an unknown name throws, so boot fails closed. */
export function resolveMcpToolProfile(env: Readonly<Record<string, string | undefined>> = process.env): McpToolProfileName {
  const value = (env.MCP_TOOL_PROFILE ?? '').trim().toLowerCase();
  if (!value) return 'full';
  if (!isProfileName(value)) throw new UnknownMcpToolProfileError(value);
  return value;
}
