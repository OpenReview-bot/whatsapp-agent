import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { MCP_TOOL_PROFILE_NAMES, mcpToolProfileTools } from '../src/mcp/tool-profiles';
import { mcpToolProfilesView, registerMcpToolProfileRoutes } from '../src/server/mcp-tool-profile-routes';

function app(env: Record<string, string | undefined>, owner = true) {
  const hono = new Hono();
  registerMcpToolProfileRoutes(hono, { isVerifiedDashboardOwner: () => owner, env });
  return hono;
}

describe('MCP tool profiles in the cockpit (#1056)', () => {
  test('unset selects full; every profile is listed with its tool count', () => {
    const view = mcpToolProfilesView({});
    expect(view).toMatchObject({ selected: 'full', invalid: false });
    expect(view.profiles.map((p) => p.name)).toEqual([...MCP_TOOL_PROFILE_NAMES]);
    expect(view.profiles.find((p) => p.name === 'full')?.toolCount).toBe(view.totalTools);
    expect(view.profiles.find((p) => p.name === 'core')?.toolCount).toBe(mcpToolProfileTools('core')?.size ?? -1);
    expect(view.profiles.find((p) => p.name === 'core')?.toolCount ?? 99).toBeLessThanOrEqual(25);
  });

  test('the env value is read case-insensitively, and an unknown one is reported as invalid', () => {
    expect(mcpToolProfilesView({ MCP_TOOL_PROFILE: 'Support' }).selected).toBe('support');
    expect(mcpToolProfilesView({ MCP_TOOL_PROFILE: 'everything' })).toMatchObject({ selected: null, invalid: true });
  });

  test('the route needs the owner and is not cached', async () => {
    const denied = await app({}, false).request('/api/mcp/tool-profiles');
    expect(denied.status).toBe(401);
    const res = await app({ MCP_TOOL_PROFILE: 'core' }).request('/api/mcp/tool-profiles');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ selected: 'core', invalid: false });
  });
});
