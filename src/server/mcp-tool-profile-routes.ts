/**
 * #1056 slice 3: what the cockpit shows about MCP tool profiles.
 *
 * GET /api/mcp/tool-profiles lists every profile with its tool count and names the profile that
 * MCP_TOOL_PROFILE selects for the standalone MCP runner started from this environment. An
 * unknown value is reported as invalid, because that runner refuses to start with it. The route
 * only reads; the profile is still chosen in the environment, and an attached session's tools
 * still come from its attach grant.
 */
import type { Context, Hono } from 'hono';
import { MCP_TOOL_CATEGORIES } from '../mcp/tool-categories';
import {
  MCP_TOOL_PROFILE_NAMES, mcpToolProfileTools, resolveMcpToolProfile, type McpToolProfileName,
} from '../mcp/tool-profiles';

export const MCP_TOOL_PROFILES_PATH = '/api/mcp/tool-profiles';

export interface McpToolProfilesView {
  selected: McpToolProfileName | null;
  invalid: boolean;
  totalTools: number;
  profiles: Array<{ name: McpToolProfileName; toolCount: number }>;
}

export function mcpToolProfilesView(env: Readonly<Record<string, string | undefined>>): McpToolProfilesView {
  const totalTools = new Set(Object.values(MCP_TOOL_CATEGORIES).flat()).size;
  let selected: McpToolProfileName | null = null;
  try {
    selected = resolveMcpToolProfile(env);
  } catch {
    selected = null;
  }
  return {
    selected,
    invalid: selected === null,
    totalTools,
    profiles: MCP_TOOL_PROFILE_NAMES.map((name) => ({ name, toolCount: mcpToolProfileTools(name)?.size ?? totalTools })),
  };
}

export function registerMcpToolProfileRoutes(
  app: Hono,
  context: { isVerifiedDashboardOwner: (c: Context) => boolean; env?: Readonly<Record<string, string | undefined>> },
): void {
  app.get(MCP_TOOL_PROFILES_PATH, (c) => {
    c.header('Cache-Control', 'no-store');
    if (!context.isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 401);
    return c.json(mcpToolProfilesView(context.env ?? process.env));
  });
}
