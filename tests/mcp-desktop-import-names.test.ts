import { describe, expect, test } from 'bun:test';
import { parseClaudeDesktopMcpJson } from '../src/mcp/claude-desktop-import';

describe('Claude Desktop import keeps every server', () => {
  test('two names that normalize alike are refused before anything is saved', () => {
    const payload = {
      mcpServers: {
        'my server': { command: 'npx', args: ['a'] },
        'my@server': { command: 'npx', args: ['b'] },
      },
    };
    expect(() => parseClaudeDesktopMcpJson(payload)).toThrow("both import as 'my_server'");
  });

  test('distinct names still import side by side', () => {
    const payload = { mcpServers: { alpha: { command: 'npx' }, beta: { command: 'npx' } } };
    expect(parseClaudeDesktopMcpJson(payload).map((input) => input.name)).toEqual(['alpha', 'beta']);
  });
});
