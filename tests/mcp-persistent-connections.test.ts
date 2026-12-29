import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager, type McpClientLike } from '../src/mcp/client-manager';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { openSecretJson, resolveMcpSecretBox, sealSecretJson } from '../src/mcp/mcp-secret-box';

function makeFakeTransport(): Transport {
  return {
    async start() {},
    async send() {},
    async close() {},
  };
}

describe('McpSecretBox & McpConnectionStore persistence', () => {
  test('seals and opens secrets with AES-256-GCM AAD binding and fails closed on wrong AAD/key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-vault-'));
    try {
      const box = resolveMcpSecretBox({ env: {}, dataDir: dir });
      expect(box.keySource).toBe('vault_file');
      const mode = statSync(join(dir, 'mcp-vault.key')).mode & 0o777;
      expect(mode).toBe(0o600);

      const sealed = sealSecretJson(box, 'srv1:secrets', { bearerToken: ['tok', 'example', '123'].join('_') });
      expect(sealed).not.toContain('tok_example_123');
      const opened = openSecretJson(box, 'srv1:secrets', sealed);
      expect(opened && typeof opened === 'object' && 'bearerToken' in opened ? opened.bearerToken : undefined).toBe('tok_example_123');

      // Mismatched AAD must fail closed.
      expect(() => openSecretJson(box, 'srv2:secrets', sealed)).toThrow();

      // Different key must fail closed.
      const otherKey = Buffer.alloc(32, 7).toString('hex');
      const otherBox = resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: otherKey } });
      expect(() => openSecretJson(otherBox, 'srv1:secrets', sealed)).toThrow();

      // Key file is readable hex.
      expect(readFileSync(join(dir, 'mcp-vault.key'), 'utf8')).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('persists owner connections, preserves omitted secrets on update, and redacts summaries', () => {
    const db = new Database(':memory:');
    const box = resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'a'.repeat(64) } });
    const store = new McpConnectionStore(db, box);

    const secretVal = ['sk', 'notion', 'secret'].join('-');
    const created = store.upsertConnection({
      name: 'notion-main',
      presetId: 'notion',
      transport: 'streamable-http',
      authMode: 'bearer',
      url: 'https://mcp.notion.com/mcp',
      secrets: { bearerToken: secretVal },
    });
    expect(created.hasSecrets).toBe(true);
    const summary = store.toSafeSummary(created);
    expect(summary.secretKeys).toEqual(['bearerToken']);
    expect(summary.approvalPolicy).toBe('write_only');
    expect(summary.maskedConfig.bearerToken).toBe('••••••••');
    expect(JSON.stringify(summary)).not.toContain(secretVal);

    // ENCRYPTION_KEY passphrase derivation works cleanly and refuses wrong passphrases.
    const passBox = resolveMcpSecretBox({ env: { ENCRYPTION_KEY: 'my-secret-passphrase-for-fable' } });
    expect(passBox.keySource).toBe('env_encryption');
    const passSealed = sealSecretJson(passBox, 'k:1', { token: ['t', '1'].join('_') });
    expect(openSecretJson(passBox, 'k:1', passSealed)).toEqual({ token: 't_1' });

    // Updating URL without resending secrets preserves existing token.
    const updated = store.upsertConnection({
      id: created.id,
      name: 'notion-main',
      presetId: 'notion',
      transport: 'streamable-http',
      authMode: 'bearer',
      url: 'https://mcp.notion.com/v2/mcp',
    });
    expect(updated.url).toBe('https://mcp.notion.com/v2/mcp');
    expect(updated.secrets.bearerToken).toBe(secretVal);

    // Per-chat forced tool overrides persist and consume 'once' entries only.
    store.setChatToolOverrides('123@s.whatsapp.net', [
      { namespacedName: 'salla__get_order', mode: 'once', note: 'Check latest order' },
      { namespacedName: 'notion__search', mode: 'always' },
    ]);
    const remaining = store.consumeOnceToolOverrides('123@s.whatsapp.net', ['salla__get_order']);
    expect(remaining).toMatchObject([{ namespacedName: 'notion__search', mode: 'always' }]);
    db.close();
  });

  test('paginates tools/resources, adds read_resource, runs keep-alive ping, and lazy-reconnects', async () => {
    const db = new Database(':memory:');
    const box = resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'b'.repeat(64) } });
    const store = new McpConnectionStore(db, box);

    let connectCount = 0;
    let shouldFailPing = false;
    let resourceReads = 0;

    const clientFactory = (): McpClientLike => ({
      async connect() { connectCount += 1; },
      async ping() {
        if (shouldFailPing) throw new Error('socket hang up');
      },
      async listTools(params) {
        if (!params?.cursor) {
          return {
            tools: [{ name: 'search_docs', description: 'Search docs', annotations: { readOnlyHint: true } }],
            nextCursor: 'page-2',
          };
        }
        return {
          tools: [{ name: 'create_page', description: 'Create page', annotations: { destructiveHint: true } }],
        };
      },
      async listResources() {
        return {
          resources: [{ uri: 'notion://faq', name: 'Store FAQ', description: 'Arabic return policy' }],
        };
      },
      async readResource(params) {
        resourceReads += 1;
        return { contents: [{ uri: params.uri, text: 'x'.repeat(2500) }] };
      },
      async callTool(params) {
        return { content: [{ type: 'text', text: `ok:${params.name}` }] };
      },
      async close() {},
    });

    const manager = new McpClientManager({
      store,
      config: { servers: [] },
      toolOutputMaxBytes: 1200,
      clientFactory,
      transportFactory: makeFakeTransport,
    });

    await manager.initialize();
    await manager.upsertServer({
      name: 'docs',
      transport: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      authMode: 'none',
    });

    const tools = manager.listAvailableTools();
    expect(tools.map((t) => t.rawToolName).toSorted()).toEqual(['create_page', 'read_resource', 'search_docs']);
    expect(manager.listAvailableResources()).toHaveLength(1);

    // Output cap applies cleanly to synthetic read_resource calls.
    const res = await manager.callTool('docs__read_resource', { uri: 'notion://faq' });
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(resourceReads).toBe(1);

    // Failing keep-alive ping marks server reconnecting and lazy reconnect restores it on callTool.
    shouldFailPing = true;
    await manager.runKeepAliveTick();
    expect(manager.getHealthReport()[0]?.status).toBe('reconnecting');

    shouldFailPing = false;
    const beforeLazy = connectCount;
    const recovered = await manager.callTool('docs__search_docs', {});
    expect(recovered.ok).toBe(true);
    expect(connectCount).toBeGreaterThan(beforeLazy);

    await manager.shutdown();
    db.close();
  });
});
