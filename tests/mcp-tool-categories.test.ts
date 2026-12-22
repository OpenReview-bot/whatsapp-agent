import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CAPABILITY_DECLARATIONS } from '../src/agent/capability-contract';
import { MCP_TOOL_CATEGORIES, MCP_TOOL_CATEGORY_DESCRIPTIONS, mcpToolCategory } from '../src/mcp/tool-categories';

// #204 decision 2A: every advertised MCP tool names exactly one capability category.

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

describe('MCP tool categories', () => {
  test('every advertised tool has exactly one category, and every listed tool is advertised', () => {
    const tools = advertised();
    const listed = Object.values(MCP_TOOL_CATEGORIES).flat();
    expect(new Set(listed).size).toBe(listed.length);
    expect(tools.filter((tool) => mcpToolCategory(tool) === undefined)).toEqual([]);
    expect(listed.filter((tool) => !tools.includes(tool))).toEqual([]);
    expect(listed.length).toBe(tools.length);
  });

  test('every category is described and holds at least one tool', () => {
    expect(Object.keys(MCP_TOOL_CATEGORIES).toSorted()).toEqual(Object.keys(MCP_TOOL_CATEGORY_DESCRIPTIONS).toSorted());
    for (const tools of Object.values(MCP_TOOL_CATEGORIES)) expect(tools.length).toBeGreaterThan(0);
  });

  test('a category that shares a name with an agent capability means that capability, never an alias of another', () => {
    const aliasOwners = new Map(CAPABILITY_DECLARATIONS.flatMap((declaration) => (declaration.aliases ?? []).map((alias) => [alias, declaration.id] as const)));
    for (const category of Object.keys(MCP_TOOL_CATEGORIES)) expect(aliasOwners.has(category)).toBe(false);
    const shared = Object.keys(MCP_TOOL_CATEGORIES).filter((category) => CAPABILITY_DECLARATIONS.some((declaration) => declaration.id === category));
    expect(shared.toSorted()).toEqual(['knowledge', 'planner', 'sales']);
  });

  test('resolves known tools and refuses unknown names', () => {
    expect(mcpToolCategory('whatsapp_send_message')).toBe('messaging');
    expect(mcpToolCategory('whatsapp_get_pairing')).toBe('connection');
    expect(mcpToolCategory('whatsapp_book_appointment')).toBe('agenda');
    expect(mcpToolCategory('whatsapp_unknown_tool')).toBeUndefined();
  });

  test('the recorded inventory carries each tool category', () => {
    const contracts = inventory && typeof inventory === 'object' ? Reflect.get(inventory, 'contracts') : undefined;
    if (!Array.isArray(contracts)) throw new Error('inventory has no contracts');
    for (const contract of contracts) {
      if (!contract || typeof contract !== 'object') throw new Error('contract is not an object');
      const name: unknown = Reflect.get(contract, 'name');
      expect(Reflect.get(contract, 'category')).toBe(typeof name === 'string' ? mcpToolCategory(name) ?? null : null);
    }
  });
});
