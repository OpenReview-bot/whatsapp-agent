import { BASE_URL, handleResponse } from './http';
import { array, boolean, fields, nullable, number, oneOf, type ContractOutput } from './response-contract-primitives';

/** #1056: the agent's own MCP tool profiles, and the one MCP_TOOL_PROFILE selects. */
export const MCP_TOOL_PROFILE_NAMES = ['full', 'core', 'support', 'sales', 'readonly'] as const;

const view = fields({
  selected: nullable(oneOf(...MCP_TOOL_PROFILE_NAMES)),
  invalid: boolean,
  totalTools: number,
  profiles: array(fields({ name: oneOf(...MCP_TOOL_PROFILE_NAMES), toolCount: number })),
});
export type McpToolProfilesView = ContractOutput<typeof view>;

export const mcpToolProfilesApi = {
  async get(signal?: AbortSignal): Promise<McpToolProfilesView> {
    return handleResponse(await fetch(`${BASE_URL}/mcp/tool-profiles`, { cache: 'no-store', signal }), 'Failed to load MCP tool profiles', view);
  },
};
