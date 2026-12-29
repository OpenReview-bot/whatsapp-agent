import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import { buildTestConfig } from '../src/server/external-mcp-parsers';

const store = () => new McpConnectionStore(new Database(':memory:'), resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'd'.repeat(64) } }));
describe('testing an edited connection uses its saved credentials', () => {
  test('blank credential fields fall back to the saved ones', () => {
    const s = store();
    const saved = s.upsertConnection({
      name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp',
      secrets: { bearerToken: 'kept-token' },
    });
    const config = buildTestConfig(
      { id: saved.id, name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp' },
      (id) => s.getConnection(id),
    );
    expect('error' in config ? config : config.headers).toEqual({ Authorization: 'Bearer kept-token' });
  });

  test('a draft that points somewhere else does not receive the saved token', () => {
    const s = store();
    const saved = s.upsertConnection({
      name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp',
      secrets: { bearerToken: 'kept-token' },
    });
    const config = buildTestConfig(
      { id: saved.id, name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://other.example.net/mcp' },
      (id) => s.getConnection(id),
    );
    expect('error' in config ? config : config.headers).toBeUndefined();
  });

  test('a test of an unsaved draft carries only what was typed', () => {
    const config = buildTestConfig({ name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp' }, () => undefined);
    expect('error' in config ? config : config.headers).toBeUndefined();
  });
});
