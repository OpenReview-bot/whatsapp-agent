import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildListings, cliListing, LISTINGS_DIR, listingDrift, renderListing, routesInText } from '../scripts/interface-listings-core';
import { CLI_HELP } from '../src/cli-help';

// #1061: the committed listings must match the source, and the same source gives the same bytes.

const root = join(import.meta.dir, '..');

describe('interface listings', () => {
  test('are byte-identical across two runs', () => {
    expect(buildListings(root).map(renderListing)).toEqual(buildListings(root).map(renderListing));
  });

  test('the committed listings match the source', () => {
    for (const listing of buildListings(root)) {
      const path = join(root, LISTINGS_DIR, listing.file);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(renderListing(listing));
    }
  });

  test('the MCP listing has one line per tool in the contract inventory', () => {
    const inventory: unknown = JSON.parse(readFileSync(join(root, 'docs/architecture/mcp-contract-inventory.json'), 'utf8'));
    const contracts = inventory && typeof inventory === 'object' && 'contracts' in inventory && Array.isArray(inventory.contracts) ? inventory.contracts : [];
    const mcp = buildListings(root).find((listing) => listing.file === 'mcp-tools.txt');
    expect(mcp?.lines.filter((line) => line && !line.startsWith('#'))).toHaveLength(contracts.length);
  });
});

describe('docs coverage', () => {
  test('every CLI command has a line in the help text', () => {
    const commands = cliListing(root).lines.filter((line) => line !== '' && !line.startsWith('#'));
    expect(commands.length).toBeGreaterThan(20);
    const helpLines = CLI_HELP.split('\n');
    const documented = (name: string) => helpLines.some((line) => line === `  bun run cli ${name}` || line.startsWith(`  bun run cli ${name} `));
    const undocumented = commands.filter((name) => !documented(name));
    expect(undocumented).toEqual([]);
  });
});

describe('route extraction', () => {
  test('reads literal paths, template prefixes and path constants from the same file', () => {
    const text = [
      "const BASE = '/api/things';",
      'const ITEM = `${BASE}/:id`;',
      "app.get('/api/plain', handler);",
      'app.post(`${BASE}/new`, handler);',
      'app.delete(ITEM, handler);',
      "cache.get(key, fallback);",
    ].join('\n');
    expect(routesInText(text, 'src/x.ts').toSorted()).toEqual([
      'DELETE /api/things/:id  src/x.ts',
      'GET /api/plain  src/x.ts',
      'POST /api/things/new  src/x.ts',
    ]);
  });

  test('resolves paths joined with +, and lists catch-all routes as ALL', () => {
    const text = [
      "const TASKS = '/api/tasks';",
      "const base='/api/grants';",
      "app.get(TASKS + '/:taskId/timeline', handler);",
      "app.get(base+'/status',c=>c.json({}));",
      "for (const kind of kinds) app.get(base+'/'+kind, handler);",
      "app.all('/mcp', handler);",
      "await Promise.all(jobs, handler);",
    ].join('\n');
    expect(routesInText(text, 'src/x.ts').toSorted()).toEqual([
      'ALL /mcp  src/x.ts',
      'GET /api/grants/${kind}  src/x.ts',
      'GET /api/grants/status  src/x.ts',
      'GET /api/tasks/:taskId/timeline  src/x.ts',
    ]);
  });

  test('a removed or added route shows up as drift', () => {
    const before = '# HTTP routes\n\nGET /a  src/x.ts\nGET /b  src/x.ts\n';
    const after = '# HTTP routes\n\nGET /a  src/x.ts\nPOST /c  src/x.ts\n';
    expect(listingDrift(before, after)).toEqual(['- GET /b  src/x.ts', '+ POST /c  src/x.ts']);
    expect(listingDrift(after, after)).toEqual([]);
  });
});
