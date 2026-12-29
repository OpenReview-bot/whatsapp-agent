import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { completeMcpOAuthCallback } from '../src/mcp/mcp-client-helpers';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';

const fakeTransport = (): Transport => ({ async start() {}, async send() {}, async close() {} });
const failure = (promise: Promise<unknown>) => promise.then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));

describe('an OAuth callback state is used once', () => {
  test('the state is claimed before the exchange, so a repeat callback finds nothing', async () => {
    const store = new McpConnectionStore(new Database(':memory:'), resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'e'.repeat(64) } }));
    const saved = store.upsertConnection({ name: 'notion', transport: 'streamable-http', authMode: 'oauth2', url: 'https://mcp.example.com/mcp' });
    store.saveOAuthState(saved.id, { pendingState: 'state-941' });
    const run = () => completeMcpOAuthCallback({
      store, env: {}, state: 'state-941', code: 'code',
      buildOAuthProvider: () => undefined,
      createTransport: fakeTransport,
    });
    expect(await failure(run())).toBe('OAuth provider unavailable');
    expect(store.getOAuthState(saved.id)?.pendingState).toBeUndefined();
    expect(await failure(run())).toBe('Invalid or expired OAuth state');
  });
});
