import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// WA-AUDIT-25 (#266): the numbers in docs/IMPLEMENTATION_STATUS.md come from this
// script, so anyone can reproduce them at the recorded commit instead of trusting
// a hand-edited page.

export interface StatusFacts {
  commit: string | null;
  bunVersion: string;
  testFiles: { backend: number; ui: number };
  mcpTools: { standaloneManaged: number; fullProfile: number; readOnlyNoChannel: number; scopedReader: number };
  httpMcpEndpointRegistered: boolean;
}

interface InventoryMode {
  id: string;
  count: number;
}

const root = join(import.meta.dir, '..');
const TEST_FILE = /\.test\.(?:ts|tsx|js|mjs)$/;

function countTestFiles(dir: string): number {
  return readdirSync(dir).reduce((total, entry) => {
    if (entry === 'node_modules') return total;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return total + countTestFiles(path);
    return total + (TEST_FILE.test(entry) ? 1 : 0);
  }, 0);
}

function currentCommit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function isInventoryMode(value: unknown): value is InventoryMode {
  return typeof value === 'object' && value !== null &&
    typeof Reflect.get(value, 'id') === 'string' && typeof Reflect.get(value, 'count') === 'number';
}

function readInventoryModes(): InventoryMode[] {
  const parsed: unknown = JSON.parse(readFileSync(join(root, 'docs/architecture/mcp-contract-inventory.json'), 'utf8'));
  const modes: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'modes') : undefined;
  if (!Array.isArray(modes) || !modes.every(isInventoryMode)) {
    throw new Error('docs/architecture/mcp-contract-inventory.json has no valid "modes" list');
  }
  return modes;
}

function modeCount(modes: InventoryMode[], id: string): number {
  const mode = modes.find((entry) => entry.id === id);
  if (!mode) throw new Error(`MCP contract inventory has no mode "${id}"; run bun scripts/mcp-contract-inventory.ts --write`);
  return mode.count;
}

export function collectStatusFacts(): StatusFacts {
  const modes = readInventoryModes();
  const api = readFileSync(join(root, 'src/server/api.ts'), 'utf8');
  const apiMcpRoutes = readFileSync(join(root, 'src/server/api-mcp-routes.ts'), 'utf8');
  return {
    commit: currentCommit(),
    bunVersion: Bun.version,
    testFiles: { backend: countTestFiles(join(root, 'tests')), ui: countTestFiles(join(root, 'ui', 'tests')) },
    mcpTools: {
      standaloneManaged: modeCount(modes, 'standalone-managed'),
      fullProfile: modeCount(modes, 'full-baileys'),
      readOnlyNoChannel: modeCount(modes, 'standalone-none'),
      scopedReader: modeCount(modes, 'g04-scoped-reader'),
    },
    httpMcpEndpointRegistered: /\bregisterApiMcpRoutes\(app\b/.test(api) && /\bregisterMcpHttpRoute\(app\b/.test(apiMcpRoutes),
  };
}

if (import.meta.main) {
  const facts = collectStatusFacts();
  console.log(JSON.stringify({ ...facts, generatedFrom: relative(process.cwd(), root) || '.' }, null, 2));
}
