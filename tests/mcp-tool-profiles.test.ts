import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { MCP_TOOL_CATEGORIES } from '../src/mcp/tool-categories';
import {
  CORE_TOOLS, MCP_TOOL_PROFILE_NAMES, mcpToolProfileTools, resolveMcpToolProfile, UnknownMcpToolProfileError,
} from '../src/mcp/tool-profiles';
import { classifyMcpTool } from '../src/mcp/tool-tiers';

// #1056: named MCP tool profiles built on the #204 categories and the trifecta tiers.

const inventory: unknown = JSON.parse(readFileSync('docs/architecture/mcp-contract-inventory.json', 'utf8'));
function advertised(): string[] {
  const contracts = inventory && typeof inventory === 'object' ? Reflect.get(inventory, 'contracts') : undefined;
  if (!Array.isArray(contracts)) throw new Error('inventory has no contracts');
  return contracts.map((contract: unknown) => {
    const name = contract && typeof contract === 'object' ? Reflect.get(contract, 'name') : undefined;
    if (typeof name !== 'string') throw new Error('contract without a name');
    return name;
  });
}

function tools(profile: (typeof MCP_TOOL_PROFILE_NAMES)[number]): ReadonlySet<string> {
  const set = mcpToolProfileTools(profile);
  if (!set) throw new Error(`${profile} keeps every tool`);
  return set;
}

const tierOf = (tool: string) => classifyMcpTool(tool)?.tier;
const WHOLE_ACCOUNT = ['whatsapp_search_messages', 'whatsapp_fetch_older_history', 'whatsapp_download_media', 'whatsapp_query_sql_readonly', 'whatsapp_search_enterprise_memory', 'whatsapp_memory_search_federated'];

describe('MCP tool profiles (#1056)', () => {
  test('full keeps every tool; every other profile names only advertised tools', () => {
    expect(mcpToolProfileTools('full')).toBeUndefined();
    const names = new Set(advertised());
    for (const profile of MCP_TOOL_PROFILE_NAMES.filter((name) => name !== 'full')) {
      expect([...tools(profile)].filter((tool) => !names.has(tool))).toEqual([]);
    }
  });

  test('core is at most 25 tools, has no exfil-tier tool and no whole-account search or archive tool', () => {
    const core = tools('core');
    expect(core.size).toBe(CORE_TOOLS.length);
    expect(core.size).toBeLessThanOrEqual(25);
    expect([...core].filter((tool) => tierOf(tool) === 'exfil')).toEqual([]);
    expect([...core].filter((tool) => tierOf(tool) === undefined)).toEqual([]);
    for (const tool of WHOLE_ACCOUNT) expect(core.has(tool)).toBe(false);
  });

  test('support and sales widen core and never add an exfil-tier tool', () => {
    for (const profile of ['support', 'sales'] as const) {
      const set = tools(profile);
      for (const tool of CORE_TOOLS) expect(set.has(tool)).toBe(true);
      expect(set.size).toBeGreaterThan(CORE_TOOLS.length);
      expect([...set].filter((tool) => tierOf(tool) === 'exfil')).toEqual([]);
    }
    expect(tools('support').has('whatsapp_get_contact_dossier')).toBe(true);
    expect(tools('support').has('whatsapp_update_contact_dossier')).toBe(false);
    expect(tools('sales').has('whatsapp_list_sales_orders')).toBe(true);
    expect(tools('sales').has('whatsapp_update_sales_deal')).toBe(true);
  });

  test('readonly is exactly the read-tier tools', () => {
    const all = Object.values(MCP_TOOL_CATEGORIES).flat();
    expect([...tools('readonly')].toSorted()).toEqual(all.filter((tool) => tierOf(tool) === 'read').toSorted());
  });

  test('a tool added to a category gets its profile decision from its category and tier', () => {
    // Every advertised tool is either in a profile or deliberately left to `full`; none is unclassified.
    for (const tool of advertised()) expect(tierOf(tool)).toBeDefined();
  });

  test('MCP_TOOL_PROFILE: unset is full, names are case-insensitive, an unknown name fails closed', () => {
    expect(resolveMcpToolProfile({})).toBe('full');
    expect(resolveMcpToolProfile({ MCP_TOOL_PROFILE: '  ' })).toBe('full');
    expect(resolveMcpToolProfile({ MCP_TOOL_PROFILE: 'Support' })).toBe('support');
    expect(() => resolveMcpToolProfile({ MCP_TOOL_PROFILE: 'admin' })).toThrow(UnknownMcpToolProfileError);
    expect(() => resolveMcpToolProfile({ MCP_TOOL_PROFILE: 'admin' })).toThrow('Valid profiles: full, core, support, sales, readonly');
  });
});
