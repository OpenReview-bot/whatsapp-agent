import { describe, expect, test } from 'bun:test';
import { buildMcpTransport } from '../src/mcp/mcp-client-helpers';
import type { McpServerConfig } from '../src/mcp/mcp-client-types';

const build = (server: McpServerConfig) => buildMcpTransport({ server, env: {}, guardedFetch: fetch });
const bearer = { Authorization: 'Bearer tok' };

describe('credentials never travel over plain http to another machine', () => {
  test('a credentialed http URL on a public host is refused', () => {
    expect(() => build({ name: 'a', transport: 'streamable-http', url: 'http://mcp.example.com/mcp', headers: bearer }))
      .toThrow('must use https');
    expect(() => build({ name: 'b', transport: 'sse', url: 'http://mcp.example.com/sse', authMode: 'oauth2' }))
      .toThrow('must use https');
  });

  test('https, loopback http and an uncredentialed http URL still build', () => {
    expect(() => build({ name: 'c', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: bearer })).not.toThrow();
    expect(() => build({ name: 'd', transport: 'streamable-http', url: 'http://127.0.0.1:8080/mcp', headers: bearer })).not.toThrow();
    expect(() => build({ name: 'e', transport: 'streamable-http', url: 'http://mcp.example.com/mcp' })).not.toThrow();
  });
});
