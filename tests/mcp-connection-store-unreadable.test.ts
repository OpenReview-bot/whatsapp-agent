import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import { mergePatchInput } from '../src/server/external-mcp-parsers';

const boxFor = (fill: string) => resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: fill.repeat(64) } });
const token = ['tok', 'unreadable', '941'].join('_');

describe('credentials that cannot be decrypted survive an edit', () => {
  test('a metadata edit under the wrong key keeps the ciphertext and the enabled flag', () => {
    const db = new Database(':memory:');
    const created = new McpConnectionStore(db, boxFor('a')).upsertConnection({
      name: 'notion-main', transport: 'streamable-http', authMode: 'bearer',
      url: 'https://mcp.notion.com/mcp', secrets: { bearerToken: token },
    });

    const edit = { id: created.id, name: 'notion-main', transport: 'streamable-http' as const, authMode: 'bearer' as const, url: 'https://mcp.notion.com/mcp' };
    const wrongKey = new McpConnectionStore(db, boxFor('b'));
    const unreadable = wrongKey.getConnection(created.id);
    expect(unreadable?.secretsUnreadable).toBe(true);
    expect(unreadable?.enabled).toBe(false);
    wrongKey.upsertConnection({ ...edit, timeoutMs: 9_000 });
    expect(() => wrongKey.upsertConnection({ ...edit, secrets: { headers: { 'x-a': 'b' } } }))
      .toThrow('cannot be decrypted');

    const restored = new McpConnectionStore(db, boxFor('a')).getConnection(created.id);
    expect(restored?.secrets.bearerToken).toBe(token);
    expect(restored?.timeoutMs).toBe(9_000);
    expect(restored?.enabled).toBe(true);
  });

  test('a PATCH that omits enabled keeps the saved flag, not the temporary false', () => {
    const db = new Database(':memory:');
    const created = new McpConnectionStore(db, boxFor('a')).upsertConnection({
      name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp',
      secrets: { bearerToken: token },
    });
    const wrongKey = new McpConnectionStore(db, boxFor('b'));
    const unreadable = wrongKey.getConnection(created.id);
    if (!unreadable) throw new Error('missing connection');
    const merged = mergePatchInput(unreadable, { timeoutMs: 7_000 });
    if ('error' in merged) throw new Error(merged.error);
    expect(merged.enabled).toBeUndefined();
    wrongKey.upsertConnection(merged);
    expect(new McpConnectionStore(db, boxFor('a')).getConnection(created.id)?.enabled).toBe(true);
  });

  test('an explicit replacement under the new key still works', () => {
    const db = new Database(':memory:');
    const created = new McpConnectionStore(db, boxFor('a')).upsertConnection({
      name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp',
      secrets: { bearerToken: token },
    });
    const store = new McpConnectionStore(db, boxFor('b'));
    store.upsertConnection({ id: created.id, name: 'docs', transport: 'streamable-http', authMode: 'bearer', url: 'https://mcp.example.com/mcp', secrets: { bearerToken: 'fresh' }, replaceSecrets: true });
    expect(store.getConnection(created.id)?.secrets.bearerToken).toBe('fresh');
  });
});
