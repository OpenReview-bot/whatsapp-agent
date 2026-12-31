import { describe, expect, test } from 'bun:test';
import { removedEntries, renderRemoved } from '../scripts/interface-breaking-core';

const header = '# HTTP routes\n# Generated. Do not edit.\n\n';

describe('interface breaking-change report (#1061)', () => {
  test('a removed CLI command and MCP tool are reported; additions are not', () => {
    const base = new Map([['cli.txt', '# CLI\n\narchive\naudit\n'], ['mcp-tools.txt', 'whatsapp_a\nwhatsapp_b\n']]);
    const head = new Map([['cli.txt', '# CLI\n\naudit\nbackup\n'], ['mcp-tools.txt', 'whatsapp_a\nwhatsapp_b\nwhatsapp_c\n']]);
    expect(removedEntries(base, head)).toEqual([{ file: 'cli.txt', removed: ['archive'] }]);
  });

  test('an HTTP route that moves to another file is no change; a dropped route is', () => {
    const base = new Map([['http-routes.txt', `${header}GET /api/a  src/old.ts\nPOST /api/b  src/b.ts\n`]]);
    const head = new Map([['http-routes.txt', `${header}GET /api/a  src/new.ts\n`]]);
    expect(removedEntries(base, head)).toEqual([{ file: 'http-routes.txt', removed: ['POST /api/b'] }]);
  });

  test('a listing file that disappears reports every entry it held', () => {
    const report = removedEntries(new Map([['cli.txt', 'archive\naudit\n']]), new Map());
    expect(report).toEqual([{ file: 'cli.txt', removed: ['archive', 'audit'] }]);
  });

  test('the report names the base and says when nothing was removed', () => {
    expect(renderRemoved([], 'origin/main')).toContain('No interface entries removed');
    const text = renderRemoved([{ file: 'cli.txt', removed: ['archive'] }], 'origin/main');
    expect(text).toContain('`archive`');
    expect(text).toContain('origin/main');
  });
});
