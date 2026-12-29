import { describe, expect, test } from 'bun:test';
import { createBuiltinConnectorClient } from '../src/mcp/builtin-commerce-connectors';
import { createMcpGuardedFetch } from '../src/mcp/mcp-guarded-fetch';
import type { GuardedSender } from '../src/security/ssrf-guard';

const fakeDns = async () => ['93.184.216.34'];
const salla = { name: 'salla', presetId: 'salla', transport: 'builtin' as const, connectorConfig: { accessToken: ['salla', 'tok'].join('_') } };

function sender(chunks: () => AsyncIterable<Uint8Array>): GuardedSender {
  return async () => ({
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'application/json' }),
    headerEntries: [['content-type', 'application/json']],
    body: chunks(),
  });
}

async function* endless(): AsyncIterable<Uint8Array> {
  for (let i = 0; i < 64; i += 1) yield new Uint8Array(512 * 1024);
}

async function* small(): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(JSON.stringify({ data: [] }));
}

const call = (chunks: () => AsyncIterable<Uint8Array>) =>
  createBuiltinConnectorClient(salla, createMcpGuardedFetch({ dnsLookupImpl: fakeDns, senderImpl: sender(chunks) }), fakeDns)
    .callTool({ name: 'search_products', arguments: { query: 'x' } });

describe('a commerce API answer is read with a cap', () => {
  test('a body over the cap fails the call instead of being buffered', async () => {
    const result = await call(endless);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('too large');
  });

  test('a normal JSON answer still parses', async () => {
    expect((await call(small)).isError).toBe(false);
  });
});
