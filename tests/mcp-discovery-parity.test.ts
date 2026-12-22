import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runtimeAttachAllowedTools } from '../src/server/runtime-attach';
import { mcpToolCategory } from '../src/mcp/tool-categories';

// #206 decision 6A: full mode is the recorded baseline, and every scoped listing is a strict subset of it.

type Mode = { id: string; names: string[] };
const recorded: unknown = JSON.parse(readFileSync('docs/architecture/mcp-contract-inventory.json', 'utf8'));
const modes: Mode[] = (() => {
  const raw = recorded && typeof recorded === 'object' ? Reflect.get(recorded, 'modes') : undefined;
  if (!Array.isArray(raw)) throw new Error('inventory has no modes');
  return raw.map((mode: unknown) => {
    const id: unknown = mode && typeof mode === 'object' ? Reflect.get(mode, 'id') : undefined;
    const names: unknown = mode && typeof mode === 'object' ? Reflect.get(mode, 'names') : undefined;
    if (typeof id !== 'string' || !Array.isArray(names) || !names.every((name) => typeof name === 'string')) throw new Error('bad mode');
    return { id, names: names.map(String) };
  });
})();
const full = new Set(modes.find((mode) => mode.id === 'full-baileys')?.names ?? []);

describe('discovery parity (#206)', () => {
  test('both full profiles advertise the same baseline', () => {
    expect(full.size).toBeGreaterThan(0);
    expect(modes.find((mode) => mode.id === 'full-meta-cloud')?.names).toEqual([...full].toSorted());
  });

  test('every recorded mode is a subset of the full baseline, and the narrow ones are strict subsets', () => {
    for (const mode of modes) {
      expect(mode.names.filter((name) => !full.has(name))).toEqual([]);
    }
    for (const id of ['standalone-none', 'g04-scoped-reader']) {
      expect(modes.find((mode) => mode.id === id)?.names.length ?? Number.POSITIVE_INFINITY).toBeLessThan(full.size);
    }
  });

  test('every attach grant names only tools in the full baseline', () => {
    for (const allowed of [runtimeAttachAllowedTools(false), runtimeAttachAllowedTools(true), runtimeAttachAllowedTools(false, true)]) {
      expect([...allowed].filter((name) => !full.has(name))).toEqual([]);
      expect(allowed.size).toBeLessThan(full.size);
    }
  });

  test('a scoped listing discloses only categories the full baseline has', () => {
    const fullCategories = new Set([...full].map((name) => mcpToolCategory(name)));
    for (const mode of modes) {
      for (const name of mode.names) expect(fullCategories.has(mcpToolCategory(name))).toBe(true);
    }
  });
});
